import assert from "node:assert/strict";
import test from "node:test";
import { begin, report, advance, REWARDS } from "../src/tournament/Bracket.ts";
function cup(size=8) {
  const ids=Array.from({length:size}, (_, i)=>"p"+i);
  const c:any={size, players:Object.fromEntries(ids.map(id=>[id,{}]))};
  begin(c,ids,0); return c;
}
function play(c:any,m:any) {
  m.status="playing";
  report(c,m,m.a,"win",10);
  assert.notEqual(m.status,"done");
  report(c,m,m.b,"lose",11);
}
test("eight player cup has seven matches and placement rewards 5/7/10/20",()=>{
  const c=cup();
  for(let r=1;r<=3;r++) for(const m of Object.values<any>(c.matches).filter(m=>m.round===r)) play(c,m);
  assert.equal(c.status,"complete");
  assert.equal(Object.keys(c.matches).length,7);
  assert.deepEqual(Object.values<any>(c.players).map(p=>REWARDS[p.reward].crystals).sort((a,b)=>a-b),[5,5,5,5,7,7,10,20]);
});
test("four player cup has three matches",()=>{
  const c=cup(4);
  for(let r=1;r<=2;r++) for(const m of Object.values<any>(c.matches).filter(m=>m.round===r)) play(c,m);
  assert.equal(c.status,"complete");
  assert.deepEqual(Object.values<any>(c.players).map(p=>REWARDS[p.reward].crystals).sort((a,b)=>a-b),[7,7,10,20]);
});
test("conflict cancels rather than choosing a winner",()=>{
  const c=cup(4),m=c.matches.r1m0;m.status="playing";
  report(c,m,m.a,"win",1); report(c,m,m.b,"win",2);
  assert.equal(c.status,"cancelled"); assert.equal(c.champion,undefined);
});
test("draw rematches once, then cancels",()=>{
  const c=cup(4),m=c.matches.r1m0;m.status="playing";
  report(c,m,m.a,"draw",1); report(c,m,m.b,"draw",2);
  assert.equal(m.status,"check_in");assert.equal(m.attempt,2);
  m.status="playing"; report(c,m,m.a,"draw",3);report(c,m,m.b,"draw",4);
  assert.equal(c.status,"cancelled");
});
test("explicit surrender advances opponent; check-in no show is resolved; both absent cancels",()=>{
  const c=cup(4),m=c.matches.r1m0;m.status="playing";
  report(c,m,m.a,"surrender",1);assert.equal(m.winner,m.b);
  const n=c.matches.r1m1;n.ready={a:true};advance(c,n.deadline);
  assert.equal(n.winner,n.a);assert.equal(c.round,2);
  const f=c.matches.r2m0;advance(c,f.deadline);assert.equal(c.status,"cancelled");
});
