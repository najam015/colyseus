/**
 * Friends, step 1 (fort_conquer docs/MULTIPLAYER-ACCOUNTS-PLAN.md, "Phase 0"):
 * friend codes, requests and friend lists. No sign-in.
 *
 * WHO a player is: each game profile makes its own random `id` and `secret`
 * the first time it opens Friends (game core/Friends.js) and keeps both in
 * its save, so the existing Firebase backup brings them back after a
 * reinstall. The first call with an id registers it with the secret's hash;
 * every later call must carry the same secret. The id is what friend lists
 * hold, and lists never carry the secret, so knowing somebody's id (or
 * code) is not enough to act as them. It is still not a verified account —
 * that is the accounts phase.
 *
 * Every call answers with the caller's whole state (`StateReply`), so the
 * phone simply replaces what it shows.
 */
import { createHash } from "node:crypto";
import type { SocialStore, PlayerRecord, Patch } from "./SocialStore.ts";

/** The most friends a player may have (asked for, 2026-12-23: 100; it
 *  was 30 from 2026-12-18). A request or accept past it is answered my_list_full /
 *  their_list_full, which every app already shows. A player who already
 *  has more keeps them all, and can add no one until they are under it. */
export const MAX_FRIENDS = 100;
export const MAX_INBOX = 50;
export const MAX_OUTBOX = 50;
export const NAME_MAX = 24;
/** 8 characters, no 0/O/1/I/L so a code read aloud cannot be misheard. */
export const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const CODE_LENGTH = 8;

const ID_RE = /^[A-Za-z0-9_-]{16,40}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{24,64}$/;

export type Outcome =
  | "ok" | "sent" | "accepted" | "declined" | "removed"
  | "not_found" | "self" | "already_friends" | "already_sent"
  | "my_list_full" | "their_list_full" | "their_inbox_full" | "too_many_sent";

export interface Card { id: string; name: string; avatar: number; level: number; stage: number; seenAt: number; at: number }
export interface StateReply { outcome: Outcome; code: string; friends: Card[]; incoming: Card[]; outgoing: Card[] }

export class SocialError extends Error {
  status: number;
  reason: string;
  constructor(status: number, reason: string) { super(reason); this.status = status; this.reason = reason; }
}

export interface Profile { name?: unknown; avatar?: unknown; level?: unknown; stage?: unknown }

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const int = (v: unknown, lo: number, hi: number, dflt: number) =>
  (typeof v === "number" && Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : dflt);
export const cleanName = (v: unknown) =>
  String(v ?? "").replace(/\p{C}/gu, "").trim().slice(0, NAME_MAX) || "Player";
/** What a player typed as a code: case, spaces and dashes forgiven. */
export const normalizeCode = (v: unknown) => String(v ?? "").toUpperCase().replace(/[\s-]/g, "");

export class Social {
  store: SocialStore;
  now: () => number;
  rand: () => number;
  /** Told who a change touched (`ids`) and who made it (`by`), after it is
   *  stored: the live `fc_social` room (SocialRoom.ts) passes it on to their
   *  open apps. Never awaited, never allowed to fail a call. */
  notify: (ids: string[], by: string) => void = () => {};
  constructor(store: SocialStore, now: () => number = Date.now, rand: () => number = Math.random) {
    this.store = store; this.now = now; this.rand = rand;
  }

  /** Checks the id and secret; registers a new id. Returns its record. */
  async #auth(id: unknown, secret: unknown, profile: Profile = {}): Promise<[string, PlayerRecord]> {
    if (typeof id !== "string" || !ID_RE.test(id)) throw new SocialError(400, "bad_id");
    if (typeof secret !== "string" || !SECRET_RE.test(secret)) throw new SocialError(400, "bad_secret");
    let rec = await this.store.player(id);
    if (rec && rec.secretHash !== hash(secret)) throw new SocialError(403, "wrong_secret");
    const card = {
      name: cleanName(profile.name ?? rec?.name),
      avatar: int(profile.avatar ?? rec?.avatar, 1, 999, 1),
      level: int(profile.level ?? rec?.level, 1, 1e6, 1),
      stage: int(profile.stage ?? rec?.stage, 1, 1e6, 1),
      seenAt: this.now(),
    };
    if (!rec) {
      const code = await this.#newCode(id);
      rec = { secretHash: hash(secret), code, ...card };
      await this.store.update({ [`players/${id}`]: rec });
    } else {
      rec = { ...rec, ...card };
      await this.store.update({
        [`players/${id}/name`]: card.name, [`players/${id}/avatar`]: card.avatar,
        [`players/${id}/level`]: card.level, [`players/${id}/stage`]: card.stage,
        [`players/${id}/seenAt`]: card.seenAt,
      });
    }
    return [id, rec];
  }

  async #newCode(id: string): Promise<string> {
    for (let tries = 0; tries < 20; tries++) {
      let code = "";
      for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[Math.floor(this.rand() * CODE_ALPHABET.length)];
      if (await this.store.claimCode(code, id)) return code;
    }
    throw new SocialError(500, "no_code");
  }

  async #state(id: string, rec: PlayerRecord, outcome: Outcome): Promise<StateReply> {
    const [friends, inbox, outbox] = await Promise.all([
      this.store.map(`friends/${id}`), this.store.map(`inbox/${id}`), this.store.map(`outbox/${id}`),
    ]);
    const ids = [...new Set([...Object.keys(friends), ...Object.keys(inbox), ...Object.keys(outbox)])];
    const recs = await this.store.players(ids);
    const cards = (m: Record<string, number>) => Object.entries(m)
      .filter(([fid]) => recs[fid])
      .map(([fid, at]) => {
        const r = recs[fid];
        return { id: fid, name: r.name, avatar: r.avatar, level: r.level, stage: r.stage, seenAt: r.seenAt, at };
      })
      .sort((a, b) => b.at - a.at);
    return { outcome, code: rec.code, friends: cards(friends), incoming: cards(inbox), outgoing: cards(outbox) };
  }

  #tell(ids: string[], by: string) {
    try { this.notify(ids, by); } catch (err) { console.warn("[social] notify failed:", err); }
  }

  /** The ids of `id`'s friends (for presence: whose status they see). */
  async friendIds(id: string): Promise<string[]> {
    return Object.keys(await this.store.map(`friends/${id}`));
  }

  /** Registers / refreshes the caller's card; their state. */
  async hello(id: unknown, secret: unknown, profile?: Profile): Promise<StateReply> {
    const [me, rec] = await this.#auth(id, secret, profile);
    return this.#state(me, rec, "ok");
  }

  /** Sends a friend request to player `to` (their id — from an arena
   *  opponent's profile, the game's only way in now), or to the owner of
   *  `code`; or accepts theirs. */
  async request(id: unknown, secret: unknown, code: unknown, to?: unknown): Promise<StateReply> {
    const [me, rec] = await this.#auth(id, secret);
    if (to != null && (typeof to !== "string" || !ID_RE.test(to))) throw new SocialError(400, "bad_to");
    const typed = normalizeCode(code);
    // an empty or malformed code is nobody's (an empty one would read the
    // whole codes/ table from Firebase)
    const codeOk = typed.length === CODE_LENGTH && [...typed].every((ch) => CODE_ALPHABET.includes(ch));
    const target = to != null ? (to as string) : codeOk ? await this.store.codeOwner(typed) : null;
    if (!target || !(await this.store.player(target))) return this.#state(me, rec, "not_found");
    if (target === me) return this.#state(me, rec, "self");
    const [mine, theirs, myIn, myOut, theirIn] = await Promise.all([
      this.store.map(`friends/${me}`), this.store.map(`friends/${target}`),
      this.store.map(`inbox/${me}`), this.store.map(`outbox/${me}`), this.store.map(`inbox/${target}`),
    ]);
    if (mine[target]) return this.#state(me, rec, "already_friends");
    if (Object.keys(mine).length >= MAX_FRIENDS) return this.#state(me, rec, "my_list_full");
    if (Object.keys(theirs).length >= MAX_FRIENDS) return this.#state(me, rec, "their_list_full");
    // they already asked me: adding them back is accepting
    if (myIn[target]) {
      await this.store.update(this.#befriend(me, target));
      this.#tell([me, target], me);
      return this.#state(me, rec, "accepted");
    }
    if (myOut[target]) return this.#state(me, rec, "already_sent");
    if (Object.keys(myOut).length >= MAX_OUTBOX) return this.#state(me, rec, "too_many_sent");
    if (Object.keys(theirIn).length >= MAX_INBOX) return this.#state(me, rec, "their_inbox_full");
    const at = this.now();
    await this.store.update({ [`outbox/${me}/${target}`]: at, [`inbox/${target}/${me}`]: at });
    this.#tell([me, target], me);
    return this.#state(me, rec, "sent");
  }

  /** Accepts or declines the request `from` sent the caller. */
  async respond(id: unknown, secret: unknown, from: unknown, accept: unknown): Promise<StateReply> {
    const [me, rec] = await this.#auth(id, secret);
    if (typeof from !== "string" || !ID_RE.test(from)) throw new SocialError(400, "bad_from");
    const inbox = await this.store.map(`inbox/${me}`);
    if (!inbox[from]) return this.#state(me, rec, "not_found");
    if (accept !== true) {
      await this.store.update({ [`inbox/${me}/${from}`]: null, [`outbox/${from}/${me}`]: null });
      this.#tell([me, from], me);
      return this.#state(me, rec, "declined");
    }
    const [mine, theirs] = await Promise.all([this.store.map(`friends/${me}`), this.store.map(`friends/${from}`)]);
    if (Object.keys(mine).length >= MAX_FRIENDS) return this.#state(me, rec, "my_list_full");
    if (Object.keys(theirs).length >= MAX_FRIENDS) return this.#state(me, rec, "their_list_full");
    await this.store.update(this.#befriend(me, from));
    this.#tell([me, from], me);
    return this.#state(me, rec, "accepted");
  }

  /** Ends a friendship, or takes back a request the caller sent — whichever there is. */
  async remove(id: unknown, secret: unknown, other: unknown): Promise<StateReply> {
    const [me, rec] = await this.#auth(id, secret);
    if (typeof other !== "string" || !ID_RE.test(other)) throw new SocialError(400, "bad_other");
    await this.store.update({
      [`friends/${me}/${other}`]: null, [`friends/${other}/${me}`]: null,
      [`outbox/${me}/${other}`]: null, [`inbox/${other}/${me}`]: null,
    });
    this.#tell([me, other], me);
    return this.#state(me, rec, "removed");
  }

  /** Whether `secret` is `id`'s (a phone proving an identity is its own). */
  async owns(id: unknown, secret: unknown): Promise<boolean> {
    if (typeof id !== "string" || !ID_RE.test(id) || typeof secret !== "string" || !SECRET_RE.test(secret)) return false;
    const rec = await this.store.player(id);
    return !!rec && rec.secretHash === hash(secret);
  }

  /**
   * Removes these identities from friends altogether (their account was
   * deleted, src/account): each one's record and friend code, its friends
   * list and requests, and its place in every other player's list and
   * requests. Those players are told, so their open lists drop it at once.
   * Trusted: the caller has checked the ids are the account's. Idempotent.
   * Returns how many identities had a record.
   */
  async forget(ids: string[]): Promise<number> {
    const mine = [...new Set(ids.filter((id) => typeof id === "string" && ID_RE.test(id)))];
    if (!mine.length) return 0;
    const patch: Patch = {};
    const touched = new Set<string>();
    let found = 0;
    for (const id of mine) {
      const [rec, friends, inbox, outbox] = await Promise.all([
        this.store.player(id), this.store.map(`friends/${id}`), this.store.map(`inbox/${id}`), this.store.map(`outbox/${id}`),
      ]);
      if (rec) {
        found++;
        if (rec.code && (await this.store.codeOwner(rec.code)) === id) patch[`codes/${rec.code}`] = null;
      }
      patch[`players/${id}`] = null;
      patch[`friends/${id}`] = null;
      patch[`inbox/${id}`] = null;
      patch[`outbox/${id}`] = null;
      // its push registration and log (Push.ts)
      patch[`push/${id}`] = null;
      patch[`pushLog/${id}`] = null;
      patch[`pushChallenge/${id}`] = null;
      for (const f of Object.keys(friends)) { patch[`friends/${f}/${id}`] = null; touched.add(f); }
      for (const from of Object.keys(inbox)) { patch[`outbox/${from}/${id}`] = null; touched.add(from); }
      for (const to of Object.keys(outbox)) { patch[`inbox/${to}/${id}`] = null; touched.add(to); }
    }
    // one update; Firebase refuses a path together with one inside it (two
    // forgotten ids that were friends), and the outer one covers the inner
    const paths = Object.keys(patch);
    for (const p of paths) if (paths.some((q) => q !== p && p.startsWith(`${q}/`))) delete patch[p];
    await this.store.update(patch);
    for (const id of mine) touched.delete(id);
    if (touched.size) for (const id of mine) this.#tell([...touched], id);
    return found;
  }

  /** Both sides of a friendship, and the requests between them cleared. */
  #befriend(a: string, b: string): Patch {
    const since = this.now();
    return {
      [`friends/${a}/${b}`]: since, [`friends/${b}/${a}`]: since,
      [`inbox/${a}/${b}`]: null, [`outbox/${b}/${a}`]: null,
      [`inbox/${b}/${a}`]: null, [`outbox/${a}/${b}`]: null,
    };
  }
}
