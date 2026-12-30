import { HttpError } from "../http.ts";
export const REWARDS = [{ coins: 100, crystals: 5 }, { coins: 500, crystals: 7 },
  { coins: 1000, crystals: 10 }, { coins: 2000, crystals: 20 }];
export const WAIT = 180_000, CHECK_IN = 120_000, MATCH = 420_000;
export const RETAIN = 7 * 86400_000;
export type Row = any;
export const rows = (x: any): Row[] => Object.values(x || {});
export const fail = (reason: string, status = 409): never => { throw new HttpError(status, reason); };
export const active = (c: Row) => c.status === "waiting" || c.status === "playing";
const pair = (a: string, b: string, now: number, round: number) => ({
  a, b, round, status: "check_in", deadline: now + CHECK_IN, attempt: 1
});
export function begin(c: Row, ids: string[], now: number) {
  c.round = (c.round || 0) + 1;
  c.matches ||= {};
  for (let i = 0; i < ids.length; i += 2) c.matches["r" + c.round + "m" + i / 2] = pair(ids[i], ids[i+1], now, c.round);
  c.status = "playing";
}
function finish(c: Row, m: Row, winner: string, now: number, resolution: string) {
  if (m.status === "done") return;
  m.status = "done"; m.winner = winner; m.resolution = resolution; delete m.seats;
  const loser = winner === m.a ? m.b : m.a;
  if (c.mode === "private") c.players[loser].eliminated = true;
  else c.players[loser].reward = Math.log2(c.size) - m.round === 0 ? 2 : Math.log2(c.size) - m.round === 1 ? 1 : 0;
  const current = rows(c.matches).filter(x => x.round === c.round);
  if (current.every(x => x.status === "done")) {
    const winners = current.map(x => x.winner);
    if (winners.length === 1) {
      if (c.mode !== "private") c.players[winner].reward = 3;
      c.champion = winner; c.status = "complete"; c.ended = now;
    } else begin(c, winners, now);
  }
}
export function cancel(c: Row, now: number, reason: string) {
  c.status = "cancelled"; c.ended = now; c.reason = reason;
  for (const m of rows(c.matches)) delete m.seats;
}
export function advance(c: Row, now: number) {
  if (c.status === "waiting" && now >= c.deadline) cancel(c, now, "not_full");
  if (c.status !== "playing") return;
  for (const m of rows(c.matches).filter(x => x.round === c.round)) {
    if (m.status === "done" || now < m.deadline) continue;
    if (m.status === "check_in" && !!m.ready?.a !== !!m.ready?.b) {
      finish(c, m, m.ready?.a ? m.a : m.b, now, "no_show");
    } else {
      // A silent/mismatched result is NOT a verified win. No arbitrary winner.
      cancel(c, now, "unresolved_match"); return;
    }
  }
}
export function report(c: Row, m: Row, id: string, result: string, now: number) {
  if (m.status === "done") return;
  if (m.status !== "playing" || ![m.a, m.b].includes(id)) fail("match_inactive");
  const side = id === m.a ? "a" : "b", other = side === "a" ? "b" : "a";
  if (!["win", "lose", "draw", "surrender"].includes(result)) fail("bad_result", 400);
  m.reports ||= {};
  if (m.reports[side] && m.reports[side] !== result) fail("result_already_reported");
  m.reports[side] = result;
  if (result === "surrender") { finish(c, m, m[other], now, "surrender"); return; }
  const theirs = m.reports[other];
  if ((result === "win" && theirs === "lose") || (result === "lose" && theirs === "win")) {
    finish(c, m, result === "win" ? id : m[other], now, "agreed");
  } else if (result === "draw" && theirs === "draw") {
    if (m.attempt >= 2) { cancel(c, now, "repeated_draw"); return; }
    Object.assign(m, { status: "check_in", deadline: now + CHECK_IN, attempt: m.attempt + 1 });
    for (const k of ["ready", "reports", "seats", "node", "roomId", "dispatch"]) delete m[k];
  } else if (theirs) cancel(c, now, "conflicting_reports");
}
