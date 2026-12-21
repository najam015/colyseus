/**
 * Fort Conquerors' invite and earn (fort_conquer docs/INVITE-PLAN.md): a
 * signed-in player shares a Play link carrying their invite code; a NEW
 * player who signs in and clears stage 1 claims it, and each gets
 * REFERRAL_REWARD crystals, paid as support grants (pgGrants/{owner}) the
 * phones already apply.
 *
 * Abuse is checked here, never on the phone:
 *  - both sides are signed in: a Google / Apple account is verified, a
 *    Play Games id is not (a script could invent any number of them);
 *  - a sign-in counts once, ever: `referralUsed` keeps a hash of each
 *    provider id that claimed, and outlives a deleted account;
 *  - only a new game: an account at most CLAIM_WINDOW_MS old whose furthest
 *    stage is past stage 1 and at most MAX_STAGE;
 *  - never yourself: not your own code, nor a game with the inviter's lineage.
 * There is no cap on how many friends one player may invite (asked for).
 *
 * Firebase (server-written only):
 *   referralCodes/{CODE}              accId
 *   accounts/{accId}/referral         { code, joined }
 *   accounts/{accId}/referredBy       inviter's accId
 *   referrals/{inviterAccId}/{accId}  when they joined
 *   referralUsed/{sha256(provider:sub)} { at }
 */
import { createHash } from "node:crypto";
import type { BackupDb, Backup } from "../backup/Backup.ts";
import { ownerOf, type Accounts } from "../account/Account.ts";

export const REFERRAL_REWARD = 50;
/** How old an invited account may be when it claims. */
export const CLAIM_WINDOW_MS = 7 * 24 * 3_600_000;
/** The furthest stage an invited game may be on (a new game, not an old one). */
export const MAX_STAGE = 20;
/** Stage 1 cleared: the highest stage is at least 2. */
export const MIN_STAGE = 2;
/** The friends' code alphabet: no 0/O/1/I/L. */
export const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const CODE_LENGTH = 8;

export type ClaimOutcome = "ok" | "not_found" | "self" | "used" | "too_late" | "not_yet";

export class ReferralError extends Error {
  status: number;
  reason: string;
  constructor(status: number, reason: string) { super(reason); this.status = status; this.reason = reason; }
}

/** What a player typed: case, spaces and dashes forgiven. */
export const normalizeCode = (v: unknown) => String(v ?? "").toUpperCase().replace(/[\s-]/g, "");
const codeOk = (c: string) => c.length === CODE_LENGTH && [...c].every((ch) => CODE_ALPHABET.includes(ch));
const usedKey = (provider: string, sub: string) => createHash("sha256").update(`${provider}:${sub}`).digest("hex");

/** A backup's furthest highest stage (1 when it has none). */
function furthestStage(backup: any): number {
  let best = 1;
  for (const rec of Object.values<any>(backup?.profiles ?? {})) {
    const s = rec?.summary ?? {};
    const n = Number(s.highestStage ?? s.stage ?? 1);
    if (Number.isFinite(n) && n > best) best = n;
  }
  return best;
}
const lineageOf = (backup: any): string | null => {
  try { return JSON.parse(backup?.device?.save ?? "null")?.lineage ?? null; } catch { return null; }
};

export class Referrals {
  db: BackupDb;
  accounts: Accounts;
  backup: Backup | null;
  now: () => number;
  rand: () => number;
  constructor({ db, accounts, backup = null, now = Date.now, rand = Math.random }:
    { db: BackupDb; accounts: Accounts; backup?: Backup | null; now?: () => number; rand?: () => number }) {
    this.db = db; this.accounts = accounts; this.backup = backup; this.now = now; this.rand = rand;
  }

  #load(owner: string) { return this.backup ? this.backup.load(owner) : this.db.get(`pgPlayers/${owner}`); }

  async #account(accId: string) {
    const acc = await this.db.get(`accounts/${accId}`);
    if (!acc) throw new ReferralError(401, "signed_out");
    return acc;
  }

  /** Whether any of the account's sign-ins has claimed an invite. */
  async #used(acc: any): Promise<string[] | null> {
    const keys = Object.entries<any>(acc.providers ?? {}).filter(([, l]) => l?.sub).map(([p, l]) => usedKey(p, l.sub));
    const hits = await Promise.all(keys.map((k) => this.db.get(`referralUsed/${k}`)));
    return hits.some(Boolean) || acc.referredBy ? null : keys;
  }

  async #newCode(accId: string): Promise<string> {
    for (let tries = 0; tries < 20; tries++) {
      let code = "";
      for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[Math.floor(this.rand() * CODE_ALPHABET.length)];
      if (await this.db.get(`referralCodes/${code}`)) continue;
      await this.db.update({ [`referralCodes/${code}`]: accId, [`accounts/${accId}/referral/code`]: code });
      return code;
    }
    throw new ReferralError(500, "no_code");
  }

  /** The caller's invite code (made the first time), how many friends
   *  joined with it, and whether they may still enter a friend's code. */
  async me(session: unknown) {
    const { accId } = await this.accounts.resolve(session);
    const acc = await this.#account(accId);
    const code = acc.referral?.code ?? await this.#newCode(accId);
    const young = this.now() - (acc.createdAt ?? 0) <= CLAIM_WINDOW_MS;
    const canClaim = young && !!(await this.#used(acc));
    return { code, joined: acc.referral?.joined ?? 0, reward: REFERRAL_REWARD, canClaim };
  }

  /** The caller (invited) claims `code`: both are paid, once (see the header). */
  async claim(session: unknown, rawCode: unknown): Promise<{ outcome: ClaimOutcome; reward?: number }> {
    const { accId } = await this.accounts.resolve(session);
    const code = normalizeCode(rawCode);
    if (!codeOk(code)) return { outcome: "not_found" };
    const inviter: string | null = await this.db.get(`referralCodes/${code}`);
    if (!inviter) return { outcome: "not_found" };
    if (inviter === accId) return { outcome: "self" };
    const [acc, inviterAcc] = await Promise.all([this.#account(accId), this.db.get(`accounts/${inviter}`)]);
    if (!inviterAcc) return { outcome: "not_found" };
    const keys = await this.#used(acc);
    if (!keys) return { outcome: "used" };
    if (this.now() - (acc.createdAt ?? 0) > CLAIM_WINDOW_MS) return { outcome: "too_late" };
    const [mine, theirs] = await Promise.all([this.#load(ownerOf(accId)), this.#load(ownerOf(inviter))]);
    const stage = furthestStage(mine);
    if (stage > MAX_STAGE) return { outcome: "too_late" };
    if (stage < MIN_STAGE) return { outcome: "not_yet" };
    const line = lineageOf(mine);
    if (line && line === lineageOf(theirs)) return { outcome: "self" };
    const at = this.now();
    const grant = (reason: string) => ({ crystals: REFERRAL_REWARD, reason, at });
    const patch: Record<string, unknown> = {
      [`accounts/${accId}/referredBy`]: inviter,
      [`referrals/${inviter}/${accId}`]: at,
      [`accounts/${inviter}/referral/joined`]: (inviterAcc.referral?.joined ?? 0) + 1,
      [`pgGrants/${ownerOf(inviter)}/ref_${accId}`]: grant("referral_inviter"),
      [`pgGrants/${ownerOf(accId)}/ref_welcome`]: grant("referral_invitee"),
    };
    for (const k of keys) patch[`referralUsed/${k}`] = { at };
    await this.db.update(patch);
    return { outcome: "ok", reward: REFERRAL_REWARD };
  }
}
