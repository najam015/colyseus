/**
 * Fort Conquerors' accounts over HTTP (src/account/Account.ts):
 *
 *   POST /account/providers {}                                   → { providers: ["google", "apple"] }
 *   POST /account/signin  { provider, idToken, nonce?, authCode?, name?, platform }
 *                                                                → { session, account, isNew }
 *   POST /account/me      { session }                            → { account }
 *   POST /account/signout { session }                            → { ok }
 *   POST /account/choose  { session, keep: "phone"|"account", records? } → { ok }
 *   POST /account/delete  { session }                            → { ok }
 *   POST /account/release { session, player }                   → { ok, removed } (409: kept)
 *
 * A session that is not (or no longer) valid answers 401 `signed_out` — the
 * only answer on which a phone forgets its sign-in; anything else (offline,
 * 5xx, 429) leaves the player signed in.
 */
import { Accounts } from "./Account.ts";
import { mountTournaments } from "../tournament/Tournaments.ts";
import { verifierFromEnv } from "./verify.ts";
import { appleConfigFromEnv, tokenCipher } from "./apple.ts";
import type { Backup } from "../backup/Backup.ts";
import { FirebaseBackupDb, MemoryBackupDb, MAX_BODY_BYTES } from "../backup/Backup.ts";
import { adminDatabase } from "../firebaseAdmin.ts";
import { jsonRoute, makeLimiter } from "../http.ts";

/** Calls per IP per minute (carrier NAT: many phones share one address). */
export const RATE_PER_MINUTE = 300;
/** Sign-ins per IP per minute. */
export const SIGNIN_PER_MINUTE = 60;

export function mountAccount(app: any, ready: Promise<Accounts>) {
  const perIp = makeLimiter(RATE_PER_MINUTE, 60_000);
  const signIns = makeLimiter(SIGNIN_PER_MINUTE, 60_000);
  const route = (path: string, run: (b: any, a: Accounts) => Promise<unknown>, maxBody?: number) =>
    jsonRoute(app, "/account", path, async (b) => run(b, await ready), { perIp, maxBody });
  route("providers", async (_b, a) => ({ providers: a.providers() }));
  jsonRoute(app, "/account", "signin", async (b) => (await ready).signIn(b), {
    perIp: (ip) => perIp(ip) && signIns(ip), maxBody: 16_384,
  });
  route("me", (b, a) => a.me(b.session));
  route("signout", (b, a) => a.signOut(b.session));
  route("choose", (b, a) => a.choose(b.session, b.keep, b.records), MAX_BODY_BYTES);
  // with the phone's friends identities (src/social), removed with it
  route("delete", (b, a) => a.remove(b.session, b.friends));
  route("release", (b, a) => a.release(b.session, b.player));
  mountTournaments(app, ready);
  return ready;
}

/** The accounts this server keeps: in Firebase when it reaches it, else memory. */
export async function accountsFromEnv(backup: Promise<Backup>, env: NodeJS.ProcessEnv = process.env): Promise<Accounts> {
  const db = await adminDatabase(env);
  const accounts = new Accounts({
    db: db ? new FirebaseBackupDb(db) : new MemoryBackupDb(),
    verifier: verifierFromEnv(env),
    backup: await backup,
    apple: appleConfigFromEnv(env),
    cipher: tokenCipher(env.ACCOUNT_TOKEN_KEY),
  });
  const on = accounts.providers();
  console.log(`[account] sign-in: ${on.length ? on.join(", ") : "OFF (set GOOGLE_WEB_CLIENT_ID / APPLE_BUNDLE_ID)"}`);
  return accounts;
}
