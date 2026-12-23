/**
 * Fort Conquerors' friends' push notifications (src/social/Push.ts),
 * without Firebase:  npm run test:push
 */
import assert from "node:assert/strict";
import { FriendPush, MemorySender, PAIR_GAP_MS, RECEIVER_PER_DAY, textFor, localHour, quiet } from "../src/social/Push.ts";
import { Social } from "../src/social/Social.ts";
import { MemoryStore } from "../src/social/SocialStore.ts";

// noon UTC: no one's quiet hours at tz 0
let clock = Date.UTC(2026, 11, 23, 12, 0, 0);
const store = new MemoryStore();
const sender = new MemorySender();
const here = new Set<string>();
const push = new FriendPush({ store, sender, now: () => clock, online: async (ids) => new Set(ids.filter((i) => here.has(i))) });
const id = (c: string) => c.repeat(20);
const TOKEN = (c: string) => `tok-${c.repeat(30)}`;

// registered, on
assert.deepEqual(await push.register(id("b"), { token: TOKEN("b"), locale: "de", tz: 0, on: true }), { ok: true, on: true });
await push.register(id("c"), { token: TOKEN("c"), locale: "en", tz: 0 });
assert.equal(await push.cameOnline(id("a"), "Ann", [id("b"), id("c")]), 2);
assert.equal(sender.sent[0]!.title, "Ann ist online", "in the receiver's language");
assert.deepEqual(sender.sent[0]!.data, { kind: "friend_online", friend: id("a") });

// the same friend again the same day: nothing
assert.equal(await push.cameOnline(id("a"), "Ann", [id("b")]), 0, "once per friend a day");
clock += PAIR_GAP_MS + 1;
assert.equal(await push.cameOnline(id("a"), "Ann", [id("b")]), 1, "and again the next day");

// a friend in the game hears nothing
here.add(id("c"));
assert.equal(await push.cameOnline(id("z"), "Zed", [id("c")]), 0, "already in the game");
here.delete(id("c"));

// at most RECEIVER_PER_DAY a day per receiver
const before = sender.sent.length;
for (const f of ["d", "e", "f", "g", "h"]) await push.cameOnline(id(f), f, [id("c")]);
assert.equal(sender.sent.length - before, RECEIVER_PER_DAY, "the daily cap (c's earlier one is over a day old)");

// quiet hours on the receiver's clock (tz minutes east): 12:00 UTC is 23:00 at +11h
await push.register(id("q"), { token: TOKEN("q"), locale: "en", tz: 11 * 60 });
assert.equal(localHour(clock, 11 * 60), (new Date(clock).getUTCHours() + 11) % 24);
assert.ok(quiet(23) && quiet(3) && !quiet(8) && !quiet(21));
const atNight = quiet(localHour(clock, 11 * 60));
assert.equal(await push.cameOnline(id("a"), "Ann", [id("q")]), atNight ? 0 : 1, "nothing in quiet hours");

// switched off in Settings, or no token: nothing kept that reaches the phone
await push.register(id("b"), { token: TOKEN("b"), locale: "de", on: false });
assert.equal((await store.map(`push/${id("b")}`)).token ?? null, null, "no token kept");
clock += PAIR_GAP_MS + 1;
assert.equal(await push.cameOnline(id("a"), "Ann", [id("b")]), 0, "switched off");
await push.register(id("x"), { token: "bad token!", locale: "en" });
assert.equal((await store.map(`push/${id("x")}`)).on, false, "a malformed token is not kept");

// a token Firebase says is gone is forgotten
await push.register(id("g"), { token: TOKEN("g"), locale: "en" });
sender.dead.add(TOKEN("g"));
assert.equal(await push.cameOnline(id("a"), "Ann", [id("g")]), 0);
assert.equal((await store.map(`push/${id("g")}`)).on, false);

// texts: every language has both, with the name
assert.equal(textFor("pt-BR", "N").title, "N is online", "an unknown language falls back to English");
assert.equal(textFor("zh_CN", "N").title, "N 上线了");

// a deleted account's identity takes its push registration with it (Social#forget)
const social = new Social(store, () => clock);
await social.hello(id("k"), "s".repeat(32), { name: "K" });
await push.register(id("k"), { token: TOKEN("k"), locale: "en" });
await social.forget([id("k")]);
assert.deepEqual(await store.map(`push/${id("k")}`), {}, "gone with the account");
console.log("push: all checks passed");
