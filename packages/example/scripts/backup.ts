/**
 * Fort Conquerors' save backup (src/backup), without a server or Firebase:
 *   npm run test:backup
 * Then, against a running server (`npm start`), the HTTP routes:
 *   SERVER=http://localhost:2567 npm run test:backup
 */
import assert from "node:assert/strict";
import { Backup, MemoryBackupDb, FLUSH_MS, BackupError, FLOOR_TTL_MS, GUARD_WAIVE_MS, progressOf } from "../src/backup/Backup.ts";

let clock = 1_000_000;
const db = new MemoryBackupDb();
const backup = new Backup(db, () => clock);
const PG = "g1234567890";
const rec = (stage: number, extra = {}) => ({ summary: { stage }, stats: { playCount: stage }, save: JSON.stringify({ stage }), ...extra });

// held, not written at once
backup.save(PG, { "profiles/p1": rec(3), device: rec(0, { purchases: [], orders: [] }) });
await backup.flush();
assert.equal(db.writes, 0, "nothing is written before FLUSH_MS");
// several saves in the window: one write, the newest kept
clock += 10_000;
backup.save(PG, { "profiles/p1": rec(4) });
const loaded = await backup.load(PG);
assert.equal(loaded.profiles.p1.summary.stage, 4, "a restore sees what is still waiting");
clock += FLUSH_MS;
await backup.flush();
assert.equal(db.writes, 1, "one write for the whole window");
assert.equal(db.data.pgPlayers[PG].profiles.p1.summary.stage, 4);
assert.equal(db.data.pgPlayers[PG].device.summary.stage, 0, "device too");
assert.equal(typeof db.data.pgPlayers[PG].profiles.p1.updatedAt, "number");
assert.equal(backup.pending.size, 0);

// unknown fields dropped; bad input refused
backup.save(PG, { "profiles/p2": { ...rec(9), evil: "x", uid: "y" } });
await backup.flush({ all: true });
assert.deepEqual(Object.keys(db.data.pgPlayers[PG].profiles.p2).sort(), ["save", "stats", "summary", "updatedAt"]);
const refuses = (fn: () => unknown, reason: string) =>
  assert.throws(fn, (e: any) => e instanceof BackupError && e.reason === reason, reason);
refuses(() => backup.save("../x", { device: rec(1) }), "bad_player");
refuses(() => backup.save(PG, { "profiles/../../pgGrants": rec(1) }), "bad_path");
refuses(() => backup.save(PG, { "players/abc": rec(1) }), "bad_path");
refuses(() => backup.save(PG, { device: { summary: {} } }), "bad_record");
refuses(() => backup.save(PG, { device: rec(1, { save: "x".repeat(1_600_000) }) }), "too_large");

// a failed write is kept and retried, under anything newer
db.fail = true;
backup.save(PG, { "profiles/p1": rec(5) });
await backup.flush({ all: true });
assert.equal(backup.pending.size, 1, "kept after a failed write");
backup.save(PG, { "profiles/p1": rec(6) });
db.fail = false;
await backup.flush({ all: true });
assert.equal(db.data.pgPlayers[PG].profiles.p1.summary.stage, 6, "the newer record wins");

// shutdown: everything at once, however recent
backup.save("g999999", { device: rec(1) });
await backup.flush({ all: true });
assert.ok(db.data.pgPlayers.g999999, "flush all writes even a fresh record");

// grants
await db.update({ [`pgGrants/${PG}/order1`]: { coins: 500 } });
assert.deepEqual((await backup.grants(PG)).order1, { coins: 500 });
assert.deepEqual(await backup.claim(PG, "order1"), { ok: true });
assert.equal(typeof db.data.pgGrants[PG].order1.claimedAt, "number");
assert.deepEqual(await backup.claim(PG, "order1"), { ok: false }, "claimed once only");
assert.deepEqual(await backup.claim(PG, "nope"), { ok: false }, "no grant, no claim");
assert.equal(await backup.grants("g0000"), null);
assert.equal(await backup.load("g0000"), null);
console.log("backup: logic ok");

// a phone's upload is answered only once Firebase has it (Backup#commit)
{
  const db2 = new MemoryBackupDb();
  const b2 = new Backup(db2);
  let answered = false;
  const one = b2.commit("gphone1", { "profiles/p1": rec(11) }).then((r) => { answered = true; return r; });
  const two = b2.commit("gphone2", { device: rec(2) });
  assert.equal(answered, false, "not answered before the write");
  assert.equal(db2.writes, 0);
  assert.deepEqual(await one, { ok: true, held: 1, written: true });
  await two;
  assert.equal(db2.writes, 1, "uploads that arrive together go out as one update");
  assert.equal(db2.data.pgPlayers.gphone1.profiles.p1.summary.stage, 11, "written when it is answered");
  assert.equal(b2.pending.size, 0);

  // a failed write: answered 503 (the phone keeps it), and kept here too
  db2.fail = true;
  await assert.rejects(b2.commit("gphone1", { "profiles/p1": rec(12) }), (e: any) => e instanceof BackupError && e.status === 503);
  assert.equal(b2.pending.size, 1, "still queued for the next write");
  db2.fail = false;
  await b2.commit("gphone1", { "profiles/p1": rec(13) });
  assert.equal(db2.data.pgPlayers.gphone1.profiles.p1.summary.stage, 13, "the newest wins");

  // bad input still refused at once
  await assert.rejects(b2.commit("../x", { device: rec(1) }), (e: any) => e instanceof BackupError && e.reason === "bad_player");

  // a write that takes too long: 503, never a false "ok"; written later all the same
  let release!: () => void;
  const slow = new MemoryBackupDb();
  const realUpdate = slow.update.bind(slow);
  slow.update = async (patch) => { await new Promise<void>((r) => { release = r; }); return realUpdate(patch); };
  const b3 = new Backup(slow);
  await assert.rejects(b3.commit("gslow1", { device: rec(1) }, { timeoutMs: 300 }), (e: any) => e.status === 503);
  assert.equal(b3.stats().timedOutUploads, 1);
  release();
  await b3.flushing;
  assert.ok(slow.data.pgPlayers.gslow1, "the slow write still lands");

  // an upload that arrives while a write runs waits for its own, later write
  const gated = new MemoryBackupDb();
  const gatedUpdate = gated.update.bind(gated);
  let open!: () => void;
  let firstCall = true;
  gated.update = async (patch) => {
    if (firstCall) { firstCall = false; await new Promise<void>((r) => { open = r; }); }
    return gatedUpdate(patch);
  };
  const b4 = new Backup(gated);
  const first = b4.commit("ggate01", { "profiles/p1": rec(20) });
  await new Promise((r) => setTimeout(r, 300));   // the first write is running
  let secondDone = false;
  const second = b4.commit("ggate01", { "profiles/p1": rec(21) }).then(() => { secondDone = true; });
  open();
  await first;
  assert.equal(secondDone, false, "not answered by the write that started before it");
  await second;
  assert.equal(gated.data.pgPlayers.ggate01.profiles.p1.summary.stage, 21);
  assert.equal(gated.writes, 2);
  console.log("backup: written before acknowledged ok");
}

// the progress guard: a profile behind the kept one is left out (Backup#commit)
{
  let t = 5_000_000;
  const db5 = new MemoryBackupDb();
  const b5 = new Backup(db5, () => t);
  const prof = (stage: number, fort = 1, miner = 1, extra: any = {}) => {
    const st = { stage, highestStage: stage, fortLevel: fort, mineralLevel: miner, coins: extra.coins ?? 0 };
    return { summary: { stage, highestStage: stage, fortLevel: fort, minerLevel: miner }, save: JSON.stringify(st) };
  };
  const at = (pg: string, k = "p1") => db5.data.pgPlayers[pg]?.profiles?.[k];
  const saved = (pg: string, k = "p1") => JSON.parse(at(pg, k).save);
  assert.deepEqual(progressOf(prof(7, 3, 4)), { stage: 7, fort: 3, miner: 4 });
  assert.deepEqual(progressOf({ summary: { stage: 5, fortLevel: 2 }, save: "not json" }), { stage: 5, fort: 2, miner: 1 }, "the summary when the save is not JSON");

  // nothing stored: anything goes
  assert.equal((await b5.commit("gguard01", { "profiles/p1": prof(20, 5, 6) })).rejected, undefined);
  t += FLOOR_TTL_MS + 1;   // judged against Firebase alone from here
  // behind in stage: left out, the device record still written, answered ok
  const r1 = await b5.commit("gguard01", { "profiles/p1": prof(19, 5, 6), device: rec(1) });
  assert.deepEqual(r1.rejected, ["profiles/p1"]);
  assert.equal(r1.ok, true, "still ok: no phone retries it");
  assert.equal(saved("gguard01").stage, 20, "stage 19 never replaces 20");
  assert.ok(db5.data.pgPlayers.gguard01.device, "the rest of the upload is written");
  // behind in fort, or in miner, alone
  assert.deepEqual((await b5.commit("gguard01", { "profiles/p1": prof(25, 4, 6) })).rejected, ["profiles/p1"], "fort behind");
  assert.deepEqual((await b5.commit("gguard01", { "profiles/p1": prof(25, 5, 5) })).rejected, ["profiles/p1"], "miner behind");
  assert.equal(saved("gguard01").stage, 20);
  // equal: taken (coins change inside a stage); ahead: taken
  assert.equal((await b5.commit("gguard01", { "profiles/p1": prof(20, 5, 6, { coins: 99 }) })).rejected, undefined);
  assert.equal(saved("gguard01").coins, 99, "the same stage, fort and miner are written");
  await b5.commit("gguard01", { "profiles/p1": prof(21, 5, 7) });
  assert.equal(saved("gguard01").stage, 21);
  // only the profile behind is left out; another profile and slot go on
  const r2 = await b5.commit("gguard01", { "profiles/p1": prof(3), "profiles/p2": prof(3) });
  assert.deepEqual(r2.rejected, ["profiles/p1"]);
  assert.equal(saved("gguard01", "p2").stage, 3, "a new profile slot is not held back by p1");
  // nothing but a rejected record: no write at all
  const writes = db5.writes;
  await b5.commit("gguard01", { "profiles/p1": prof(1) });
  assert.equal(db5.writes, writes, "nothing written");
  assert.equal(b5.stats().rejectedBehind, 5);

  // a record from an older app (long summary, no highestStage) is guarded by its stage
  await db5.update({ "pgPlayers/gguard02/profiles/p1": { summary: { stage: 40, fortLevel: 9, minerLevel: 9 }, save: "{}" } });
  assert.deepEqual((await b5.commit("gguard02", { "profiles/p1": prof(39, 9, 9) })).rejected, ["profiles/p1"]);
  assert.equal(at("gguard02").summary.stage, 40);

  // two uploads at once, the newer first to land: the older (behind) loses
  const [x, y] = await Promise.all([
    b5.commit("gguard03", { "profiles/p1": prof(30) }),
    b5.commit("gguard03", { "profiles/p1": prof(10) }),
  ]);
  assert.equal(x.rejected, undefined);
  assert.deepEqual(y.rejected, ["profiles/p1"], "judged against the upload just taken");
  assert.equal(saved("gguard03").stage, 30);
  // a write that failed and waits here counts as kept
  db5.fail = true;
  await assert.rejects(b5.commit("gguard03", { "profiles/p1": prof(35) }), (e: any) => e.status === 503);
  t += FLOOR_TTL_MS + 1;
  db5.fail = false;
  assert.deepEqual((await b5.commit("gguard03", { "profiles/p1": prof(31) })).rejected, ["profiles/p1"], "not behind the waiting 35");
  await b5.flush({ all: true });
  assert.equal(saved("gguard03").stage, 35);
  // forget(): the server removed the record (account release / delete)
  await db5.update({ "pgPlayers/gguard03": null });
  b5.forget("gguard03");
  assert.equal((await b5.commit("gguard03", { "profiles/p1": prof(1) })).rejected, undefined, "a fresh game after the record is gone");

  // an account that chose the phone's game: let through for GUARD_WAIVE_MS
  await db5.update({ "pgPlayers/a_acc1/profiles/p1": prof(50, 9, 9) });
  assert.deepEqual((await b5.commit("a_acc1", { "profiles/p1": prof(5) })).rejected, ["profiles/p1"]);
  await db5.update({ [`accountSnapshots/acc1/${t}`]: { keep: "account", setAsideAt: t, game: {} } });
  assert.deepEqual((await b5.commit("a_acc1", { "profiles/p1": prof(5) })).rejected, ["profiles/p1"], "keeping the account waives nothing");
  await db5.update({ [`accountSnapshots/acc1/${t + 1}`]: { keep: "phone", setAsideAt: t + 1, game: {} } });
  assert.equal((await b5.commit("a_acc1", { "profiles/p1": prof(5) })).rejected, undefined, "the phone's game, chosen");
  assert.equal(saved("a_acc1").stage, 5);
  t += GUARD_WAIVE_MS + FLOOR_TTL_MS;
  assert.deepEqual((await b5.commit("a_acc1", { "profiles/p1": prof(4) })).rejected, ["profiles/p1"], "and guarded again after");
  // a Play Games id never gets the waiver
  await db5.update({ [`accountSnapshots/gguard01/${t}`]: { keep: "phone", setAsideAt: t, game: {} } });
  assert.deepEqual((await b5.commit("gguard01", { "profiles/p1": prof(1) })).rejected, ["profiles/p1"]);
  console.log("backup: progress guard ok");
}

const server = process.env.SERVER;
if (server) {
  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${server}/backup/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, cors: res.headers.get("access-control-allow-origin"), json: await res.json() };
  };
  const pg = `gtest${Math.random().toString(36).slice(2, 10)}`;
  const big = rec(7, { save: JSON.stringify({ cards: "c".repeat(400_000) }) });
  const s = await post("save", { player: pg, records: { "profiles/p1": big } });
  assert.equal(s.status, 200, JSON.stringify(s.json)); assert.equal(s.cors, "*");
  const l = await post("load", { player: pg });
  assert.equal(l.json.backup.profiles.p1.summary.stage, 7, "a big save comes back");
  assert.equal((await post("save", { player: "../x", records: {} })).status, 400);
  assert.equal((await post("grants", { player: pg })).json.grants, null);
  console.log(`backup: http ok against ${server}`);
}
