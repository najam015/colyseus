/**
 * Fort Conquerors' reminder notifications (2026-12-27; fort_conquer
 * docs/RETENTION-PLAN.md): a player who has not opened the game for a while
 * is reminded, through the same Firebase Cloud Messaging as friends' push
 * (Push.ts), at most once a day and only in the daytime on their own clock:
 *
 *   spins      the day after a visit, when they use the free Lucky Spins:
 *              today's free spins are ready
 *   away       3 days away: a welcome-back gift waits (or, before stage 3 or
 *              with no gift due, "Stage {n} is waiting")
 *   away_long  7 days away: the bigger welcome-back gift
 *
 * Every visit starts the list over, so a player who keeps playing hears
 * nothing; one who has gone hears each at most once, then never again until
 * they come back. Nothing after AWAY_LONG_MS.
 *
 * The phone registers ITSELF (`POST /push/device`), not a friends identity:
 * reminders reach guests too. Its id and secret are the phone's own (core/
 * Reminders.js), the first registration keeps the secret's hash, and only
 * that secret can change the record after. A phone that turns notifications
 * off, or has no token, is kept with nothing that could reach it.
 *
 * When: each record holds its next reminder, and a due list in 15-minute
 * buckets points at it (`due/{bucket}/{id}`), so the tick reads only the
 * buckets that came due since the last, never the whole list. The server is
 * one process (ecosystem.config.cjs): one tick at a time.
 *
 * Firebase (under social/, server-only like the friends data):
 *   remind/dev/{id}       { secretHash, token, locale, tz, on, seenAt, spins,
 *                           stage, giftFrom, next, nextKind, sentAt, sent: { kind: at } }
 *   remind/due/{bucket}/{id}  the reminder's time
 *   remind/cursor         the last bucket the tick went through
 */
import { createHash } from "node:crypto";
import type { SocialStore } from "./SocialStore.ts";
import type { PushSender } from "./Push.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const AWAY_MS = 3 * DAY;
export const AWAY_LONG_MS = 7 * DAY;
/** Reminders go out only between these local hours (stricter than friends' quiet hours). */
export const SEND_FROM = 10;
export const SEND_TO = 21;
/** At least this long between two reminders to one phone. */
export const MIN_GAP_MS = 20 * HOUR;
export const BUCKET_MS = 15 * 60_000;
export const TICK_MS = 5 * 60_000;
/** A tick sends at most this many; the rest wait for the next tick. */
export const MAX_PER_TICK = 500;
/** After a long stop the tick looks back at most this far. */
export const LOOKBACK_MS = 2 * DAY;
/** Firebase may keep a notification this long for a phone that is off. */
export const TTL_MS = 6 * HOUR;

const ID_RE = /^[A-Za-z0-9]{20}$/;
const SECRET_RE = /^[A-Za-z0-9]{32}$/;
const TOKEN_RE = /^[A-Za-z0-9_:\-.]{20,4096}$/;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

export type ReminderKind = "spins" | "away" | "away_long";
type Text = { title: string; body: string };

/** In the phone's language. `away_gift` / `away_long` promise a gift, `away` names the stage. */
export const REMINDER_TEXTS: Record<string, Record<"spins" | "away" | "away_gift" | "away_long", Text>> = {
  en: {
    spins: { title: "Your free spins are ready", body: "Today's free Lucky Spins are waiting for you. Come and spin!" },
    away: { title: "Your army is waiting", body: "Stage {stage} is waiting for you, Commander. Come back and conquer it!" },
    away_gift: { title: "A welcome-back gift is waiting", body: "Your army misses you, Commander! Come back for a free gift." },
    away_long: { title: "We miss you, Commander!", body: "A bigger welcome-back gift is waiting for you in Fort Conquerors." },
  },
  ar: {
    spins: { title: "دوراتك المجانية جاهزة", body: "دورات عجلة الحظ المجانية لليوم بانتظارك. تعال وأدِر العجلة!" },
    away: { title: "جيشك بانتظارك", body: "المرحلة {stage} بانتظارك أيها القائد. عُد واغزُها!" },
    away_gift: { title: "هدية العودة بانتظارك", body: "جيشك يشتاق إليك أيها القائد! عُد واحصل على هدية مجانية." },
    away_long: { title: "اشتقنا إليك أيها القائد!", body: "هدية عودة أكبر بانتظارك في Fort Conquerors." },
  },
  de: {
    spins: { title: "Deine Gratis-Drehs sind bereit", body: "Die Gratis-Glücksrad-Drehs von heute warten auf dich. Dreh jetzt!" },
    away: { title: "Deine Armee wartet", body: "Stufe {stage} wartet auf dich, Kommandant. Komm zurück und erobere sie!" },
    away_gift: { title: "Ein Willkommensgeschenk wartet", body: "Deine Armee vermisst dich, Kommandant! Hol dir dein Gratis-Geschenk." },
    away_long: { title: "Wir vermissen dich, Kommandant!", body: "Ein größeres Willkommensgeschenk wartet in Fort Conquerors auf dich." },
  },
  es: {
    spins: { title: "Tus giros gratis están listos", body: "Los giros gratis de la Rueda de la Suerte de hoy te esperan. ¡Ven a girar!" },
    away: { title: "Tu ejército te espera", body: "La fase {stage} te espera, comandante. ¡Vuelve y conquístala!" },
    away_gift: { title: "Te espera un regalo de bienvenida", body: "¡Tu ejército te extraña, comandante! Vuelve por un regalo gratis." },
    away_long: { title: "¡Te extrañamos, comandante!", body: "Un regalo de bienvenida más grande te espera en Fort Conquerors." },
  },
  fa: {
    spins: { title: "چرخش‌های رایگانت آماده است", body: "چرخش‌های رایگان گردونه شانس امروز منتظرت هستند. بیا و بچرخان!" },
    away: { title: "ارتشت منتظر توست", body: "مرحله {stage} منتظر توست، فرمانده. برگرد و فتحش کن!" },
    away_gift: { title: "هدیه بازگشت منتظر توست", body: "ارتشت دلتنگ توست، فرمانده! برگرد و هدیه رایگانت را بگیر." },
    away_long: { title: "دلمان برایت تنگ شده، فرمانده!", body: "هدیه بازگشت بزرگ‌تری در Fort Conquerors منتظر توست." },
  },
  fr: {
    spins: { title: "Tes tours gratuits sont prêts", body: "Les tours gratuits de la Roue de la chance du jour t'attendent. Viens tourner !" },
    away: { title: "Ton armée t'attend", body: "Le niveau {stage} t'attend, commandant. Reviens le conquérir !" },
    away_gift: { title: "Un cadeau de retour t'attend", body: "Ton armée s'ennuie de toi, commandant ! Reviens pour un cadeau gratuit." },
    away_long: { title: "Tu nous manques, commandant !", body: "Un plus grand cadeau de retour t'attend dans Fort Conquerors." },
  },
  hi: {
    spins: { title: "आपके मुफ़्त स्पिन तैयार हैं", body: "आज के मुफ़्त लकी स्पिन आपका इंतज़ार कर रहे हैं। आइए, घुमाइए!" },
    away: { title: "आपकी सेना इंतज़ार कर रही है", body: "स्टेज {stage} आपका इंतज़ार कर रहा है, कमांडर। लौटिए और जीतिए!" },
    away_gift: { title: "वापसी का तोहफ़ा इंतज़ार कर रहा है", body: "आपकी सेना आपको याद कर रही है, कमांडर! लौटकर मुफ़्त तोहफ़ा लीजिए।" },
    away_long: { title: "हमें आपकी याद आती है, कमांडर!", body: "Fort Conquerors में वापसी का एक बड़ा तोहफ़ा आपका इंतज़ार कर रहा है।" },
  },
  ja: {
    spins: { title: "無料スピンの準備ができました", body: "今日の無料ラッキースピンがあなたを待っています。回しに来よう!" },
    away: { title: "あなたの軍隊が待っています", body: "ステージ{stage}があなたを待っています、司令官。戻って攻略しよう!" },
    away_gift: { title: "おかえりギフトが届いています", body: "軍隊があなたの帰りを待っています、司令官!無料ギフトを受け取ろう。" },
    away_long: { title: "司令官、お待ちしています!", body: "Fort Conquerors で、さらに豪華なおかえりギフトが待っています。" },
  },
  ko: {
    spins: { title: "무료 스핀이 준비됐어요", body: "오늘의 무료 행운 스핀이 기다리고 있어요. 돌리러 오세요!" },
    away: { title: "군대가 기다리고 있어요", body: "스테이지 {stage}이(가) 기다리고 있어요, 사령관님. 돌아와서 정복하세요!" },
    away_gift: { title: "복귀 선물이 기다리고 있어요", body: "군대가 사령관님을 그리워해요! 돌아와서 무료 선물을 받으세요." },
    away_long: { title: "사령관님, 보고 싶어요!", body: "Fort Conquerors에서 더 큰 복귀 선물이 기다리고 있어요." },
  },
  uk: {
    spins: { title: "Твої безкоштовні оберти готові", body: "Сьогоднішні безкоштовні оберти Колеса удачі чекають на тебе. Крути!" },
    away: { title: "Твоя армія чекає", body: "Етап {stage} чекає на тебе, командире. Повертайся та підкори його!" },
    away_gift: { title: "На тебе чекає подарунок", body: "Твоя армія сумує за тобою, командире! Повертайся по безкоштовний подарунок." },
    away_long: { title: "Ми сумуємо, командире!", body: "У Fort Conquerors на тебе чекає ще більший подарунок за повернення." },
  },
  ur: {
    spins: { title: "آپ کے مفت اسپن تیار ہیں", body: "آج کے مفت لکی اسپن آپ کا انتظار کر رہے ہیں۔ آئیں اور گھمائیں!" },
    away: { title: "آپ کی فوج انتظار کر رہی ہے", body: "مرحلہ {stage} آپ کا انتظار کر رہا ہے، کمانڈر۔ واپس آئیں اور فتح کریں!" },
    away_gift: { title: "واپسی کا تحفہ انتظار کر رہا ہے", body: "آپ کی فوج آپ کو یاد کر رہی ہے، کمانڈر! واپس آ کر مفت تحفہ لیں۔" },
    away_long: { title: "ہمیں آپ کی یاد آتی ہے، کمانڈر!", body: "Fort Conquerors میں واپسی کا ایک بڑا تحفہ آپ کا انتظار کر رہا ہے۔" },
  },
  vi: {
    spins: { title: "Lượt quay miễn phí đã sẵn sàng", body: "Lượt quay Vòng quay may mắn miễn phí hôm nay đang chờ bạn. Vào quay ngay!" },
    away: { title: "Quân đội đang chờ bạn", body: "Màn {stage} đang chờ bạn, chỉ huy. Hãy quay lại và chinh phục nó!" },
    away_gift: { title: "Quà chào mừng trở lại đang chờ", body: "Quân đội nhớ bạn, chỉ huy! Quay lại để nhận quà miễn phí." },
    away_long: { title: "Chúng tôi nhớ bạn, chỉ huy!", body: "Một món quà chào mừng lớn hơn đang chờ bạn trong Fort Conquerors." },
  },
  zh: {
    spins: { title: "免费转盘已就绪", body: "今天的免费幸运转盘在等你,快来转一转!" },
    away: { title: "你的军队在等你", body: "第 {stage} 关在等你,指挥官。快回来征服它!" },
    away_gift: { title: "回归礼物在等你", body: "你的军队想你了,指挥官!回来领取免费礼物吧。" },
    away_long: { title: "指挥官,我们想你了!", body: "Fort Conquerors 里有一份更大的回归礼物在等你。" },
  },
};

export function reminderText(locale: unknown, kind: ReminderKind, { stage = 1, gift = false }: { stage?: number; gift?: boolean } = {}): Text {
  const lang = typeof locale === "string" ? locale.toLowerCase().split(/[-_]/)[0]! : "en";
  const t = REMINDER_TEXTS[lang] ?? REMINDER_TEXTS.en!;
  const key = kind === "spins" ? "spins" : gift ? (kind === "away_long" ? "away_long" : "away_gift") : "away";
  const pick = t[key];
  return { title: pick.title, body: pick.body.replace("{stage}", String(stage)) };
}

export interface DeviceRecord {
  secretHash: string;
  token: string | null;
  locale: string;
  tz: number;
  on: boolean;
  seenAt: number;
  spins: boolean;
  stage: number;
  /** From when the phone will give a welcome-back gift (0: never, as far as it knows). */
  giftFrom: number;
  next: number;
  nextKind: ReminderKind | "";
  sentAt: number;
  sent: Partial<Record<ReminderKind, number>>;
}

export class ReminderError extends Error {
  status: number; reason: string;
  constructor(status: number, reason: string) { super(reason); this.status = status; this.reason = reason; }
}

/** Minutes east of UTC → a local wall-clock time, and back. */
const toLocal = (at: number, tz: number) => at + tz * 60_000;
const fromLocal = (local: number, tz: number) => local - tz * 60_000;

/** `at`, or the next moment from it inside SEND_FROM–SEND_TO on the phone's clock. */
export function inWindow(at: number, tz: number): number {
  const local = toLocal(at, tz);
  const h = new Date(local).getUTCHours();
  if (h >= SEND_FROM && h < SEND_TO) return at;
  const day = Math.floor(local / DAY) * DAY;
  const start = (h < SEND_FROM ? day : day + DAY) + SEND_FROM * HOUR;
  return fromLocal(start, tz);
}

/** The day after `seenAt`, at about the hour of that visit (inside the window). */
export function spinsAt(seenAt: number, tz: number): number {
  const local = toLocal(seenAt, tz);
  const h = Math.min(SEND_TO - 1, Math.max(SEND_FROM, new Date(local).getUTCHours()));
  return fromLocal(Math.floor(local / DAY) * DAY + DAY + h * HOUR, tz);
}

/** In the order they come; each is sent at most once an absence. */
const ORDER: ReminderKind[] = ["spins", "away", "away_long"];

/** The record's next reminder, or null when nothing more is due this absence. */
export function plan(rec: Pick<DeviceRecord, "seenAt" | "tz" | "spins" | "sent" | "sentAt" | "on" | "token">): { at: number; kind: ReminderKind } | null {
  if (!rec.on || !rec.token) return null;
  const sentSince = (k: ReminderKind) => (rec.sent?.[k] ?? 0) > rec.seenAt;
  // after the last one sent this absence (an earlier one is never sent late)
  let from = 0;
  ORDER.forEach((k, i) => { if (sentSince(k)) from = i + 1; });
  for (const kind of ORDER.slice(from)) {
    if (kind === "spins" && !rec.spins) continue;
    const base = kind === "spins" ? spinsAt(rec.seenAt, rec.tz) : rec.seenAt + (kind === "away" ? AWAY_MS : AWAY_LONG_MS);
    const at = inWindow(Math.max(base, (rec.sentAt ?? 0) + MIN_GAP_MS), rec.tz);
    // spins pushed back to the away reminder's day: not worth sending
    if (kind === "spins" && at >= rec.seenAt + AWAY_MS) continue;
    return { at, kind };
  }
  return null;
}

const bucketOf = (at: number) => Math.floor(at / BUCKET_MS);

export class Reminders {
  store: SocialStore;
  sender: PushSender;
  now: () => number;
  sent = 0;
  #cursor: number | null = null;
  #ticking = false;
  constructor({ store, sender, now = Date.now }: { store: SocialStore; sender: PushSender; now?: () => number }) {
    this.store = store; this.sender = sender; this.now = now;
  }

  async #rec(id: string): Promise<DeviceRecord | null> {
    const raw = await this.store.map(`remind/dev/${id}`) as unknown as DeviceRecord | null;
    return raw && Object.keys(raw).length ? raw : null;
  }

  /** A phone's visit: its registration, and its reminders planned from now. */
  async register(body: any) {
    const id = body?.id, secret = body?.secret;
    if (typeof id !== "string" || !ID_RE.test(id) || typeof secret !== "string" || !SECRET_RE.test(secret)) throw new ReminderError(400, "bad_request");
    const old = await this.#rec(id);
    if (old && old.secretHash !== hash(secret)) throw new ReminderError(403, "wrong_secret");
    const token = typeof body.token === "string" && TOKEN_RE.test(body.token) ? body.token : null;
    const on = body.on !== false && !!token;
    // never known and nothing to keep: no record at all
    if (!old && !on) return { ok: true, on: false };
    const now = this.now();
    const stage = Number.isFinite(body.stage) ? Math.max(1, Math.min(100_000, Math.floor(body.stage))) : 1;
    const giftFrom = Number.isFinite(body.giftFrom) && body.giftFrom > 0 ? Math.floor(body.giftFrom) : 0;
    const rec: DeviceRecord = {
      secretHash: old?.secretHash ?? hash(secret),
      token: on ? token : null,
      locale: typeof body.locale === "string" ? body.locale.slice(0, 12) : "en",
      tz: Number.isFinite(body.tz) ? Math.max(-14 * 60, Math.min(14 * 60, Math.round(body.tz))) : 0,
      on,
      seenAt: now,
      spins: body.spins === true,
      stage,
      giftFrom,
      next: 0,
      nextKind: "",
      sentAt: old?.sentAt ?? 0,
      sent: old?.sent ?? {},
    };
    const next = plan(rec);
    if (next) { rec.next = next.at; rec.nextKind = next.kind; }
    const patch: Record<string, unknown> = { [`remind/dev/${id}`]: rec };
    if (old?.next) patch[`remind/due/${bucketOf(old.next)}/${id}`] = null;
    if (next) patch[`remind/due/${bucketOf(next.at)}/${id}`] = next.at;
    await this.store.update(patch);
    return { ok: true, on, next: next?.kind ?? null };
  }

  /** Sends what has come due. One at a time; safe to call as often as wanted. */
  async tick(): Promise<number> {
    if (this.#ticking) return 0;
    this.#ticking = true;
    try { return await this.#tick(); } finally { this.#ticking = false; }
  }

  async #tick(): Promise<number> {
    const now = this.now();
    const cur = bucketOf(now);
    if (this.#cursor == null) {
      const kept = await this.store.map("remind/cursor") as unknown;
      this.#cursor = typeof kept === "number" ? kept : cur - 1;
    }
    let b = Math.max(this.#cursor, bucketOf(now - LOOKBACK_MS));
    let n = 0;
    for (; b <= cur; b++) {
      const due = await this.store.map(`remind/due/${b}`);
      let left = false;
      for (const [id, at] of Object.entries(due)) {
        if (at > now) { left = true; continue; }
        if (n >= MAX_PER_TICK) { left = true; continue; }
        try { if (await this.#send(id, at, b)) n++; }
        catch (err) { console.warn("[remind] not sent:", (err as any)?.message ?? err); }
      }
      if (n >= MAX_PER_TICK || left) break;
    }
    this.#cursor = Math.min(b, cur);
    await this.store.update({ "remind/cursor": this.#cursor });
    return n;
  }

  /** One due entry: sent if it is still the record's next reminder. */
  async #send(id: string, at: number, bucket: number): Promise<boolean> {
    const rec = await this.#rec(id);
    const patch: Record<string, unknown> = { [`remind/due/${bucket}/${id}`]: null };
    if (!rec || rec.next !== at || !rec.on || !rec.token || !rec.nextKind) { await this.store.update(patch); return false; }
    const now = this.now();
    const kind = rec.nextKind as ReminderKind;
    const gift = kind !== "spins" && rec.stage >= 3 && rec.giftFrom > 0 && rec.giftFrom <= now;
    const { title, body } = reminderText(rec.locale, kind, { stage: rec.stage, gift });
    const out = await this.sender.send({ token: rec.token, title, body, data: { kind: `reminder_${kind}` }, tag: "reminder", ttl: TTL_MS });
    if (out === "gone") {
      Object.assign(patch, { [`remind/dev/${id}/token`]: null, [`remind/dev/${id}/on`]: false, [`remind/dev/${id}/next`]: 0, [`remind/dev/${id}/nextKind`]: "" });
      await this.store.update(patch);
      return false;
    }
    const after = { ...rec, sentAt: now, sent: { ...rec.sent, [kind]: now } };
    const next = plan(after);
    Object.assign(patch, {
      [`remind/dev/${id}/sentAt`]: now,
      [`remind/dev/${id}/sent/${kind}`]: now,
      [`remind/dev/${id}/next`]: next?.at ?? 0,
      [`remind/dev/${id}/nextKind`]: next?.kind ?? "",
    });
    if (next) patch[`remind/due/${bucketOf(next.at)}/${id}`] = next.at;
    await this.store.update(patch);
    this.sent++;
    return true;
  }
}
