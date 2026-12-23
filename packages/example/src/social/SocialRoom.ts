/**
 * Friends, step B (fort_conquer docs/MULTIPLAYER-ACCOUNTS-PLAN.md): PRESENCE.
 * Every open Fort Conquerors app that has a friends identity sits in an
 * `fc_social` room while it is in the foreground, and so its friends see it
 * as Online or In battle, live; an app that is not here is Offline (the
 * bot and older apps always are, so the bot is never told apart).
 *
 *   join options   { id, secret, profile, proto }   the same id + secret as
 *                  POST /social/* (a wrong secret is refused at join)
 *   room → client  "state"     the friends state, as POST /social/hello gives it
 *                  "presence"  { [friendId]: { s, at } } every friend's status
 *                              (after join, and after the list changed)
 *                  "st"        { id, s, at } one friend's status changed
 *                  "hb"        1, every PING_MS: the link is alive
 *                  "state"     again after any change to their friends or
 *                              requests (by them or anybody else): the lists, pushed
 *                  "changed"   somebody else changed this player's friends or
 *                              requests: ask POST /social/hello again
 *                  "invite"    { from, name, avatar, level, code, prize }
 *                              a friend challenges this player to their room
 *                  "invite_reply" { from, code, answer } the answer to this
 *                              player's challenge: accepted | declined |
 *                              expired | offline (from the server: nobody
 *                              to ask)
 *   client → room  "status"    "online" | "playing"
 *                  "invite"    { to, code, prize? } challenge friend `to` to
 *                              friend room `code` (6 digits, already open)
 *                  "invite_reply" { to, code, answer } answer `to`'s challenge
 *                  "challenge_push" { to } challenge friend `to`, who is
 *                              offline: a "{name} challenged you" push (Push.ts),
 *                              no room; answered "challenge_push_reply"
 *                              { to, result: sent | not_sent | online }
 *
 * Statuses live in Colyseus presence (in memory now; Redis presence makes
 * them span processes later), NEVER in Firebase: the free plan allows only
 * 100 simultaneous database connections and this changes every few seconds.
 * Each entry carries the time it was last confirmed; rooms re-confirm their
 * members every HEARTBEAT_MS and an entry older than STALE_MS reads as
 * offline, so a crash (or a dev-mode restart that restores presence) can
 * never leave anybody Online for good.
 *
 * Several rooms share the work: `joinOrCreate` fills one up to maxClients,
 * then opens the next. A status change is published on the player's topic;
 * each room subscribes once per topic that any of its members watches.
 */
import { Room, type Client, type Presence, ServerError, CloseCode } from "@colyseus/core";
import { cleanName, type Social } from "./Social.ts";
import type { FriendPush } from "./Push.ts";

export const SOCIAL_PROTO = 1;
export const STATUSES = ["online", "playing"] as const;
export type Status = (typeof STATUSES)[number] | "offline";
export const HEARTBEAT_MS = 60_000;
export const STALE_MS = 150_000;
/** Every open app hears "hb" this often, so it can tell a connection that
 *  died without a close (a phone changing network, a WebView frozen behind
 *  an ad) from a quiet one, and join again. The app arms its check only
 *  after its first "hb", so an older server never trips it. */
export const PING_MS = 20_000;
/** A dropped app's window to come back before its friends see it offline. */
export const RECONNECT_SECONDS = 20;

const STATUS_KEY = "fc_social:status";
/** Challenges one app may send: a burst, then one per INVITE_GAP_MS. */
export const INVITE_BURST = 5;
export const INVITE_GAP_MS = 6_000;
export const ANSWERS = ["accepted", "declined", "expired"] as const;
const ROOM_CODE_RE = /^\d{6}$/;
const cleanPrize = (p: any) =>
  p && (p.currency === "coins" || p.currency === "crystals") && Number.isInteger(p.amount) && p.amount > 0 && p.amount <= 1e7
    ? { currency: p.currency, amount: p.amount } : null;
const int = (v: unknown, lo: number, hi: number, dflt: number) =>
  (typeof v === "number" && Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : dflt);
export const statusTopic = (id: string) => `fc_social:st:${id}`;
export const eventTopic = (id: string) => `fc_social:ev:${id}`;

interface Entry { s: Status; at: number; sid: string }

/** Statuses in presence: read, set, clear, publish. No room needed (tests). */
export class PresenceHub {
  presence: Presence;
  now: () => number;
  constructor(presence: Presence, now: () => number = Date.now) { this.presence = presence; this.now = now; }

  async #entry(id: string): Promise<Entry | null> {
    try {
      const raw = await this.presence.hget(STATUS_KEY, id);
      const e = raw ? JSON.parse(raw) : null;
      return e && this.now() - e.at < STALE_MS ? e : null;
    } catch { return null; }
  }

  /** `{ s, at }` for each id: offline (and `at` 0) when not here. */
  async statuses(ids: string[]): Promise<Record<string, { s: Status; at: number }>> {
    const out: Record<string, { s: Status; at: number }> = {};
    const entries = await Promise.all(ids.map((id) => this.#entry(id)));
    ids.forEach((id, i) => { const e = entries[i]; out[id] = e ? { s: e.s, at: e.at } : { s: "offline", at: 0 }; });
    return out;
  }

  /** `id` is `s`, from connection `sid` (the latest connection wins). */
  async set(id: string, sid: string, s: Status, { publish = true } = {}) {
    const at = this.now();
    await this.presence.hset(STATUS_KEY, id, JSON.stringify({ s, at, sid }));
    if (publish) this.presence.publish(statusTopic(id), { id, s, at });
  }

  /** Connection `sid` of `id` has gone: offline, unless a newer one took over. */
  async clear(id: string, sid: string) {
    const raw = await this.presence.hget(STATUS_KEY, id).catch(() => null);
    const e = raw ? JSON.parse(raw) : null;
    if (e && e.sid !== sid && this.now() - e.at < STALE_MS) return;
    await this.presence.hdel(STATUS_KEY, id);
    this.presence.publish(statusTopic(id), { id, s: "offline", at: this.now() });
  }

  /** Tells `ids`' open apps that `by` changed their friends or requests. */
  changed(ids: string[], by: string) {
    for (const id of new Set(ids)) this.presence.publish(eventTopic(id), { by });
  }
}

interface Member {
  id: string; secret: string; status: Status; friends: Set<string>;
  /** What a challenge shows of this player. */
  card: { name: string; avatar: number; level: number };
  /** Challenges left in the burst, refilled one per INVITE_GAP_MS. */
  tokens: number; tokensAt: number;
}

let social: Promise<Social> | null = null;
/** app.config.ts hands the rooms the Social the HTTP routes use. */
export function setRoomSocial(s: Promise<Social>) { social = s; }
let push: Promise<FriendPush> | null = null;
/** …and the friends' push notifications (Push.ts). */
export function setRoomPush(p: Promise<FriendPush>) { push = p; }

export class SocialRoom extends Room {
  maxClients = 500;
  seatReservationTimeout = 60;
  private hub!: PresenceHub;
  private members = new Map<string, Member>();          // sessionId → member
  /** topic → its one subscription in this room, and each watching member's handler. */
  private topics = new Map<string, { fn: (m: any) => void; handlers: Map<string, (m: any) => void> }>();

  messages = {
    status: (client: Client, s: unknown) => {
      const m = this.members.get(client.sessionId);
      if (!m || !(STATUSES as readonly string[]).includes(s as string) || m.status === s) return;
      m.status = s as Status;
      this.hub.set(m.id, client.sessionId, m.status).catch(() => {});
    },
    /** A challenge: only to a friend, only to an open room's code, rate-limited. */
    invite: async (client: Client, msg: any) => {
      const m = this.members.get(client.sessionId);
      const to = msg?.to, code = String(msg?.code ?? "");
      if (!m || typeof to !== "string" || !m.friends.has(to) || !ROOM_CODE_RE.test(code)) return;
      const refill = Math.floor((Date.now() - m.tokensAt) / INVITE_GAP_MS);
      if (refill > 0) { m.tokens = Math.min(INVITE_BURST, m.tokens + refill); m.tokensAt += refill * INVITE_GAP_MS; }
      if (m.tokens <= 0) return;
      m.tokens--;
      const st = (await this.hub.statuses([to]))[to];
      if (st.s === "offline") { client.send("invite_reply", { from: to, code, answer: "offline" }); return; }
      this.presence.publish(eventTopic(to), { kind: "invite", from: m.id, ...m.card, code, prize: cleanPrize(msg?.prize) });
    },
    /** A challenge to an offline friend: a push, no room (Push.ts#challenged). */
    challenge_push: async (client: Client, msg: any) => {
      const m = this.members.get(client.sessionId);
      const to = msg?.to;
      if (!m || typeof to !== "string" || !m.friends.has(to)) return;
      const reply = (result: string) => client.send("challenge_push_reply", { to, result });
      // the same allowance as challenges
      const refill = Math.floor((Date.now() - m.tokensAt) / INVITE_GAP_MS);
      if (refill > 0) { m.tokens = Math.min(INVITE_BURST, m.tokens + refill); m.tokensAt += refill * INVITE_GAP_MS; }
      if (m.tokens <= 0) return reply("not_sent");
      m.tokens--;
      const st = (await this.hub.statuses([to]))[to];
      if (st?.s && st.s !== "offline") return reply("online");
      if (!push) return reply("not_sent");
      try {
        const out = await (await push).challenged(m.id, m.card.name, to);
        reply(out === "sent" ? "sent" : "not_sent");
      } catch (err: any) {
        console.warn("[push] challenge:", err?.message ?? err);
        reply("not_sent");
      }
    },
    /** The answer to a friend's challenge, passed back to their app. */
    invite_reply: (client: Client, msg: any) => {
      const m = this.members.get(client.sessionId);
      const to = msg?.to, code = String(msg?.code ?? ""), answer = msg?.answer;
      if (!m || typeof to !== "string" || !m.friends.has(to) || !ROOM_CODE_RE.test(code)) return;
      if (!(ANSWERS as readonly string[]).includes(answer)) return;
      this.presence.publish(eventTopic(to), { kind: "reply", from: m.id, code, answer });
    },
  };

  onCreate() {
    this.hub = new PresenceHub(this.presence);
    this.autoDispose = true;
    this.clock.setInterval(() => this.heartbeat(), HEARTBEAT_MS);
    this.clock.setInterval(() => this.broadcast("hb", 1), PING_MS);
    this.publishCount();
  }

  async onAuth(_client: Client, options: any) {
    if (!social) throw new ServerError(503, "unavailable");
    if (Number(options?.proto) !== SOCIAL_PROTO) throw new ServerError(400, "bad_proto");
    try {
      const state = await (await social).hello(options?.id, options?.secret, options?.profile);
      return { id: options.id as string, secret: options.secret as string, state };
    } catch (err: any) {
      throw new ServerError(err?.status ?? 500, err?.reason ?? "error");
    }
  }

  async onJoin(client: Client, options: any) {
    const { id, secret, state } = client.auth as { id: string; secret: string; state: any };
    const p = options?.profile ?? {};
    const m: Member = {
      id, secret, status: "online", friends: new Set(),
      card: { name: cleanName(p.name), avatar: int(p.avatar, 1, 999, 1), level: int(p.level, 1, 1e6, 1) },
      tokens: INVITE_BURST, tokensAt: Date.now(),
    };
    this.members.set(client.sessionId, m);
    this.watch(client.sessionId, eventTopic(id), (ev) => this.onChanged(client.sessionId, ev));
    client.send("state", state);
    client.send("hb", 1);           // arms the app's liveness check at once
    // offline until now (not a reconnect, not a second connection): their
    // friends who are not in the game are told (Push.ts, never awaited)
    const wasHere = (await this.hub.statuses([id]).catch(() => ({} as Record<string, { s: Status }>)))[id]?.s !== "offline";
    await this.hub.set(id, client.sessionId, "online");
    if (!wasHere && push) {
      const friendIds = (state.friends ?? []).map((c: any) => c.id).filter((f: unknown): f is string => typeof f === "string");
      push.then((p) => p.cameOnline(id, m.card.name, friendIds)).catch((err) => console.warn("[push]", err?.message ?? err));
    }
    await this.follow(client.sessionId, state.friends.map((c: any) => c.id));
    this.publishCount();
  }

  onDrop(client: Client) {
    // still Online to friends meanwhile: a phone on a bad link comes back
    this.allowReconnection(client, RECONNECT_SECONDS).catch(() => {});
  }

  onLeave(client: Client, _code: CloseCode) {
    const m = this.members.get(client.sessionId);
    if (!m) return;
    this.members.delete(client.sessionId);
    for (const topic of [...this.topics.keys()]) this.unwatch(client.sessionId, topic);
    this.hub.clear(m.id, client.sessionId).catch(() => {});
    this.publishCount();
  }

  onDispose() {
    for (const [topic, t] of this.topics) this.presence.unsubscribe(topic, t.fn);
    this.topics.clear();
  }

  /** Follows exactly `ids` (a friend list) for member `sid`, and sends their statuses. */
  private async follow(sid: string, ids: string[]) {
    const m = this.members.get(sid);
    if (!m) return;
    const next = new Set(ids);
    for (const old of m.friends) if (!next.has(old)) this.unwatch(sid, statusTopic(old));
    for (const fid of next) if (!m.friends.has(fid)) this.watch(sid, statusTopic(fid), (st) => this.sendTo(sid, "st", st));
    m.friends = next;
    this.sendTo(sid, "presence", await this.hub.statuses([...next]));
  }

  /** Something for member `sid`: a challenge, an answer to theirs, or a
   *  change to their friends or requests (maybe their own). */
  private async onChanged(sid: string, ev: any) {
    const m = this.members.get(sid);
    if (!m) return;
    if (ev?.kind === "invite") {
      // from a friend still (the list may have changed since it was sent)
      if (m.friends.has(ev.from)) { const { kind, ...invite } = ev; this.sendTo(sid, "invite", invite); }
      return;
    }
    if (ev?.kind === "reply") {
      if (m.friends.has(ev.from)) this.sendTo(sid, "invite_reply", { from: ev.from, code: ev.code, answer: ev.answer });
      return;
    }
    /* The new lists go down this socket at once ("state", as on join), so
     * both phones show an accept / decline / remove live, with no HTTP
     * round trip; "changed" stays for apps that only know to fetch them. */
    try {
      const state = await (await social!).hello(m.id, m.secret);
      if (!this.members.has(sid)) return;
      this.sendTo(sid, "state", state);
      await this.follow(sid, state.friends.map((c: any) => c.id));
    } catch {
      try { await this.follow(sid, await (await social!).friendIds(m.id)); } catch { /* next change retries */ }
    }
    if (ev?.by !== m.id) this.sendTo(sid, "changed", true);
  }

  private watch(sid: string, topic: string, handler: (m: any) => void) {
    let t = this.topics.get(topic);
    if (!t) {
      const handlers = new Map<string, (m: any) => void>();
      t = { handlers, fn: (msg: any) => { for (const h of handlers.values()) h(msg); } };
      this.topics.set(topic, t);
      this.presence.subscribe(topic, t.fn);
    }
    t.handlers.set(sid, handler);
  }

  private unwatch(sid: string, topic: string) {
    const t = this.topics.get(topic);
    if (!t || !t.handlers.delete(sid)) return;
    if (t.handlers.size === 0) { this.presence.unsubscribe(topic, t.fn); this.topics.delete(topic); }
  }

  private sendTo(sid: string, type: string, msg: unknown) {
    this.clients.find((c) => c.sessionId === sid)?.send(type, msg);
  }

  /** Re-confirms every member's status (without telling anyone: nothing changed). */
  private heartbeat() {
    for (const [sid, m] of this.members) this.hub.set(m.id, sid, m.status, { publish: false }).catch(() => {});
  }

  private publishCount() {
    this.setMetadata({ status: `${this.members.size} online` }).catch(() => {});
  }
}
