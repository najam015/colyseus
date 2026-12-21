/**
 * Sign in with Apple's server side, which Apple requires once accounts can
 * be deleted: at sign-in the app's one-time authorization code is exchanged
 * for a refresh token, kept encrypted on the account, and deleting the
 * account revokes it (https://appleid.apple.com/auth/revoke).
 *
 *   APPLE_BUNDLE_ID     the app's bundle id (also the token's audience)
 *   APPLE_TEAM_ID       the developer team id
 *   APPLE_KEY_ID        the Sign in with Apple key's id
 *   APPLE_PRIVATE_KEY   that key (.p8, PEM; "\n" escapes allowed)
 *   ACCOUNT_TOKEN_KEY   32 bytes (base64 or 64 hex chars), encrypts the
 *                       refresh token at rest
 *
 * Without them sign-in still works; there is just nothing to revoke later
 * (logged once).
 */
import { createCipheriv, createDecipheriv, createPrivateKey, randomBytes, sign } from "node:crypto";

const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export interface AppleConfig { bundleId: string; teamId: string; keyId: string; privateKey: string }

export function appleConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AppleConfig | null {
  const { APPLE_BUNDLE_ID: bundleId, APPLE_TEAM_ID: teamId, APPLE_KEY_ID: keyId, APPLE_PRIVATE_KEY: pk } = env;
  if (!bundleId || !teamId || !keyId || !pk) return null;
  return { bundleId, teamId, keyId, privateKey: pk.replace(/\\n/g, "\n") };
}

/** The short-lived client secret Apple's token endpoints take (ES256). */
export function appleClientSecret(cfg: AppleConfig, nowS = Math.floor(Date.now() / 1000)) {
  const header = b64url(Buffer.from(JSON.stringify({ alg: "ES256", kid: cfg.keyId })));
  const claims = b64url(Buffer.from(JSON.stringify({
    iss: cfg.teamId, iat: nowS, exp: nowS + 300, aud: "https://appleid.apple.com", sub: cfg.bundleId,
  })));
  const sig = sign("sha256", Buffer.from(`${header}.${claims}`), { key: createPrivateKey(cfg.privateKey), dsaEncoding: "ieee-p1363" });
  return `${header}.${claims}.${b64url(sig)}`;
}

async function post(url: string, form: Record<string, string>) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(10_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`apple ${url}: ${res.status} ${json?.error ?? ""}`);
  return json;
}

/** The refresh token for a sign-in's authorization code, or null. */
export async function appleRefreshToken(cfg: AppleConfig, code: string): Promise<string | null> {
  const json = await post("https://appleid.apple.com/auth/token", {
    client_id: cfg.bundleId, client_secret: appleClientSecret(cfg), code, grant_type: "authorization_code",
  });
  return typeof json.refresh_token === "string" ? json.refresh_token : null;
}

export async function appleRevoke(cfg: AppleConfig, refreshToken: string) {
  await post("https://appleid.apple.com/auth/revoke", {
    client_id: cfg.bundleId, client_secret: appleClientSecret(cfg), token: refreshToken, token_type_hint: "refresh_token",
  });
}

/** AES-256-GCM with ACCOUNT_TOKEN_KEY: "iv.tag.data" (base64url). */
export function tokenCipher(rawKey?: string) {
  if (!rawKey) return null;
  const key = /^[0-9a-f]{64}$/i.test(rawKey) ? Buffer.from(rawKey, "hex") : Buffer.from(rawKey, "base64");
  if (key.length !== 32) { console.warn("[account] ACCOUNT_TOKEN_KEY is not 32 bytes: Apple tokens are not stored"); return null; }
  return {
    seal(text: string) {
      const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", key, iv);
      const data = Buffer.concat([c.update(text, "utf8"), c.final()]);
      return [iv, c.getAuthTag(), data].map(b64url).join(".");
    },
    open(sealed: string) {
      const [iv, tag, data] = sealed.split(".").map((s) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64"));
      const d = createDecipheriv("aes-256-gcm", key, iv);
      d.setAuthTag(tag);
      return Buffer.concat([d.update(data), d.final()]).toString("utf8");
    },
  };
}
