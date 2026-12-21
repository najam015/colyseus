/**
 * Fort Conquerors' save BACKUP, through this server (2026-12; plan:
 * fort_conquer docs/MULTIPLAYER-ACCOUNTS-PLAN.md, "Saves through the
 * server"). The phone's own save is the real one; this is the copy a
 * reinstall restores from and support reads. Phones used to write it to
 * Firebase themselves, each holding a database connection open for as long
 * as the app ran — and the free plan allows 100 at once. Now a phone sends
 * its records here (game core/BackupServer.js) and this server writes them
 * with its one admin connection.
 *
 * WRITE-BEHIND, never write-on-disconnect: a record waits here at most
 * FLUSH_MS (several saves of one player in that window become one write),
 * then goes to Firebase; a failed write is retried; and the server writes
 * EVERYTHING it holds before it shuts down (app.config.ts, onBeforeShutdown).
 * A crash can lose at most the last FLUSH_MS of backups — and the phone
 * still has its save, and sends it again with its next change.
 *
 * Layout in Firebase (unchanged from the phone-written era, so tools/report,
 * tools/grant.mjs and older app builds all keep working):
 *   pgPlayers/{playerId}/device            { app, summary, purchases, orders, save, updatedAt }
 *   pgPlayers/{playerId}/profiles/p{n}     { summary, stats, save, updatedAt }
 *   pgGrants/{playerId}/{grantId}          written by support; `claimedAt` set here
 *
 * The player id is the Play Games id the phone reports — taken on trust,
 * as before (verifying it with Google is the plan's next step).
 */

/** How long a record may wait here before it is written. */
export const FLUSH_MS = 30_000;
/** How often due records are looked for. */
export const TICK_MS = 5_000;
/** Players' records written in one Firebase update. */
export const FLUSH_CHUNK = 50;
/** Past this many players waiting, records are written at once. */
export const MAX_PENDING_PLAYERS = 5_000;
/** A record's largest size (its JSON), and the request's. */
export const MAX_RECORD_CHARS = 1_500_000;
export const MAX_BODY_BYTES = 3_000_000;

/** A Play Games player id (and nothing that is not a safe database key). */
const PLAYER_RE = /^[A-Za-z0-9_:-]{4,64}$/;
/** What a phone may write: its device record or one profile's. */
const RECORD_RE = /^(device|profiles\/p[1-9][0-9]?)$/;
const GRANT_RE = /^[A-Za-z0-9_:-]{1,128}$/;
/** The fields a record may carry (anything else is dropped). */
const RECORD_FIELDS = ["app", "summary", "stats", "purchases", "orders", "save"];

export class BackupError extends Error {
  status: number;
  reason: string;
  constructor(status: number, reason: string) { super(reason); this.status = status; this.reason = reason; }
}

/** The database this needs: read a path, apply a multi-path update. */
export interface BackupDb {
  get(path: string): Promise<any>;
  update(patch: Record<string, unknown>): Promise<void>;
}

export class FirebaseBackupDb implements BackupDb {
  db: any;
  constructor(db: any) { this.db = db; }
  async get(path: string) { return (await this.db.ref(path).get()).val() ?? null; }
  async update(patch: Record<string, unknown>) { await this.db.ref().update(patch); }
}

/** Tests and a local server with no credentials. */
export class MemoryBackupDb implements BackupDb {
  data: Record<string, any> = {};
  writes = 0;
  fail = false;
  async get(path: string) {
    const v = path.split("/").reduce((n, k) => (n == null ? undefined : n[k]), this.data as any);
    return v === undefined ? null : structuredClone(v);
  }
  async update(patch: Record<string, unknown>) {
    if (this.fail) throw new Error("memory db: failing on purpose");
    // as Firebase: no ".", "#", "$", "/", "[" or "]" in a key inside a value
    const check = (v: unknown, at: string) => {
      if (!v || typeof v !== "object") return;
      for (const [k, c] of Object.entries(v as Record<string, unknown>)) {
        if (/[.#$/[\]]/.test(k)) throw new Error(`memory db: invalid key "${k}" at ${at}`);
        check(c, `${at}/${k}`);
      }
    };
    for (const [path, value] of Object.entries(patch)) check(value, path);
    this.writes++;
    for (const [path, value] of Object.entries(patch)) {
      const keys = path.split("/"), last = keys.pop()!;
      let node: any = this.data;
      for (const k of keys) node = node[k] ??= {};
      if (value == null) delete node[last]; else node[last] = structuredClone(value);
    }
  }
}

const checkPlayer = (pg: unknown): string => {
  if (typeof pg !== "string" || !PLAYER_RE.test(pg)) throw new BackupError(400, "bad_player");
  return pg;
};

/** A record as it is stored: only the known fields, stamped. */
function cleanRecord(rec: any, now: number): Record<string, unknown> {
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) throw new BackupError(400, "bad_record");
  const out: Record<string, unknown> = {};
  for (const k of RECORD_FIELDS) if (rec[k] !== undefined) out[k] = rec[k];
  if (typeof out.save !== "string") throw new BackupError(400, "bad_record");
  if (JSON.stringify(out).length > MAX_RECORD_CHARS) throw new BackupError(413, "too_large");
  return { ...out, updatedAt: now };
}

interface Waiting { records: Map<string, Record<string, unknown>>; since: number }

export class Backup {
  db: BackupDb;
  now: () => number;
  pending = new Map<string, Waiting>();
  flushing: Promise<void> | null = null;
  written = 0;
  failures = 0;

  constructor(db: BackupDb, now: () => number = Date.now) { this.db = db; this.now = now; }

  /** Takes a phone's records (`{ "device": …, "profiles/p1": … }`): held, then written. */
  save(pg: unknown, records: unknown): { ok: true; held: number } {
    const player = checkPlayer(pg);
    if (!records || typeof records !== "object" || Array.isArray(records)) throw new BackupError(400, "bad_records");
    const entries = Object.entries(records as Record<string, unknown>);
    if (!entries.length || entries.length > 12) throw new BackupError(400, "bad_records");
    const at = this.now();
    const clean = entries.map(([path, rec]) => {
      if (!RECORD_RE.test(path)) throw new BackupError(400, "bad_path");
      return [path, cleanRecord(rec, at)] as const;
    });
    const w = this.pending.get(player) ?? { records: new Map(), since: at };
    for (const [path, rec] of clean) w.records.set(path, rec);   // a newer one replaces a waiting one
    this.pending.set(player, w);
    if (this.pending.size > MAX_PENDING_PLAYERS) void this.flush({ all: true });
    return { ok: true, held: w.records.size };
  }

  /** The player's backup as a restore reads it — with anything still
   *  waiting here laid over what Firebase has, so it is never older than
   *  what the phone last sent. */
  async load(pg: unknown): Promise<any> {
    const player = checkPlayer(pg);
    const stored = (await this.db.get(`pgPlayers/${player}`)) ?? null;
    const w = this.pending.get(player);
    if (!w) return stored;
    const out: any = stored ? structuredClone(stored) : {};
    for (const [path, rec] of w.records) {
      if (path === "device") out.device = rec;
      else (out.profiles ??= {})[path.slice("profiles/".length)] = rec;
    }
    return out;
  }

  /** Support's grants for the player (written in the console / tools/grant.mjs). */
  async grants(pg: unknown): Promise<any> {
    return (await this.db.get(`pgGrants/${checkPlayer(pg)}`)) ?? null;
  }

  /** Marks a grant claimed, once: only a grant that exists and is not claimed. */
  async claim(pg: unknown, grantId: unknown): Promise<{ ok: boolean }> {
    const player = checkPlayer(pg);
    if (typeof grantId !== "string" || !GRANT_RE.test(grantId)) throw new BackupError(400, "bad_grant");
    const grant = await this.db.get(`pgGrants/${player}/${grantId}`);
    if (!grant || typeof grant !== "object" || grant.claimedAt != null) return { ok: false };
    await this.db.update({ [`pgGrants/${player}/${grantId}/claimedAt`]: this.now() });
    return { ok: true };
  }

  /** Writes what is due (waited FLUSH_MS), or everything with `all`. */
  flush({ all = false } = {}): Promise<void> {
    if (this.flushing) return all ? this.flushing.then(() => this.flush({ all })) : this.flushing;
    const now = this.now();
    const due = [...this.pending].filter(([, w]) => all || now - w.since >= FLUSH_MS);
    if (!due.length) return Promise.resolve();
    for (const [pg] of due) this.pending.delete(pg);
    this.flushing = (async () => {
      for (let i = 0; i < due.length; i += FLUSH_CHUNK) {
        const chunk = due.slice(i, i + FLUSH_CHUNK);
        const patch: Record<string, unknown> = {};
        for (const [pg, w] of chunk) for (const [path, rec] of w.records) patch[`pgPlayers/${pg}/${path}`] = rec;
        try {
          await this.db.update(patch);
          this.written += chunk.length;
        } catch (err) {
          this.failures++;
          console.error(`[backup] write of ${chunk.length} players failed, kept for the next try:`, (err as any)?.message ?? err);
          // back in the queue — under anything newer that arrived meanwhile
          for (const [pg, w] of chunk) {
            const newer = this.pending.get(pg);
            if (!newer) { this.pending.set(pg, { records: w.records, since: now - FLUSH_MS + TICK_MS * 2 }); continue; }
            for (const [path, rec] of w.records) if (!newer.records.has(path)) newer.records.set(path, rec);
          }
        }
      }
    })().finally(() => { this.flushing = null; });
    return this.flushing;
  }

  /** For the monitor / logs. */
  stats() { return { waitingPlayers: this.pending.size, writtenPlayers: this.written, failedWrites: this.failures }; }
}
