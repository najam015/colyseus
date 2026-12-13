/**
 * Small HTTP helpers for Fort Conquerors' JSON routes on this server's
 * express app (src/social, src/backup): a body reader with a size cap,
 * CORS (the game's page is `http://localhost:<port>` inside the app, another
 * origin), a sliding rate limiter, and an error type that carries its status.
 */

export class HttpError extends Error {
  status: number;
  reason: string;
  constructor(status: number, reason: string) { super(reason); this.status = status; this.reason = reason; }
}

/** The request's JSON body, at most `max` bytes. */
export function readBody(req: any, max = 4096): Promise<any> {
  if (req.body && typeof req.body === "object") return Promise.resolve(req.body);
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) { reject(new HttpError(413, "too_large")); req.destroy?.(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch { reject(new HttpError(400, "bad_json")); }
    });
    req.on("error", reject);
  });
}

/** A sliding counter per key: true while `key` is under `limit` in `windowMs`. */
export function makeLimiter(limit: number, windowMs: number, now = Date.now) {
  const hits = new Map<string, number[]>();
  return (key: string) => {
    const t = now(), list = (hits.get(key) ?? []).filter((at) => t - at < windowMs);
    if (list.length >= limit) { hits.set(key, list); return false; }
    list.push(t);
    hits.set(key, list);
    if (hits.size > 50_000) hits.clear();   // a flood of keys: forget, never grow without bound
    return true;
  };
}

export function cors(res: any) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "86400");
}

export const clientIp = (req: any) =>
  String(req.headers?.["cf-connecting-ip"] ?? req.ip ?? req.socket?.remoteAddress ?? "?");

/**
 * Mounts `POST {prefix}/{path}` (and its CORS preflight): rate-limited per IP
 * by `perIp`, the body read up to `maxBody`, answered with `run(body)`'s
 * result as JSON, or `{ error }` with an HttpError's status (500 otherwise).
 */
export function jsonRoute(app: any, prefix: string, path: string, run: (body: any) => Promise<unknown>,
  { perIp, maxBody = 4096, extraLimit }: { perIp: (ip: string) => boolean; maxBody?: number; extraLimit?: (body: any) => boolean }) {
  app.options(`${prefix}/${path}`, (_req: any, res: any) => { cors(res); res.status(204).end(); });
  app.post(`${prefix}/${path}`, async (req: any, res: any) => {
    cors(res);
    try {
      if (!perIp(clientIp(req))) throw new HttpError(429, "slow_down");
      const body = await readBody(req, maxBody);
      if (extraLimit && !extraLimit(body)) throw new HttpError(429, "slow_down");
      res.json(await run(body));
    } catch (err: any) {
      const status = err instanceof HttpError ? err.status : (err?.status ?? 500);
      if (status >= 500) console.error(`[${prefix}]`, path, err);
      res.status(status).json({ error: err?.reason ?? "server_error" });
    }
  });
}
