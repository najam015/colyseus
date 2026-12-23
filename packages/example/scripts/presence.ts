/**
 * Fort Conquerors' friends presence (src/social/SocialRoom.ts):
 *   npm run test:presence                                  the status logic
 *   SERVER=http://localhost:2567 npm run test:presence     + the live room
 */
import assert from "node:assert/strict";
import { LocalPresence } from "@colyseus/core";
import { PresenceHub, STALE_MS, statusTopic, eventTopic, SOCIAL_PROTO, INVITE_GAP_MS } from "../src/social/SocialRoom.ts";
import { Social } from "../src/social/Social.ts";
import { MemoryStore } from "../src/social/SocialStore.ts";

const ID = (n: string) => `p${n}`.padEnd(20, "x");
const SECRET = (n: string) => `secret_${n}`.padEnd(32, "s");

/* ── the status logic ───────────────────────────────────────────────── */
{
  let clock = 1_000_000;
  const presence = new LocalPresence();
  const hub = new PresenceHub(presence, () => clock);
  const heard: any[] = [];
  presence.subscribe(statusTopic(ID("ann")), (m: any) => heard.push(m));

  assert.deepEqual(await hub.statuses([ID("ann")]), { [ID("ann")]: { s: "offline", at: 0 } }, "nobody here: offline");
  await hub.set(ID("ann"), "sess1", "online");
  assert.equal((await hub.statuses([ID("ann")]))[ID("ann")].s, "online");
  assert.deepEqual(heard.at(-1), { id: ID("ann"), s: "online", at: clock }, "a change is published");
  await hub.set(ID("ann"), "sess1", "playing", { publish: false });
  assert.equal(heard.length, 1, "a heartbeat tells nobody");

  // a second connection (another phone with the same save) takes over; the
  // first one leaving does not make Ann offline
  await hub.set(ID("ann"), "sess2", "online");
  await hub.clear(ID("ann"), "sess1");
  assert.equal((await hub.statuses([ID("ann")]))[ID("ann")].s, "online", "the newer connection wins");
  await hub.clear(ID("ann"), "sess2");
  assert.equal((await hub.statuses([ID("ann")]))[ID("ann")].s, "offline");
  assert.equal(heard.at(-1).s, "offline");

  // an entry nobody re-confirms (a crashed process) expires
  await hub.set(ID("bob"), "s", "online");
  clock += STALE_MS + 1;
  assert.equal((await hub.statuses([ID("bob")]))[ID("bob")].s, "offline", "stale reads as offline");

  const evs: any[] = [];
  presence.subscribe(eventTopic(ID("cat")), (m: any) => evs.push(m));
  hub.changed([ID("cat"), ID("cat")], ID("dan"));
  assert.deepEqual(evs, [{ by: ID("dan") }], "one event per player");

  // Social tells who a change touched
  const told: any[] = [];
  const social = new Social(new MemoryStore());
  social.notify = (ids, by) => told.push([ids, by]);
  const c = await social.hello(ID("cat"), SECRET("cat"));
  await social.hello(ID("dan"), SECRET("dan"));
  await social.request(ID("dan"), SECRET("dan"), c.code);
  assert.deepEqual(told.at(-1), [[ID("dan"), ID("cat")], ID("dan")]);
  await social.respond(ID("cat"), SECRET("cat"), ID("dan"), true);
  assert.deepEqual(told.at(-1), [[ID("cat"), ID("dan")], ID("cat")]);
  assert.deepEqual(await social.friendIds(ID("cat")), [ID("dan")]);
  social.notify = () => { throw new Error("boom"); };
  assert.equal((await social.remove(ID("cat"), SECRET("cat"), ID("dan"))).outcome, "removed", "a failing notify never fails a call");
  console.log("presence: logic ok");
}

/* ── the live room, when a server is given ──────────────────────────── */
const server = process.env.SERVER;
if (server) {
  const { Client } = await import("@colyseus/sdk");
  const tag = Math.random().toString(36).slice(2, 8);
  const ann = ID(`a${tag}`), bob = ID(`b${tag}`);
  const post = async (path: string, body: unknown) =>
    (await fetch(`${server}/social/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
  const a0 = await post("hello", { id: ann, secret: SECRET("a"), profile: { name: "Ann" } });
  await post("hello", { id: bob, secret: SECRET("b"), profile: { name: "Bob" } });
  await post("request", { id: bob, secret: SECRET("b"), code: a0.code });
  await post("respond", { id: ann, secret: SECRET("a"), from: bob, accept: true });

  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /* leave() is not awaited, as the app does not: behind Render's proxy the
   * close reply never reaches the client, so its promise never settles —
   * the server sees the leave at once all the same. */
  const leave = (r: any) => { r.leave().catch(() => {}); };
  /** Waits for `ok()` (a remote server is a few hundred ms away), up to 8 s. */
  const until = async (ok: () => boolean, what: string) => {
    for (const end = Date.now() + 8000; !ok();) {
      if (Date.now() > end) assert.fail(`timed out: ${what}`);
      await wait(50);
    }
  };
  /* A refused join rejects with 4002 straight from the server; behind a proxy
   * (Render) the code can arrive as 1006 and the SDK keeps retrying, so the
   * join never settles. Either way it must never come back joined. */
  const refused = (p: Promise<any>) => Promise.race([
    p.then((r) => { r.leave?.(); return false; }, () => true), wait(10_000).then(() => true)]);
  assert.ok(await refused(new Client(server).joinOrCreate("fc_social", { id: ann, secret: SECRET("wrong"), proto: SOCIAL_PROTO })), "a wrong secret is refused");
  assert.ok(await refused(new Client(server).joinOrCreate("fc_social", { id: ann, secret: SECRET("a"), proto: 999 })), "another protocol is refused");

  async function open(id: string, secret: string) {
    const got: Record<string, any[]> = { state: [], presence: [], st: [], changed: [], invite: [], invite_reply: [], challenge_push_reply: [], hb: [] };
    const room = await new Client(server!).joinOrCreate("fc_social", { id, secret, proto: SOCIAL_PROTO, profile: { name: id.slice(0, 4) } });
    for (const k of Object.keys(got)) room.onMessage(k, (m: any) => got[k].push(m));
    await until(() => got.presence.length > 0, "the first statuses");
    return { room, got };
  }


  const A = await open(ann, SECRET("a"));
  assert.equal(A.got.state[0]?.friends?.[0]?.id, bob, "the friends state on join");
  await until(() => A.got.hb.length > 0, "the first heartbeat, on join");
  assert.equal(A.got.presence.at(-1)?.[bob]?.s, "offline", "Bob is not here yet");

  const B = await open(bob, SECRET("b"));
  assert.equal(B.got.presence.at(-1)?.[ann]?.s, "online", "Bob sees Ann online");
  await until(() => A.got.st.at(-1)?.s === "online", "Ann hears Bob come online");

  B.room.send("status", "playing");
  await until(() => A.got.st.at(-1)?.s === "playing", "and go into a battle");

  // a challenge, and its answer
  A.room.send("invite", { to: ID(`z${tag}`), code: "123456" });          // not a friend
  A.room.send("invite", { to: bob, code: "12ab56" });                   // not a room code
  A.room.send("invite", { to: bob, code: "123456", prize: { currency: "coins", amount: 500 }, extra: "x" });
  await until(() => B.got.invite.length >= 1, "Bob is challenged");
  await wait(500);
  assert.equal(B.got.invite.length, 1, "only the good one arrives");
  assert.deepEqual(B.got.invite[0], { from: ann, name: ann.slice(0, 4), avatar: 1, level: 1, code: "123456", prize: { currency: "coins", amount: 500 } });
  B.room.send("invite_reply", { to: ann, code: "123456", answer: "nonsense" });
  B.room.send("invite_reply", { to: ann, code: "123456", answer: "declined" });
  await until(() => A.got.invite_reply.length >= 1, "Ann hears the answer");
  assert.deepEqual(A.got.invite_reply, [{ from: bob, code: "123456", answer: "declined" }]);
  // a burst of challenges is cut off
  for (let i = 0; i < 12; i++) A.room.send("invite", { to: bob, code: "654321" });
  await wait(1500);
  assert.equal(B.got.invite.length, 1 + 4, "the rest of the burst (5), the first one spent");

  // a request made over HTTP reaches the other's open app
  const cat = ID(`c${tag}`);
  await post("hello", { id: cat, secret: SECRET("c"), profile: { name: "Cat" } });
  await post("request", { id: cat, secret: SECRET("c"), code: a0.code });
  await until(() => A.got.changed.length === 1, "Ann is told to refresh");
  await until(() => A.got.state.at(-1)?.incoming?.some((c: any) => c.id === cat), "and is sent the new lists, no fetch needed");

  // removing a friend stops the updates
  await post("remove", { id: ann, secret: SECRET("a"), other: bob });
  await until(() => B.got.changed.length === 1, "Bob is told too");
  await until(() => B.got.state.at(-1)?.friends?.every((c: any) => c.id !== ann), "Bob's pushed list no longer has Ann");
  await wait(1500);   // Ann's room re-reads her list
  const before = A.got.st.length;
  B.room.send("status", "online");
  await wait(1500);
  assert.equal(A.got.st.length, before, "no longer Ann's friend: no status");

  await post("respond", { id: ann, secret: SECRET("a"), from: cat, accept: true });
  await until(() => A.got.presence.at(-1)?.[cat] != null, "Ann now follows Cat");
  await wait(INVITE_GAP_MS + 200);   // the burst above spent Ann's challenges
  A.room.send("invite", { to: cat, code: "111111" });
  await until(() => A.got.invite_reply.length === 2, "the server answers for an offline friend");
  assert.deepEqual(A.got.invite_reply[1], { from: cat, code: "111111", answer: "offline" });
  // a challenge to an offline friend as a push: Cat's phone never registered
  await wait(INVITE_GAP_MS + 200);
  A.room.send("challenge_push", { to: ID(`z${tag}`) });                 // not a friend: nothing
  A.room.send("challenge_push", { to: cat });
  await until(() => A.got.challenge_push_reply.length === 1, "the push challenge is answered");
  assert.deepEqual(A.got.challenge_push_reply[0], { to: cat, result: "not_sent" });
  leave(B.room);
  const C = await open(cat, SECRET("c"));
  assert.equal(C.got.presence.at(-1)?.[ann]?.s, "online");
  // Cat is in the game now: the app challenges with a room instead
  await wait(INVITE_GAP_MS + 200);
  A.room.send("challenge_push", { to: cat });
  await until(() => A.got.challenge_push_reply.length === 2, "online, said so");
  assert.deepEqual(A.got.challenge_push_reply[1], { to: cat, result: "online" });
  leave(A.room);
  await until(() => C.got.st.at(-1)?.s === "offline", "Ann closing the app reads offline");
  leave(C.room);
  console.log(`presence: live room ok against ${server}`);
}
process.exit(0);
