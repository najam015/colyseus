import { rows, type Row } from "./Bracket.ts";

export const TROPHY_TIERS = [
  { name:"Bronze", min:0 },{ name:"Silver", min:100 },{ name:"Gold", min:300 },
  { name:"Diamond", min:600 },{ name:"Master", min:1000 },{ name:"Legend", min:1500 }
];
export const PLACEMENT_TROPHIES = [5, 10, 20, 50];
export function seasonOf(now: number) { return new Date(now).toISOString().slice(0,7); }
export function previousSeason(now: number) {
  const d=new Date(now);return seasonOf(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()-1,1));
}
export function tierOf(points: number) { return [...TROPHY_TIERS].reverse().find(t=>points>=t.min)?.name || "Bronze"; }
// All accounting is inside the same Firebase transaction as the bracket.
// A cup contributes once, and only after a completed public tournament.
export function settleLeague(state: Row,c: Row,now: number) {
  if(c.status!=="complete"||c.mode==="private"||c.rankedAt)return;
  const season=c.season || seasonOf(c.ended||now);
  state.leagues ||= {}; state.leagues[season] ||= {};
  const league=state.leagues[season];
  for(const [owner,p] of Object.entries<Row>(c.players||{})){
    // No-show and surrender-only participation cannot generate trophies.
    const confirmed=rows(c.matches).filter(m=>m.resolution==="agreed"&&(m.a===owner||m.b===owner));
    if(!confirmed.length||p.reward==null)continue;
    const old=league[owner]||{points:0,cups:0,wins:0,champions:0};
    const points=PLACEMENT_TROPHIES[p.reward]*(c.mode==="scheduled"?2:1);
    league[owner]={name:String(p.entry.name||"Player").slice(0,24),points:old.points+points,cups:old.cups+1,
      wins:old.wins+confirmed.filter(m=>m.winner===owner).length,champions:old.champions+(c.champion===owner?1:0)};
  }
  c.rankedAt=now;
}
export function leaderboard(state: Row,owner: string,requested: unknown,now: number) {
  const current=seasonOf(now),previous=previousSeason(now),season=requested===previous?previous:current;
  const sorted=Object.entries<Row>(state.leagues?.[season]||{}).sort(([a,x],[b,y])=>
    y.points-x.points||y.champions-x.champions||y.wins-x.wins||a.localeCompare(b));
  const view=(p: Row,i: number)=>({rank:i+1,name:p.name,points:p.points,cups:p.cups,wins:p.wins,champions:p.champions,tier:tierOf(p.points)});
  const index=sorted.findIndex(([id])=>id===owner);
  return {season,current,previous,tiers:TROPHY_TIERS,entries:sorted.slice(0,50).map(([,p],i)=>view(p,i)),
    me:index>=0?view(sorted[index][1],index):{rank:null,points:0,cups:0,wins:0,champions:0,tier:"Bronze"}};
}
export function pruneLeagues(state: Row,now: number) {
  // Keep three calendar months. Current/previous seasons are client-visible.
  const d=new Date(now),floor=seasonOf(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()-2,1));
  for(const k of Object.keys(state.leagues||{}))if(k<floor)delete state.leagues[k];
}
