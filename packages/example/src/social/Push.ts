/**
 * Fort Conquerors' push notifications to friends (2026-12): when a player
 * comes online (joins `fc_social`, SocialRoom.ts), each of their friends who
 * is not in the game gets "{name} is online" on their phone, through
 * Firebase Cloud Messaging with this server's one admin key (the app's
 * Firebase project, fort-conquer).
 *
 * A phone registers each friends identity on it (`POST /social/push`, checked
 * by its secret): its FCM token, its language and its clock's UTC offset,
 * and whether the player wants these at all (the game's Settings switch).
 *
 * Never a nuisance:
 *   - a friend already in the game, or the player only reconnecting, sends nothing;
 *   - at most once per friend a day (PAIR_GAP_MS) and RECEIVER_PER_DAY a day in all;
 *   - nothing between QUIET_FROM and QUIET_TO on the receiver's own clock;
 *   - a token Firebase says is gone is forgotten.
 *
 * "{name} challenged you" (2026-12-23): a challenge to a friend who is not
 * in the game sends them this instead (SocialRoom "challenge_push"); no room
 * waits for them, the tap opens Play with Friends, where they can challenge
 * back. At most once per friend an hour (CHALLENGE_GAP_MS) and
 * CHALLENGES_PER_DAY a day in all, the same quiet hours and the same switch.
 *
 * Firebase layout (under social/, with the friends data):
 *   push/{id}                { token, locale, tz, on, at }
 *   pushLog/{id}/{from}      when {from}'s coming online was last sent to {id}
 *   pushChallenge/{id}/{from} when {from}'s challenge was last sent to {id}
 */
import type { SocialStore } from "./SocialStore.ts";

export const PAIR_GAP_MS = 24 * 3_600_000;
export const RECEIVER_PER_DAY = 3;
export const QUIET_FROM = 22;
export const QUIET_TO = 8;
export const CHALLENGE_GAP_MS = 3_600_000;
export const CHALLENGES_PER_DAY = 5;
const DAY_MS = 24 * 3_600_000;
const TOKEN_RE = /^[A-Za-z0-9_:\-.]{20,4096}$/;

/** What is said, in the receiver's language ({name}: the friend). */
export const TEXTS: Record<string, { title: string; body: string }> = {
  en: { title: "{name} is online", body: "Your friend is playing Fort Conquerors now. Challenge them!" },
  ar: { title: "{name} متصل الآن", body: "صديقك يلعب Fort Conquerors الآن. تحدَّه!" },
  de: { title: "{name} ist online", body: "Dein Freund spielt gerade Fort Conquerors. Fordere ihn heraus!" },
  es: { title: "{name} está en línea", body: "Tu amigo está jugando a Fort Conquerors ahora. ¡Desafíalo!" },
  fa: { title: "{name} آنلاین است", body: "دوستت همین حالا Fort Conquerors بازی می‌کند. به چالش بکشش!" },
  fr: { title: "{name} est en ligne", body: "Ton ami joue à Fort Conquerors en ce moment. Défie-le !" },
  hi: { title: "{name} ऑनलाइन है", body: "आपका दोस्त अभी Fort Conquerors खेल रहा है। उसे चुनौती दें!" },
  ja: { title: "{name}さんがオンラインです", body: "フレンドが今 Fort Conquerors をプレイ中です。対戦を挑もう!" },
  ko: { title: "{name}님이 접속했어요", body: "친구가 지금 Fort Conquerors를 하고 있어요. 대결을 신청해 보세요!" },
  uk: { title: "{name} в мережі", body: "Твій друг зараз грає у Fort Conquerors. Кинь йому виклик!" },
  ur: { title: "{name} آن لائن ہے", body: "آپ کا دوست ابھی Fort Conquerors کھیل رہا ہے۔ اسے چیلنج کریں!" },
  vi: { title: "{name} đang trực tuyến", body: "Bạn của bạn đang chơi Fort Conquerors. Thách đấu ngay!" },
  zh: { title: "{name} 上线了", body: "你的好友正在玩 Fort Conquerors,快去挑战吧!" },
};
/** "{name} challenged you" ({name}: the friend). */
export const CHALLENGE_TEXTS: Record<string, { title: string; body: string }> = {
  en: { title: "{name} challenged you!", body: "Open Fort Conquerors and challenge them back." },
  ar: { title: "{name} تحدّاك!", body: "افتح Fort Conquerors وتحدَّه بدورك." },
  de: { title: "{name} hat dich herausgefordert!", body: "Öffne Fort Conquerors und fordere ihn zurück heraus." },
  es: { title: "¡{name} te ha desafiado!", body: "Abre Fort Conquerors y desafíalo tú también." },
  fa: { title: "{name} تو را به چالش کشید!", body: "Fort Conquerors را باز کن و او را به چالش بکش." },
  fr: { title: "{name} t'a défié !", body: "Ouvre Fort Conquerors et défie-le à ton tour." },
  hi: { title: "{name} ने आपको चुनौती दी!", body: "Fort Conquerors खोलें और उसे वापस चुनौती दें।" },
  ja: { title: "{name}さんから挑戦状!", body: "Fort Conquerors を開いて挑戦を返そう。" },
  ko: { title: "{name}님이 대결을 신청했어요!", body: "Fort Conquerors를 열고 대결을 신청해 보세요." },
  uk: { title: "{name} кинув тобі виклик!", body: "Відкрий Fort Conquerors і кинь виклик у відповідь." },
  ur: { title: "{name} نے آپ کو چیلنج کیا!", body: "Fort Conquerors کھولیں اور اسے جوابی چیلنج کریں۔" },
  vi: { title: "{name} đã thách đấu bạn!", body: "Mở Fort Conquerors và thách đấu lại." },
  zh: { title: "{name} 向你发起挑战!", body: "打开 Fort Conquerors,向对方发起挑战吧。" },
};
export function textFor(locale: unknown, name: string, texts = TEXTS) {
  const lang = typeof locale === "string" ? locale.toLowerCase().split(/[-_]/)[0]! : "en";
  const t = texts[lang] ?? texts.en!;
  return { title: t.title.replace("{name}", name), body: t.body };
}

/** What became of a "challenged you": sent, or why not (the challenger is
 *  told only sent or not: "off" covers no phone, switched off and refused). */
export type ChallengePush = "sent" | "off" | "quiet" | "limit";

export interface PushRecord { token: string | null; locale: string; tz: number; on: boolean; at: number }

/** Sends one notification; resolves "sent", or "gone" when the token is dead. */
export interface PushSender {
  send(msg: { token: string; title: string; body: string; data: Record<string, string>; tag: string; ttl?: number }): Promise<"sent" | "gone">;
}

/** Firebase Cloud Messaging (firebaseAdmin.ts adminMessaging). */
export class FcmSender implements PushSender {
  messaging: any;
  constructor(messaging: any) { this.messaging = messaging; }
  async send({ token, title, body, data, tag, ttl = 3_600_000 }: { token: string; title: string; body: string; data: Record<string, string>; tag: string; ttl?: number }) {
    try {
      await this.messaging.send({
        token,
        notification: { title, body },
        data,
        // the runtime's "friends" channel and white-silhouette icon (MainActivity.kt,
        // res/drawable/ic_stat_notify.xml); `tag`: a newer one replaces it
        android: { priority: "high", ttl, notification: { channelId: "friends", icon: "ic_stat_notify", tag } },
      });
      return "sent" as const;
    } catch (err: any) {
      const code = String(err?.errorInfo?.code ?? err?.code ?? "");
      if (code.includes("registration-token-not-registered") || code.includes("invalid-registration-token") || code.includes("invalid-argument")) return "gone" as const;
      throw err;
    }
  }
}

/** Tests and a server with no Firebase: kept, never sent. */
export class MemorySender implements PushSender {
  sent: { token: string; title: string; body: string; data: Record<string, string>; tag: string; ttl?: number }[] = [];
  dead = new Set<string>();
  async send(msg: { token: string; title: string; body: string; data: Record<string, string>; tag: string; ttl?: number }) {
    if (this.dead.has(msg.token)) return "gone" as const;
    this.sent.push(msg);
    return "sent" as const;
  }
}

/** The receiver's local hour, from the UTC offset its phone reported (minutes east). */
export const localHour = (now: number, tz: number) => new Date(now + tz * 60_000).getUTCHours();
export const quiet = (hour: number) => (QUIET_FROM > QUIET_TO ? hour >= QUIET_FROM || hour < QUIET_TO : hour >= QUIET_FROM && hour < QUIET_TO);

export class FriendPush {
  store: SocialStore;
  sender: PushSender;
  now: () => number;
  /** Who is in the game now (PresenceHub#statuses): they get no push. */
  online: (ids: string[]) => Promise<Set<string>>;
  sent = 0;
  constructor({ store, sender, now = Date.now, online = async () => new Set<string>() }:
    { store: SocialStore; sender: PushSender; now?: () => number; online?: (ids: string[]) => Promise<Set<string>> }) {
    this.store = store; this.sender = sender; this.now = now; this.online = online;
  }

  async #record(id: string): Promise<PushRecord | null> {
    const raw = await this.store.map(`push/${id}`) as unknown as Partial<PushRecord> | null;
    return raw && Object.keys(raw).length ? (raw as PushRecord) : null;
  }

  /** A phone's registration for one identity (its secret already checked). */
  async register(id: string, { token, locale, tz, on }: { token?: unknown; locale?: unknown; tz?: unknown; on?: unknown }) {
    const rec: PushRecord = {
      token: typeof token === "string" && TOKEN_RE.test(token) ? token : null,
      locale: typeof locale === "string" ? locale.slice(0, 12) : "en",
      tz: typeof tz === "number" && Number.isFinite(tz) ? Math.max(-14 * 60, Math.min(14 * 60, Math.round(tz))) : 0,
      on: on !== false,
      at: this.now(),
    };
    // off, or no token: nothing kept that could reach the phone
    if (!rec.on || !rec.token) { await this.store.update({ [`push/${id}`]: { ...rec, token: null, on: false } }); return { ok: true, on: false }; }
    await this.store.update({ [`push/${id}`]: rec });
    return { ok: true, on: true };
  }

  /** `id` (shown as `name`) came online: tells those of `friends` who should hear it. */
  async cameOnline(id: string, name: string, friends: string[]): Promise<number> {
    if (!friends.length) return 0;
    const now = this.now();
    const here = await this.online(friends).catch(() => new Set<string>());
    let n = 0;
    for (const f of friends) {
      if (here.has(f)) continue;
      try {
        const rec = await this.#record(f);
        if (!rec?.on || !rec.token) continue;
        if (quiet(localHour(now, rec.tz ?? 0))) continue;
        const log = await this.store.map(`pushLog/${f}`);
        if ((log[id] ?? 0) > now - PAIR_GAP_MS) continue;
        const today = Object.values(log).filter((at) => at > now - DAY_MS).length;
        if (today >= RECEIVER_PER_DAY) continue;
        const { title, body } = textFor(rec.locale, name);
        const out = await this.sender.send({ token: rec.token, title, body, data: { kind: "friend_online", friend: id }, tag: `online-${id}` });
        if (out === "gone") { await this.store.update({ [`push/${f}/token`]: null, [`push/${f}/on`]: false }); continue; }
        // the log: this one, and nothing older than a day
        const patch: Record<string, unknown> = { [`pushLog/${f}/${id}`]: now };
        for (const [k, at] of Object.entries(log)) if (k !== id && at <= now - DAY_MS) patch[`pushLog/${f}/${k}`] = null;
        await this.store.update(patch);
        n++; this.sent++;
      } catch (err) {
        console.warn("[push] not sent:", (err as any)?.message ?? err);
      }
    }
    return n;
  }

  /** `from` (shown as `name`) challenged `to`, who is not in the game. */
  async challenged(from: string, name: string, to: string): Promise<ChallengePush> {
    const now = this.now();
    const rec = await this.#record(to);
    if (!rec?.on || !rec.token) return "off";
    if (quiet(localHour(now, rec.tz ?? 0))) return "quiet";
    const log = await this.store.map(`pushChallenge/${to}`);
    if ((log[from] ?? 0) > now - CHALLENGE_GAP_MS) return "limit";
    if (Object.values(log).filter((at) => at > now - DAY_MS).length >= CHALLENGES_PER_DAY) return "limit";
    const { title, body } = textFor(rec.locale, name, CHALLENGE_TEXTS);
    const out = await this.sender.send({ token: rec.token, title, body, data: { kind: "friend_challenge", friend: from }, tag: `challenge-${from}` });
    if (out === "gone") { await this.store.update({ [`push/${to}/token`]: null, [`push/${to}/on`]: false }); return "off"; }
    const patch: Record<string, unknown> = { [`pushChallenge/${to}/${from}`]: now };
    for (const [k, at] of Object.entries(log)) if (k !== from && at <= now - DAY_MS) patch[`pushChallenge/${to}/${k}`] = null;
    await this.store.update(patch);
    this.sent++;
    return "sent";
  }
}
