import assert from "node:assert/strict";
import test from "node:test";
import { settleLeague, leaderboard, seasonOf, tierOf, pruneLeagues } from "../src/tournament/Leagues.ts";
const now=Date.UTC(2026,11,30);
function completed(mode="quick"){
 const c:any={status:"complete",mode,season:"2026-12",champion:"a",players:{a:{entry:{name:"Alpha"},reward:3},b:{entry:{name:"Beta"},reward:2}},matches:{m:{a:"a",b:"b",winner:"a",resolution:"agreed"}}};return c;
}
test("public completed cup awards once, records placement and rank",()=>{
 const s:any={},c=completed();settleLeague(s,c,now);settleLeague(s,c,now);
 const b=leaderboard(s,"a",null,now);
 assert.equal(b.me.points,50);assert.equal(b.me.champions,1);assert.equal(b.entries[1].points,20);assert.equal(b.me.rank,1);
 assert.ok(!("owner" in b.entries[0]));
});
test("private, unresolved and no-show only players cannot earn trophies",()=>{
 const s:any={},c=completed("private");settleLeague(s,c,now);assert.equal(s.leagues,undefined);
 const d=completed();d.matches.m.resolution="no_show";settleLeague(s,d,now);assert.equal(leaderboard(s,"a",null,now).me.points,0);
});
test("scheduled points double and season resets with previous standings retained",()=>{
 const s={},c=completed("scheduled");settleLeague(s,c,now);
 assert.equal(leaderboard(s,"a",null,now).me.points,100);assert.equal(tierOf(100),"Silver");
 const later=Date.UTC(2027,0,1);
 assert.equal(seasonOf(later),"2027-01");assert.equal(leaderboard(s,"a",null,later).me.points,0);
 assert.equal(leaderboard(s,"a","2026-12",later).me.points,100);
 pruneLeagues(s,Date.UTC(2027,3,1));assert.equal(leaderboard(s,"a",null,Date.UTC(2027,3,1)).me.points,0);
});
