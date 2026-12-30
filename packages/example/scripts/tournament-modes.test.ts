import assert from "node:assert/strict";
import test from "node:test";
import { register, catalog, scheduleInput, tickCup, leaveWaiting } from "../src/tournament/TournamentModes.ts";
import { report } from "../src/tournament/Bracket.ts";
const entry={name:"Test",armyPower:100,fortPower:100};
const join=(s:any,id:string,mode:string,extra:any={},now=1000)=>register(s,id,{mode,size:4,...extra},entry,now,"cup"+id,"ABCDEF",()=>true);
test("private cup joins by code, starts when full and pays no currency",()=>{
 const s:any={};join(s,"a","private");
 for(const id of ["b","c","d"])join(s,id,"private",{code:"abcdef"});
 const c=s.cups.cupa;assert.equal(c.status,"playing");
 for(let r=1;r<=2;r++)for(const m of Object.values<any>(c.matches).filter(m=>m.round===r)){m.status="playing";report(c,m,m.a,"surrender",2000);}
 assert.equal(c.status,"complete");assert.ok(Object.values<any>(c.players).every(p=>p.reward==null));
});
test("private host can cancel waiting cup",()=>{
 const s:any={};join(s,"a","private");leaveWaiting(s,s.cups.cupa,"a",2000);assert.equal(s.cups.cupa.status,"cancelled");
});
test("scheduled full cohort waits until start and incomplete cohort cancels",()=>{
 const now=1000, startsAt=10000;
 const e=scheduleInput({title:"Test event",size:16,startsAt,opensAt:0},now,"event");
 const s:any={events:{event:e}};
 assert.ok(catalog(s,now).find(x=>x.id==="event")?.registrationOpen);
 for(let i=0;i<17;i++)join(s,"p"+i,"scheduled",{eventId:"event"},now);
 assert.equal(s.cups.cupp0.status,"waiting");tickCup(s.cups.cupp0,startsAt);assert.equal(s.cups.cupp0.status,"playing");
 tickCup(s.cups.cupp16,startsAt);assert.equal(s.cups.cupp16.status,"cancelled");
});
test("scheduled registration rejects outside window",()=>{
 const s:any={events:{event:scheduleInput({title:"Test",size:16,startsAt:50000,opensAt:20000},1000,"event")}};
 assert.throws(()=>join(s,"a","scheduled",{eventId:"event"},1000),/registration_closed/);
});
