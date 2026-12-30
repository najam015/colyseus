import { randomUUID, timingSafeEqual, createHash } from "node:crypto";
import { adminDatabase } from "../firebaseAdmin.ts";
import { readBody, makeLimiter, clientIp } from "../http.ts";
import { active, cancel, fail, rows } from "./Bracket.ts";
import { catalog, scheduleInput, cancelEvent, tickCup } from "./TournamentModes.ts";
import { leaderboard, settleLeague } from "./Leagues.ts";

const hash=(s:string)=>createHash("sha256").update(s).digest();
export function authorized(header: unknown, secret: string | undefined) {
  if(!secret||secret.length<32||typeof header!=="string"||!header.startsWith("Bearer "))return false;
  return timingSafeEqual(hash(header.slice(7)),hash(secret));
}
export function applyAdmin(state:any,body:any,now:number,id:string) {
  state.events ||= {};state.settings ||= {};
  switch(body.action) {
    case "list": break;
    case "schedule": {
      const e=scheduleInput(body.event,now,id);state.events[id]=e;break;
    }
    case "edit_event": {
      const key=String(body.id||"");
      if(!/^[A-Za-z0-9_-]{1,100}$/.test(key)||!Object.hasOwn(state.events,key)||state.events[key].cancelled||
        rows(state.cups).some(c=>c.eventId===key&&active(c)))fail("event_locked");
      state.events[key]=scheduleInput(body.event,now,key);break;
    }
    case "cancel_event": cancelEvent(state,String(body.id||""),now);break;
    case "cancel_cup": {
      const key=String(body.id||"");
      if(!/^[A-Za-z0-9_-]{1,100}$/.test(key)||!Object.hasOwn(state.cups||{},key)||!active(state.cups[key]))fail("cup_not_active");
      cancel(state.cups[key],now,"admin_cancelled");break;
    }
    case "settings": {
      if(typeof body.registrationPaused==="boolean")state.settings.registrationPaused=body.registrationPaused;
      if(typeof body.recurring==="boolean")state.settings.recurring=body.recurring;
      break;
    }
    default: fail("bad_action",400);
  }
  return state;
}
function adminView(state:any,now:number,remoteEnabled:boolean) {
  const cups=rows(state.cups).sort((a,b)=>(b.ended||b.startsAt||b.deadline)-(a.ended||a.startsAt||a.deadline));
  return {remoteEnabled,registrationPaused:!!state.settings?.registrationPaused,recurring:state.settings?.recurring!==false,
    counts:{waiting:cups.filter(c=>c.status==="waiting").length,playing:cups.filter(c=>c.status==="playing").length,
      complete:cups.filter(c=>c.status==="complete").length,cancelled:cups.filter(c=>c.status==="cancelled").length},
    events:catalog(state,now).map(e=>({...e,editable:!!state.events?.[e.id]&&!rows(state.cups).some(c=>c.eventId===e.id&&active(c))})),
    cups:cups.slice(0,80).map(c=>({id:c.id,mode:c.mode||"quick",title:c.title||null,status:c.status,
      size:c.size,count:rows(c.players).length,round:c.round||0,reason:c.reason||null,startsAt:c.startsAt||null,
      champion:c.champion?c.players[c.champion]?.entry?.name:null,
      matches:rows(c.matches).map(m=>({round:m.round,a:c.players[m.a]?.entry?.name,b:c.players[m.b]?.entry?.name,status:m.status,
        winner:m.winner?c.players[m.winner]?.entry?.name:null,resolution:m.resolution||null}))})),
    leaderboard:leaderboard(state,"",null,now)
  };
}
export function mountTournamentAdmin(app:any,remoteEnabled:()=>Promise<boolean>) {
  const limit=makeLimiter(60,60_000);
  app.post("/tournaments/admin",async(req:any,res:any)=>{
    try{
      if(!limit(clientIp(req)))fail("slow_down",429);
      if(!authorized(req.headers?.authorization,process.env.FC_TOURNAMENT_ADMIN_TOKEN))fail("unauthorized",401);
      const body=await readBody(req,8192), db=await adminDatabase();
      if(!db)fail("storage_unavailable",503);
      const now=Date.now(),id=randomUUID(),ref=db.ref("tournaments/v1");
      const result=await ref.transaction((raw:any)=>{
        const s=raw||{};
        // Tick before editing so started/finished events cannot be reopened.
        for(const c of rows(s.cups)){tickCup(c,now);settleLeague(s,c,now);}
        return applyAdmin(s,body,now,id);
      });
      res.json(adminView(result.snapshot.val()||{},now,await remoteEnabled()));
    }catch(e:any){res.status(e?.status||500).json({error:e?.reason||"server_error"});}
  });
}
