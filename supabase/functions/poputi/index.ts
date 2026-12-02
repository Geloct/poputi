// «По пути» — серверная функция (Supabase Edge Function, Deno).
// Один файл, чтобы его можно было вставить в редактор Supabase без терминала.
//
// Адреса:
//   POST .../poputi/api     — запросы мини-приложения (вход проверяется по подписи Telegram)
//   POST .../poputi/bot     — вебхук Telegram-бота (проверяется секретным заголовком)
//   GET  .../poputi/health  — проверка, что всё живо (и чтобы бесплатный проект не засыпал)
//
// Секреты (Supabase → Edge Functions → Secrets):
//   BOT_TOKEN       — токен бота от @BotFather
//   WEBHOOK_SECRET  — любая длинная случайная строка (та же — в адресе установки вебхука)
//   APP_URL         — адрес мини-приложения (https://…)
//   FUEL_PRICE_UAH  — текущая цена литра бензина, грн (например 58.5)
//   TOMTOM_KEY      — ключ TomTom: адреса, маршруты, пробки (необязательно; без него карта без маршрутов)
//   ADMIN_IDS       — Telegram ID администраторов через запятую (статистика, поддержка, жалобы)
// SUPABASE_DB_URL Supabase задаёт сам.

import postgres from "npm:postgres@3.4.5";

// ───────────────────────── настройки ─────────────────────────

export const CFG = {
  roadFactor: 1.3,            // дорога длиннее прямой линии примерно на 30%
  speedMPerMin: 25000 / 60,   // средняя скорость по городу ~25 км/ч
  litersPerKm: 0.08,          // расход 8 л на 100 км
  minPrice: 20,               // минимальная цена, грн
  driverDailyLimit: 4,        // не больше 4 попутчиков в день: это подвоз, а не работа такси
  complaintsToPause: 3,       // жалобы от 3 разных людей за 30 дней — аккаунт на проверку
  newbieReviews: 3,           // до 3 отзывов человек «новичок», фильтр по рейтингу к нему не применяется
  initDataMaxAgeSec: 24 * 3600,
  maxPhotoBytes: 350_000,
  maxText: 500,
  cityCenter: { lat: 48.4647, lng: 35.0462 }, // Днепр
  cityRadiusKm: 40,
  searchBeforeMin: 20,        // водитель может забрать на 20 мин раньше желаемого
  searchAfterMin: 45,         // …или до 45 мин позже
  bookingTtlMin: 15,          // заявка без ответа снимается через 15 минут
  rideCloseAfterMin: 30,      // маршрут закрывается через 30 минут после выезда
  reminderBeforeMin: 10,      // за 10 минут до выезда бот спрашивает водителя, в силе ли маршрут
  autoFinishHours: 3,         // принятая поездка без «Поездка окончена» завершается сама через 3 часа
};

export const TAGS = {
  good: ["on_time", "polite", "safe_driving", "clean_car", "easy_to_find"],
  bad: ["late", "rude", "dangerous", "price_up", "no_show", "hard_to_find"],
};
const ALL_TAGS = new Set([...TAGS.good, ...TAGS.bad]);

// ───────────────────────── география и цена ─────────────────────────

export type Pt = { lat: number; lng: number };

export function distM(a: Pt, b: Pt): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

// Сколько лишнего проедет водитель A→B, если заберёт в P и высадит в D.
export function detour(a: Pt, b: Pt, p: Pt, d: Pt) {
  const AB = distM(a, b), AP = distM(a, p), PD = distM(p, d), DB = distM(d, b);
  const extraM = Math.max(0, AP + PD + DB - AB) * CFG.roadFactor;
  return {
    detourMin: Math.round(extraM / CFG.speedMPerMin),
    toPickupMin: Math.round((AP * CFG.roadFactor) / CFG.speedMPerMin),
    passengerKm: (PD * CFG.roadFactor) / 1000,
    extraKm: extraM / 1000,
  };
}

// Предел цены = стоимость топлива на отрезок пассажира плюс крюк, округлённая вверх до 5 грн.
export function priceCap(km: number, fuelPrice: number): number {
  const raw = km * CFG.litersPerKm * fuelPrice;
  return Math.max(CFG.minPrice, Math.ceil(raw / 5) * 5);
}

export function routeKm(a: Pt, b: Pt): number {
  return (distM(a, b) * CFG.roadFactor) / 1000;
}

export function inCity(p: Pt): boolean {
  return distM(p, CFG.cityCenter) <= CFG.cityRadiusKm * 1000;
}

// Линия маршрута: [[lat, lng], …]. Для расчётов переводим в метры на плоскости (для города точности хватает).
export type LL = [number, number];
const M_LAT = 110540;
const mLng = (lat: number) => 111320 * Math.cos((lat * Math.PI) / 180);

// Упрощение линии (Дуглас — Пекер): из тысяч точек TomTom оставляем сотни, форма та же с точностью до tolM метров.
export function simplify(pts: LL[], tolM = 8): LL[] {
  if (pts.length <= 2) return pts.slice();
  const k = mLng(pts[0][0]);
  const xy = pts.map(([la, lo]) => [lo * k, la * M_LAT]);
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop()!;
    const [x1, y1] = xy[i], [x2, y2] = xy[j];
    const dx = x2 - x1, dy = y2 - y1, len2 = dx * dx + dy * dy;
    let best = -1, bestD = 0;
    for (let m = i + 1; m < j; m++) {
      const [x, y] = xy[m];
      const t = len2 ? Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / len2)) : 0;
      const d = Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
      if (d > bestD) { bestD = d; best = m; }
    }
    if (best > 0 && bestD > tolM) { keep[best] = 1; stack.push([i, best], [best, j]); }
  }
  return pts.filter((_, i) => keep[i]);
}

// Ближайшая к точке позиция на маршруте: расстояние до линии и сколько метров от начала маршрута.
export function projectOnRoute(route: LL[], p: Pt) {
  const k = mLng(p.lat);
  let best = { distM: Infinity, alongM: 0, at: { lat: route[0][0], lng: route[0][1] } as Pt };
  let along = 0;
  for (let i = 0; i < route.length - 1; i++) {
    const [la1, lo1] = route[i], [la2, lo2] = route[i + 1];
    const x1 = lo1 * k, y1 = la1 * M_LAT, x2 = lo2 * k, y2 = la2 * M_LAT;
    const dx = x2 - x1, dy = y2 - y1, len2 = dx * dx + dy * dy, seg = Math.sqrt(len2);
    const px = p.lng * k, py = p.lat * M_LAT;
    const t = len2 ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2)) : 0;
    const d = Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
    if (d < best.distM) best = { distM: d, alongM: along + t * seg, at: { lat: la1 + t * (la2 - la1), lng: lo1 + t * (lo2 - lo1) } };
    along += seg;
  }
  return { ...best, totalM: along };
}

// Пассажир «по пути», если обе его точки не дальше walkM от маршрута и посадка раньше высадки.
export function routeMatch(route: LL[], P: Pt, D: Pt, walkM: number) {
  if (!route || route.length < 2 || walkM <= 0) return null;
  const a = projectOnRoute(route, P), b = projectOnRoute(route, D);
  if (a.distM > walkM || b.distM > walkM) return null;
  if (b.alongM - a.alongM < 300) return null; // едет в обратную сторону или слишком коротко
  return { walkPickupM: a.distM, walkDropM: b.distM, meet: a.at, alongP: a.alongM, alongD: b.alongM, totalM: a.totalM };
}

// ───────────────────────── проверка входа через Telegram ─────────────────────────

const enc = new TextEncoder();

// Возвращаем ArrayBuffer: так код проходит проверку типов и в новых, и в старых версиях TypeScript.
async function hmac(key: BufferSource, data: BufferSource): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return await crypto.subtle.sign("HMAC", k, data);
}

const toHex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export type TgUser = { id: number; first_name?: string; username?: string; language_code?: string };

// Подписывает данные так же, как Telegram. Нужно для тестов и локального запуска.
export async function signInitData(fields: Record<string, string>, botToken: string): Promise<string> {
  const dcs = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join("\n");
  const secret = await hmac(enc.encode("WebAppData"), enc.encode(botToken));
  const hash = toHex(await hmac(secret, enc.encode(dcs)));
  const p = new URLSearchParams(fields);
  p.set("hash", hash);
  return p.toString();
}

export async function checkInitData(initData: string, botToken: string, nowSec: number): Promise<TgUser> {
  const params = new URLSearchParams(initData || "");
  const hash = params.get("hash");
  if (!hash) throw new AppError("auth", 401);
  params.delete("hash");
  const dcs = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secret = await hmac(enc.encode("WebAppData"), enc.encode(botToken));
  const expected = toHex(await hmac(secret, enc.encode(dcs)));
  if (!safeEqual(expected, hash)) throw new AppError("auth", 401);
  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || nowSec - authDate > CFG.initDataMaxAgeSec) throw new AppError("auth_expired", 401);
  const user = JSON.parse(params.get("user") || "null");
  if (!user || typeof user.id !== "number") throw new AppError("auth", 401);
  return user;
}

// ───────────────────────── общее ─────────────────────────

export async function digest(v: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", enc.encode(v))).slice(0, 12);
}

export class AppError extends Error {
  constructor(public code: string, public status = 400) {
    super(code);
  }
}

// deno-lint-ignore no-explicit-any
type Any = any;

function str(v: unknown, max = CFG.maxText): string {
  return String(v ?? "").trim().slice(0, max);
}
function num(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new AppError("bad_request");
  return n;
}
function pt(v: Any): Pt {
  const p = { lat: num(v?.lat), lng: num(v?.lng) };
  if (Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180) throw new AppError("bad_request");
  if (!inCity(p)) throw new AppError("outside_city");
  return p;
}
// Багаж: 0 — нет, 1 — сумка, 2 — чемодан, 3 — крупный груз.
function luggage(v: unknown): number {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(3, Math.max(0, n)) : 0;
}
function uuid(v: unknown): string {
  const s = String(v ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(s)) throw new AppError("bad_request");
  return s;
}

function parseDataUrl(dataUrl: string): { mime: string; bytes: Uint8Array } {
  const m = /^data:(image\/(?:jpeg|webp|png));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || "");
  if (!m) throw new AppError("bad_photo");
  const bin = atob(m[2]);
  if (bin.length > CFG.maxPhotoBytes) throw new AppError("photo_too_big");
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { mime: m[1], bytes };
}
function toDataUrl(mime: string, bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${mime};base64,${btoa(s)}`;
}

// Короткие тексты уведомлений бота.
const NOTE: Record<string, Record<string, string>> = {
  uk: {
    open: "Відкрити «По дорозі»",
    start: "Привіт! «По дорозі» — сусіди підвозять тих, кому в той самий бік. Натисніть кнопку нижче.",
    phone_ok: "Дякуємо, номер підтверджено. Поверніться в застосунок.",
    phone_not_yours: "Надішліть, будь ласка, свій власний номер.",
    booking_new: "Новий запит на ваш маршрут: {name}, {price} грн.",
    booking_accepted: "Вас беруть у поїздку! Водій: {name}. Домовтеся в чаті, де зустрітися.",
    booking_declined: "На жаль, цього разу водій ({name}) не може вас взяти.",
    booking_countered: "Водій ({name}) пропонує ціну {price} грн.",
    counter_accepted: "Пасажир ({name}) погоджується на вашу ціну.",
    counter_declined: "Пасажир ({name}) відмовляється від вашої ціни.",
    booking_cancelled: "Поїздку скасовано ({name}).",
    ride_cancelled: "Водій скасував маршрут.",
    booking_expired: "Водій не відповів, запит знято. Пошукайте іншу машину в застосунку.",
    ride_reminder: "Ваш маршрут о {time} ще в силі? Якщо плани змінилися, скасуйте його, щоб пасажири не чекали.",
    rate_prompt: "Поїздку завершено. Оцініть, будь ласка, попутника — це допомагає всім.",
    msg_new: "{name}: нове повідомлення в чаті поїздки.",
    arrived: "{name}: «Я на місці».",
    paused: "Акаунт на перевірці після скарг. Напишіть у підтримку.",
    group_all: "Загальна група", group_drivers: "Група водіїв", group_passengers: "Група пасажирів",
    groups_title: "Наші групи — приєднуйтеся:", no_groups: "Групи ще не створені.",
    support_hint: "Питання чи проблема? Просто напишіть повідомлення сюди — його прочитає адміністратор. Групи: /groups",
    support_sent: "Передали в підтримку. Відповідь прийде сюди.", support_slow: "Забагато повідомлень. Зачекайте трохи.",
    support_reply: "Відповідь підтримки:", support_from: "Звернення від", support_how: "Щоб відповісти, відповідайте (Reply) на повідомлення нижче.",
    support_delivered: "Відповідь надіслано.", support_unknown: "Не знайшов, кому це відповідь. Відповідайте на пересланe повідомлення користувача.",
    admin_only: "Ця команда лише для адміністратора.",
    admin_help: "Команди адміністратора:\n/stats — статистика\n/setgroup all|drivers|passengers https://t.me/… — посилання на групу (або - щоб прибрати)\n/pause ID, /unpause ID — пауза акаунта\nЩоб відповісти на звернення — Reply на повідомлення користувача.",
    setgroup_ok: "Посилання збережено.", setgroup_usage: "Приклад: /setgroup drivers https://t.me/+AbCdEf (або /setgroup drivers - щоб прибрати)",
    delete_confirm: "Це видалить ваш акаунт, машину, точки й поїздки без можливості відновлення. Щоб підтвердити, надішліть: /delete_me yes",
    deleted: "Ваші дані видалено. Дякуємо, що були з нами.",
  },
  ru: {
    open: "Открыть «По пути»",
    start: "Привет! «По пути» — соседи подвозят тех, кому в ту же сторону. Нажмите кнопку ниже.",
    phone_ok: "Спасибо, номер подтверждён. Вернитесь в приложение.",
    phone_not_yours: "Пожалуйста, отправьте свой собственный номер.",
    booking_new: "Новый запрос на ваш маршрут: {name}, {price} грн.",
    booking_accepted: "Вас берут в поездку! Водитель: {name}. Договоритесь в чате, где встретиться.",
    booking_declined: "К сожалению, в этот раз водитель ({name}) не может вас взять.",
    booking_countered: "Водитель ({name}) предлагает цену {price} грн.",
    counter_accepted: "Пассажир ({name}) согласен на вашу цену.",
    counter_declined: "Пассажир ({name}) отказывается от вашей цены.",
    booking_cancelled: "Поездка отменена ({name}).",
    ride_cancelled: "Водитель отменил маршрут.",
    booking_expired: "Водитель не ответил, запрос снят. Поищите другую машину в приложении.",
    ride_reminder: "Ваш маршрут в {time} ещё в силе? Если планы поменялись, отмените его, чтобы пассажиры не ждали.",
    rate_prompt: "Поездка завершена. Оцените, пожалуйста, попутчика — это помогает всем.",
    msg_new: "{name}: новое сообщение в чате поездки.",
    arrived: "{name}: «Я на месте».",
    paused: "Аккаунт на проверке после жалоб. Напишите в поддержку.",
    group_all: "Общая группа", group_drivers: "Группа водителей", group_passengers: "Группа пассажиров",
    groups_title: "Наши группы — присоединяйтесь:", no_groups: "Группы ещё не созданы.",
    support_hint: "Вопрос или проблема? Просто напишите сообщение сюда — его прочитает администратор. Группы: /groups",
    support_sent: "Передали в поддержку. Ответ придёт сюда.", support_slow: "Слишком много сообщений. Подождите немного.",
    support_reply: "Ответ поддержки:", support_from: "Обращение от", support_how: "Чтобы ответить, ответьте (Reply) на сообщение ниже.",
    support_delivered: "Ответ отправлен.", support_unknown: "Не нашёл, кому это ответ. Отвечайте на пересланное сообщение пользователя.",
    admin_only: "Эта команда только для администратора.",
    admin_help: "Команды администратора:\n/stats — статистика\n/setgroup all|drivers|passengers https://t.me/… — ссылка на группу (или - чтобы убрать)\n/pause ID, /unpause ID — пауза аккаунта\nЧтобы ответить на обращение — Reply на сообщение пользователя.",
    setgroup_ok: "Ссылка сохранена.", setgroup_usage: "Пример: /setgroup drivers https://t.me/+AbCdEf (или /setgroup drivers - чтобы убрать)",
    delete_confirm: "Это удалит ваш аккаунт, машину, точки и поездки без возможности восстановления. Чтобы подтвердить, отправьте: /delete_me yes",
    deleted: "Ваши данные удалены. Спасибо, что были с нами.",
  },
};
function note(lang: string, key: string, vars: Record<string, string | number> = {}): string {
  const s = (NOTE[lang] || NOTE.uk)[key] || key;
  return s.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ""));
}

// ───────────────────────── приложение ─────────────────────────

export type Deps = {
  sql: ReturnType<typeof postgres>;
  botToken: string;
  webhookSecret: string;
  appUrl: string;
  fuelPrice: number;
  tomtomKey?: string;
  fetch?: typeof fetch;
  now?: () => Date;
  sendTelegram?: (chatId: number, text: string, buttonUrl?: string, buttonText?: string) => Promise<void>;
  tgApi?: (method: string, body: Any) => Promise<Any>;
  adminIds?: number[];
};

export function createApp(deps: Deps) {
  const { sql } = deps;
  const now = deps.now ?? (() => new Date());

  // Любой вызов Telegram Bot API. Ошибки не роняют запрос: данные уже сохранены.
  async function tgApi(method: string, body: Any): Promise<Any> {
    if (deps.tgApi) return await deps.tgApi(method, body);
    if (deps.sendTelegram) {
      if (method === "sendMessage") {
        const b = body.reply_markup?.inline_keyboard?.[0]?.[0];
        await deps.sendTelegram(body.chat_id, body.text, b?.web_app?.url, b?.text);
      }
      return { message_id: 0 };
    }
    try {
      const res = await fetch(`https://api.telegram.org/bot${deps.botToken}/${method}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(4000),
      });
      const j = await res.json();
      return j.ok ? j.result : null;
    } catch (_) { return null; }
  }
  async function send(chatId: number, text: string, buttonUrl?: string, buttonText?: string, extraRows?: Any[][]) {
    if (!chatId || chatId < 0) return null; // в группы бот сам ничего не пишет
    const kb: Any[][] = [];
    if (buttonUrl) kb.push([{ text: buttonText, web_app: { url: buttonUrl } }]);
    if (extraRows) kb.push(...extraRows);
    const body: Any = { chat_id: chatId, text };
    if (kb.length) body.reply_markup = { inline_keyboard: kb };
    return await tgApi("sendMessage", body);
  }

  // ── администратор, настройки, группы ──
  const isAdmin = (id: number) => (deps.adminIds || []).includes(Number(id));
  function requireAdmin(id: number) { if (!isAdmin(id)) throw new AppError("forbidden", 403); }
  async function getSetting(key: string) {
    const [r] = await sql`select value from poputi.settings where key = ${key}`;
    return r?.value ?? "";
  }
  async function setSetting(key: string, value: string) {
    await sql`insert into poputi.settings (key, value) values (${key}, ${value})
              on conflict (key) do update set value = excluded.value, updated_at = now()`;
  }
  const GROUP_KEYS = ["all", "drivers", "passengers"] as const;
  async function groupLinks() {
    const rows = await sql`select key, value from poputi.settings where key like 'group_%'`;
    const out: Record<string, string> = {};
    for (const r of rows) out[String(r.key).slice(6)] = r.value;
    return out;
  }
  function validGroupLink(v: string) { return /^https:\/\/t\.me\/[A-Za-z0-9_+\/-]{2,100}$/.test(v); }
  async function groupRows(lang: string, role: string) {
    const g = await groupLinks();
    const rows: Any[][] = [];
    if (g.all) rows.push([{ text: note(lang, "group_all"), url: g.all }]);
    if (g.drivers && role !== "passenger") rows.push([{ text: note(lang, "group_drivers"), url: g.drivers }]);
    if (g.passengers && role !== "driver") rows.push([{ text: note(lang, "group_passengers"), url: g.passengers }]);
    return rows;
  }
  let botName: string | null = null;
  async function botUsername() {
    if (botName === null) { const me = await tgApi("getMe", {}); botName = me?.username || ""; }
    return botName;
  }
  async function notifyAdmins(text: string) {
    for (const a of deps.adminIds || []) await send(a, text);
  }

  // ── статистика ──
  async function statsData() {
    const T = sql`(date_trunc('day', now() at time zone 'Europe/Kyiv') at time zone 'Europe/Kyiv')`;
    const [u] = await sql`
      select count(*)::int as total,
        count(*) filter (where registered_at is not null)::int as registered,
        (select count(*)::int from poputi.cars) as drivers,
        count(*) filter (where created_at >= ${T})::int as new_today,
        count(*) filter (where created_at >= now() - interval '7 days')::int as new_7d,
        count(*) filter (where last_seen_at >= now() - interval '24 hours')::int as active_24h,
        count(*) filter (where last_seen_at >= now() - interval '7 days')::int as active_7d,
        count(*) filter (where paused)::int as paused
      from poputi.users`;
    const [r] = await sql`
      select count(*) filter (where created_at >= ${T})::int as today,
             count(*) filter (where created_at >= now() - interval '7 days')::int as d7
      from poputi.rides`;
    // Поездки администратора с самим собой (режим тестирования) в статистику не попадают.
    const [b] = await sql`
      select count(*) filter (where b.created_at >= ${T})::int as today,
        count(*) filter (where b.created_at >= now() - interval '7 days')::int as d7,
        count(*) filter (where b.created_at >= now() - interval '7 days' and b.accepted_at is not null)::int as accepted_7d,
        count(*) filter (where b.created_at >= now() - interval '7 days' and b.status = 'done')::int as done_7d,
        count(*) filter (where b.created_at >= now() - interval '7 days' and b.status = 'cancelled')::int as cancelled_7d,
        count(*) filter (where b.created_at >= now() - interval '7 days' and b.status = 'expired')::int as expired_7d,
        count(*) filter (where b.created_at >= now() - interval '7 days' and b.status = 'declined')::int as declined_7d
      from poputi.bookings b join poputi.rides rr on rr.id = b.ride_id where b.passenger_id <> rr.driver_id`;
    const [q] = await sql`
      select round(avg(stars)::numeric, 2) as avg, count(*)::int as n,
        count(*) filter (where created_at >= now() - interval '7 days')::int as n_7d
      from poputi.visible_reviews`;
    const [c] = await sql`select count(*) filter (where created_at >= now() - interval '7 days')::int as d7 from poputi.complaints`;
    const hours = await sql`
      select extract(hour from b.created_at at time zone 'Europe/Kyiv')::int as h, count(*)::int as n
      from poputi.bookings b join poputi.rides rr on rr.id = b.ride_id
      where b.created_at >= now() - interval '30 days' and b.passenger_id <> rr.driver_id group by 1 order by 1`;
    const [m] = await sql`select coalesce(sum(n), 0)::int as n from poputi.api_usage
                          where day = (now() at time zone 'Europe/Kyiv')::date`;
    const byHour = Array.from({ length: 24 }, (_, h) => hours.find((x: Any) => x.h === h)?.n ?? 0);
    return {
      users: u, rides: r, bookings: b, complaints7d: c.d7,
      rating: { avg: q.avg != null ? Number(q.avg) : null, reviews: q.n, reviews7d: q.n_7d },
      byHour, maps: { today: m.n, limit: 2500 },
    };
  }
  async function statsText(lang: string) {
    const s = await statsData();
    const ru = lang === "ru";
    const peak = s.byHour.map((n: number, h: number) => [n, h]).sort((a: number[], b: number[]) => b[0] - a[0]).filter((x: number[]) => x[0] > 0).slice(0, 3)
      .map((x: number[]) => `${String(x[1]).padStart(2, "0")}:00`).join(", ") || "—";
    const conv = s.bookings.d7 ? Math.round((s.bookings.done_7d / s.bookings.d7) * 100) : 0;
    return [
      ru ? "📊 Статистика «По пути»" : "📊 Статистика «По дорозі»",
      "",
      (ru ? "Пользователи: " : "Користувачі: ") + `${s.users.total} (${ru ? "зарегистрированы" : "зареєстровані"} ${s.users.registered}, ${ru ? "водителей" : "водіїв"} ${s.users.drivers})`,
      (ru ? "Новые: сегодня " : "Нові: сьогодні ") + `${s.users.new_today}, ${ru ? "за 7 дней" : "за 7 днів"} ${s.users.new_7d}`,
      (ru ? "Активные: 24 ч " : "Активні: 24 год ") + `${s.users.active_24h}, ${ru ? "7 дней" : "7 днів"} ${s.users.active_7d}`,
      (ru ? "Маршруты: сегодня " : "Маршрути: сьогодні ") + `${s.rides.today}, ${ru ? "за 7 дней" : "за 7 днів"} ${s.rides.d7}`,
      (ru ? "Заявки за 7 дней: " : "Запити за 7 днів: ") + `${s.bookings.d7} → ${ru ? "приняты" : "прийнято"} ${s.bookings.accepted_7d}, ${ru ? "поездок" : "поїздок"} ${s.bookings.done_7d} (${conv}%)`,
      (ru ? "Не состоялись: отменены " : "Не відбулися: скасовано ") + `${s.bookings.cancelled_7d}, ${ru ? "истекли" : "минули"} ${s.bookings.expired_7d}, ${ru ? "отклонены" : "відхилено"} ${s.bookings.declined_7d}`,
      (ru ? "Рейтинг: " : "Рейтинг: ") + `${s.rating.avg ?? "—"} (${ru ? "отзывов" : "відгуків"} ${s.rating.reviews}), ${ru ? "жалоб за 7 дней" : "скарг за 7 днів"} ${s.complaints7d}, ${ru ? "на паузе" : "на паузі"} ${s.users.paused}`,
      (ru ? "Часы пик: " : "Години пік: ") + peak,
      (ru ? "Карты сегодня: " : "Карти сьогодні: ") + `${s.maps.today} / ${s.maps.limit}`,
    ].join("\n");
  }

  async function notify(userId: number, key: string, vars: Record<string, string | number> = {}, path = "") {
    const [u] = await sql`select lang from poputi.users where id = ${userId}`;
    const lang = u?.lang || "uk";
    const url = deps.appUrl ? deps.appUrl + (path ? `#${path}` : "") : undefined;
    await send(userId, note(lang, key, vars), url, note(lang, "open"));
  }

  // ── карты TomTom: ключ только на сервере, кеш и ограничение частоты, чтобы уложиться в бесплатный лимит ──
  const ttCache = new Map<string, { t: number; v: Any }>();
  async function tt(path: string, params: Record<string, string | number | boolean>, ttlMs: number) {
    if (!deps.tomtomKey) throw new AppError("maps_unavailable", 503);
    const ck = path + "?" + JSON.stringify(params);
    const hit = ttCache.get(ck);
    if (hit && Date.now() - hit.t < ttlMs) return hit.v;
    const qs = new URLSearchParams({ key: deps.tomtomKey });
    for (const [k, v] of Object.entries(params)) qs.set(k, String(v));
    let res: Response;
    try {
      res = await (deps.fetch ?? fetch)(`https://api.tomtom.com/${path}?${qs}`, { signal: AbortSignal.timeout(8000) });
    } catch (_) { throw new AppError("maps_unavailable", 503); }
    if (!res.ok) {
      console.warn("tomtom", res.status, path.split("/").slice(0, 3).join("/"));
      throw new AppError(res.status === 429 || res.status === 403 ? "maps_limit" : "maps_unavailable", 503);
    }
    const v = await res.json();
    ttCache.set(ck, { t: Date.now(), v });
    const kind = path.split("/")[0];
    await sql`insert into poputi.api_usage (day, kind, n) values ((now() at time zone 'Europe/Kyiv')::date, ${kind}, 1)
              on conflict (day, kind) do update set n = poputi.api_usage.n + 1`;
    if (ttCache.size > 400) ttCache.delete(ttCache.keys().next().value as string);
    return v;
  }
  const hits = new Map<string, number[]>();
  function limit(userId: number, kind: string, perMin: number) {
    const k = userId + ":" + kind, now0 = Date.now();
    const arr = (hits.get(k) || []).filter((x) => now0 - x < 60000);
    if (arr.length >= perMin) throw new AppError("too_fast", 429);
    arr.push(now0); hits.set(k, arr);
  }
  const ttLang = (lang: string) => (lang === "ru" ? "ru-RU" : "uk-UA");
  const r5 = (x: number) => Math.round(x * 1e5) / 1e5;

  // Маршрут A→B с пробками и вариантами объезда.
  async function planRoute(a: Pt, b: Pt, alternatives: number) {
    const j = await tt(`routing/1/calculateRoute/${a.lat},${a.lng}:${b.lat},${b.lng}/json`, {
      traffic: true, maxAlternatives: alternatives, routeType: "fastest", travelMode: "car",
      sectionType: "traffic", computeTravelTimeFor: "all",
    }, 3 * 60000);
    return (j.routes || []).slice(0, 3).map((r: Any) => {
      const pts: LL[] = (r.legs || []).flatMap((l: Any) => (l.points || []).map((p: Any) => [p.latitude, p.longitude] as LL));
      const jams = (r.sections || [])
        .filter((x: Any) => x.sectionType === "TRAFFIC" && (x.magnitudeOfDelay ?? 0) >= 1)
        .map((x: Any) => ({
          level: Math.min(4, Number(x.magnitudeOfDelay) || 1),
          delayS: Number(x.delayInSeconds) || 0,
          points: simplify(pts.slice(x.startPointIndex, x.endPointIndex + 1), 10).map(([la, lo]) => [r5(la), r5(lo)]),
        }));
      const sm = r.summary || {};
      return {
        lengthM: Number(sm.lengthInMeters) || 0,
        timeS: Number(sm.travelTimeInSeconds) || 0,
        delayS: Number(sm.trafficDelayInSeconds) || 0,
        points: simplify(pts, 8).map(([la, lo]) => [r5(la), r5(lo)] as LL),
        jams,
      };
    });
  }

  // Подходит ли маршрут пассажиру: пешком до линии маршрута или небольшой крюк водителя.
  function matchRide(r: Any, P: Pt, D: Pt, slackMin = 0) {
    const route: LL[] | null = r.route ? (typeof r.route === "string" ? JSON.parse(r.route) : r.route) : null;
    if (route && route.length > 1 && r.walk_radius_m > 0) {
      const m = routeMatch(route, P, D, r.walk_radius_m);
      if (m) {
        const toPickupMin = r.route_time_s && m.totalM
          ? Math.round(((m.alongP / m.totalM) * r.route_time_s) / 60)
          : Math.round(m.alongP / CFG.speedMPerMin);
        return { mode: "walk", detourMin: 0, walkM: Math.round(m.walkPickupM), meet: m.meet, toPickupMin, km: (m.alongD - m.alongP) / 1000 };
      }
    }
    const d = detour({ lat: Number(r.from_lat), lng: Number(r.from_lng) }, { lat: Number(r.to_lat), lng: Number(r.to_lng) }, P, D);
    // Допуск на пересчёт — только если водитель вообще разрешил крюк.
    if (d.detourMin <= r.max_detour_min + (r.max_detour_min > 0 ? slackMin : 0)) {
      return { mode: "detour", detourMin: d.detourMin, walkM: 0, meet: P, toPickupMin: d.toPickupMin, km: d.passengerKm + d.extraKm };
    }
    return null;
  }

  // ── рейтинг и профиль ──

  async function ratingOf(userId: number) {
    const [r] = await sql`select rating, reviews from poputi.user_ratings where user_id = ${userId}`;
    const tags = await sql`
      select tag, count(*)::int as n
      from poputi.visible_reviews v, unnest(v.tags) as tag
      where v.target_id = ${userId}
      group by tag order by n desc, tag limit 3`;
    const reviews = r?.reviews ?? 0;
    return {
      rating: r ? Number(r.rating) : null,
      reviews,
      isNew: reviews < CFG.newbieReviews,
      tags: tags.map((t: Any) => ({ tag: t.tag, n: t.n })),
    };
  }

  async function getUser(id: number) {
    const [u] = await sql`select * from poputi.users where id = ${id}`;
    if (!u) throw new AppError("not_registered", 403);
    return u;
  }

  function assertActive(u: Any) {
    if (u.paused) throw new AppError("paused", 403);
  }
  function assertRegistered(u: Any) {
    if (!u.registered_at || !u.phone_verified_at) throw new AppError("not_registered", 403);
    assertActive(u);
  }

  async function isBlocked(a: number, b: number) {
    const [r] = await sql`
      select 1 from poputi.blocks
      where (user_id = ${a} and blocked_id = ${b}) or (user_id = ${b} and blocked_id = ${a}) limit 1`;
    return !!r;
  }

  async function savePhoto(owner: number, kind: "place" | "chat", dataUrl: string): Promise<string> {
    const { mime, bytes } = parseDataUrl(dataUrl);
    const [p] = await sql`
      insert into poputi.photos (owner_id, kind, mime, data) values (${owner}, ${kind}, ${mime}, ${bytes})
      returning id`;
    return p.id;
  }

  async function bookingFor(userId: number, bookingId: string) {
    const [b] = await sql`
      select b.*, r.driver_id, r.from_label, r.to_label, r.depart_at, r.price as ride_price, r.status as ride_status
      from poputi.bookings b join poputi.rides r on r.id = b.ride_id
      where b.id = ${bookingId}`;
    if (!b) throw new AppError("not_found", 404);
    // bigint из базы приходит строкой — сравниваем как числа.
    if (Number(b.passenger_id) !== userId && Number(b.driver_id) !== userId) throw new AppError("forbidden", 403);
    return b;
  }

  function publicUser(u: Any) {
    return { id: Number(u.id), name: u.first_name };
  }

  async function driversAcceptedToday(driverId: number) {
    const [r] = await sql`
      select count(*)::int as n from poputi.bookings b join poputi.rides r on r.id = b.ride_id
      where r.driver_id = ${driverId} and b.status in ('accepted', 'done')
        and b.accepted_at >= (date_trunc('day', now() at time zone 'Europe/Kyiv') at time zone 'Europe/Kyiv')`;
    return r.n as number;
  }

  // Принять запрос: место занимается атомарно, чтобы двое не получили одно место.
  async function acceptBooking(b: Any, finalPrice: number) {
    if ((await driversAcceptedToday(b.driver_id)) >= CFG.driverDailyLimit) throw new AppError("daily_limit");
    await sql.begin(async (tx: Any) => {
      const [seat] = await tx`
        update poputi.rides set seats_left = seats_left - 1
        where id = ${b.ride_id} and seats_left > 0 and status = 'open' returning seats_left`;
      if (!seat) throw new AppError("no_seats");
      const [ok] = await tx`
        update poputi.bookings set status = 'accepted', price = ${finalPrice}, accepted_at = now()
        where id = ${b.id} and status in ('pending', 'countered') returning id`;
      if (!ok) throw new AppError("bad_state");
    });
  }

  // ── действия мини-приложения ──

  const actions: Record<string, (me: TgUser, p: Any) => Promise<Any>> = {
    async "me.get"(tg) {
      const lang = tg.language_code === "ru" ? "ru" : "uk";
      await sql`
        insert into poputi.users (id, first_name, username, lang)
        values (${tg.id}, ${str(tg.first_name, 64)}, ${tg.username ?? null}, ${lang})
        on conflict (id) do update set username = excluded.username, last_seen_at = now()`;
      const u = await getUser(tg.id);
      const [car] = await sql`select make_model, color, plate, seats from poputi.cars where user_id = ${tg.id}`;
      const places = await sql`
        select id, title, note, lat, lng, photo_id from poputi.places where user_id = ${tg.id} order by created_at`;
      const trips = await sql`
        select b.id, b.status, b.price, b.counter_price, b.drop_label, r.from_label, r.to_label, r.depart_at,
               (r.driver_id = ${tg.id}) as as_driver,
               exists (select 1 from poputi.reviews v where v.booking_id = b.id and v.author_id = ${tg.id}) as reviewed
        from poputi.bookings b join poputi.rides r on r.id = b.ride_id
        where (b.passenger_id = ${tg.id} or r.driver_id = ${tg.id})
          and (b.status in ('pending', 'countered', 'accepted')
               or (b.status = 'done' and b.finished_at > now() - interval '7 days')
               or (b.status = 'expired' and b.created_at > now() - interval '2 hours'))
        order by r.depart_at desc limit 20`;
      const rides = await sql`
        select r.id, r.from_label, r.to_label, r.depart_at, r.seats_left, r.price,
               (select count(*)::int from poputi.bookings b where b.ride_id = r.id and b.status in ('pending', 'countered')) as waiting
        from poputi.rides r
        where r.driver_id = ${tg.id} and r.status = 'open' and r.depart_at > now() - interval '3 hours'
        order by r.depart_at`;
      return {
        user: {
          id: Number(u.id), firstName: u.first_name, lang: u.lang, role: u.role,
          phoneVerified: !!u.phone_verified_at, phoneTail: u.phone ? String(u.phone).slice(-4) : null,
          registered: !!u.registered_at, paused: u.paused, minDriverRating: Number(u.min_driver_rating),
        },
        car: car ?? null,
        places: places.map((p: Any) => ({ ...p, lat: Number(p.lat), lng: Number(p.lng) })),
        trips: trips.map((t: Any) => ({ ...t, needsReview: t.status === "done" && !t.reviewed })),
        rides,
        rating: await ratingOf(tg.id),
        admin: isAdmin(tg.id), testMode: isAdmin(tg.id) && !!u.test_mode,
        groups: await groupLinks(), bot: await botUsername(),
        config: { maps: !!deps.tomtomKey, fuelPrice: deps.fuelPrice, litersPerKm: CFG.litersPerKm, roadFactor: CFG.roadFactor, minPrice: CFG.minPrice, center: CFG.cityCenter },
      };
    },

    async "me.save"(tg, p) {
      const u = await getUser(tg.id);
      assertActive(u);
      if (!u.phone_verified_at) throw new AppError("phone_required");
      if (!p.rulesAccepted && !u.rules_accepted_at) throw new AppError("rules_required");
      const role = p.role === "driver" ? "driver" : "passenger";
      const name = str(p.firstName, 40);
      if (!name) throw new AppError("name_required");
      // Язык меняем, только если его прислали; иначе оставляем прежний.
      const lang = p.lang === "ru" || p.lang === "uk" ? p.lang : u.lang;
      if (role === "driver" || p.car) {
        const c = p.car || {};
        const car = { mm: str(c.makeModel, 40), color: str(c.color, 30), plate: str(c.plate, 15).toUpperCase(), seats: Math.round(num(c.seats)) };
        if (role === "driver" && (!car.mm || !car.color || !car.plate)) throw new AppError("car_required");
        if (car.seats < 1 || car.seats > 6) throw new AppError("bad_seats");
        if (car.mm) {
          await sql`
            insert into poputi.cars (user_id, make_model, color, plate, seats)
            values (${tg.id}, ${car.mm}, ${car.color}, ${car.plate}, ${car.seats})
            on conflict (user_id) do update set make_model = excluded.make_model, color = excluded.color,
              plate = excluded.plate, seats = excluded.seats, updated_at = now()`;
        }
      }
      const minDriver = p.minDriverRating != null ? Math.min(5, Math.max(0, num(p.minDriverRating))) : Number(u.min_driver_rating);
      await sql`
        update poputi.users set first_name = ${name}, role = ${role}, lang = ${lang}, min_driver_rating = ${minDriver},
          rules_accepted_at = coalesce(rules_accepted_at, now()), registered_at = coalesce(registered_at, now())
        where id = ${tg.id}`;
      return { ok: true };
    },

    async "place.save"(tg, p) {
      const u = await getUser(tg.id);
      assertActive(u);
      const at = pt(p);
      const title = str(p.title, 40) || "Точка";
      const noteText = str(p.note, 200);
      let photoId: string | null = p.keepPhotoId ? uuid(p.keepPhotoId) : null;
      if (p.photo) photoId = await savePhoto(tg.id, "place", p.photo);
      if (p.id) {
        const [r] = await sql`
          update poputi.places set title = ${title}, note = ${noteText}, lat = ${at.lat}, lng = ${at.lng}, photo_id = ${photoId}
          where id = ${uuid(p.id)} and user_id = ${tg.id} returning id`;
        if (!r) throw new AppError("not_found", 404);
        return { id: r.id, photoId };
      }
      const [{ n }] = await sql`select count(*)::int as n from poputi.places where user_id = ${tg.id}`;
      if (n >= 10) throw new AppError("too_many_places");
      const [r] = await sql`
        insert into poputi.places (user_id, title, note, lat, lng, photo_id)
        values (${tg.id}, ${title}, ${noteText}, ${at.lat}, ${at.lng}, ${photoId}) returning id`;
      return { id: r.id, photoId };
    },

    async "place.delete"(tg, p) {
      await sql`delete from poputi.places where id = ${uuid(p.id)} and user_id = ${tg.id}`;
      return { ok: true };
    },

    async "photo.get"(tg, p) {
      const id = uuid(p.id);
      const [ph] = await sql`
        select ph.mime, ph.data from poputi.photos ph
        where ph.id = ${id} and (
          ph.owner_id = ${tg.id}
          or exists (select 1 from poputi.bookings b join poputi.rides r on r.id = b.ride_id
                     where b.pickup_photo_id = ph.id
                       and (b.passenger_id = ${tg.id} or (r.driver_id = ${tg.id} and b.status in ('accepted', 'done'))))
          or exists (select 1 from poputi.messages m join poputi.bookings b on b.id = m.booking_id
                     join poputi.rides r on r.id = b.ride_id
                     where m.photo_id = ph.id and (b.passenger_id = ${tg.id} or r.driver_id = ${tg.id})))`;
      if (!ph) throw new AppError("not_found", 404);
      return { dataUrl: toDataUrl(ph.mime, new Uint8Array(ph.data)) };
    },

    // Подсказки адресов при вводе (только Днепр и окрестности).
    async "geo.search"(tg, p) {
      const q = str(p.q, 80);
      if (q.length < 3) return { results: [] };
      limit(tg.id, "search", 40);
      const [u] = await sql`select lang from poputi.users where id = ${tg.id}`;
      const c = CFG.cityCenter;
      const j = await tt(`search/2/search/${encodeURIComponent(q)}.json`, {
        typeahead: true, limit: 6, countrySet: "UA", lat: c.lat, lon: c.lng, radius: CFG.cityRadiusKm * 1000, language: ttLang(u?.lang),
      }, 10 * 60000);
      const results = (j.results || []).map((x: Any) => {
        const a = x.address || {};
        const lat = Number(x.position?.lat), lng = Number(x.position?.lon);
        const name = x.poi?.name || a.streetNameAndNumber || a.streetName || a.municipalitySubdivision || a.freeformAddress || "";
        const area = [a.streetNameAndNumber && x.poi?.name ? a.streetNameAndNumber : "", a.municipalitySubdivision || a.municipality || ""].filter(Boolean).join(", ");
        return { label: name, address: area, lat, lng };
      }).filter((x: Any) => Number.isFinite(x.lat) && inCity(x));
      return { results };
    },

    // Адрес под точкой на карте или геолокацией.
    async "geo.reverse"(tg, p) {
      const at = pt(p);
      limit(tg.id, "reverse", 30);
      const [u] = await sql`select lang from poputi.users where id = ${tg.id}`;
      const j = await tt(`search/2/reverseGeocode/${at.lat.toFixed(5)},${at.lng.toFixed(5)}.json`, { radius: 100, language: ttLang(u?.lang) }, 60 * 60000);
      const a = j.addresses?.[0]?.address || {};
      return {
        label: a.streetNameAndNumber || a.streetName || a.municipalitySubdivision || a.freeformAddress || "",
        address: [a.municipalitySubdivision, a.municipality].filter(Boolean).join(", "),
      };
    },

    // Маршрут заранее, как в такси: линия, расстояние, время, пробки и варианты объезда.
    async "route.plan"(tg, p) {
      const a = pt(p.from), b = pt(p.to);
      if (distM(a, b) < 300) throw new AppError("too_short");
      limit(tg.id, "route", 20);
      const routes = await planRoute(a, b, p.alternatives ? 2 : 0);
      if (!routes.length) throw new AppError("no_route");
      return { routes: routes.map((r: Any) => ({ ...r, cap: priceCap(r.lengthM / 1000, deps.fuelPrice) })) };
    },

    // Водитель публикует маршрут.
    async "ride.create"(tg, p) {
      const u = await getUser(tg.id);
      assertRegistered(u);
      const [car] = await sql`select seats from poputi.cars where user_id = ${tg.id}`;
      if (!car) throw new AppError("car_required");
      const a = pt(p.from), b = pt(p.to);
      if (distM(a, b) < 500) throw new AppError("too_short");
      const departAt = new Date(num(p.departAt));
      const t = now().getTime();
      if (departAt.getTime() < t - 10 * 60000 || departAt.getTime() > t + 24 * 3600000) throw new AppError("bad_time");
      const seats = Math.round(num(p.seats));
      if (seats < 1 || seats > car.seats) throw new AppError("bad_seats");
      // Если подключён TomTom и водитель выбрал вариант — сохраняем настоящую линию маршрута.
      let route: Any = null;
      if (deps.tomtomKey && p.routeIndex != null) {
        const routes = await planRoute(a, b, 2);
        route = routes[Math.max(0, Math.min(routes.length - 1, Math.round(num(p.routeIndex))))] || null;
      }
      const cap = priceCap(route ? route.lengthM / 1000 : routeKm(a, b), deps.fuelPrice);
      const price = Math.round(num(p.price));
      if (price < CFG.minPrice || price > cap) throw new AppError("price_over_cap");
      const walkRadius = Math.min(1500, Math.max(0, Math.round(num(p.walkRadiusM ?? 500))));
      const maxDetour = Math.min(30, Math.max(0, Math.round(num(p.maxDetourMin ?? 5))));
      const minRating = p.minPassengerRating == null || p.minPassengerRating === "" ? null : Math.min(5, Math.max(0, num(p.minPassengerRating)));
      const maxLuggage = luggage(p.maxLuggage ?? 2);
      const [{ n }] = await sql`
        select count(*)::int as n from poputi.rides where driver_id = ${tg.id} and status = 'open' and depart_at > now()`;
      if (n >= 3) throw new AppError("too_many_rides");
      const [r] = await sql`
        insert into poputi.rides (driver_id, from_lat, from_lng, from_label, to_lat, to_lng, to_label, depart_at,
          seats_total, seats_left, price, max_detour_min, min_passenger_rating, max_luggage,
          route, route_len_m, route_time_s, walk_radius_m)
        values (${tg.id}, ${a.lat}, ${a.lng}, ${str(p.from.label, 80) || "—"}, ${b.lat}, ${b.lng}, ${str(p.to.label, 80) || "—"},
          ${departAt}, ${seats}, ${seats}, ${price}, ${maxDetour}, ${minRating}, ${maxLuggage},
          ${route ? sql.json(route.points) : null}, ${route ? route.lengthM : null}, ${route ? route.timeS : null}, ${route ? walkRadius : 0})
        returning id`;
      return { id: r.id, cap };
    },

    // Маршрут водителя и запросы к нему.
    async "ride.get"(tg, p) {
      const [r] = await sql`select * from poputi.rides where id = ${uuid(p.id)} and driver_id = ${tg.id}`;
      if (!r) throw new AppError("not_found", 404);
      const rows = await sql`
        select b.*, u.first_name from poputi.bookings b join poputi.users u on u.id = b.passenger_id
        where b.ride_id = ${r.id} and b.status in ('pending', 'countered', 'accepted')
        order by b.created_at`;
      const bookings = [];
      for (const b of rows) {
        bookings.push({
          id: b.id, status: b.status, price: b.price, counterPrice: b.counter_price, detourMin: b.detour_min,
          pickupNote: b.status === "accepted" ? b.pickup_note : "", hasPhoto: b.status === "accepted" && !!b.pickup_photo_id, dropLabel: b.drop_label, pickupEta: b.pickup_eta, luggage: b.luggage,
          walkM: b.walk_m, meet: b.meet_lat != null ? { lat: Number(b.meet_lat), lng: Number(b.meet_lng) } : null,
          passenger: { ...publicUser({ id: b.passenger_id, first_name: b.first_name }), ...(await ratingOf(Number(b.passenger_id))) },
        });
      }
      return {
        ride: {
          id: r.id, fromLabel: r.from_label, toLabel: r.to_label, departAt: r.depart_at, seatsLeft: r.seats_left,
          seatsTotal: r.seats_total, price: r.price, status: r.status, minPassengerRating: r.min_passenger_rating, maxLuggage: r.max_luggage,
          route: r.route ?? null, routeLenM: r.route_len_m, routeTimeS: r.route_time_s, walkRadiusM: r.walk_radius_m,
          from: { lat: Number(r.from_lat), lng: Number(r.from_lng) }, to: { lat: Number(r.to_lat), lng: Number(r.to_lng) },
        },
        bookings,
        hiddenLowRating: 0,
      };
    },

    async "ride.cancel"(tg, p) {
      const [r] = await sql`
        update poputi.rides set status = 'cancelled' where id = ${uuid(p.id)} and driver_id = ${tg.id} and status = 'open'
        returning id`;
      if (!r) throw new AppError("not_found", 404);
      const affected = await sql`
        update poputi.bookings set status = 'cancelled'
        where ride_id = ${r.id} and status in ('pending', 'countered', 'accepted') returning passenger_id`;
      for (const a of affected) await notify(Number(a.passenger_id), "ride_cancelled");
      return { ok: true };
    },

    // Пассажир ищет машины, которым по пути.
    async "search"(tg, p) {
      const u = await getUser(tg.id);
      assertRegistered(u);
      const P = pt(p.pickup), D = pt(p.drop);
      const at = new Date(num(p.at));
      const bag = luggage(p.luggage ?? 0);
      const selfOk = isAdmin(tg.id) && !!u.test_mode;
      const rides = await sql`
        select r.*, u.first_name, c.make_model, c.color
        from poputi.rides r
        join poputi.users u on u.id = r.driver_id and not u.paused
        left join poputi.cars c on c.user_id = r.driver_id
        where r.status = 'open' and r.seats_left > 0 and (r.driver_id <> ${tg.id} or ${selfOk}) and r.max_luggage >= ${bag}
          and r.depart_at between ${new Date(at.getTime() - 3 * 3600000)} and ${new Date(at.getTime() + 2 * 3600000)}
          and r.depart_at > now() - interval '15 minutes'
          and not exists (select 1 from poputi.blocks bl where (bl.user_id = ${tg.id} and bl.blocked_id = r.driver_id)
                                                      or (bl.user_id = r.driver_id and bl.blocked_id = ${tg.id}))`;
      const myRating = await ratingOf(tg.id);
      const out = [];
      for (const r of rides) {
        const d = matchRide(r, P, D);
        if (!d) continue;
        const pickupAt = new Date(new Date(r.depart_at).getTime() + d.toPickupMin * 60000);
        const diffMin = (pickupAt.getTime() - at.getTime()) / 60000;
        if (diffMin < -CFG.searchBeforeMin || diffMin > CFG.searchAfterMin) continue;
        if (r.min_passenger_rating != null && !myRating.isNew && (myRating.rating ?? 0) < Number(r.min_passenger_rating)) continue;
        const cap = priceCap(d.km, deps.fuelPrice);
        out.push({
          mode: d.mode, walkM: d.walkM,
          rideId: r.id,
          driver: { ...publicUser({ id: r.driver_id, first_name: r.first_name }), ...(await ratingOf(Number(r.driver_id))) },
          car: r.make_model ? { makeModel: r.make_model, color: r.color } : null,
          departAt: r.depart_at,
          pickupAt,
          detourMin: d.detourMin,
          seatsLeft: r.seats_left,
          maxLuggage: r.max_luggage,
          price: Math.min(r.price, cap),
          cap,
        });
      }
      out.sort((x, y) => Math.abs(new Date(x.pickupAt).getTime() - at.getTime()) - Math.abs(new Date(y.pickupAt).getTime() - at.getTime()));
      return { results: out, cap: priceCap(routeKm(P, D), deps.fuelPrice) };
    },

    async "booking.create"(tg, p) {
      const u = await getUser(tg.id);
      assertRegistered(u);
      const [r] = await sql`select * from poputi.rides where id = ${uuid(p.rideId)}`;
      if (!r || r.status !== "open" || r.seats_left < 1) throw new AppError("ride_unavailable");
      if (Number(r.driver_id) === tg.id && !(isAdmin(tg.id) && u.test_mode)) throw new AppError("own_ride");
      if (await isBlocked(tg.id, Number(r.driver_id))) throw new AppError("ride_unavailable");
      const [drv] = await sql`select paused from poputi.users where id = ${r.driver_id}`;
      if (drv?.paused) throw new AppError("ride_unavailable");
      const P = pt(p.pickup), D = pt(p.drop);
      const d = matchRide(r, P, D, 2);
      if (!d) throw new AppError("not_on_route");
      const bag = luggage(p.luggage ?? 0);
      if (bag > r.max_luggage) throw new AppError("luggage_no_room");
      const myRating = await ratingOf(tg.id);
      if (r.min_passenger_rating != null && !myRating.isNew && (myRating.rating ?? 0) < Number(r.min_passenger_rating)) {
        throw new AppError("ride_unavailable");
      }
      const cap = priceCap(d.km, deps.fuelPrice);
      const price = Math.round(num(p.price));
      if (price < CFG.minPrice || price > cap) throw new AppError("price_over_cap");
      let photoId: string | null = null;
      if (p.pickup.placeId) {
        const [pl] = await sql`select photo_id from poputi.places where id = ${uuid(p.pickup.placeId)} and user_id = ${tg.id}`;
        photoId = pl?.photo_id ?? null;
      }
      if (p.pickup.photo) photoId = await savePhoto(tg.id, "chat", p.pickup.photo);
      const pickupEta = new Date(new Date(r.depart_at).getTime() + d.toPickupMin * 60000);
      let b: Any;
      try {
        [b] = await sql`
          insert into poputi.bookings (ride_id, passenger_id, pickup_lat, pickup_lng, pickup_note, pickup_photo_id,
            drop_lat, drop_lng, drop_label, price, detour_min, pickup_eta, luggage, meet_lat, meet_lng, walk_m)
          values (${r.id}, ${tg.id}, ${P.lat}, ${P.lng}, ${str(p.pickup.note, 200)}, ${photoId},
            ${D.lat}, ${D.lng}, ${str(p.drop.label, 80) || "—"}, ${price}, ${d.detourMin}, ${pickupEta}, ${bag},
            ${d.meet.lat}, ${d.meet.lng}, ${d.walkM})
          returning id`;
      } catch (e) {
        if (String((e as Error).message).includes("bookings_one_active")) throw new AppError("already_requested");
        throw e;
      }
      await notify(Number(r.driver_id), "booking_new", { name: u.first_name, price }, `/ride/${r.id}`);
      return { id: b.id };
    },

    // Водитель отвечает: взять, отклонить или предложить свою цену.
    async "booking.respond"(tg, p) {
      const b = await bookingFor(tg.id, uuid(p.id));
      if (Number(b.driver_id) !== tg.id) throw new AppError("forbidden", 403);
      const [drv] = await sql`select first_name from poputi.users where id = ${tg.id}`;
      const name = drv.first_name;
      if (p.action === "accept") {
        if (b.status !== "pending") throw new AppError("bad_state");
        await acceptBooking(b, b.price);
        await notify(Number(b.passenger_id), "booking_accepted", { name }, `/trip/${b.id}`);
      } else if (p.action === "decline") {
        if (!["pending", "countered"].includes(b.status)) throw new AppError("bad_state");
        await sql`update poputi.bookings set status = 'declined' where id = ${b.id}`;
        await notify(Number(b.passenger_id), "booking_declined", { name });
      } else if (p.action === "counter") {
        if (b.status !== "pending") throw new AppError("bad_state");
        const segKm = routeKm({ lat: Number(b.pickup_lat), lng: Number(b.pickup_lng) }, { lat: Number(b.drop_lat), lng: Number(b.drop_lng) });
        const cap = priceCap(segKm + (b.detour_min * CFG.speedMPerMin) / 1000, deps.fuelPrice);
        const price = Math.round(num(p.price));
        if (price < CFG.minPrice || price > cap) throw new AppError("price_over_cap");
        await sql`update poputi.bookings set status = 'countered', counter_price = ${price} where id = ${b.id}`;
        await notify(Number(b.passenger_id), "booking_countered", { name, price }, `/trip/${b.id}`);
      } else throw new AppError("bad_request");
      return { ok: true };
    },

    // Пассажир отвечает на встречную цену водителя.
    async "booking.answer"(tg, p) {
      const b = await bookingFor(tg.id, uuid(p.id));
      if (Number(b.passenger_id) !== tg.id || b.status !== "countered") throw new AppError("bad_state");
      const [me] = await sql`select first_name from poputi.users where id = ${tg.id}`;
      if (p.accept) {
        await acceptBooking(b, b.counter_price);
        await notify(Number(b.driver_id), "counter_accepted", { name: me.first_name }, `/trip/${b.id}`);
      } else {
        await sql`update poputi.bookings set status = 'declined' where id = ${b.id}`;
        await notify(Number(b.driver_id), "counter_declined", { name: me.first_name });
      }
      return { ok: true };
    },

    async "booking.cancel"(tg, p) {
      const b = await bookingFor(tg.id, uuid(p.id));
      if (!["pending", "countered", "accepted"].includes(b.status)) throw new AppError("bad_state");
      await sql.begin(async (tx: Any) => {
        await tx`update poputi.bookings set status = 'cancelled' where id = ${b.id}`;
        if (b.status === "accepted") await tx`update poputi.rides set seats_left = seats_left + 1 where id = ${b.ride_id}`;
      });
      const other = Number(b.driver_id) === tg.id ? Number(b.passenger_id) : Number(b.driver_id);
      const [me] = await sql`select first_name from poputi.users where id = ${tg.id}`;
      await notify(other, "booking_cancelled", { name: me.first_name });
      return { ok: true };
    },

    async "booking.finish"(tg, p) {
      const b = await bookingFor(tg.id, uuid(p.id));
      if (b.status === "done") return { ok: true };
      if (b.status !== "accepted") throw new AppError("bad_state");
      await sql`update poputi.bookings set status = 'done', finished_at = now() where id = ${b.id}`;
      return { ok: true };
    },

    // Экран поездки: детали, собеседник и новые сообщения.
    async "booking.get"(tg, p) {
      const b = await bookingFor(tg.id, uuid(p.id));
      // В режиме тестирования администратор — обе стороны; сторону выбирает экран.
      const self = Number(b.driver_id) === Number(b.passenger_id);
      const iAmDriver = self ? p.as === "driver" : Number(b.driver_id) === tg.id;
      const otherId = iAmDriver ? Number(b.passenger_id) : Number(b.driver_id);
      const [o] = await sql`select first_name, phone from poputi.users where id = ${otherId}`;
      const [car] = await sql`select make_model, color, plate from poputi.cars where user_id = ${b.driver_id}`;
      const accepted = b.status === "accepted" || b.status === "done";
      const after = Number(p.after || 0);
      const msgs = await sql`
        select id, sender_id, client_id, kind, text, lat, lng, accuracy, taken_at, suspicious, photo_id, created_at
        from poputi.messages where booking_id = ${b.id} and id > ${after} order by id limit 200`;
      const [rev] = await sql`select 1 from poputi.reviews where booking_id = ${b.id} and author_id = ${tg.id}`;
      return {
        booking: {
          id: b.id, status: b.status, price: b.price, counterPrice: b.counter_price, iAmDriver,
          fromLabel: b.from_label, toLabel: b.to_label, dropLabel: b.drop_label, departAt: b.depart_at, pickupEta: b.pickup_eta,
          pickup: {
            lat: Number(b.pickup_lat), lng: Number(b.pickup_lng),
            // Водитель видит описание и фото места только после согласия.
            note: !iAmDriver || accepted ? b.pickup_note : "", photoId: !iAmDriver || accepted ? b.pickup_photo_id : null,
          },
          luggage: b.luggage,
          walkM: b.walk_m, meet: b.meet_lat != null ? { lat: Number(b.meet_lat), lng: Number(b.meet_lng) } : null,
          reviewed: !!rev,
        },
        other: {
          id: otherId, name: o.first_name,
          phone: accepted ? o.phone : null, // номер открывается только после согласия — для звонка без интернета
          ...(await ratingOf(otherId)),
        },
        car: car ? { makeModel: car.make_model, color: car.color, plate: accepted ? car.plate : null } : null,
        messages: msgs.map((m: Any) => ({
          id: Number(m.id), mine: Number(m.sender_id) === tg.id, clientId: m.client_id, kind: m.kind, text: m.text,
          lat: m.lat, lng: m.lng, accuracy: m.accuracy, takenAt: m.taken_at, suspicious: m.suspicious,
          photoId: m.photo_id, createdAt: m.created_at,
        })),
      };
    },

    // Сообщение в чат. Повтор с тем же clientId не создаёт дубль (офлайн-очередь).
    async "msg.send"(tg, p) {
      const b = await bookingFor(tg.id, uuid(p.bookingId));
      if (!["pending", "countered", "accepted"].includes(b.status)) throw new AppError("bad_state");
      const clientId = uuid(p.clientId);
      const [dup] = await sql`select id from poputi.messages where client_id = ${clientId}`;
      if (dup) return { id: Number(dup.id), duplicate: true };
      const kind = ["text", "geo", "photo", "arrived"].includes(p.kind) ? p.kind : "text";
      let lat = null, lng = null, accuracy = null, takenAt = null, suspicious = false, photoId = null;
      const text = str(p.text);
      if (kind === "text" && !text) throw new AppError("empty");
      if (kind === "geo") {
        lat = num(p.lat); lng = num(p.lng);
        accuracy = p.accuracy != null ? num(p.accuracy) : null;
        takenAt = p.takenAt ? new Date(num(p.takenAt)) : now();
        // Подмена GPS во время тревоги обычно уводит точку далеко от города или даёт огромную погрешность.
        suspicious = !inCity({ lat, lng }) || (accuracy != null && accuracy > 150) || !!p.suspicious;
      }
      if (kind === "photo") photoId = await savePhoto(tg.id, "chat", p.photo);
      const [m] = await sql`
        insert into poputi.messages (booking_id, sender_id, client_id, kind, text, lat, lng, accuracy, taken_at, suspicious, photo_id)
        values (${b.id}, ${tg.id}, ${clientId}, ${kind}, ${text || null}, ${lat}, ${lng}, ${accuracy}, ${takenAt}, ${suspicious}, ${photoId})
        on conflict (client_id) do nothing returning id`;
      if (!m) return { duplicate: true };
      // Уведомляем собеседника, но не чаще раза в 2 минуты (кроме «Я на месте»).
      const iAmDriver = Number(b.driver_id) === tg.id;
      const other = iAmDriver ? Number(b.passenger_id) : Number(b.driver_id);
      const lastAt = iAmDriver ? b.passenger_notified_at : b.driver_notified_at;
      const last = lastAt ? new Date(lastAt).getTime() : 0;
      if (kind === "arrived" || now().getTime() - last > 120000) {
        if (iAmDriver) await sql`update poputi.bookings set passenger_notified_at = now() where id = ${b.id}`;
        else await sql`update poputi.bookings set driver_notified_at = now() where id = ${b.id}`;
        const [me] = await sql`select first_name from poputi.users where id = ${tg.id}`;
        await notify(other, kind === "arrived" ? "arrived" : "msg_new", { name: me.first_name }, `/trip/${b.id}`);
      }
      return { id: Number(m.id) };
    },

    async "review.create"(tg, p) {
      const b = await bookingFor(tg.id, uuid(p.bookingId));
      if (b.status !== "done") throw new AppError("bad_state");
      const target = Number(b.driver_id) === tg.id ? Number(b.passenger_id) : Number(b.driver_id);
      if (target === tg.id) return { ok: true, test: true }; // режим тестирования: на рейтинг не влияет
      const stars = Math.round(num(p.stars));
      if (stars < 1 || stars > 5) throw new AppError("bad_request");
      const tags = (Array.isArray(p.tags) ? p.tags : []).filter((t: string) => ALL_TAGS.has(t)).slice(0, 6);
      try {
        await sql`
          insert into poputi.reviews (booking_id, author_id, target_id, stars, tags, text)
          values (${b.id}, ${tg.id}, ${target}, ${stars}, ${tags}, ${str(p.text)})`;
      } catch (e) {
        if (String((e as Error).message).includes("reviews_booking_id_author_id_key")) throw new AppError("already_reviewed");
        throw e;
      }
      if (p.block) await sql`insert into poputi.blocks (user_id, blocked_id) values (${tg.id}, ${target}) on conflict do nothing`;
      return { ok: true };
    },

    async "complaint.create"(tg, p) {
      const b = await bookingFor(tg.id, uuid(p.bookingId));
      const target = Number(b.driver_id) === tg.id ? Number(b.passenger_id) : Number(b.driver_id);
      await sql`
        insert into poputi.complaints (author_id, target_id, booking_id, text)
        values (${tg.id}, ${target}, ${b.id}, ${str(p.text, 1000)})`;
      await sql`insert into poputi.blocks (user_id, blocked_id) values (${tg.id}, ${target}) on conflict do nothing`;
      const [{ n }] = await sql`
        select count(distinct author_id)::int as n from poputi.complaints
        where target_id = ${target} and created_at > now() - interval '30 days'`;
      if (n >= CFG.complaintsToPause) {
        await sql`update poputi.users set paused = true where id = ${target}`;
        await notify(target, "paused");
      }
      const [au] = await sql`select first_name from poputi.users where id = ${tg.id}`;
      const [tu] = await sql`select first_name from poputi.users where id = ${target}`;
      await notifyAdmins(`⚠️ Скарга / жалоба\n${au?.first_name} (${tg.id}) → ${tu?.first_name} (${target})\n«${str(p.text, 300)}»\n` +
        `Скарг за 30 днів: ${n}${n >= CFG.complaintsToPause ? " — акаунт на паузі" : ""}\n/unpause ${target}  /pause ${target}`);
      return { ok: true };
    },

    // «Удалить мои данные»: отменяем активные поездки, предупреждаем собеседников и стираем аккаунт.
    async "me.delete"(tg) {
      await deleteUser(tg.id);
      return { ok: true };
    },

    async "admin.stats"(tg) {
      requireAdmin(tg.id);
      return await statsData();
    },
    async "admin.complaints"(tg) {
      requireAdmin(tg.id);
      const rows = await sql`
        select c.id, c.text, c.created_at, c.author_id, a.first_name as author, c.target_id, t.first_name as target, t.paused,
          (select count(distinct author_id)::int from poputi.complaints c2 where c2.target_id = c.target_id and c2.created_at > now() - interval '30 days') as n30
        from poputi.complaints c join poputi.users a on a.id = c.author_id join poputi.users t on t.id = c.target_id
        order by c.created_at desc limit 30`;
      return { complaints: rows.map((r: Any) => ({ ...r, author_id: Number(r.author_id), target_id: Number(r.target_id) })) };
    },
    async "admin.user"(tg, p) {
      requireAdmin(tg.id);
      const id = Math.round(num(p.userId));
      if (p.action === "pause") await sql`update poputi.users set paused = true where id = ${id}`;
      else if (p.action === "unpause") await sql`update poputi.users set paused = false where id = ${id}`;
      else throw new AppError("bad_request");
      return { ok: true };
    },
    async "admin.groups"(tg, p) {
      requireAdmin(tg.id);
      for (const k of GROUP_KEYS) {
        const v = str(p[k], 120);
        if (v && !validGroupLink(v)) throw new AppError("bad_link");
        await setSetting("group_" + k, v);
      }
      return { groups: await groupLinks() };
    },
    async "admin.testMode"(tg, p) {
      requireAdmin(tg.id);
      await sql`update poputi.users set test_mode = ${!!p.on} where id = ${tg.id}`;
      return { ok: true };
    },

    async "user.block"(tg, p) {
      const target = Math.round(num(p.userId));
      if (target === tg.id) throw new AppError("bad_request");
      await sql`insert into poputi.blocks (user_id, blocked_id) values (${tg.id}, ${target}) on conflict do nothing`;
      return { ok: true };
    },
  };

  async function deleteUser(id: number) {
    const rides = await sql`update poputi.rides set status = 'cancelled' where driver_id = ${id} and status = 'open' returning id`;
    const affected = await sql`
      update poputi.bookings b set status = 'cancelled' from poputi.rides r
      where r.id = b.ride_id and b.status in ('pending', 'countered', 'accepted') and (b.passenger_id = ${id} or r.driver_id = ${id})
      returning b.passenger_id, r.driver_id`;
    for (const a of affected) {
      const other = Number(a.passenger_id) === id ? Number(a.driver_id) : Number(a.passenger_id);
      if (other !== id) await notify(other, "booking_cancelled", { name: "—" });
    }
    void rides;
    await sql`delete from poputi.users where id = ${id}`;
  }

  // ── вебхук бота ──

  async function onBotUpdate(update: Any) {
    const msg = update?.message;
    if (!msg?.from || msg.chat?.type !== "private") return; // в группах бот молчит
    const from = msg.from;
    const lang = from.language_code === "ru" ? "ru" : "uk";
    await sql`
      insert into poputi.users (id, first_name, username, lang)
      values (${from.id}, ${str(from.first_name, 64)}, ${from.username ?? null}, ${lang})
      on conflict (id) do update set username = excluded.username, last_seen_at = now()`;
    const [u] = await sql`select lang, role, first_name, username, paused from poputi.users where id = ${from.id}`;
    const L = u.lang;
    const admin = isAdmin(from.id);
    const app = () => [deps.appUrl || undefined, note(L, "open")] as const;
    if (msg.contact) {
      // Номер засчитывается, только если человек отправил СВОЙ контакт.
      if (msg.contact.user_id === from.id) {
        const phone = String(msg.contact.phone_number || "").replace(/[^\d+]/g, "");
        await sql`update poputi.users set phone = ${phone}, phone_verified_at = now() where id = ${from.id}`;
        await send(from.id, note(L, "phone_ok"), ...app());
      } else {
        await send(from.id, note(L, "phone_not_yours"));
      }
      return;
    }
    const text = String(msg.text || "").trim();
    const [cmd, ...args] = text.startsWith("/") ? text.split(/\s+/) : [""];
    const command = cmd.toLowerCase().replace(/@.*/, "");

    // Администратор отвечает пользователю ответом на его пересланное сообщение.
    if (admin && msg.reply_to_message && !command) {
      const [th] = await sql`select user_id from poputi.support_threads
                             where admin_chat_id = ${from.id} and admin_message_id = ${msg.reply_to_message.message_id}`;
      if (th) {
        const [tu] = await sql`select lang from poputi.users where id = ${th.user_id}`;
        await send(Number(th.user_id), note(tu?.lang || "uk", "support_reply"));
        await tgApi("copyMessage", { chat_id: Number(th.user_id), from_chat_id: from.id, message_id: msg.message_id });
        await send(from.id, "✅ " + note(L, "support_delivered"));
      } else await send(from.id, note(L, "support_unknown"));
      return;
    }

    if (command === "/start" || command === "/help") {
      await send(from.id, note(L, "start") + "\n\n" + note(L, "support_hint"), ...app(), await groupRows(L, u.role));
      if (admin) await send(from.id, note(L, "admin_help"));
      return;
    }
    if (command === "/groups") {
      const rows = await groupRows(L, u.role);
      await send(from.id, note(L, rows.length ? "groups_title" : "no_groups"), undefined, undefined, rows);
      return;
    }
    if (command === "/delete_me") {
      if (args[0] !== "yes") { await send(from.id, note(L, "delete_confirm")); return; }
      await deleteUser(from.id);
      await send(from.id, note(L, "deleted"));
      return;
    }
    if (command === "/stats" || command === "/setgroup" || command === "/pause" || command === "/unpause") {
      if (!admin) { await send(from.id, note(L, "admin_only")); return; }
      if (command === "/stats") { await send(from.id, await statsText(L)); return; }
      if (command === "/setgroup") {
        const [k, link] = args;
        if (!GROUP_KEYS.includes(k as typeof GROUP_KEYS[number]) || (link && link !== "-" && !validGroupLink(link))) {
          await send(from.id, note(L, "setgroup_usage")); return;
        }
        await setSetting("group_" + k, link && link !== "-" ? link : "");
        await send(from.id, note(L, "setgroup_ok")); return;
      }
      const id = Number(args[0]);
      if (!Number.isInteger(id) || id <= 0) { await send(from.id, note(L, "admin_help")); return; }
      await sql`update poputi.users set paused = ${command === "/pause"} where id = ${id}`;
      await send(from.id, `✅ ${command === "/pause" ? "pause" : "unpause"} ${id}`);
      return;
    }
    if (command) { await send(from.id, note(L, "start") + "\n\n" + note(L, "support_hint"), ...app()); return; }
    if (admin) { await send(from.id, note(L, "admin_help")); return; }

    // Всё остальное — вопрос в поддержку: копия уходит администратору, ответ вернётся сюда.
    if (!(deps.adminIds || []).length) { await send(from.id, note(L, "start"), ...app()); return; }
    try { limit(from.id, "support", 10); } catch (_) { await send(from.id, note(L, "support_slow")); return; }
    for (const a of deps.adminIds || []) {
      const head = await send(a, `💬 ${note(L, "support_from")}: ${u.first_name}${u.username ? " @" + u.username : ""} (id ${from.id})\n${note(L, "support_how")}`);
      const copy = await tgApi("copyMessage", { chat_id: a, from_chat_id: from.id, message_id: msg.message_id });
      for (const m of [head, copy]) {
        if (m?.message_id) {
          await sql`insert into poputi.support_threads (admin_chat_id, admin_message_id, user_id)
                    values (${a}, ${m.message_id}, ${from.id}) on conflict do nothing`;
        }
      }
    }
    await send(from.id, note(L, "support_sent"));
  }

  // Фоновая уборка. Вызывается раз в минуту (pg_cron → /tick) и попутно из /health.
  let lastTick = 0;
  async function tick(force = false) {
    if (!force && Date.now() - lastTick < 30000) return { skipped: true };
    lastTick = Date.now();
    // 1. Заявки без ответа: 15 минут или водитель уже уехал.
    const expired = await sql`
      update poputi.bookings b set status = 'expired'
      from poputi.rides r
      where r.id = b.ride_id and b.status in ('pending', 'countered')
        and (b.created_at < now() - make_interval(mins => ${CFG.bookingTtlMin})
             or r.depart_at < now() - make_interval(mins => ${CFG.bookingTtlMin}) or r.status <> 'open')
      returning b.passenger_id`;
    for (const e of expired) await notify(Number(e.passenger_id), "booking_expired", {}, "/request");
    // 2. Напоминание водителю за 10 минут до выезда (один раз).
    const soon = await sql`
      update poputi.rides set reminded_at = now()
      where status = 'open' and reminded_at is null
        and depart_at between now() and now() + make_interval(mins => ${CFG.reminderBeforeMin})
      returning id, driver_id, depart_at`;
    for (const r of soon) {
      const time = new Date(r.depart_at).toLocaleTimeString("uk-UA", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Kyiv" });
      await notify(Number(r.driver_id), "ride_reminder", { time }, `/ride/${r.id}`);
    }
    // 3. Прошедшие маршруты закрываем.
    await sql`update poputi.rides set status = 'done'
              where status = 'open' and depart_at < now() - make_interval(mins => ${CFG.rideCloseAfterMin})`;
    // 4. Принятые поездки, которые забыли завершить, завершаем и просим оценить.
    const finished = await sql`
      update poputi.bookings b set status = 'done', finished_at = now()
      from poputi.rides r
      where r.id = b.ride_id and b.status = 'accepted' and r.depart_at < now() - make_interval(hours => ${CFG.autoFinishHours})
      returning b.id, b.passenger_id, r.driver_id`;
    for (const f of finished) {
      await notify(Number(f.passenger_id), "rate_prompt", {}, `/rate/${f.id}`);
      await notify(Number(f.driver_id), "rate_prompt", {}, `/rate/${f.id}`);
    }
    // 5. Утренняя сводка администратору (раз в день после 9:00 по Киеву).
    const kyiv = new Date(now().toLocaleString("en-US", { timeZone: "Europe/Kyiv" }));
    const today = `${kyiv.getFullYear()}-${kyiv.getMonth() + 1}-${kyiv.getDate()}`;
    if (kyiv.getHours() >= 9 && (deps.adminIds || []).length && (await getSetting("digest_day")) !== today) {
      await setSetting("digest_day", today);
      for (const a of deps.adminIds || []) {
        const [au] = await sql`select lang from poputi.users where id = ${a}`;
        await send(a, await statsText(au?.lang || "uk"));
      }
    }
    // 6. Переписку храним 30 дней, связи поддержки — тоже.
    await sql`delete from poputi.messages where created_at < now() - interval '30 days'`;
    await sql`delete from poputi.support_threads where created_at < now() - interval '30 days'`;
    // 7. Фото из чатов храним 7 дней.
    await sql`delete from poputi.photos where kind = 'chat' and created_at < now() - interval '7 days'
              and id not in (select pickup_photo_id from poputi.bookings where pickup_photo_id is not null and status in ('pending','countered','accepted'))`;
    return { expired: expired.length, reminded: soon.length, finished: finished.length };
  }

  // ── HTTP ──

  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "POST, GET, OPTIONS",
  };
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { ...cors, "content-type": "application/json" } });

  const handle = async function handle(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname.replace(/\/+$/, "");
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    try {
      if (path.endsWith("/health")) {
        await sql`select 1`;
        await tick();
        return json({ ok: true });
      }
      if (path.endsWith("/tick")) {
        return json({ ok: true, ...(await tick()) });
      }
      if (path.endsWith("/bot") && req.method === "POST") {
        const got = (req.headers.get("x-telegram-bot-api-secret-token") || "").trim();
        if (!deps.webhookSecret || got !== deps.webhookSecret) {
          // В журнал — только длина и начало отпечатка SHA-256, сам секрет не пишем.
          // Отпечаток можно сравнить со столбцом DIGEST в Supabase → Edge Functions → Secrets.
          console.warn("webhook secret mismatch", JSON.stringify({
            expectedSet: !!deps.webhookSecret, expectedLength: deps.webhookSecret.length, expectedDigest: await digest(deps.webhookSecret),
            receivedLength: got.length, receivedDigest: await digest(got),
          }));
          return json({ ok: false }, 401);
        }
        await onBotUpdate(await req.json());
        return json({ ok: true });
      }
      if (path.endsWith("/api") && req.method === "POST") {
        const body = await req.json();
        const tg = await checkInitData(String(body.initData || ""), deps.botToken, Math.floor(now().getTime() / 1000));
        limit(tg.id, "api", 120); // защита от перебора: не больше 120 запросов в минуту от одного человека
        const fn = actions[String(body.action)];
        if (!fn) throw new AppError("unknown_action");
        const data = await fn(tg, body.params || {});
        return json({ ok: true, data });
      }
      return json({ ok: false, error: "not_found" }, 404);
    } catch (e) {
      if (e instanceof AppError) return json({ ok: false, error: e.code }, e.status);
      console.error(e);
      return json({ ok: false, error: "server" }, 500);
    }
  };
  // tick доступен и напрямую — для тестов.
  return Object.assign(handle, { tick });
}

// ───────────────────────── запуск в Supabase ─────────────────────────

if (!Deno.env.get("POPUTI_TEST")) {
  // trim(): при вставке в панель Supabase легко захватить невидимый пробел или перевод строки.
  const env = (k: string) => (Deno.env.get(k) ?? "").trim();
  const sql = postgres(env("SUPABASE_DB_URL"), { prepare: false, max: 3 });
  console.log("secrets set:", JSON.stringify({
    BOT_TOKEN: !!env("BOT_TOKEN"), WEBHOOK_SECRET: !!env("WEBHOOK_SECRET"), TOMTOM_KEY: !!env("TOMTOM_KEY"), APP_URL: !!env("APP_URL"), FUEL_PRICE_UAH: env("FUEL_PRICE_UAH") || "(нет, взято 60)",
  }));
  Deno.serve(createApp({
    sql,
    botToken: env("BOT_TOKEN"),
    webhookSecret: env("WEBHOOK_SECRET"),
    appUrl: env("APP_URL"),
    fuelPrice: Number(env("FUEL_PRICE_UAH").replace(",", ".")) || 60,
    tomtomKey: env("TOMTOM_KEY"),
    adminIds: env("ADMIN_IDS").split(/[\s,]+/).map(Number).filter((x) => Number.isInteger(x) && x > 0),
  }));
}
