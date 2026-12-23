/**
 * Fort Conquerors' accounts (src/account), without a server, Firebase or
 * Google/Apple: tokens are signed here with a test key the verifier is
 * given as the providers' keys.
 *   npm run test:account
 */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { TokenVerifier } from "../src/account/verify.ts";
import { Accounts, AccountError, ownerOf } from "../src/account/Account.ts";
import { Backup, MemoryBackupDb } from "../src/backup/Backup.ts";
import { tokenCipher } from "../src/account/apple.ts";
import { Social } from "../src/social/Social.ts";
import { MemoryStore } from "../src/social/SocialStore.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
let clock = 1_800_000_000_000;
const token = (claims: Record<string, unknown>, { kid = "k1", key = privateKey } = {}) => {
  const head = b64({ alg: "RS256", kid, typ: "JWT" });
  const body = b64({ iat: Math.floor(clock / 1000), exp: Math.floor(clock / 1000) + 3600, ...claims });
  const sig = sign("RSA-SHA256", Buffer.from(`${head}.${body}`), key).toString("base64url");
  return `${head}.${body}.${sig}`;
};
const GOOGLE = { iss: "https://accounts.google.com", aud: "web-client.apps.googleusercontent.com" };
const APPLE = { iss: "https://appleid.apple.com", aud: "com.rexogame.fortconquerors" };
let keyFetches = 0;
const verifier = new TokenVerifier({
  googleClientIds: [GOOGLE.aud], appleAudiences: [APPLE.aud], now: () => clock,
  fetchJson: async () => { keyFetches++; return { keys: [jwk] }; },
});
const rejects = async (p: Promise<unknown>, reason: string) =>
  assert.rejects(p, (e: any) => e?.reason === reason, reason);

// ── the token checks ────────────────────────────────────────────────────
const ok = await verifier.verify("google", token({ ...GOOGLE, sub: "111", email: "a@b.c", email_verified: true, name: "Ann" }));
assert.deepEqual(ok, { provider: "google", sub: "111", email: "a@b.c", name: "Ann" });
await rejects(verifier.verify("google", token({ ...GOOGLE, aud: "someone-else", sub: "1" })), "bad_audience");
await rejects(verifier.verify("google", token({ ...GOOGLE, iss: "https://evil", sub: "1" })), "bad_issuer");
await rejects(verifier.verify("google", token({ ...GOOGLE, sub: "1", exp: Math.floor(clock / 1000) - 3600 })), "expired");
await rejects(verifier.verify("google", token({ ...GOOGLE, sub: "1", email_verified: false, email: "x@y.z" })), "email_not_verified");
const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
await rejects(verifier.verify("google", token({ ...GOOGLE, sub: "1" }, { key: other })), "bad_signature");
await rejects(verifier.verify("google", "not.a.jwt"), "bad_token");
await rejects(verifier.verify("google", token({ ...GOOGLE, sub: "1" }, { kid: "nope" })), "unknown_key");
// Apple: the nonce is sha256 of what the app sends us
const raw = "raw-nonce-123", hashed = createHash("sha256").update(raw).digest("hex");
assert.equal((await verifier.verify("apple", token({ ...APPLE, sub: "000.abc.def", nonce: hashed }), { rawNonce: raw })).sub, "000.abc.def");
await rejects(verifier.verify("apple", token({ ...APPLE, sub: "000.abc", nonce: hashed }), { rawNonce: "other" }), "bad_nonce");
await rejects(verifier.verify("apple", token({ ...APPLE, sub: "000.abc", nonce: hashed })), "bad_nonce");
await rejects(new TokenVerifier({}).verify("google", "x.y.z"), "unavailable");
assert.ok(keyFetches <= 3, "keys are cached");

// ── accounts ────────────────────────────────────────────────────────────
const db = new MemoryBackupDb();
const backup = new Backup(db, () => clock);
const accounts = new Accounts({ db, verifier, backup, now: () => clock });
assert.deepEqual(accounts.providers(), ["google", "apple"]);
const gToken = (sub: string, extra = {}) => token({ ...GOOGLE, sub, email: `${sub}@gmail.com`, email_verified: true, name: "Ann", ...extra });

const first = await accounts.signIn({ provider: "google", idToken: gToken("g-1"), platform: "android" });
assert.equal(first.isNew, true);
assert.match(first.session, /^s1\.[A-Za-z0-9_-]{43}$/);
assert.equal(first.account.email, "g-1@gmail.com");
const accId = first.account.id;
assert.equal(db.data.accounts[accId].owner, ownerOf(accId));
assert.ok(!JSON.stringify(db.data).includes(first.session), "only the session's hash is stored");

// signing in again (another phone): the same account, another session
const second = await accounts.signIn({ provider: "google", idToken: gToken("g-1"), platform: "android" });
assert.equal(second.isNew, false);
assert.equal(second.account.id, accId);
assert.notEqual(second.session, first.session);

// a session never expires: years later it still resolves (asked for)
clock += 5 * 365 * 86_400_000;
assert.equal(await accounts.owner(first.session), ownerOf(accId));
accounts.cache.clear();
assert.equal(await accounts.owner(first.session), ownerOf(accId), "from the database too, not only the cache");
assert.equal((await accounts.me(first.session)).account.id, accId);
await assert.rejects(accounts.owner("s1.forged-session-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), (e: any) => e instanceof AccountError && e.status === 401);
await assert.rejects(accounts.owner(undefined), (e: any) => e.reason === "signed_out");

// the backup under the account
backup.save(await accounts.owner(first.session), { "profiles/p1": { summary: { stage: 7 }, save: "{\"stage\":7}" } });
await backup.flush({ all: true });
assert.equal(db.data.pgPlayers[ownerOf(accId)].profiles.p1.summary.stage, 7);

// choosing: the account's game is set aside when the phone's is kept
await accounts.choose(first.session, "phone", null);
const snaps = Object.values<any>(db.data.accountSnapshots[accId]);
assert.equal(snaps.length, 1);
assert.equal(snaps[0].game.profiles.p1.summary.stage, 7);
await accounts.choose(first.session, "account", { device: { summary: {}, save: "{}" }, "profiles/p1": { summary: { stage: 2 }, save: "{}" } });
{
  // stored in the backup's shape (Firebase takes no "/" in a key)
  const kept = Object.values<any>(db.data.accountSnapshots[accId]).find((x) => x.keep === "account");
  assert.equal(kept.game.profiles.p1.summary.stage, 2);
  assert.ok(kept.game.device);
}
await assert.rejects(accounts.choose(first.session, "account", { "../x": {} }), (e: any) => e.reason === "bad_path");
await assert.rejects(accounts.choose(first.session, "maybe", null), (e: any) => e.reason === "bad_choice");
clock += 31 * 86_400_000;
await accounts.choose(first.session, "phone", null);
assert.equal(Object.keys(db.data.accountSnapshots[accId]).length, 1, "set-aside games go after 30 days");

// signing out ends only that phone's session
await accounts.signOut(second.session);
await assert.rejects(accounts.owner(second.session), (e: any) => e.reason === "signed_out");
assert.equal(await accounts.owner(first.session), ownerOf(accId), "the other phone stays signed in");
assert.deepEqual(await accounts.signOut(second.session), { ok: true }, "signing out twice is fine");

// Apple: the name arrives only the first time and is kept
const a1 = await accounts.signIn({ provider: "apple", idToken: token({ ...APPLE, sub: "001.x.y", nonce: hashed, email: "r@privaterelay.appleid.com" }), nonce: raw, name: "Bo", platform: "ios" });
const a2 = await accounts.signIn({ provider: "apple", idToken: token({ ...APPLE, sub: "001.x.y", nonce: hashed }), nonce: raw, platform: "ios" });
assert.equal(a2.account.id, a1.account.id, "Apple ids with dots index fine");
assert.equal(a2.account.name, "Bo");
assert.equal(a2.account.email, "r@privaterelay.appleid.com");
await assert.rejects(accounts.signIn({ provider: "apple", idToken: token({ ...APPLE, sub: "z", nonce: hashed }), nonce: "wrong" }), (e: any) => e.status === 401);

// deleting: everything of the account goes, every session ends
backup.save(await accounts.owner(first.session), { device: { summary: {}, save: "{}" } });
await accounts.remove(first.session);
assert.equal(db.data.accounts[accId], undefined);
assert.equal(db.data.pgPlayers[ownerOf(accId)], undefined);
assert.equal(db.data.accountSnapshots?.[accId], undefined);
await backup.flush({ all: true });
assert.equal(db.data.pgPlayers[ownerOf(accId)], undefined, "a waiting backup does not bring it back");
await assert.rejects(accounts.owner(first.session), (e: any) => e.reason === "signed_out");
accounts.cache.clear();
await assert.rejects(accounts.owner(first.session), (e: any) => e.reason === "signed_out");
const again = await accounts.signIn({ provider: "google", idToken: gToken("g-1"), platform: "android" });
assert.equal(again.isNew, true, "signing in after deleting starts a new account");

// moved, not copied: the old Play Games record goes once its game is in the account
{
  const rel = await accounts.signIn({ provider: "google", idToken: gToken("g-release"), platform: "android" });
  const owner = await accounts.owner(rel.session);
  const rec = (lineage: string | null, stage: number, pg: string | null = null) => ({
    device: { summary: {}, save: JSON.stringify({ lineage, playGamesId: pg }) },
    "profiles/p1": { summary: { stage, highestStage: stage, battlesWon: stage }, save: "{}" },
  });
  // the same game, further on in the account: moved (the copy still only waiting here)
  backup.save("pgOld1", rec("L1", 5));
  await backup.flush({ all: true });
  backup.save(owner, rec("L1", 7));
  assert.deepEqual(await accounts.release(rel.session, "pgOld1"), { ok: true, removed: true });
  assert.equal(db.data.pgPlayers.pgOld1, undefined, "the old record is gone");
  assert.equal(JSON.parse(db.data.pgPlayers[owner].device.save).lineage, "L1", "the account's copy was written with it");
  assert.equal(db.data.pgPlayers[owner].profiles.p1.summary.stage, 7);
  await backup.flush({ all: true });
  assert.equal(db.data.pgPlayers.pgOld1, undefined, "nothing waiting brings it back");
  // already gone: nothing to do
  assert.deepEqual(await accounts.release(rel.session, "pgOld1"), { ok: true, removed: false });
  // another game: kept
  backup.save("pgOther", rec("L2", 3));
  await backup.flush({ all: true });
  await rejects(accounts.release(rel.session, "pgOther"), "not_same_game");
  assert.ok(db.data.pgPlayers.pgOther);
  // the same game but further on under Play Games: kept
  backup.save("pgAhead", rec("L1", 30));
  await backup.flush({ all: true });
  await rejects(accounts.release(rel.session, "pgAhead"), "account_behind");
  assert.ok(db.data.pgPlayers.pgAhead);
  // a record from before lineage: moved only when the account's copy names that id
  backup.save("pgNoLine", rec(null, 4));
  await backup.flush({ all: true });
  await rejects(accounts.release(rel.session, "pgNoLine"), "not_same_game");
  backup.save(owner, rec("L1", 7, "pgNoLine"));
  assert.deepEqual(await accounts.release(rel.session, "pgNoLine"), { ok: true, removed: true });
  // never an account's own copy, never a bad id, never without a session
  await rejects(accounts.release(rel.session, owner), "bad_player");
  await rejects(accounts.release(rel.session, "x"), "bad_player");
  await rejects(accounts.release("s1.nope", "pgOther"), "signed_out");
}

// the refresh-token cipher
const cipher = tokenCipher("ab".repeat(32))!;
assert.equal(cipher.open(cipher.seal("apple-refresh")), "apple-refresh");
assert.equal(tokenCipher("short"), null);

// ── a deleted account takes its friends identities with it ─────────────
{
  const sdb = new MemoryBackupDb();
  const sb = new Backup(sdb, () => clock);
  const acc2 = new Accounts({ db: sdb, verifier, backup: sb, now: () => clock });
  const store = new MemoryStore();
  const social = new Social(store, () => clock);
  const told: string[][] = [];
  social.notify = (ids) => { told.push(ids); };
  acc2.social = social;
  // as Firebase: one update may not hold a path and a path inside it
  const plainUpdate = store.update.bind(store);
  store.update = async (patch) => {
    const paths = Object.keys(patch);
    for (const p of paths) assert.ok(!paths.some((q) => q !== p && p.startsWith(`${q}/`)), `overlapping paths in one update: ${p}`);
    return plainUpdate(patch);
  };
  const id = (c: string) => c.repeat(20), secret = (c: string) => c.repeat(32);
  const [A, B, C, D, E, F] = ["a", "b", "c", "d", "e", "f"];
  for (const p of [A, B, C, D, E, F]) await social.hello(id(p), secret(p), { name: p });
  const codeOf = async (p: string) => (await store.player(id(p)))!.code;
  // A (in the account's backup) is friends with B and with E; A asked C; D asked A
  await social.request(id(A), secret(A), null, id(B)); await social.respond(id(B), secret(B), id(A), true);
  await social.request(id(A), secret(A), null, id(E)); await social.respond(id(E), secret(E), id(A), true);
  await social.request(id(A), secret(A), null, id(C));
  await social.request(id(D), secret(D), null, id(A));
  const aCode = await codeOf(A);
  const s1 = await acc2.signIn({ provider: "google", idToken: gToken("g-friends"), platform: "android" });
  await sb.commit(await acc2.owner(s1.session), { "profiles/p1": { summary: { stage: 3 }, save: JSON.stringify({ stage: 3, social: { id: id(A), secret: secret(A) } }) } });
  told.length = 0;
  // E: made on the phone since the last upload (sent with its secret); F: someone else's, wrong secret
  await acc2.remove(s1.session, [{ id: id(E), secret: secret(E) }, { id: id(F), secret: secret(A) }]);
  assert.equal(await store.player(id(A)), null, "the backup's identity is gone");
  assert.equal(await store.codeOwner(aCode), null, "and its friend code");
  assert.equal(await store.player(id(E)), null, "the phone's own identity is gone");
  assert.ok(await store.player(id(F)), "an identity with the wrong secret is left alone");
  assert.deepEqual(await store.map(`friends/${id(B)}`), {}, "gone from a friend's list");
  assert.deepEqual(await store.map(`inbox/${id(C)}`), {}, "its request to C is gone");
  assert.deepEqual(await store.map(`outbox/${id(D)}`), {}, "D's request to it is gone");
  assert.ok(told.some((ids) => ids.includes(id(B))), "B's open list is told");
  assert.equal((await social.hello(id(B), secret(B))).friends.length, 0);
  assert.equal(await sdb.get("accounts/" + Object.keys((await sdb.get("accounts")) ?? {})[0]), null, "the account is gone");
  assert.equal(await social.forget([id(A)]), 0, "idempotent");

  // friends cannot be removed (store down): the account is kept, to try again
  const s2 = await acc2.signIn({ provider: "google", idToken: gToken("g-friends-2"), platform: "android" });
  const realUpdate = store.update.bind(store);
  store.update = async () => { throw new Error("store down"); };
  await rejects(acc2.remove(s2.session, [{ id: id(B), secret: secret(B) }]), "unavailable");
  store.update = realUpdate;
  assert.ok((await acc2.me(s2.session)).account, "still there");
  assert.ok(await store.player(id(B)), "and nothing removed");
}

console.log("account: all checks passed");

// ── over HTTP, against a running server ────────────────────────────────
const SERVER = process.env.SERVER;
if (SERVER) {
  const post = (path: string, body: unknown) => fetch(`${SERVER}${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const providers = await (await post("/account/providers", {})).json();
  assert.ok(Array.isArray(providers.providers));
  assert.equal((await post("/account/me", { session: "nope" })).status, 401);
  assert.equal((await post("/backup/load", { session: "nope" })).status, 401);
  assert.equal((await post("/backup/load", { player: "a_someaccount" })).status, 403, "an account's copy is not reachable by id");
  console.log("account over HTTP: all checks passed");
}
