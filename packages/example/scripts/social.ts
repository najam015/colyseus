/**
 * Fort Conquerors' friends (src/social), without a server or a database:
 *   npm run test:social
 * Then, against a running server (`npm start`), the HTTP routes and CORS:
 *   SERVER=http://localhost:2567 npm run test:social
 */
import assert from "node:assert/strict";
import { Social, SocialError, MAX_FRIENDS, MAX_OUTBOX, normalizeCode, CODE_LENGTH, CODE_ALPHABET } from "../src/social/Social.ts";
import { MemoryStore } from "../src/social/SocialStore.ts";
import { makeLimiter } from "../src/social/routes.ts";

const ID = (n: string) => `player_${n}`.padEnd(20, "x");
const SECRET = (n: string) => `secret_${n}`.padEnd(32, "s");
const store = new MemoryStore();
let clock = 1_000;
const social = new Social(store, () => clock++);

const ann = ID("ann"), bob = ID("bob"), cat = ID("cat");
const a = await social.hello(ann, SECRET("ann"), { name: "Ann", avatar: 4, level: 12, stage: 30 });
const b = await social.hello(bob, SECRET("bob"), { name: "Bob\u0007", avatar: 2, level: 3, stage: 5 });
await social.hello(cat, SECRET("cat"), { name: "Cat" });

// codes
assert.equal(a.code.length, CODE_LENGTH);
assert.ok([...a.code].every((ch) => CODE_ALPHABET.includes(ch)), "code from the unambiguous alphabet");
assert.notEqual(a.code, b.code);
assert.equal((await social.hello(ann, SECRET("ann"))).code, a.code, "a code is kept");
assert.equal(normalizeCode(" ab-cd 12 "), "ABCD12");

// the secret is the identity
await assert.rejects(social.hello(ann, SECRET("eve")), (e: any) => e instanceof SocialError && e.status === 403);
await assert.rejects(social.hello("short", SECRET("x")), (e: any) => e.reason === "bad_id");
await assert.rejects(social.hello("a/b/../../codes".padEnd(20, "x"), SECRET("x")), (e: any) => e.reason === "bad_id", "no path tricks in an id");

// requests
let r = await social.request(ann, SECRET("ann"), "nope1234");
assert.equal(r.outcome, "not_found");
assert.equal((await social.request(ann, SECRET("ann"), undefined)).outcome, "not_found", "no code: nobody (was a 500)");
assert.equal((await social.request(ann, SECRET("ann"), "")).outcome, "not_found");
assert.equal((await social.request(ann, SECRET("ann"), a.code)).outcome, "self");
r = await social.request(ann, SECRET("ann"), b.code.toLowerCase());
assert.equal(r.outcome, "sent", "lower case is fine");
assert.deepEqual(r.outgoing.map((c) => c.id), [bob]);
assert.equal((await social.request(ann, SECRET("ann"), b.code)).outcome, "already_sent");
let bs = await social.hello(bob, SECRET("bob"));
assert.deepEqual(bs.incoming.map((c) => [c.id, c.name, c.level]), [[ann, "Ann", 12]], "Bob sees Ann's card");
assert.ok(!("secretHash" in bs.incoming[0]), "a card never carries the secret");
assert.equal(bs.incoming[0].name, "Ann");
assert.equal((await social.hello(bob, SECRET("bob"))).friends.length, 0);

// accept
bs = await social.respond(bob, SECRET("bob"), ann, true);
assert.equal(bs.outcome, "accepted");
assert.deepEqual(bs.friends.map((c) => c.id), [ann]);
assert.equal(bs.incoming.length, 0);
let as = await social.hello(ann, SECRET("ann"));
assert.deepEqual(as.friends.map((c) => [c.id, c.name]), [[bob, "Bob"]], "both sides, name cleaned of control chars");
assert.equal(as.outgoing.length, 0);
assert.equal((await social.request(ann, SECRET("ann"), b.code)).outcome, "already_friends");

// asking someone who already asked you = accepting
await social.request(cat, SECRET("cat"), a.code);
as = await social.request(ann, SECRET("ann"), (await social.hello(cat, SECRET("cat"))).code);
assert.equal(as.outcome, "accepted");
assert.deepEqual(as.friends.map((c) => c.id).sort(), [bob, cat].sort());

// decline, and remove (both directions + takes back a request)
const dan = ID("dan");
const ds = await social.hello(dan, SECRET("dan"), { name: "Dan" });
await social.request(dan, SECRET("dan"), a.code);
as = await social.respond(ann, SECRET("ann"), dan, false);
assert.equal(as.outcome, "declined");
assert.equal(as.incoming.length, 0);
assert.equal((await social.hello(dan, SECRET("dan"))).outgoing.length, 0, "declined leaves the sender's outbox too");
assert.equal((await social.respond(ann, SECRET("ann"), dan, true)).outcome, "not_found");
await social.request(dan, SECRET("dan"), a.code);
assert.equal((await social.remove(dan, SECRET("dan"), ann)).outgoing.length, 0, "remove takes back a request");
assert.equal((await social.hello(ann, SECRET("ann"))).incoming.length, 0);
as = await social.remove(ann, SECRET("ann"), bob);
assert.deepEqual(as.friends.map((c) => c.id), [cat]);
assert.equal((await social.hello(bob, SECRET("bob"))).friends.length, 0, "removed on both sides");
void ds;

// caps
const spam = ID("spam");
await social.hello(spam, SECRET("spam"));
for (let i = 0; i < MAX_OUTBOX; i++) {
  const t = await social.hello(ID(`t${i}`), SECRET(`t${i}`));
  assert.equal((await social.request(spam, SECRET("spam"), t.code)).outcome, "sent");
}
assert.equal((await social.request(spam, SECRET("spam"), a.code)).outcome, "too_many_sent");

// limiter
let t = 0;
const lim = makeLimiter(2, 1000, () => t);
assert.deepEqual([lim("k"), lim("k"), lim("k")], [true, true, false]);
t = 1001;
assert.equal(lim("k"), true, "the window slides");

// by id (the game's arena "Add Friend"): an unknown id, a bad one, a real one
const dee2 = "dee".padEnd(20, "0"), eli = "eli".padEnd(20, "0");
await social.hello(dee2, SECRET("dee"), { name: "Dee" });
assert.equal((await social.request(dee2, SECRET("dee"), null, "nobody".padEnd(20, "0"))).outcome, "not_found");
await assert.rejects(social.request(dee2, SECRET("dee"), null, "../x"), (e: any) => e.reason === "bad_to");
assert.equal((await social.request(dee2, SECRET("dee"), null, dee2)).outcome, "self");
await social.hello(eli, SECRET("eli"), { name: "Eli" });
assert.equal((await social.request(dee2, SECRET("dee"), null, eli)).outcome, "sent");
assert.equal((await social.request(eli, SECRET("eli"), null, dee2)).outcome, "accepted", "asking back accepts");

// at most MAX_FRIENDS (100) friends: a request or an accept past it is refused
{
  assert.equal(MAX_FRIENDS, 100);
  const hub = ID("hub"), hubCode = (await social.hello(hub, SECRET("hub"), { name: "Hub" })).code;
  for (let i = 0; i < MAX_FRIENDS; i++) {
    const f = ID(`f${i}`);
    await social.hello(f, SECRET(`f${i}`));
    assert.equal((await social.request(f, SECRET(`f${i}`), hubCode)).outcome, "sent");
    assert.equal((await social.respond(hub, SECRET("hub"), f, true)).outcome, "accepted");
  }
  const extra = ID("extra"), x = await social.hello(extra, SECRET("extra"));
  assert.equal((await social.request(extra, SECRET("extra"), hubCode)).outcome, "their_list_full");
  assert.equal((await social.request(hub, SECRET("hub"), x.code)).outcome, "my_list_full");
  assert.equal((await social.hello(hub, SECRET("hub"))).friends.length, MAX_FRIENDS);
}

console.log("social: logic ok");

// HTTP, when a server is given
const server = process.env.SERVER;
if (server) {
  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${server}/social/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, cors: res.headers.get("access-control-allow-origin"), json: await res.json() };
  };
  const pre = await fetch(`${server}/social/hello`, { method: "OPTIONS" });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), "*");
  const tag = Math.random().toString(36).slice(2, 8);
  const x = await post("hello", { id: ID(`x${tag}`), secret: SECRET("x"), profile: { name: "X" } });
  const y = await post("hello", { id: ID(`y${tag}`), secret: SECRET("y"), profile: { name: "Y" } });
  assert.equal(x.status, 200); assert.equal(x.cors, "*");
  const s = await post("request", { id: ID(`x${tag}`), secret: SECRET("x"), code: y.json.code });
  assert.equal(s.json.outcome, "sent");
  const acc = await post("respond", { id: ID(`y${tag}`), secret: SECRET("y"), from: ID(`x${tag}`), accept: true });
  assert.equal(acc.json.friends[0].name, "X");
  const bad = await post("hello", { id: ID(`x${tag}`), secret: SECRET("wrong") });
  assert.equal(bad.status, 403); assert.equal(bad.json.error, "wrong_secret");
  console.log(`social: http ok against ${server}`);
}
