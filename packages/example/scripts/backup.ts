/**
 * Fort Conquerors' save backup (src/backup), without a server or Firebase:
 *   npm run test:backup
 * Then, against a running server (`npm start`), the HTTP routes:
 *   SERVER=http://localhost:2567 npm run test:backup
 */
import assert from "node:assert/strict";
import { Backup, MemoryBackupDb, FLUSH_MS, BackupError } from "../src/backup/Backup.ts";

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
