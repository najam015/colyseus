import { seasonOf } from "./Leagues.ts";
import { active, begin, cancel, advance, fail, rows, WAIT, type Row } from "./Bracket.ts";

export const REGISTRATION_MS = 15 * 60_000;
const DAY = 86400_000;
export const PUBLIC_SIZES = [4, 8];
export const CHAMPIONSHIP_SIZES = [16, 32, 64];
export const PRIVATE_SIZES = [4, 8, 16];
export const PRIVATE_WAIT = 15 * 60_000;
export const MODE = { quick: "quick", scheduled: "scheduled", private: "private" } as const;
const safeId = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(v);
export function scheduleInput(raw: Row, now: number, id: string) {
  const title = typeof raw?.title === "string" ? raw.title.trim() : "";
  const startsAt = Number(raw?.startsAt), size = Number(raw?.size);
  const opensAt = Number(raw?.opensAt ?? startsAt - REGISTRATION_MS);
  if (!title || title.length > 60 || !CHAMPIONSHIP_SIZES.includes(size) || !Number.isSafeInteger(startsAt) ||
    !Number.isSafeInteger(opensAt) || startsAt <= now || opensAt >= startsAt || startsAt - opensAt > DAY * 7 ||
    startsAt - now > DAY * 90) fail("invalid_schedule", 400);
  return { id, title, size, startsAt, opensAt };
}
function recurring(now: number) {
  const midnight = Math.floor(now / DAY) * DAY;
  const out: Row[] = [];
  for (let d = 0; d <= 7; d++) {
    const day = midnight + d * DAY;
    for (const hour of [12, 18]) {
      const startsAt = day + hour * 3600000;
      out.push({ id: "daily_" + startsAt, title: "Daily Championship", size: 16, startsAt, opensAt: startsAt - REGISTRATION_MS });
    }
    if (new Date(day).getUTCDay() === 0) {
      const startsAt = day + 16 * 3600000;
      out.push({ id: "weekly_" + startsAt, title: "Weekly Grand Championship", size: 32, startsAt, opensAt: startsAt - REGISTRATION_MS });
    }
  }
  return out;
}
export function catalog(state: Row, now: number) {
  const builtins = state.settings?.recurring === false ? [] : recurring(now);
  const events = [...builtins, ...rows(state.events)].filter(e => !e.cancelled && e.startsAt > now && !state.cancelledEvents?.[e.id]);
  return events.sort((a,b)=>a.startsAt-b.startsAt).slice(0, 40).map(e=>({
    id:e.id,title:e.title,size:e.size,startsAt:e.startsAt,opensAt:e.opensAt,
    registrationOpen:now >= e.opensAt && now < e.startsAt
  }));
}
export function tickCup(c: Row, now: number) {
  if (c.status === "waiting" && c.mode === "scheduled" && now >= c.startsAt) {
    const ids = Object.keys(c.players || {});
    if (ids.length === c.size && now < c.startsAt + 120_000) begin(c, ids, c.startsAt);
    else cancel(c, now, ids.length === c.size ? "missed_start" : "not_full");
  } else advance(c, now);
}
export function isJoinable(c: Row, owner: string) {
  return !c || !active(c) || c.players?.[owner]?.reward != null && c.players[owner].granted;
}
export function register(state: Row, owner: string, body: Row, entry: Row, now: number, id: string, privateCode: string, similar: (a: Row,b: Row)=>boolean) {
  state.cups ||= {}; state.index ||= {};
  const previous = state.cups[state.index[owner]];
  if (!isJoinable(previous, owner) || previous?.players?.[owner]?.reward != null && !previous.players[owner].granted) return;
  const mode = body.mode || MODE.quick;
  let size = Number(body.size), c: Row;
  if (mode === MODE.quick) {
    if (!PUBLIC_SIZES.includes(size)) fail("bad_size",400);
    c = rows(state.cups).find(x => (!x.mode || x.mode === mode) && x.status === "waiting" && x.size === size &&
      rows(x.players).length < size && rows(x.players).every(p => similar(entry,p.entry)));
    if (!c) c = state.cups[id] = { id,size,mode,status:"waiting",deadline:now+WAIT,players:{} };
  } else if (mode === MODE.scheduled) {
    if (!safeId(body.eventId)) fail("invalid_schedule",400);
    const event = catalog(state, now).find(e=>e.id===body.eventId);
    if (!event?.registrationOpen) fail("registration_closed");
    size = event.size;
    c = rows(state.cups).find(x=>x.mode===mode && x.eventId===event.id && x.status==="waiting" &&
      rows(x.players).length<size && rows(x.players).every(p=>similar(entry,p.entry)));
    if (!c) c = state.cups[id] = { id,size,mode,eventId:event.id,title:event.title,startsAt:event.startsAt,
      status:"waiting",deadline:event.startsAt,players:{} };
  } else if (mode === MODE.private) {
    if (body.code) {
      const code=String(body.code).trim().toUpperCase();
      if (!/^[A-Z0-9]{6}$/.test(code)) fail("bad_code",400);
      c=rows(state.cups).find(x=>x.mode===mode && x.code===code && x.status==="waiting");
      if (!c || rows(c.players).length>=c.size) fail("private_not_found");
    } else {
      if (!PRIVATE_SIZES.includes(size)) fail("bad_size",400);
      if (rows(state.cups).some(x=>x.code===privateCode && x.status==="waiting")) fail("try_again");
      c=state.cups[id]={id,size,mode,code:privateCode,host:owner,status:"waiting",deadline:now+PRIVATE_WAIT,players:{}};
    }
  } else fail("bad_mode",400);
  c.season ||= seasonOf(c.startsAt || now);
  c.players ||= {};
  c.players[owner] = { entry, profile: Math.max(1, Math.min(9999, Math.floor(Number(body.profile) || 1))) };
  state.index[owner] = c.id;
  if (c.mode !== MODE.scheduled && rows(c.players).length===c.size) begin(c,Object.keys(c.players),now);
}
export function leaveWaiting(state: Row,c: Row,owner: string,now: number) {
  if (c.status!=="waiting") return;
  if (c.mode===MODE.private && c.host===owner) { cancel(c,now,"host_cancelled"); return; }
  delete c.players[owner]; delete state.index[owner];
  if (!rows(c.players).length) delete state.cups[c.id];
}
export function cancelEvent(state: Row, id: string, now: number) {
  if (!safeId(id)) fail("invalid_schedule",400);
  state.cancelledEvents ||= {}; state.cancelledEvents[id] = now;
  if (state.events?.[id]) state.events[id].cancelled = true;
  for (const c of rows(state.cups)) if (c.eventId===id && active(c)) cancel(c,now,"admin_cancelled");
}
