/**
 * Fort Conquerors' reminder notifications (src/social/Reminders.ts), without
 * Firebase:  npm run test:reminders
 */
import assert from "node:assert/strict";
import {
  Reminders, plan, inWindow, spinsAt, reminderText, REMINDER_TEXTS,
  AWAY_MS, AWAY_LONG_MS, SEND_FROM, SEND_TO, MIN_GAP_MS, MAX_PER_TICK,
} from "../src/social/Reminders.ts";
import { MemorySender } from "../src/social/Push.ts";
import { MemoryStore } from "../src/social/SocialStore.ts";

const HOUR = 3_600_000, DAY = 24 * HOUR;
const localHour = (at: number, tz: number) => new Date(at + tz * 60_000).getUTCHours();

// ── the window ──────────────────────────────────────────────────────────
const noon = Date.UTC(2026, 11, 27, 12, 0);
assert.equal(inWindow(noon, 0), noon, "inside: as it is");
assert.equal(inWindow(Date.UTC(2026, 11, 27, 23, 30), 0), Date.UTC(2026, 11, 28, SEND_FROM), "late: the next morning");
assert.equal(inWindow(Date.UTC(2026, 11, 27, 3, 0), 0), Date.UTC(2026, 11, 27, SEND_FROM), "early: this morning");
// Pakistan (+5:00): 12:00 UTC is 17:00 there, 18:00 UTC is 23:00 there
assert.equal(inWindow(noon, 300), noon);
assert.equal(localHour(inWindow(Date.UTC(2026, 11, 27, 18), 300), 300), SEND_FROM);
// spins: the next local day at the visit's hour, kept inside the window
assert.equal(spinsAt(noon, 0), noon + DAY);
assert.equal(localHour(spinsAt(Date.UTC(2026, 11, 27, 23), 0), 0), SEND_TO - 1);
assert.equal(localHour(spinsAt(Date.UTC(2026, 11, 27, 6), 0), 0), SEND_FROM);

// ── the plan ────────────────────────────────────────────────────────────
const base = { seenAt: noon, tz: 0, spins: true, sent: {}, sentAt: 0, on: true, token: "t" };
assert.deepEqual(plan(base), { at: noon + DAY, kind: "spins" });
assert.deepEqual(plan({ ...base, spins: false }), { at: noon + AWAY_MS, kind: "away" });
assert.deepEqual(plan({ ...base, sent: { spins: noon + DAY }, sentAt: noon + DAY }), { at: noon + AWAY_MS, kind: "away" });
assert.deepEqual(plan({ ...base, sent: { spins: noon + DAY, away: noon + AWAY_MS }, sentAt: noon + AWAY_MS }), { at: noon + AWAY_LONG_MS, kind: "away_long" });
assert.equal(plan({ ...base, sent: { away_long: noon + AWAY_LONG_MS } }), null, "nothing after the 7-day one");
assert.equal(plan({ ...base, on: false }), null);
assert.equal(plan({ ...base, token: null }), null);
// a reminder from an earlier absence does not count for this one
assert.equal(plan({ ...base, sent: { spins: noon - 5 * DAY }, sentAt: noon - 5 * DAY })?.kind, "spins");
// the gap: a reminder sent an hour ago pushes the next one back
const gapped = plan({ ...base, seenAt: noon, sentAt: noon + 10 * HOUR, sent: {} })!;
assert.ok(gapped.at >= noon + 10 * HOUR + MIN_GAP_MS);

// texts: every language has every kind; the stage is filled in
for (const [lang, t] of Object.entries(REMINDER_TEXTS)) {
  for (const k of ["spins", "away", "away_gift", "away_long"] as const) assert.ok(t[k]?.title && t[k]?.body, `${lang} ${k}`);
  assert.ok(t.away.body.includes("{stage}"), `${lang} away names the stage`);
}
assert.match(reminderText("de-DE", "away", { stage: 42 }).body, /42/);
assert.equal(reminderText("xx", "spins").title, REMINDER_TEXTS.en!.spins.title);
assert.equal(reminderText("en", "away", { gift: true }).title, REMINDER_TEXTS.en!.away_gift.title);
assert.equal(reminderText("en", "away_long", { gift: false }).title, REMINDER_TEXTS.en!.away.title, "no gift: the stage text");

// ── register and tick ───────────────────────────────────────────────────
let clock = noon;
const store = new MemoryStore();
const sender = new MemorySender();
const r = new Reminders({ store, sender, now: () => clock });
const id = (c: string) => c.repeat(20);
const secret = (c: string) => c.repeat(32);
const TOKEN = (c: string) => `tok-${c.repeat(30)}`;
const reg = (c: string, extra: Record<string, unknown> = {}) =>
  r.register({ id: id(c), secret: secret(c), token: TOKEN(c), locale: "en", tz: 0, on: true, spins: false, stage: 12, giftFrom: noon, ...extra });

await assert.rejects(r.register({ id: "short", secret: secret("a") }), (e: any) => e.status === 400);
assert.deepEqual(await reg("a"), { ok: true, on: true, next: "away" });
await assert.rejects(r.register({ id: id("a"), secret: secret("b"), token: TOKEN("a") }), (e: any) => e.status === 403, "only its own secret");
// switched off and never known: nothing kept
assert.deepEqual(await r.register({ id: id("q"), secret: secret("q"), on: false }), { ok: true, on: false });
assert.equal(store.data.remind.dev[id("q")], undefined);

// nothing due yet
assert.equal(await r.tick(), 0);
clock = noon + AWAY_MS - HOUR;
assert.equal(await r.tick(), 0);
clock = noon + AWAY_MS + 60_000;
assert.equal(await r.tick(), 1, "3 days away");
assert.equal(sender.sent.at(-1)!.title, REMINDER_TEXTS.en!.away_gift.title, "stage 12, gift due: the gift text");
assert.deepEqual(sender.sent.at(-1)!.data, { kind: "reminder_away" });
assert.equal(await r.tick(), 0, "once");
clock = noon + AWAY_LONG_MS + 60_000;
assert.equal(await r.tick(), 1, "7 days away");
assert.equal(sender.sent.at(-1)!.title, REMINDER_TEXTS.en!.away_long.title);
clock += 30 * DAY;
assert.equal(await r.tick(), 0, "and then never again");

// a visit starts the list over, and a player who keeps coming back hears nothing
clock = Date.UTC(2027, 0, 10, 12);
const before = sender.sent.length;
await reg("b", { spins: true });
for (let d = 0; d < 10; d++) {
  clock += 20 * HOUR; await r.tick();
  await reg("b", { spins: true });
}
assert.equal(sender.sent.length, before, "playing every day: no reminders");

// spins the next day, then the away one
clock = Date.UTC(2027, 0, 30, 12);
await reg("c", { spins: true, stage: 2, giftFrom: 0 });
clock += DAY + 60_000;
assert.equal(await r.tick(), 1);
assert.equal(sender.sent.at(-1)!.title, REMINDER_TEXTS.en!.spins.title);
clock = Date.UTC(2027, 0, 30, 12) + AWAY_MS + 60_000;
assert.equal(await r.tick(), 1);
assert.match(sender.sent.at(-1)!.body, /Stage 2 /, "before stage 3: the stage, no gift promised");

// quiet on their clock: held to the morning
clock = Date.UTC(2027, 1, 10, 22);    // 22:00 UTC visit
await reg("d", { tz: 0 });
clock = Date.UTC(2027, 1, 13, 22, 1); // 3 days on, at night
assert.equal(await r.tick(), 0, "not at night");
clock = Date.UTC(2027, 1, 14, SEND_FROM, 1);
assert.equal(await r.tick(), 1, "the next morning");

// turned off: nothing more; a dead token is forgotten
clock = Date.UTC(2027, 2, 1, 12);
await reg("e");
await reg("e", { on: false });
await reg("f");
sender.dead.add(TOKEN("f"));
clock += AWAY_MS + 60_000;
assert.equal(await r.tick(), 0);
assert.equal(store.data.remind.dev[id("f")].token ?? null, null, "gone token dropped");
assert.equal(store.data.remind.dev[id("e")].on, false);

// many at once: MAX_PER_TICK a tick, the rest on the next
clock = Date.UTC(2027, 3, 1, 12);
const many = MAX_PER_TICK + 20;
for (let i = 0; i < many; i++) {
  const c = i.toString(36).padStart(4, "0");
  await r.register({ id: `${c}${"m".repeat(16)}`, secret: `${c}${"m".repeat(28)}`, token: TOKEN(c), on: true, stage: 5 });
}
clock += AWAY_MS + 60_000;
assert.equal(await r.tick(), MAX_PER_TICK);
assert.equal(await r.tick(), 20);
assert.equal(await r.tick(), 0);

console.log("reminders: all checks passed");
