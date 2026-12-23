/**
 * Fort Conquerors' backup API (src/backup/Backup.ts), on this server's
 * express app:
 *
 *   POST /backup/save    { player, records: { "device": …, "profiles/p1": … } }
 *   POST /backup/load    { player }             → the backup (restore after reinstall)
 *   POST /backup/grants  { player }             → support's grants
 *   POST /backup/claim   { player, grant }      → marks a grant claimed
 *
 * `player` is the Play Games id. A signed-in phone sends `{ session }` in
 * its place (src/account): the backup is then the account's, filed under
 * `a_{accId}` — an id no phone may send as `player`. The write-behind timer
 * is started here and stopped by `stop()`; `flushAll()` is what the server
 * calls on shutdown.
 */
import { Backup, FirebaseBackupDb, MemoryBackupDb, MAX_BODY_BYTES, TICK_MS } from "./Backup.ts";
import { adminDatabase } from "../firebaseAdmin.ts";
import { HttpError, jsonRoute, makeLimiter } from "../http.ts";
import type { Accounts } from "../account/Account.ts";

/** Calls per IP per minute. High on purpose: mobile carriers put many
 *  phones behind one address (carrier NAT), and a refused backup is only
 *  retried later — the per-player limit below is the real one. */
export const RATE_PER_MINUTE = 1200;
/** Calls per player per minute (a phone sends at most a few). */
export const PLAYER_PER_MINUTE = 30;

/** Whose backup a call is about: the account's for `{ session }`, else the
 *  Play Games id — never an account's key sent as a plain id. */
async function ownerOfCall(b: any, accounts: Promise<Accounts> | null): Promise<unknown> {
  if (b?.session !== undefined) {
    if (!accounts) throw new HttpError(503, "unavailable");
    return (await accounts).owner(b.session);
  }
  if (typeof b?.player === "string" && b.player.startsWith("a_")) throw new HttpError(403, "forbidden");
  return b?.player;
}

export function mountBackup(app: any, backupReady: Promise<Backup> = backupFromEnv(), accounts: Promise<Accounts> | null = null) {
  const perIp = makeLimiter(RATE_PER_MINUTE, 60_000);
  const perPlayer = makeLimiter(PLAYER_PER_MINUTE, 60_000);
  const extraLimit = (b: any) => {
    const who = typeof b?.session === "string" ? b.session : b?.player;
    return typeof who !== "string" || perPlayer(who);
  };
  const route = (path: string, run: (b: any, backup: Backup, owner: unknown) => Promise<unknown> | unknown, maxBody?: number) =>
    jsonRoute(app, "/backup", path, async (b) => run(b, await backupReady, await ownerOfCall(b, accounts)), { perIp, maxBody, extraLimit });
  // answered once Firebase has the records, never before (Backup#commit)
  route("save", (b, backup, owner) => backup.commit(owner, b.records), MAX_BODY_BYTES);
  route("load", async (_b, backup, owner) => ({ backup: await backup.load(owner) }));
  route("grants", async (_b, backup, owner) => ({ grants: await backup.grants(owner) }));
  route("claim", (b, backup, owner) => backup.claim(owner, b.grant));

  let timer: ReturnType<typeof setInterval> | null = null;
  void backupReady.then((backup) => {
    timer = setInterval(() => { void backup.flush(); }, TICK_MS);
    timer.unref?.();
  });
  return {
    /** Writes everything still waiting (the server is shutting down). */
    flushAll: async () => {
      const backup = await backupReady;
      const n = backup.pending.size;
      if (n) console.log(`[backup] shutting down: writing ${n} players' backups`);
      await backup.flush({ all: true });
    },
    stop: () => { if (timer) clearInterval(timer); },
  };
}

/** Firebase when the server reaches it, else memory (src/firebaseAdmin.ts). */
export async function backupFromEnv(): Promise<Backup> {
  const db = await adminDatabase();
  return new Backup(db ? new FirebaseBackupDb(db) : new MemoryBackupDb());
}
