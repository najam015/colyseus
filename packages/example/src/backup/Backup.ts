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
 * WRITTEN BEFORE IT IS ACKNOWLEDGED (2026-12-23; fort_conquer
 * docs/SAVE-DATA-PLAN.md): a phone's `/backup/save` is answered only once
 * Firebase has its records (`commit`). Uploads arriving within BATCH_MS of
 * each other go out as one multi-path update, so the database still sees a
 * few writes a second, not one per phone. A write that fails, or is not
 * done in COMMIT_TIMEOUT_MS, is answered 503: the phone keeps the records
 * and sends them again with its next change (core/CloudSave.js), and this
 * server keeps them queued too. Before, the reply came at once and the
 * records waited here up to 30 s — a restart of the server in that window
 * lost them while the phone believed them saved.
 *
 * Records the server itself writes (copies made at sign-in, src/account)
 * still use the write-behind: they wait at most FLUSH_MS, a failed write is
 * retried, and everything held is written before shutdown (app.config.ts).
 *
 * Layout in Firebase (unchanged from the phone-written era, so tools/report,
 * tools/grant.mjs and older app builds all keep working):
 *   pgPlayers/{playerId}/device            { app, summary, purchases, orders, save, updatedAt }
 *   pgPlayers/{playerId}/profiles/p{n}     { summary, stats, save, updatedAt }
 *   pgGrants/{playerId}/{grantId}          written by support; `claimedAt` set here
 *
 * The player id is the Play Games id the phone reports — taken on trust,
 * as before (verifying it with Google is the plan's next step).
 *
 * PROGRESS GUARD (2026-12-24): a phone's profile record is written only if
 * it is not behind the one already kept — its highest stage, fort level and
 * miner level each at least the stored ones (equal is fine: coins, cards and
 * the like change within a stage). One that is behind (a phone that lost its
 * save, an older copy on a second phone) is left out and the rest of the
 * upload is written; the answer is still ok, with the paths left out in
 * `rejected`, so no app — old or new — retries it in a loop. The one
 * deliberate step back, a signed-in player choosing the phone's game over the
 * account's (src/account `choose`, keep "phone"), is let through for
 * GUARD_WAIVE_MS after that choice. Records the server writes itself
 * (`save`, the sign-in copies) are not guarded.
 */

/** How long a record may wait here before it is written. */
export const FLUSH_MS = 30_000;
/** How often due records are looked for. */
export const TICK_MS = 5_000;
/** How long uploads waiting for their write are gathered into one update. */
export const BATCH_MS = 200;
/** The longest a phone's upload waits for its write before it is answered
 *  503 (the phone gives up at 20 s: core/BackupServer.js BACKUP_TIMEOUT_MS). */
export const COMMIT_TIMEOUT_MS = 12_000;
/** Players' records written in one Firebase update. */
export const FLUSH_CHUNK = 50;
/** Past this many players waiting, records are written at once. */
export const MAX_PENDING_PLAYERS = 5_000;
/** A record's largest size (its JSON), and the request's. */
export const MAX_RECORD_CHARS = 1_500_000;
export const MAX_BODY_BYTES = 3_000_000;

/** How long, after a player chose the phone's game over the account's, a
 *  record behind the stored one is still taken (Accounts#choose). */
export const GUARD_WAIVE_MS = 30 * 60_000;
/** How long the stats of an accepted record stand in for the stored ones
 *  (a write still under way, or two uploads at once). */
export const FLOOR_TTL_MS = 2 * 60_000;

/** The three numbers a record may never go below. */
export interface Progress { stage: number; fort: number; miner: number }

const level = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** What a phone's record says the profile has reached: from its whole save
 *  (what a restore reads), else its summary. */
export function progressOf(rec: any): Progress {
  let st: any = null;
  try { st = JSON.parse(rec?.save ?? "null"); } catch { /* not JSON: the summary */ }
  if (st && typeof st === "object") {
    return { stage: level(st.highestStage) ?? level(st.stage) ?? 1, fort: level(st.fortLevel) ?? 1, miner: level(st.mineralLevel) ?? 1 };
  }
  const s = rec?.summary ?? {};
  return { stage: level(s.highestStage) ?? level(s.stage) ?? 1, fort: level(s.fortLevel) ?? 1, miner: level(s.minerLevel) ?? 1 };
}

/** Whether `p` is behind `floor` in any of the three. */
export const behind = (p: Progress, floor: Progress) => p.stage < floor.stage || p.fort < floor.fort || p.miner < floor.miner;

const higher = (a: Progress | null, b: Progress | null): Progress | null =>
  !a ? b : !b ? a : { stage: Math.max(a.stage, b.stage), fort: Math.max(a.fort, b.fort), miner: Math.max(a.miner, b.miner) };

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
interface Waiter { resolve: () => void; reject: (err: Error) => void }

export class Backup {
  db: BackupDb;
  now: () => number;
  pending = new Map<string, Waiting>();
  flushing: Promise<void> | null = null;
  /** Uploads waiting to hear their records are written, by player. */
  waiters = new Map<string, Waiter[]>();
  batchTimer: ReturnType<typeof setTimeout> | null = null;
  written = 0;
  failures = 0;
  timeouts = 0;
  /** Profile records left out for being behind (the progress guard). */
  rejected = 0;
  /** What was last accepted, by player and path, with when. */
  floors = new Map<string, Map<string, { p: Progress; at: number }>>();
  /** When a rejection was last logged, by player/path (one line in 10 min). */
  loggedAt = new Map<string, number>();

  constructor(db: BackupDb, now: () => number = Date.now) { this.db = db; this.now = now; }

  /**
   * A phone's upload: takes the records (as `save`, so bad input throws at
   * once) and resolves only when Firebase has written them. Rejects with a
   * 503 BackupError when the write failed or took longer than
   * COMMIT_TIMEOUT_MS; the records stay queued either way.
   */
  async commit(pg: unknown, records: unknown, { timeoutMs = COMMIT_TIMEOUT_MS } = {}): Promise<{ ok: true; held: number; written: true; rejected?: string[] }> {
    const player = checkPlayer(pg);
    const clean = this.#clean(records);
    const { kept, rejected } = await this.#guard(player, clean);
    const extra = rejected.length ? { rejected } : {};
    if (!kept.length) return { ok: true, held: this.pending.get(player)?.records.size ?? 0, written: true, ...extra };
    const { held } = this.#hold(player, kept);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const written = new Promise<void>((resolve, reject) => {
      const list = this.waiters.get(player) ?? [];
      list.push({ resolve, reject });
      this.waiters.set(player, list);
    });
    this.kick();
    try {
      await Promise.race([
        written,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => { this.timeouts++; reject(new BackupError(503, "unavailable")); }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return { ok: true, held, written: true, ...extra };
  }

  /** The phone's profile records that are not behind what is kept; the
   *  device record always passes. */
  async #guard(player: string, clean: (readonly [string, Record<string, unknown>])[]) {
    const profiles = clean.filter(([path]) => path !== "device");
    if (!profiles.length) return { kept: clean, rejected: [] as string[] };
    const stored = await Promise.all(profiles.map(([path]) => this.#stored(player, path)));
    // what is behind, against the stored record, an upload accepted moments
    // ago and one still waiting here to be written. Judged and recorded with
    // no await in between, so two uploads at once are judged in turn
    const judge = (waived: boolean) => {
      const now = this.now();
      const mine = this.floors.get(player) ?? new Map<string, { p: Progress; at: number }>();
      const waiting = this.pending.get(player)?.records;
      const rejected: string[] = [];
      const late: { path: string; p: Progress; floor: Progress }[] = [];
      profiles.forEach(([path, rec], i) => {
        const recent = mine.get(path);
        const queued = waiting?.get(path);
        const floor = higher(higher(stored[i], recent && now - recent.at < FLOOR_TTL_MS ? recent.p : null), queued ? progressOf(queued) : null);
        const p = progressOf(rec);
        if (floor && behind(p, floor) && !waived) { rejected.push(path); late.push({ path, p, floor }); }
        else mine.set(path, { p, at: now });
      });
      return { now, mine, rejected, late };
    };
    let j = judge(false);
    if (j.rejected.length && player.startsWith("a_") && await this.#waived(player)) j = judge(true);
    const { now, mine, rejected, late } = j;
    for (const { path, p, floor: f } of late) {
      this.rejected++;
      const key = `${player}/${path}`;
      if (now - (this.loggedAt.get(key) ?? -Infinity) > 10 * 60_000) {
        this.loggedAt.set(key, now);
        if (this.loggedAt.size > 10_000) this.loggedAt.delete(this.loggedAt.keys().next().value!);
        console.warn(`[backup] kept ${key}: the phone's stage ${p.stage} / fort ${p.fort} / miner ${p.miner} is behind ${f.stage} / ${f.fort} / ${f.miner}`);
      }
    }
    if (mine.size) {
      this.floors.delete(player);   // newest last, so the oldest go first
      this.floors.set(player, mine);
      if (this.floors.size > 20_000) this.floors.delete(this.floors.keys().next().value!);
    }
    return { kept: clean.filter(([path]) => !rejected.includes(path)), rejected };
  }

  /** The stored record's progress (its summary's few numbers, not the whole
   *  record), or null when there is none to keep. */
  async #stored(player: string, path: string): Promise<Progress | null> {
    const base = `pgPlayers/${player}/${path}/summary`;
    const [hi, st, fort, miner] = await Promise.all(["highestStage", "stage", "fortLevel", "minerLevel"].map((k) => this.db.get(`${base}/${k}`)));
    if (hi == null && st == null && fort == null && miner == null) return null;
    return { stage: level(hi) ?? level(st) ?? 1, fort: level(fort) ?? 1, miner: level(miner) ?? 1 };
  }

  /** Whether the account chose its phone's game in the last GUARD_WAIVE_MS
   *  (Accounts#choose files that choice under accountSnapshots). */
  async #waived(player: string): Promise<boolean> {
    if (!player.startsWith("a_")) return false;
    try {
      const snaps = (await this.db.get(`accountSnapshots/${player.slice(2)}`)) ?? {};
      const now = this.now();
      return Object.values<any>(snaps).some((s) => s?.keep === "phone" && typeof s.setAsideAt === "number" && now - s.setAsideAt < GUARD_WAIVE_MS);
    } catch { return false; }
  }

  /** Forgets what was last accepted for the player (its record was removed
   *  or replaced by the server: src/account release and delete). */
  forget(player: string) { this.floors.delete(player); }

  /** Starts a write of the waiting uploads after BATCH_MS (one at a time). */
  kick() {
    if (this.batchTimer) return;
    this.batchTimer = setTimeout(() => { this.batchTimer = null; void this.flush(); }, BATCH_MS);
  }

  /** Takes a phone's records (`{ "device": …, "profiles/p1": … }`): held, then written. */
  save(pg: unknown, records: unknown): { ok: true; held: number } {
    const player = checkPlayer(pg);
    return this.#hold(player, this.#clean(records));
  }

  /** The records, checked and stamped (bad input throws). */
  #clean(records: unknown) {
    if (!records || typeof records !== "object" || Array.isArray(records)) throw new BackupError(400, "bad_records");
    const entries = Object.entries(records as Record<string, unknown>);
    if (!entries.length || entries.length > 12) throw new BackupError(400, "bad_records");
    const at = this.now();
    const clean = entries.map(([path, rec]) => {
      if (!RECORD_RE.test(path)) throw new BackupError(400, "bad_path");
      return [path, cleanRecord(rec, at)] as const;
    });
    return clean;
  }

  #hold(player: string, clean: (readonly [string, Record<string, unknown>])[]): { ok: true; held: number } {
    const at = this.now();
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

  /** Writes what is due (waited FLUSH_MS, or a phone waits on it), or
   *  everything with `all`. */
  flush({ all = false } = {}): Promise<void> {
    if (this.flushing) return all ? this.flushing.then(() => this.flush({ all })) : this.flushing;
    const now = this.now();
    const due = [...this.pending].filter(([pg, w]) => all || this.waiters.has(pg) || now - w.since >= FLUSH_MS);
    if (!due.length) return Promise.resolve();
    // the uploads waiting on these records: answered by this write. Any that
    // arrive while it runs wait for the next one (their records are newer)
    const answering = new Map<string, Waiter[]>();
    for (const [pg] of due) {
      this.pending.delete(pg);
      const list = this.waiters.get(pg);
      if (list) { answering.set(pg, list); this.waiters.delete(pg); }
    }
    this.flushing = (async () => {
      for (let i = 0; i < due.length; i += FLUSH_CHUNK) {
        const chunk = due.slice(i, i + FLUSH_CHUNK);
        const patch: Record<string, unknown> = {};
        for (const [pg, w] of chunk) for (const [path, rec] of w.records) patch[`pgPlayers/${pg}/${path}`] = rec;
        try {
          await this.db.update(patch);
          this.written += chunk.length;
          for (const [pg] of chunk) for (const w of answering.get(pg) ?? []) w.resolve();
        } catch (err) {
          this.failures++;
          console.error(`[backup] write of ${chunk.length} players failed, kept for the next try:`, (err as any)?.message ?? err);
          for (const [pg] of chunk) for (const w of answering.get(pg) ?? []) w.reject(new BackupError(503, "unavailable"));
          // back in the queue — under anything newer that arrived meanwhile
          for (const [pg, w] of chunk) {
            const newer = this.pending.get(pg);
            if (!newer) { this.pending.set(pg, { records: w.records, since: now - FLUSH_MS + TICK_MS * 2 }); continue; }
            for (const [path, rec] of w.records) if (!newer.records.has(path)) newer.records.set(path, rec);
          }
        }
      }
    })().finally(() => {
      this.flushing = null;
      // uploads that arrived during this write: their own write, soon
      if (this.waiters.size) this.kick();
    });
    return this.flushing;
  }

  /** For the monitor / logs. */
  stats() {
    return { waitingPlayers: this.pending.size, waitingUploads: this.waiters.size, writtenPlayers: this.written, failedWrites: this.failures, timedOutUploads: this.timeouts, rejectedBehind: this.rejected };
  }
}
