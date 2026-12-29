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
import { Social, SocialError } from "./Social.ts";
import type { FriendPush } from "./Push.ts";
import { TICK_MS, type Reminders } from "./Reminders.ts";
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

/** Push registrations per IP per minute (a phone sends one per identity). */
export const PUSH_PER_MINUTE = 120;

/**
 *   POST /social/push { id, secret, token, locale, tz, on }
 * One friends identity's push registration (src/social/Push.ts): its FCM
 * token, language, clock offset, and whether the player wants them (`on`
 * false, or no token, turns them off). Checked by the identity's secret.
 */
export function mountPush(app: any, social: Promise<Social>, push: Promise<FriendPush>) {
  const perIp = makeLimiter(PUSH_PER_MINUTE, 60_000);
  jsonRoute(app, "/social", "push", async (b) => {
    if (!(await (await social).owns(b?.id, b?.secret))) throw new SocialError(403, "wrong_secret");
    return (await push).register(b.id, { token: b.token, locale: b.locale, tz: b.tz, on: b.on });
  }, { perIp });
}

/** Reminder registrations per IP per minute (a phone sends one a visit). */
export const DEVICE_PER_MINUTE = 120;

/**
 *   POST /push/device { id, secret, token, locale, tz, on, spins, stage, giftFrom }
 * The phone's own reminder registration (src/social/Reminders.ts), sent on
 * each visit: its reminders are planned again from now. Guests too; the
 * phone's id and secret are its own, not a friends identity's.
 */
export function mountReminders(app: any, reminders: Promise<Reminders>) {
  const perIp = makeLimiter(DEVICE_PER_MINUTE, 60_000);
  jsonRoute(app, "/push", "device", async (b) => (await reminders).register(b), { perIp });
  // what has come due, every few minutes (the server is one process)
  void reminders.then((r) => {
    const timer = setInterval(() => { r.tick().catch((err) => console.warn("[remind] tick:", err?.message ?? err)); }, TICK_MS);
    (timer as any).unref?.();
  }, () => {});
  return reminders;
}
