/**
 * Fort Conquerors' invite and earn over HTTP (src/referral/Referral.ts):
 *
 *   POST /referral/me    { session }        → { code, joined, reward, canClaim }
 *   POST /referral/claim { session, code }  → { outcome, reward? }
 *
 * 401 `signed_out` for a session that is not valid, as /account/*.
 */
import { Referrals } from "./Referral.ts";
import type { Accounts } from "../account/Account.ts";
import type { Backup } from "../backup/Backup.ts";
import { jsonRoute, makeLimiter } from "../http.ts";

/** Calls per IP per minute (carrier NAT: many phones share one address). */
export const RATE_PER_MINUTE = 300;
/** Claims one session may try per hour (codes guessed by a script). */
export const CLAIMS_PER_HOUR = 10;

export function mountReferral(app: any, ready: Promise<Referrals>) {
  const perIp = makeLimiter(RATE_PER_MINUTE, 60_000);
  const perSession = makeLimiter(CLAIMS_PER_HOUR, 3_600_000);
  jsonRoute(app, "/referral", "me", async (b) => (await ready).me(b.session), { perIp });
  jsonRoute(app, "/referral", "claim", async (b) => (await ready).claim(b.session, b.code), {
    perIp, extraLimit: (b) => typeof b?.session !== "string" || perSession(b.session),
  });
  return ready;
}

/** On the accounts' own database connection. */
export async function referralsFromEnv(accounts: Promise<Accounts>, backup: Promise<Backup>): Promise<Referrals> {
  const a = await accounts;
  return new Referrals({ db: a.db, accounts: a, backup: await backup });
}
