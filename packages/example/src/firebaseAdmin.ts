/**
 * Fort Conquerors' Firebase Realtime Database, as THIS SERVER reaches it
 * (admin SDK — the database rules do not apply to it). One app, one
 * connection, shared by friends (src/social) and the save backup
 * (src/backup). This is the only Firebase connection the game needs: phones
 * talk to this server instead, so the free plan's 100 simultaneous
 * connections are no longer the phones' problem.
 *
 *   FIREBASE_SERVICE_ACCOUNT   the service-account JSON (raw, or base64)
 *   FIREBASE_DATABASE_URL      https://<project>-default-rtdb.<region>.firebasedatabase.app
 *
 * Resolves to null without both, or when setting up fails (a bad key, a
 * missing package): the caller then keeps its data in memory. It never
 * rejects, so it can never take the server — and matchmaking — down.
 */
let cached: Promise<any | null> | null = null;
let appCached: any = null;

export function adminDatabase(env: NodeJS.ProcessEnv = process.env): Promise<any | null> {
  cached ??= (async () => {
    const raw = env.FIREBASE_SERVICE_ACCOUNT, url = env.FIREBASE_DATABASE_URL;
    if (!raw || !url) {
      console.warn("[firebase] no FIREBASE_SERVICE_ACCOUNT / FIREBASE_DATABASE_URL: friends and backups are kept IN MEMORY and lost on restart");
      return null;
    }
    try {
      const json = raw.trim().startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
      const { initializeApp, cert } = await import("firebase-admin/app");
      const { getDatabase } = await import("firebase-admin/database");
      const app = initializeApp({ credential: cert(JSON.parse(json)), databaseURL: url }, "fort_conquer");
      appCached = app;
      console.log("[firebase] connected: friends and backups are kept in Firebase");
      return getDatabase(app);
    } catch (err) {
      console.error("[firebase] setup FAILED: friends and backups are kept IN MEMORY and lost on restart:", err);
      return null;
    }
  })();
  return cached;
}

/** Firebase Cloud Messaging on the same app and key (src/social/Push.ts):
 *  null where the database is not reached either (memory mode, tests). The
 *  key's project must be the app's (google-services.json), as it is. */
export async function adminMessaging(env: NodeJS.ProcessEnv = process.env): Promise<any | null> {
  if (!(await adminDatabase(env)) || !appCached) return null;
  try {
    const { getMessaging } = await import("firebase-admin/messaging");
    return getMessaging(appCached);
  } catch (err) {
    console.error("[firebase] messaging unavailable: no pushes:", err);
    return null;
  }
}
