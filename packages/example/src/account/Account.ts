/**
 * Fort Conquerors' accounts: optional sign-in with Google (Android) or Apple
 * (iOS) — plan: fort_conquer docs/SIGN-IN-PLAN.md. The app signs in with the
 * phone's own sheet and sends us the provider's ID token once; we check it
 * (verify.ts), find or make the account, and hand the phone OUR session
 * token. The phone never talks to Firebase.
 *
 * A SESSION NEVER EXPIRES (asked for, 2026-12-21: signed in until the player
 * signs out or uninstalls). It ends only when the player signs out on that
 * phone (that session), or deletes the account (all of them). We keep only
 * its sha256.
 *
 * The account's cloud copy is the backup's own layout under the owner key
 * `a_{accId}` (pgPlayers/a_{accId}, src/backup) — so tools/report and support
 * grants work on it as on a Play Games id. A phone can reach it only with
 * the session (backup/routes.ts refuses an `a_` id sent as `player`).
 *
 * Firebase (server-written only; the rules deny clients everything):
 *   accounts/{accId}                 { createdAt, lastSeenAt, owner, providers: { google|apple: { sub, email, name, linkedAt, refreshToken? } }, sessions: { [hash]: true } }
 *   accountIndex/{provider}/{subKey} accId
 *   accountSessions/{hash}           { accId, provider, platform, createdAt }
 *   accountSnapshots/{accId}/{time}  the game set aside when a player chose between two (30 days)
 *
 * MOVED, NOT COPIED (asked for, 2026-12-21): once a phone's game is in the
 * account, the phone asks `release` to remove its old Play Games record
 * (pgPlayers/{playGamesId}). Only the SAME game is removed — the same
 * lineage, or (a record from before lineage) the account's copy names that
 * Play Games id — and only when the account's copy is at least as far on;
 * the account's copy is written in the same update that removes it, so
 * there is never a moment with neither. Anything else answers 409 and the
 * record stays.
 */
import { createHash, randomBytes } from "node:crypto";
import type { BackupDb, Backup } from "../backup/Backup.ts";
import { TokenVerifier, VerifyError, type Provider } from "./verify.ts";
import { appleRefreshToken, appleRevoke, type AppleConfig } from "./apple.ts";

export class AccountError extends Error {
  status: number;
  reason: string;
  constructor(status: number, reason: string) { super(reason); this.status = status; this.reason = reason; }
}

/** How long a set-aside game is kept. */
export const SNAPSHOT_KEEP_MS = 30 * 24 * 3_600_000;
/** The largest set-aside game we take from a phone (its JSON). */
export const MAX_SNAPSHOT_CHARS = 3_000_000;
const SESSION_RE = /^s1\.[A-Za-z0-9_-]{43}$/;
const PLATFORMS = ["android", "ios"];
const RECORD_RE = /^(device|profiles\/p[1-9][0-9]?)$/;

const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const hashOf = (session: string) => createHash("sha256").update(session).digest("hex");
/** A provider's id as a database key (Apple's contain dots). */
const subKey = (sub: string) => b64url(Buffer.from(sub, "utf8"));
export const ownerOf = (accId: string) => `a_${accId}`;
/** A Play Games player id (as src/backup checks it). */
const PLAYER_RE = /^[A-Za-z0-9_:-]{4,64}$/;
/** A backup record's whole save, parsed (null when it has none). */
const parseSave = (rec: any) => { try { return JSON.parse(rec?.save ?? "null"); } catch { return null; } };
/** A backup's furthest profile: [highest stage, battles fought]. */
function furthest(backup: any): [number, number] {
  let best: [number, number] = [0, 0];
  for (const rec of Object.values<any>(backup?.profiles ?? {})) {
    const s = rec?.summary ?? {};
    const p: [number, number] = [s.highestStage ?? s.stage ?? 1, (s.battlesWon ?? 0) + (s.battlesLost ?? 0)];
    if (progressAhead(p, best)) best = p;
  }
  return best;
}
/** The friends identities (src/social) in a backup's profile saves. */
export function friendIdsOf(backup: any): string[] {
  const out: string[] = [];
  for (const rec of Object.values<any>(backup?.profiles ?? {})) {
    const id = parseSave(rec)?.social?.id;
    if (typeof id === "string") out.push(id);
  }
  return out;
}
const progressAhead = (a: [number, number], b: [number, number]) => a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);

export interface PublicAccount {
  id: string;
  provider: Provider;
  name: string | null;
  email: string | null;
  createdAt: number;
}

interface Cipher { seal(t: string): string; open(t: string): string }

export class Accounts {
  db: BackupDb;
  verifier: TokenVerifier;
  backup: Backup | null;
  apple: AppleConfig | null;
  cipher: Cipher | null;
  now: () => number;
  /** session hash → { accId, provider } (or null: known not to exist). */
  cache = new Map<string, { accId: string; provider: Provider } | null>();
  seenToday = new Map<string, number>();

  /** Friends (src/social), set once both are ready (app.config.ts): an
   *  account's friends identities go with it when it is deleted. */
  social: { owns(id: unknown, secret: unknown): Promise<boolean>; forget(ids: string[]): Promise<number> } | null = null;

  constructor({ db, verifier, backup = null, apple = null, cipher = null, now = Date.now }:
    { db: BackupDb; verifier: TokenVerifier; backup?: Backup | null; apple?: AppleConfig | null; cipher?: Cipher | null; now?: () => number }) {
    this.db = db; this.verifier = verifier; this.backup = backup;
    this.apple = apple; this.cipher = cipher; this.now = now;
  }

  /** Which providers this server accepts. */
  providers(): Provider[] { return (["google", "apple"] as Provider[]).filter((p) => this.verifier.enabled(p)); }

  /** Signs in: checks the token, finds or makes the account, starts a session. */
  async signIn(b: any): Promise<{ session: string; account: PublicAccount; isNew: boolean }> {
    const provider = b?.provider as Provider;
    let who;
    try {
      who = await this.verifier.verify(provider, b?.idToken, { rawNonce: b?.nonce });
    } catch (err) {
      if (err instanceof VerifyError) throw new AccountError(err.reason === "unavailable" ? 503 : 401, err.reason);
      throw err;
    }
    const platform = PLATFORMS.includes(b?.platform) ? b.platform : "unknown";
    const now = this.now();
    const indexPath = `accountIndex/${provider}/${subKey(who.sub)}`;
    let accId: string | null = await this.db.get(indexPath);
    let account = accId ? await this.db.get(`accounts/${accId}`) : null;
    const isNew = !account;
    if (!account) {
      accId = b64url(randomBytes(15));   // 20 characters
      account = { createdAt: now, owner: ownerOf(accId), providers: {}, sessions: {} };
    }
    const prev = account.providers?.[provider] ?? {};
    // Apple sends the name and email only the first time: keep what we have
    const link: Record<string, unknown> = {
      sub: who.sub,
      email: who.email ?? prev.email ?? null,
      name: (typeof b?.name === "string" && b.name.trim() ? b.name.trim().slice(0, 80) : null) ?? who.name ?? prev.name ?? null,
      linkedAt: prev.linkedAt ?? now,
    };
    if (prev.refreshToken) link.refreshToken = prev.refreshToken;
    if (provider === "apple" && typeof b?.authCode === "string" && b.authCode && this.apple && this.cipher) {
      try {
        const token = await appleRefreshToken(this.apple, b.authCode);
        if (token) link.refreshToken = this.cipher.seal(token);
      } catch (err) { console.warn("[account] apple code exchange failed:", (err as any)?.message ?? err); }
    }
    const session = `s1.${b64url(randomBytes(32))}`;
    const hash = hashOf(session);
    await this.db.update({
      [indexPath]: accId,
      [`accounts/${accId}/createdAt`]: account.createdAt,
      [`accounts/${accId}/owner`]: account.owner ?? ownerOf(accId!),
      [`accounts/${accId}/lastSeenAt`]: now,
      [`accounts/${accId}/providers/${provider}`]: link,
      [`accounts/${accId}/sessions/${hash}`]: true,
      [`accountSessions/${hash}`]: { accId, provider, platform, createdAt: now },
    });
    this.cache.set(hash, { accId: accId!, provider });
    return { session, isNew, account: { id: accId!, provider, name: link.name as string | null, email: link.email as string | null, createdAt: account.createdAt } };
  }

  /** The account behind a session, or throws 401 `signed_out` when there is none. */
  async resolve(session: unknown): Promise<{ accId: string; provider: Provider }> {
    if (typeof session !== "string" || !SESSION_RE.test(session)) throw new AccountError(401, "signed_out");
    const hash = hashOf(session);
    let hit = this.cache.get(hash);
    if (hit === undefined) {
      const rec = await this.db.get(`accountSessions/${hash}`);
      hit = rec?.accId ? { accId: rec.accId, provider: rec.provider } : null;
      if (this.cache.size > 100_000) this.cache.clear();
      this.cache.set(hash, hit);
    }
    if (!hit) throw new AccountError(401, "signed_out");
    // at most one "last seen" write per account a day
    const day = Math.floor(this.now() / 86_400_000);
    if (this.seenToday.get(hit.accId) !== day) {
      this.seenToday.set(hit.accId, day);
      if (this.seenToday.size > 100_000) this.seenToday.clear();
      void this.db.update({ [`accounts/${hit.accId}/lastSeenAt`]: this.now() }).catch(() => {});
    }
    return hit;
  }

  /** The backup owner key a session writes under. */
  async owner(session: unknown) { return ownerOf((await this.resolve(session)).accId); }

  async me(session: unknown): Promise<{ account: PublicAccount }> {
    const { accId, provider } = await this.resolve(session);
    const acc = await this.db.get(`accounts/${accId}`);
    if (!acc) throw new AccountError(401, "signed_out");
    const link = acc.providers?.[provider] ?? {};
    return { account: { id: accId, provider, name: link.name ?? null, email: link.email ?? null, createdAt: acc.createdAt } };
  }

  /** Ends this phone's session; the account and its cloud copy stay. */
  async signOut(session: unknown) {
    let hit;
    try { hit = await this.resolve(session); } catch { return { ok: true }; }
    const hash = hashOf(session as string);
    await this.db.update({ [`accountSessions/${hash}`]: null, [`accounts/${hit.accId}/sessions/${hash}`]: null });
    this.cache.set(hash, null);
    return { ok: true };
  }

  /** The player chose between their phone's game and the account's: the
   *  one NOT kept is set aside for SNAPSHOT_KEEP_MS (support can bring it
   *  back). `keep: "phone"` sets aside the account's copy (read here);
   *  `keep: "account"` sets aside the phone's `records`, which it sends. */
  async choose(session: unknown, keep: unknown, records: unknown) {
    const { accId } = await this.resolve(session);
    let aside: unknown;
    if (keep === "phone") {
      aside = this.backup ? await this.backup.load(ownerOf(accId)) : await this.db.get(`pgPlayers/${ownerOf(accId)}`);
    } else if (keep === "account") {
      if (!records || typeof records !== "object" || Array.isArray(records)) throw new AccountError(400, "bad_records");
      for (const path of Object.keys(records)) if (!RECORD_RE.test(path)) throw new AccountError(400, "bad_path");
      // stored in the backup's own shape: { device, profiles: { p1 } } —
      // Firebase refuses a key with a "/" in it ("profiles/p1")
      const nested: any = {};
      for (const [path, rec] of Object.entries<any>(records)) {
        if (path === "device") nested.device = rec;
        else (nested.profiles ??= {})[path.slice("profiles/".length)] = rec;
      }
      aside = nested;
    } else throw new AccountError(400, "bad_choice");
    if (aside && JSON.stringify(aside).length > MAX_SNAPSHOT_CHARS) throw new AccountError(413, "too_large");
    const now = this.now();
    const patch: Record<string, unknown> = {};
    if (aside) patch[`accountSnapshots/${accId}/${now}`] = { keep, setAsideAt: now, game: aside };
    const old = (await this.db.get(`accountSnapshots/${accId}`)) ?? {};
    for (const t of Object.keys(old)) if (now - Number(t) > SNAPSHOT_KEEP_MS) patch[`accountSnapshots/${accId}/${t}`] = null;
    if (Object.keys(patch).length) await this.db.update(patch);
    return { ok: true };
  }

  /** Removes the phone's old Play Games record now that its game is the
   *  account's (see the header). `{ ok, removed }`, or 409 `not_same_game`
   *  / `account_behind` when it must stay. */
  async release(session: unknown, player: unknown) {
    const { accId } = await this.resolve(session);
    if (typeof player !== "string" || !PLAYER_RE.test(player) || player.startsWith("a_")) throw new AccountError(400, "bad_player");
    const owner = ownerOf(accId);
    const load = (id: string) => (this.backup ? this.backup.load(id) : this.db.get(`pgPlayers/${id}`));
    const [mine, theirs] = await Promise.all([load(owner), load(player)]);
    if (!theirs) return { ok: true, removed: false };
    if (!mine?.device) throw new AccountError(409, "not_same_game");
    const devA = parseSave(mine.device), devP = parseSave(theirs.device);
    const lineA = devA?.lineage ?? null, lineP = devP?.lineage ?? null;
    const same = lineP ? lineA === lineP : devA?.playGamesId === player;
    if (!same) throw new AccountError(409, "not_same_game");
    if (progressAhead(furthest(theirs), furthest(mine))) throw new AccountError(409, "account_behind");
    // the account's copy, whole, in the same write that removes the old one
    const patch: Record<string, unknown> = { [`pgPlayers/${player}`]: null };
    if (mine.device) patch[`pgPlayers/${owner}/device`] = mine.device;
    for (const [k, rec] of Object.entries<any>(mine.profiles ?? {})) patch[`pgPlayers/${owner}/profiles/${k}`] = rec;
    // nothing still waiting here may bring the old record back
    this.backup?.pending.delete(player);
    this.backup?.pending.delete(owner);
    this.backup?.forget(player);
    this.backup?.forget(owner);
    await this.db.update(patch);
    return { ok: true, removed: true };
  }

  /** Deletes the account: its sign-ins, every session, its cloud copy, its
   *  grants and set-aside games — and revokes Apple's token. The phone keeps
   *  its own game.
   *
   *  Its friends identities go too (src/social: record, friend code, lists,
   *  requests, and its place in other players' lists): every one in the
   *  account's backup, and any the phone sends (`friends: [{ id, secret }]`,
   *  one made since its last upload) whose secret is right. They are
   *  removed FIRST: if that fails nothing is deleted, and the player can
   *  try again. */
  async remove(session: unknown, friends: unknown = null) {
    const { accId } = await this.resolve(session);
    const acc = (await this.db.get(`accounts/${accId}`)) ?? {};
    const owner = acc.owner ?? ownerOf(accId);
    if (this.social) {
      const ids = new Set(friendIdsOf(this.backup ? await this.backup.load(owner) : await this.db.get(`pgPlayers/${owner}`)));
      for (const f of Array.isArray(friends) ? friends.slice(0, 12) : []) {
        if (f && typeof f === "object" && await this.social.owns(f.id, f.secret)) ids.add(f.id);
      }
      try {
        await this.social.forget([...ids]);
      } catch (err) {
        console.error("[account] delete: friends not removed, account kept:", (err as any)?.message ?? err);
        throw new AccountError(503, "unavailable");
      }
    }
    const patch: Record<string, unknown> = {
      [`accounts/${accId}`]: null,
      [`pgPlayers/${owner}`]: null,
      [`pgGrants/${owner}`]: null,
      [`accountSnapshots/${accId}`]: null,
      // its invite code and who joined with it (src/referral); the hashes
      // in referralUsed stay, so a sign-in never claims an invite twice
      [`referrals/${accId}`]: null,
    };
    if (typeof acc.referral?.code === "string") patch[`referralCodes/${acc.referral.code}`] = null;
    for (const [provider, link] of Object.entries<any>(acc.providers ?? {})) {
      if (link?.sub) patch[`accountIndex/${provider}/${subKey(link.sub)}`] = null;
    }
    const hashes = Object.keys(acc.sessions ?? {});
    for (const h of hashes) patch[`accountSessions/${h}`] = null;
    // a backup still waiting to be written must not bring the copy back
    this.backup?.pending.delete(owner);
    this.backup?.forget(owner);
    await this.db.update(patch);
    for (const h of hashes) this.cache.set(h, null);
    const apple = acc.providers?.apple?.refreshToken;
    if (apple && this.apple && this.cipher) {
      try { await appleRevoke(this.apple, this.cipher.open(apple)); }
      catch (err) { console.warn("[account] apple revoke failed:", (err as any)?.message ?? err); }
    }
    return { ok: true };
  }
}
