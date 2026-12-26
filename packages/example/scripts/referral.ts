/**
 * Fort Conquerors' invite and earn (src/referral), without a server,
 * Firebase or Google: accounts are signed in with tokens signed here.
 *   npm run test:referral
 */
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { TokenVerifier } from "../src/account/verify.ts";
import { Accounts, ownerOf } from "../src/account/Account.ts";
import { Backup, MemoryBackupDb } from "../src/backup/Backup.ts";
import { Referrals, REFERRAL_REWARD, CLAIM_WINDOW_MS, MONTHLY_CAP, monthKey } from "../src/referral/Referral.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
let clock = 1_800_000_000_000;
const GOOGLE = { iss: "https://accounts.google.com", aud: "web-client.apps.googleusercontent.com" };
const token = (sub: string) => {
  const head = b64({ alg: "RS256", kid: "k1", typ: "JWT" });
  const body = b64({ ...GOOGLE, sub, email: `${sub}@gmail.com`, email_verified: true, iat: Math.floor(clock / 1000), exp: Math.floor(clock / 1000) + 3600 });
  return `${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), privateKey).toString("base64url")}`;
};
const verifier = new TokenVerifier({ googleClientIds: [GOOGLE.aud], now: () => clock, fetchJson: async () => ({ keys: [jwk] }) });
const db = new MemoryBackupDb();
const backup = new Backup(db, () => clock);
const accounts = new Accounts({ db, verifier, backup, now: () => clock });
const referrals = new Referrals({ db, accounts, backup, now: () => clock });
const signIn = async (sub: string) => (await accounts.signIn({ provider: "google", idToken: token(sub), platform: "android" })).session;
/** The account's game at `stage` (highest), with a lineage. */
const playTo = async (session: string, stage: number, lineage = `line-${session.slice(-6)}`) => {
  backup.save(await accounts.owner(session), {
    device: { summary: {}, save: JSON.stringify({ lineage }) },
    "profiles/p1": { summary: { stage, highestStage: stage }, save: "{}" },
  });
};
const accOf = async (s: string) => (await accounts.resolve(s)).accId;

// the inviter: a code, made once and kept
const ann = await signIn("ann");
const me = await referrals.me(ann);
assert.match(me.code, /^[23456789A-HJKMNP-Z]{8}$/);
assert.equal((await referrals.me(ann)).code, me.code, "the same code every time");
assert.equal(me.joined, 0);
assert.equal(me.reward, REFERRAL_REWARD);
await assert.rejects(referrals.me("s1.nope"), (e: any) => e.reason === "signed_out");

// a new friend: not before stage 1 is cleared
const bob = await signIn("bob");
assert.equal((await referrals.me(bob)).canClaim, true);
await playTo(bob, 1);
assert.equal((await referrals.claim(bob, me.code)).outcome, "not_yet");
await playTo(bob, 2);
assert.equal((await referrals.claim(bob, "zzzz-zzzz")).outcome, "not_found");
assert.equal((await referrals.claim(ann, me.code)).outcome, "self");
// typed loosely: case and dashes forgiven
const typed = `${me.code.slice(0, 4).toLowerCase()}-${me.code.slice(4)}`;
assert.deepEqual(await referrals.claim(bob, typed), { outcome: "ok", reward: REFERRAL_REWARD, inviterPaid: true });
// both paid, as grants the phones apply
const annId = await accOf(ann), bobId = await accOf(bob);
assert.equal(db.data.pgGrants[ownerOf(annId)][`ref_${bobId}`].crystals, REFERRAL_REWARD);
assert.equal(db.data.pgGrants[ownerOf(bobId)].ref_welcome.crystals, REFERRAL_REWARD);
assert.equal((await referrals.me(ann)).joined, 1);
assert.equal((await referrals.me(bob)).canClaim, false);
// once only, even with another code
const cat = await signIn("cat");
const catCode = (await referrals.me(cat)).code;
assert.equal((await referrals.claim(bob, catCode)).outcome, "used");

// a deleted account signing in again (a new account) cannot claim again
await accounts.remove(bob);
const bob2 = await signIn("bob");
await playTo(bob2, 3);
assert.equal((await referrals.claim(bob2, catCode)).outcome, "used", "the sign-in, not the account, counts");
assert.equal((await referrals.me(bob2)).canClaim, false);

// an old game is not a new player
const dan = await signIn("dan");
await playTo(dan, 45);
assert.equal((await referrals.claim(dan, me.code)).outcome, "too_late");
// nor an account older than the window
const eve = await signIn("eve");
await playTo(eve, 2);
clock += CLAIM_WINDOW_MS + 1;
assert.equal((await referrals.claim(eve, me.code)).outcome, "too_late");
assert.equal((await referrals.me(eve)).canClaim, false);

// the inviter's own game moved to a second account: same lineage, refused
const fay = await signIn("fay");
await playTo(ann, 30, "ann-phone");
await playTo(fay, 3, "ann-phone");
assert.equal((await referrals.claim(fay, me.code)).outcome, "self");

// many friends, each paid
for (const sub of ["g1", "g2", "g3", "g4", "g5"]) {
  const s = await signIn(sub);
  await playTo(s, 2);
  assert.equal((await referrals.claim(s, me.code)).outcome, "ok");
}
assert.equal((await referrals.me(ann)).joined, 6);
assert.equal((await referrals.me(ann)).monthLeft, MONTHLY_CAP - 6, "six paid this month");

// at most MONTHLY_CAP inviter rewards a calendar month: past it the friend
// still joins and is paid, the inviter is not; a new month pays again
const hal = await signIn("hal");
const halCode = (await referrals.me(hal)).code, halId = await accOf(hal);
const grantsOfHal = () => Object.keys(db.data.pgGrants?.[ownerOf(halId)] ?? {}).filter((k) => k.startsWith("ref_")).length;
for (let i = 0; i < MONTHLY_CAP; i++) {
  const s = await signIn(`h${i}`);
  await playTo(s, 2);
  assert.equal((await referrals.claim(s, halCode)).inviterPaid, true);
}
assert.equal((await referrals.me(hal)).monthLeft, 0);
const over = await signIn("h-over");
await playTo(over, 2);
assert.deepEqual(await referrals.claim(over, halCode), { outcome: "ok", reward: REFERRAL_REWARD, inviterPaid: false });
assert.equal(db.data.pgGrants[ownerOf(await accOf(over))].ref_welcome.crystals, REFERRAL_REWARD, "the friend is still paid");
assert.equal(grantsOfHal(), MONTHLY_CAP);
assert.equal((await referrals.me(hal)).joined, MONTHLY_CAP + 1);
const month = monthKey(clock);
clock += 32 * 24 * 3_600_000;
assert.notEqual(monthKey(clock), month);
assert.equal((await referrals.me(hal)).monthLeft, MONTHLY_CAP);
const next = await signIn("h-next");
await playTo(next, 2);
assert.equal((await referrals.claim(next, halCode)).inviterPaid, true);
assert.equal(grantsOfHal(), MONTHLY_CAP + 1);
assert.equal((await referrals.me(hal)).monthLeft, MONTHLY_CAP - 1);
assert.equal(monthKey(Date.UTC(2026, 11, 31, 23, 59)), "2026-12");

// claims at the same moment are taken one at a time (one invitee, two codes:
// only one inviter is paid; two invitees, one slot left: only one paid)
const ivy = await signIn("ivy"), jo = await signIn("jo");
const [ivyCode, joCode] = [(await referrals.me(ivy)).code, (await referrals.me(jo)).code];
const kim = await signIn("kim");
await playTo(kim, 2);
const both = await Promise.all([referrals.claim(kim, ivyCode), referrals.claim(kim, joCode)]);
assert.deepEqual(both.map((r) => r.outcome).sort(), ["ok", "used"]);
assert.equal(db.data.pgGrants[ownerOf(await accOf(ivy))]?.[`ref_${await accOf(kim)}`] && db.data.pgGrants[ownerOf(await accOf(jo))]?.[`ref_${await accOf(kim)}`], undefined, "one inviter paid, not both");
db.data.accounts[await accOf(ivy)].referral.month = { key: monthKey(clock), paid: MONTHLY_CAP - 1 };
const [lu, max] = [await signIn("lu"), await signIn("max")];
await playTo(lu, 2); await playTo(max, 2);
const race = await Promise.all([referrals.claim(lu, ivyCode), referrals.claim(max, ivyCode)]);
assert.deepEqual(race.map((r) => r.outcome), ["ok", "ok"], "both invitees are still paid");
assert.equal(race.filter((r) => r.inviterPaid).length, 1, "the monthly cap holds under a race");
assert.equal((await referrals.me(ivy)).monthLeft, 0);

// deleting the inviter frees their code
await accounts.remove(ann);
const gus = await signIn("gus");
await playTo(gus, 2);
assert.equal((await referrals.claim(gus, me.code)).outcome, "not_found");

console.log("referral: all checks passed");
