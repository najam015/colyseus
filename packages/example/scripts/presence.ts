/**
 * Fort Conquerors' friends presence (src/social/SocialRoom.ts):
 *   npm run test:presence                                  the status logic
 *   SERVER=http://localhost:2567 npm run test:presence     + the live room
 */
import assert from "node:assert/strict";
import { LocalPresence } from "@colyseus/core";
import { PresenceHub, STALE_MS, statusTopic, eventTopic, SOCIAL_PROTO } from "../src/social/SocialRoom.ts";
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
  async function open(id: string, secret: string) {
    const got: Record<string, any[]> = { state: [], presence: [], st: [], changed: [] };
    const room = await new Client(server!).joinOrCreate("fc_social", { id, secret, proto: SOCIAL_PROTO, profile: { name: id.slice(0, 4) } });
    for (const k of Object.keys(got)) room.onMessage(k, (m: any) => got[k].push(m));
    await wait(300);
    return { room, got };
  }

  await assert.rejects(new Client(server).joinOrCreate("fc_social", { id: ann, secret: SECRET("wrong"), proto: SOCIAL_PROTO }), "a wrong secret is refused");
  await assert.rejects(new Client(server).joinOrCreate("fc_social", { id: ann, secret: SECRET("a"), proto: 999 }), "another protocol is refused");

  const A = await open(ann, SECRET("a"));
  assert.equal(A.got.state[0]?.friends?.[0]?.id, bob, "the friends state on join");
  assert.equal(A.got.presence.at(-1)?.[bob]?.s, "offline", "Bob is not here yet");

  const B = await open(bob, SECRET("b"));
  await wait(300);
  assert.equal(B.got.presence.at(-1)?.[ann]?.s, "online", "Bob sees Ann online");
  assert.equal(A.got.st.at(-1)?.s, "online", "Ann hears Bob come online");

  B.room.send("status", "playing");
  await wait(300);
  assert.equal(A.got.st.at(-1)?.s, "playing", "and go into a battle");

  // a request made over HTTP reaches the other's open app
  const cat = ID(`c${tag}`);
  await post("hello", { id: cat, secret: SECRET("c"), profile: { name: "Cat" } });
  await post("request", { id: cat, secret: SECRET("c"), code: a0.code });
  await wait(300);
  assert.equal(A.got.changed.length, 1, "Ann is told to refresh");

  // removing a friend stops the updates
  await post("remove", { id: ann, secret: SECRET("a"), other: bob });
  await wait(300);
  assert.equal(B.got.changed.length, 1, "Bob is told too");
  const before = A.got.st.length;
  B.room.send("status", "online");
  await wait(300);
  assert.equal(A.got.st.length, before, "no longer Ann's friend: no status");

  await post("respond", { id: ann, secret: SECRET("a"), from: cat, accept: true });
  await B.room.leave();
  const C = await open(cat, SECRET("c"));
  await wait(200);
  assert.equal(C.got.presence.at(-1)?.[ann]?.s, "online");
  await A.room.leave();
  await wait(300);
  assert.equal(C.got.st.at(-1)?.s, "offline", "Ann closing the app reads offline");
  await C.room.leave();
  console.log(`presence: live room ok against ${server}`);
}
process.exit(0);
