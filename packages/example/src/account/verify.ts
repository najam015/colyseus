/**
 * Checks a Google or Apple sign-in token (an OpenID Connect ID token, a
 * JWT signed with RS256) the way their docs say: the signature against the
 * provider's published keys, then issuer, audience, expiry — and for Apple
 * the nonce, for Google a verified email. Node's own crypto, no packages.
 *
 *   Google  keys https://www.googleapis.com/oauth2/v3/certs
 *           iss  accounts.google.com | https://accounts.google.com
 *           aud  the Web client id (GOOGLE_WEB_CLIENT_ID; the app passes it
 *                to Google as its serverClientId)
 *   Apple   keys https://appleid.apple.com/auth/keys
 *           iss  https://appleid.apple.com
 *           aud  the app's bundle id (APPLE_BUNDLE_ID)
 *           nonce  sha256(hex) of the raw nonce the app sends us
 *
 * The keys are fetched once and kept an hour; a token signed with a key we
 * do not have yet (the providers rotate them) fetches them again, at most
 * once a minute.
 */
import { createHash, createPublicKey, verify as verifySig } from "node:crypto";

export type Provider = "google" | "apple";

export interface VerifiedId {
  provider: Provider;
  /** The provider's stable id for this person (for us, per developer team). */
  sub: string;
  email: string | null;
  name: string | null;
}

export class VerifyError extends Error {
  reason: string;
  constructor(reason: string) { super(reason); this.reason = reason; }
}

const PROVIDERS = {
  google: { jwks: "https://www.googleapis.com/oauth2/v3/certs", iss: ["accounts.google.com", "https://accounts.google.com"] },
  apple: { jwks: "https://appleid.apple.com/auth/keys", iss: ["https://appleid.apple.com"] },
} as const;

/** Clock skew allowed on `exp` / `iat`. */
const SKEW_S = 300;
const KEYS_TTL_MS = 3_600_000;
const REFETCH_GAP_MS = 60_000;

const b64url = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

export function decodeJwt(token: string) {
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 3) throw new VerifyError("bad_token");
  try {
    return {
      header: JSON.parse(b64url(parts[0]).toString("utf8")),
      payload: JSON.parse(b64url(parts[1]).toString("utf8")),
      signed: Buffer.from(`${parts[0]}.${parts[1]}`),
      signature: b64url(parts[2]),
    };
  } catch { throw new VerifyError("bad_token"); }
}

type FetchJson = (url: string) => Promise<any>;

export interface VerifierOptions {
  googleClientIds?: string[];
  appleAudiences?: string[];
  fetchJson?: FetchJson;
  now?: () => number;
}

export class TokenVerifier {
  googleClientIds: string[];
  appleAudiences: string[];
  fetchJson: FetchJson;
  now: () => number;
  keys = new Map<Provider, { at: number; byKid: Map<string, any> }>();
  lastFetch = new Map<Provider, number>();

  constructor({ googleClientIds = [], appleAudiences = [], fetchJson, now = Date.now }: VerifierOptions = {}) {
    this.googleClientIds = googleClientIds.filter(Boolean);
    this.appleAudiences = appleAudiences.filter(Boolean);
    this.fetchJson = fetchJson ?? (async (url) => {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`${url}: http ${res.status}`);
      return res.json();
    });
    this.now = now;
  }

  /** Whether sign-in with `provider` is set up on this server. */
  enabled(provider: Provider) {
    return provider === "google" ? this.googleClientIds.length > 0 : this.appleAudiences.length > 0;
  }

  async #key(provider: Provider, kid: string) {
    const now = this.now();
    let set = this.keys.get(provider);
    const stale = !set || now - set.at > KEYS_TTL_MS;
    if (stale || (!set!.byKid.has(kid) && now - (this.lastFetch.get(provider) ?? 0) > REFETCH_GAP_MS)) {
      this.lastFetch.set(provider, now);
      const jwks = await this.fetchJson(PROVIDERS[provider].jwks);
      const byKid = new Map<string, any>();
      for (const jwk of jwks?.keys ?? []) if (jwk?.kid && jwk.kty === "RSA") byKid.set(jwk.kid, jwk);
      set = { at: now, byKid };
      this.keys.set(provider, set);
    }
    const jwk = set!.byKid.get(kid);
    if (!jwk) throw new VerifyError("unknown_key");
    return createPublicKey({ key: jwk, format: "jwk" });
  }

  /** The person behind `idToken`, or throws VerifyError. `rawNonce` is
   *  required for Apple. */
  async verify(provider: Provider, idToken: string, { rawNonce }: { rawNonce?: string } = {}): Promise<VerifiedId> {
    if (provider !== "google" && provider !== "apple") throw new VerifyError("bad_provider");
    if (!this.enabled(provider)) throw new VerifyError("unavailable");
    const { header, payload: p, signed, signature } = decodeJwt(idToken);
    if (header?.alg !== "RS256" || typeof header.kid !== "string") throw new VerifyError("bad_token");
    const key = await this.#key(provider, header.kid);
    if (!verifySig("RSA-SHA256", signed, key, signature)) throw new VerifyError("bad_signature");

    const nowS = Math.floor(this.now() / 1000);
    if (!(PROVIDERS[provider].iss as readonly string[]).includes(p.iss)) throw new VerifyError("bad_issuer");
    const auds = Array.isArray(p.aud) ? p.aud : [p.aud];
    const allowed = provider === "google" ? this.googleClientIds : this.appleAudiences;
    if (!auds.some((a: unknown) => typeof a === "string" && allowed.includes(a))) throw new VerifyError("bad_audience");
    if (typeof p.exp !== "number" || p.exp + SKEW_S < nowS) throw new VerifyError("expired");
    if (typeof p.iat === "number" && p.iat - SKEW_S > nowS) throw new VerifyError("bad_token");
    if (typeof p.sub !== "string" || !p.sub || p.sub.length > 255) throw new VerifyError("bad_token");

    if (provider === "apple") {
      if (typeof rawNonce !== "string" || !rawNonce) throw new VerifyError("bad_nonce");
      const hashed = createHash("sha256").update(rawNonce).digest("hex");
      if (p.nonce !== hashed) throw new VerifyError("bad_nonce");
    } else if (p.email && p.email_verified === false) {
      throw new VerifyError("email_not_verified");
    }
    const email = typeof p.email === "string" ? p.email.slice(0, 200) : null;
    const name = typeof p.name === "string" ? p.name.slice(0, 80) : null;
    return { provider, sub: p.sub, email, name };
  }
}

/** The verifier this server uses, from its environment. */
export function verifierFromEnv(env: NodeJS.ProcessEnv = process.env) {
  const list = (v?: string) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return new TokenVerifier({
    googleClientIds: list(env.GOOGLE_WEB_CLIENT_ID),
    appleAudiences: list(env.APPLE_BUNDLE_ID),
  });
}
