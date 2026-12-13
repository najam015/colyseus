/**
 * Fort Conquerors' backup API (src/backup/Backup.ts), on this server's
 * express app:
 *
 *   POST /backup/save    { player, records: { "device": …, "profiles/p1": … } }
 *   POST /backup/load    { player }             → the backup (restore after reinstall)
 *   POST /backup/grants  { player }             → support's grants
 *   POST /backup/claim   { player, grant }      → marks a grant claimed
 *
 * `player` is the Play Games id. The write-behind timer is started here and
 * stopped by `stop()`; `flushAll()` is what the server calls on shutdown.
 */
import { Backup, FirebaseBackupDb, MemoryBackupDb, MAX_BODY_BYTES, TICK_MS } from "./Backup.ts";
import { adminDatabase } from "../firebaseAdmin.ts";
import { jsonRoute, makeLimiter } from "../http.ts";

/** Calls per IP per minute. High on purpose: mobile carriers put many
 *  phones behind one address (carrier NAT), and a refused backup is only
 *  retried later — the per-player limit below is the real one. */
export const RATE_PER_MINUTE = 1200;
/** Calls per player per minute (a phone sends at most a few). */
export const PLAYER_PER_MINUTE = 30;

export function mountBackup(app: any, backupReady: Promise<Backup> = backupFromEnv()) {
  const perIp = makeLimiter(RATE_PER_MINUTE, 60_000);
  const perPlayer = makeLimiter(PLAYER_PER_MINUTE, 60_000);
  const extraLimit = (b: any) => typeof b?.player !== "string" || perPlayer(b.player);
  const route = (path: string, run: (b: any, backup: Backup) => Promise<unknown> | unknown, maxBody?: number) =>
    jsonRoute(app, "/backup", path, async (b) => run(b, await backupReady), { perIp, maxBody, extraLimit });
  route("save", (b, backup) => backup.save(b.player, b.records), MAX_BODY_BYTES);
  route("load", async (b, backup) => ({ backup: await backup.load(b.player) }));
  route("grants", async (b, backup) => ({ grants: await backup.grants(b.player) }));
  route("claim", (b, backup) => backup.claim(b.player, b.grant));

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
