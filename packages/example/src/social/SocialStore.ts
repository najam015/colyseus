/**
 * Where Fort Conquerors' friends live. Two stores behind one interface:
 *
 *   FirebaseStore — the live one: the game's Firebase Realtime Database,
 *     under `social/`, written with the admin SDK. The database rules give
 *     phones NO access to `social/` at all; only this server reads or
 *     writes it, so a phone can never edit somebody else's list.
 *   MemoryStore   — tests and a local `npm run dev` with no credentials.
 *     Lost on restart.
 *
 * Layout (the same in both):
 *   social/players/{id}         { secretHash, code, name, avatar, level, stage, seenAt }
 *   social/codes/{CODE}         id
 *   social/friends/{id}/{fid}   since (ms)
 *   social/inbox/{id}/{from}    at (ms)    — requests waiting for {id}
 *   social/outbox/{id}/{to}     at (ms)    — requests {id} has sent
 * A request lives in both the sender's outbox and the receiver's inbox, a
 * friendship on both sides; every change that touches both is ONE
 * multi-path update, so the two halves never disagree.
 */

import { adminDatabase } from "../firebaseAdmin.ts";

export interface PlayerRecord {
  secretHash: string;
  code: string;
  name: string;
  avatar: number;
  level: number;
  stage: number;
  seenAt: number;
}

/** A multi-path write: a path → value, `null` deletes. Applied at once. */
export type Patch = Record<string, unknown>;

export interface SocialStore {
  player(id: string): Promise<PlayerRecord | null>;
  /** Several players' records (missing ones are left out). */
  players(ids: string[]): Promise<Record<string, PlayerRecord>>;
  codeOwner(code: string): Promise<string | null>;
  /** Takes `code` for `id` if nobody holds it; false if taken. */
  claimCode(code: string, id: string): Promise<boolean>;
  /** A map at `social/{path}` ({} when empty). */
  map(path: string): Promise<Record<string, number>>;
  /** Applies `patch` (paths relative to `social/`) atomically. */
  update(patch: Patch): Promise<void>;
}

/* ── in memory ──────────────────────────────────────────────────────── */

export class MemoryStore implements SocialStore {
  data: Record<string, any> = {};

  #get(path: string): any {
    return path.split("/").reduce((node, k) => (node == null ? undefined : node[k]), this.data);
  }

  #set(path: string, value: unknown) {
    const keys = path.split("/");
    const last = keys.pop()!;
    let node = this.data;
    for (const k of keys) node = node[k] ??= {};
    if (value === null || value === undefined) delete node[last];
    else node[last] = structuredClone(value);
  }

  async player(id: string) { return structuredClone(this.#get(`players/${id}`) ?? null); }
  async players(ids: string[]) {
    const out: Record<string, PlayerRecord> = {};
    for (const id of ids) { const p = this.#get(`players/${id}`); if (p) out[id] = structuredClone(p); }
    return out;
  }
  async codeOwner(code: string) { return this.#get(`codes/${code}`) ?? null; }
  async claimCode(code: string, id: string) {
    if (this.#get(`codes/${code}`)) return false;
    this.#set(`codes/${code}`, id);
    return true;
  }
  async map(path: string) { return structuredClone(this.#get(path) ?? {}); }
  async update(patch: Patch) { for (const [path, v] of Object.entries(patch)) this.#set(path, v); }
}

/* ── Firebase ───────────────────────────────────────────────────────── */

/**
 * The game's Realtime Database through the admin SDK. Credentials come from
 * the environment (see `socialStoreFromEnv`); nothing is read from disk.
 */
export class FirebaseStore implements SocialStore {
  db: any;
  constructor(db: any) { this.db = db; }

  #ref(path: string) { return this.db.ref(`social/${path}`); }

  async player(id: string) { return (await this.#ref(`players/${id}`).get()).val() ?? null; }
  async players(ids: string[]) {
    const out: Record<string, PlayerRecord> = {};
    const recs = await Promise.all(ids.map((id) => this.player(id)));
    ids.forEach((id, i) => { if (recs[i]) out[id] = recs[i]; });
    return out;
  }
  async codeOwner(code: string) { return (await this.#ref(`codes/${code}`).get()).val() ?? null; }
  async claimCode(code: string, id: string) {
    const r = await this.#ref(`codes/${code}`).transaction((cur: string | null) => (cur == null ? id : undefined));
    return r.committed;
  }
  async map(path: string) { return (await this.#ref(path).get()).val() ?? {}; }
  async update(patch: Patch) { await this.db.ref("social").update(patch); }
}

/** The live store when the server reaches Firebase (src/firebaseAdmin.ts),
 *  else memory: friends still work, but are forgotten on every restart. */
export async function socialStoreFromEnv(): Promise<{ store: SocialStore; kind: "firebase" | "memory" }> {
  const db = await adminDatabase();
  return db ? { store: new FirebaseStore(db), kind: "firebase" } : { store: new MemoryStore(), kind: "memory" };
}
