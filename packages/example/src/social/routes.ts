/**
 * Fort Conquerors' friends API over HTTP, on this server's express app:
 *
 *   POST /social/hello    { id, secret, profile: { name, avatar, level, stage } }
 *   POST /social/request  { id, secret, to }      (or { code }: by friend code)
 *   POST /social/respond  { id, secret, from, accept }
 *   POST /social/remove   { id, secret, other }
 *
 * Each answers 200 with the caller's state (Social.ts StateReply), or
 * 4xx/5xx `{ error }`. CORS and the body reader are src/http.ts's.
 */
import { Social } from "./Social.ts";
import type { SocialStore } from "./SocialStore.ts";
import { jsonRoute, makeLimiter } from "../http.ts";

export { makeLimiter };

/** Requests per IP per minute, across all four routes. */
export const RATE_PER_MINUTE = 60;
/** Friend requests one id may send per hour (spam). */
export const REQUESTS_PER_HOUR = 30;

/** `store` may still be connecting (a promise): calls wait for it. Returns
 *  the Social the routes use (the live `fc_social` room shares it). */
export function mountSocial(app: any, store: SocialStore | Promise<SocialStore>): Promise<Social> {
  const ready = Promise.resolve(store).then((s) => new Social(s));
  const perIp = makeLimiter(RATE_PER_MINUTE, 60_000);
  const perSender = makeLimiter(REQUESTS_PER_HOUR, 3_600_000);
  const route = (path: string, run: (b: any) => Promise<unknown>, extraLimit?: (b: any) => boolean) =>
    jsonRoute(app, "/social", path, run, { perIp, extraLimit });

  route("hello", async (b) => (await ready).hello(b.id, b.secret, b.profile));
  route("request", async (b) => (await ready).request(b.id, b.secret, b.code, b.to),
    (b) => typeof b.id !== "string" || perSender(b.id));
  route("respond", async (b) => (await ready).respond(b.id, b.secret, b.from, b.accept));
  route("remove", async (b) => (await ready).remove(b.id, b.secret, b.other));
  return ready;
}
