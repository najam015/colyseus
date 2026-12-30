// Firebase-persisted, free-entry knockout cups. ArenaMatchRoom is deliberately unchanged.
import { randomUUID, randomInt, randomBytes } from "node:crypto";
import { matchMaker } from "@colyseus/core";
import { cleanEntry, armyPowerOf, armyGap, ARENA_PROTO, POWER_WINDOW } from "../ArenaQueueRoom.ts";
import { adminDatabase } from "../firebaseAdmin.ts";
import { jsonRoute, makeLimiter } from "../http.ts";
import type { Accounts } from "../account/Account.ts";

import { REWARDS, WAIT, CHECK_IN, MATCH, RETAIN, rows, fail, active, begin, cancel, advance, report, type Row } from "./Bracket.ts";
import { register, leaveWaiting, tickCup, catalog, MODE } from "./TournamentModes.ts";
import { settleLeague, leaderboard, pruneLeagues } from "./Leagues.ts";
import { mountTournamentAdmin } from "./TournamentAdmin.ts";
const CONFIG_URL = "https://rexogame.com/app_config/fort_conquer.json";
let flag = false, checkedAt = 0;
export async function enabled() {
  if (Date.now() - checkedAt < 30_000) return flag;
  try {
    const res = await fetch(CONFIG_URL, { signal: AbortSignal.timeout(5000), cache: "no-store" });
    const cfg: any = res.ok ? await res.json() : null;
    flag = cfg?.version === 1 && cfg?.features?.tournaments === true && cfg?.features?.arena !== false;
  } catch { flag = false; }
  checkedAt = Date.now(); return flag;
}
function entryOf(raw: any) {
  const e = cleanEntry(raw);
  let cards: any[];
  try { cards = JSON.parse(e.squad); } catch { return fail("invalid_squad", 400); }
  if (e.proto !== ARENA_PROTO || !Array.isArray(cards) || cards.length < 1 || cards.length > 6 ||
    !e.fortPower || !e.mineralLevel || !cards.every(c => c && Number.isFinite(c.p?.health) && c.p.health > 0 &&
      Number.isFinite(c.p?.dps) && c.p.dps > 0 && c.p.health <= 1e9 && c.p.dps <= 1e9)) fail("invalid_squad", 400);
  return { ...e, armyPower: armyPowerOf(e.squad) };
}
function publicCup(c: Row, id: string) {
  if (!c) return null;
  const me = c.players[id];
  const matches = Object.entries<Row>(c.matches || {}).map(([key, m]) => ({
    key, round: m.round, a: c.players[m.a].entry.name, b: c.players[m.b].entry.name,
    status: m.status, winner: m.winner ? c.players[m.winner].entry.name : null
  }));
  const match = rows(c.matches).find(m => m.round === c.round && (m.a === id || m.b === id) && m.status !== "done");
  const key = match ? Object.keys(c.matches).find(k => c.matches[k] === match) : null;
  const side = match?.a === id ? "a" : "b";
  return { id: c.id, size: c.size, mode: c.mode || MODE.quick, title: c.title || null, startsAt: c.startsAt || null, code: c.mode === MODE.private ? c.code : null, eliminated: !!me.eliminated, status: c.status, count: rows(c.players).length, round: c.round || 0,
    deadline: match?.deadline || c.deadline, reason: c.reason || null,
    reward: me.reward == null ? null : REWARDS[me.reward], champion: c.champion === id,
    matches, match: match && me.reward == null && !me.eliminated ? { key, status: match.status, attempt: match.attempt,
      ready: !!match.ready?.[side], reported: !!match.reports?.[side],
      opponent: c.players[match[side === "a" ? "b" : "a"]].entry.name,
      ...(match.status === "playing" && !match.reports?.[side] ? { seat: match.seats?.[side], node: match.node, roomId: match.roomId, side } : {})
    } : null };
}
export function mountTournaments(app: any, accounts: Promise<Accounts>) {
  const limiter = makeLimiter(180, 60_000);
  const route = (path: string, action: string) => jsonRoute(app, "/tournaments", path, async (body) => {
    const owner = await (await accounts).owner(body.session);
    const db = await adminDatabase();
    if (!db) fail("storage_unavailable", 503);
    const ref = db.ref("tournaments/v1");
    const now = Date.now(), token = randomUUID(), allowed = action === "join" ? await enabled() : true;
    if (!allowed) fail("disabled", 503);
    const entry = action === "join" ? entryOf(body.entry) : null;
    const privateCode = randomBytes(4).toString("hex").slice(0,6).toUpperCase();
    const result = await ref.transaction((raw: any) => {
      const state = raw || {}; state.cups ||= {}; state.index ||= {};
      pruneLeagues(state,now);
      // Prune only completed/cancelled history after one week. Reward grants
      // are persisted separately and are never overwritten by a retry.
      for (const c of rows(state.cups)) {
        tickCup(c, now);
        settleLeague(state,c,now);
        if (c.ended && now - c.ended > RETAIN && rows(c.players).every(p => p.reward == null || p.granted)) {
          for (const id of Object.keys(c.players)) if (state.index[id] === c.id) delete state.index[id];
          delete state.cups[c.id];
        }
      }
      let c = state.cups[state.index[owner]];
      if (action === "join") {
        if (state.settings?.registrationPaused) fail("disabled",503);
        register(state, owner, body, entry, now, token, privateCode,
          (a,b)=>armyGap(a.armyPower,b.armyPower)<=.15 && Math.abs(a.fortPower-b.fortPower)<=POWER_WINDOW);
      } else if (c && body.cup === c.id) {
        const m = c.matches?.[body.match];
        if (action === "leave" && c.status === "waiting") {
          leaveWaiting(state,c,owner,now);
        }
        if (c.status === "playing" && m?.round === c.round && [m.a, m.b].includes(owner) && m.attempt === body.attempt) {
          if (action === "ready" && m.status === "check_in") {
            m.ready ||= {}; m.ready[m.a === owner ? "a" : "b"] = true;
            if (m.ready.a && m.ready.b) { m.status = "dispatching"; m.dispatch = token; m.deadline = now + CHECK_IN; }
          }
          if (action === "report") report(c, m, owner, body.result, now);
        }
      }
      for(const cup of rows(state.cups))settleLeague(state,cup,now);
      return state;
    });
    let state = result.snapshot.val(), c = state?.cups?.[state?.index?.[owner]];
    // Exactly one transaction wins dispatch; reserve the existing relay's
    // two private seats without modifying the room implementation.
    const dispatch = rows(c?.matches).find(m => m.dispatch === token && m.status === "dispatching");
    if (dispatch) {
      const key = Object.keys(c.matches).find(k => c.matches[k] === dispatch)!;
      const a = c.players[dispatch.a].entry, b = c.players[dispatch.b].entry;
      const node = { a, b, seed: randomInt(0x100000000), stage: Math.max(a.stage, b.stage), proto: ARENA_PROTO, friendly: true };
      try {
        const room = await matchMaker.createRoom("fc_arena", { node, monitor: { playerA: a.name, playerB: b.name, matchDetails: "Tournament " + c.id } });
        const seats = { a: await matchMaker.reserveSeatFor(room, { side: "a" }), b: await matchMaker.reserveSeatFor(room, { side: "b" }) };
        const update = await ref.transaction((s: any) => {
          const m = s?.cups?.[c.id]?.matches?.[key];
          if (m?.dispatch === token && m.status === "dispatching" && s.cups[c.id].status === "playing") {
            Object.assign(m, { status: "playing", seats: JSON.parse(JSON.stringify(seats)), node, roomId: room.roomId, deadline: Date.now() + MATCH });
          }
          return s;
        });
        state = update.snapshot.val(); c = state?.cups?.[state?.index?.[owner]];
      } catch {
        await ref.transaction((s: any) => {
          const latest = s?.cups?.[c.id];
          if (latest?.matches?.[key]?.dispatch === token && latest.status === "playing") cancel(latest, Date.now(), "room_unavailable");
          return s;
        });
        fail("room_unavailable", 503);
      }
    }
    const player = c?.players?.[owner];
    if (player?.reward != null && !player.granted) {
      const id = c.id, reward = REWARDS[player.reward];
      // Same grant ID on every retry, including after restart. Existing
      // support-grant handling pays the account once and acknowledges it.
      await db.ref("pgGrants/" + owner + "/cup_" + id).transaction((old: any) => old || {
        ...reward, profile: player.profile, message: "Fort Champions Cup reward", at: now
      });
      await ref.child("cups/" + id + "/players/" + owner + "/granted").set(true);
    }
    return { cup: publicCup(c, owner), events: catalog(state || {}, Date.now()),
      registrationPaused: !!state?.settings?.registrationPaused,
      ...(action === "leaderboard" ? { leaderboard: leaderboard(state || {},owner,body.season,Date.now()) } : {}) };
  }, { perIp: limiter, maxBody: 32_768 });
  for (const action of ["status", "join", "ready", "report", "leave", "leaderboard"]) route(action, action);
  mountTournamentAdmin(app, enabled);
}
