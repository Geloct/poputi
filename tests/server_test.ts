// Тесты серверной функции на настоящей Postgres.
// Запуск: POPUTI_TEST=1 DB_URL=postgres://... deno test -A tests/server_test.ts
import postgres from "npm:postgres@3.4.5";
function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}
function assertEquals(a: unknown, b: unknown, msg = "") {
  const sa = JSON.stringify(a), sb = JSON.stringify(b);
  if (sa !== sb) throw new Error(`${msg} expected ${sb}, got ${sa}`);
}

Deno.env.set("POPUTI_TEST", "1");
const mod = await import("../supabase/functions/poputi/index.ts");
const { createApp, signInitData, detour, priceCap, routeKm } = mod;

const BOT = "123456:TEST-TOKEN";
const SECRET = "hook-secret";
const DB_URL = Deno.env.get("DB_URL") ?? "postgres://postgres:test@localhost:5432/poputi_test";

const sql = postgres(DB_URL, { onnotice: () => {} });
await sql.unsafe("drop schema if exists poputi cascade");
for (const m of ["001_init.sql", "002_stage_a.sql", "004_routes.sql", "005_admin.sql"]) {
  await sql.unsafe(await Deno.readTextFile(new URL("../supabase/migrations/" + m, import.meta.url)));
}

import { fakeTomTom } from "./fake_tomtom.ts";
const sent: { chat: number; text: string }[] = [];
const ttLog: string[] = [];
const app = createApp({
  sql, botToken: BOT, webhookSecret: SECRET, appUrl: "https://example.test/app", fuelPrice: 60,
  tomtomKey: "test-key", fetch: fakeTomTom(ttLog) as typeof fetch,
  sendTelegram: async (chat: number, text: string) => { sent.push({ chat, text }); },
});

async function initFor(id: number, name: string, ageSec = 0) {
  return await signInitData({
    auth_date: String(Math.floor(Date.now() / 1000) - ageSec),
    query_id: "AAA",
    user: JSON.stringify({ id, first_name: name, language_code: "ru" }),
  }, BOT);
}
async function call(id: number, action: string, params: unknown = {}, name = "U" + id) {
  const res = await app(new Request("https://x/functions/v1/poputi/api", {
    method: "POST", body: JSON.stringify({ initData: await initFor(id, name), action, params }),
  }));
  return await res.json();
}
async function ok(id: number, action: string, params: unknown = {}, name?: string) {
  const r = await call(id, action, params, name);
  if (!r.ok) throw new Error(`${action} -> ${r.error}`);
  return r.data;
}
async function err(id: number, action: string, params: unknown = {}) {
  const r = await call(id, action, params);
  assertEquals(r.ok, false, `${action} should fail`);
  return r.error as string;
}
async function bot(update: unknown, secret = SECRET) {
  return await app(new Request("https://x/functions/v1/poputi/bot", {
    method: "POST", headers: { "x-telegram-bot-api-secret-token": secret }, body: JSON.stringify(update),
  }));
}
const contact = (from: number, owner: number, phone: string) =>
  ({ message: { from: { id: from, first_name: "X" }, chat: { id: from, type: "private" }, contact: { user_id: owner, phone_number: phone } } });

// Точки в Днепре: водитель едет с правого берега в центр, пассажир — почти по пути.
const A = { lat: 48.4300, lng: 34.9850, label: "ж/м Победа" };
const B = { lat: 48.4647, lng: 35.0462, label: "Центр" };
const P = { lat: 48.4335, lng: 34.9905, note: "у супермаркета, синий навес" };
const D = { lat: 48.4620, lng: 35.0400, label: "пр. Яворницкого" };
const FAR = { lat: 48.5200, lng: 34.8800, note: "далеко в стороне" };
const TINY_JPEG = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==";

const DRIVER = 1001, PASS = 2002, STRANGER = 3003;
const soon = () => Date.now() + 20 * 60000;

Deno.test("геометрия: крюк и предел цены", () => {
  const d = detour(A, B, P, D);
  assert(d.detourMin <= 3, `крюк ${d.detourMin}`);
  const far = detour(A, B, FAR, D);
  assert(far.detourMin > 10, `дальний крюк ${far.detourMin}`);
  assertEquals(priceCap(0.5, 60), 20); // минимум
  assertEquals(priceCap(10, 60), 50); // 10 км * 0.08 л * 60 грн = 48 → 50
  assert(routeKm(A, B) > 5);
});

Deno.test("вход: подделанная и просроченная подпись отклоняются", async () => {
  const bad = await app(new Request("https://x/poputi/api", {
    method: "POST", body: JSON.stringify({ initData: (await initFor(1, "A")).replace("A", "B"), action: "me.get" }),
  }));
  assertEquals(bad.status, 401);
  const old = await app(new Request("https://x/poputi/api", {
    method: "POST", body: JSON.stringify({ initData: await initFor(1, "A", 3 * 86400), action: "me.get" }),
  }));
  assertEquals((await old.json()).error, "auth_expired");
  const hook = await bot({ message: { from: { id: 1, first_name: "x" }, text: "/start" } }, "wrong");
  assertEquals(hook.status, 401);
});

Deno.test("полный сценарий поездки", async () => {
  for (const [id, n] of [[DRIVER, "Олег"], [PASS, "Марина"], [STRANGER, "Чужой"]] as const) await ok(id, "me.get", {}, n);

  // Регистрация без номера невозможна; чужой контакт не засчитывается.
  assertEquals(await err(PASS, "me.save", { firstName: "Марина", role: "passenger", rulesAccepted: true }), "phone_required");
  await bot(contact(PASS, 999, "+380501112233"));
  assertEquals((await ok(PASS, "me.get")).user.phoneVerified, false);
  for (const id of [DRIVER, PASS, STRANGER]) await bot(contact(id, id, `+38050000${id}`));
  assertEquals((await ok(PASS, "me.get")).user.phoneVerified, true);

  assertEquals(await err(DRIVER, "me.save", { firstName: "Олег", role: "driver", rulesAccepted: true, car: { makeModel: "", color: "", plate: "", seats: 3 } }), "car_required");
  await ok(DRIVER, "me.save", { firstName: "Олег", role: "driver", rulesAccepted: true, car: { makeModel: "Skoda Octavia", color: "серая", plate: "ae 1234 xx", seats: 3 } });
  await ok(PASS, "me.save", { firstName: "Марина", role: "passenger", rulesAccepted: true });
  await ok(STRANGER, "me.save", { firstName: "Чужой", role: "passenger", rulesAccepted: true });

  // Сохранённая точка с фото.
  const place = await ok(PASS, "place.save", { title: "Дом", note: P.note, lat: P.lat, lng: P.lng, photo: TINY_JPEG });
  assert(place.photoId);
  assertEquals(await err(PASS, "place.save", { title: "Киев", lat: 50.45, lng: 30.52 }), "outside_city");

  // Маршрут водителя: цена выше предела отклоняется.
  assertEquals(await err(DRIVER, "ride.create", { from: A, to: B, departAt: soon(), seats: 2, price: 500 }), "price_over_cap");
  assertEquals(await err(DRIVER, "ride.create", { from: A, to: B, departAt: soon(), seats: 5, price: 40 }), "bad_seats");
  const ride = await ok(DRIVER, "ride.create", { from: A, to: B, departAt: soon(), seats: 2, price: 40, maxDetourMin: 5 });

  // Поиск: по пути — находит, далеко в стороне — нет, свой маршрут не показывается.
  const found = await ok(PASS, "search", { pickup: P, drop: D, at: soon() + 3 * 60000 });
  assertEquals(found.results.length, 1);
  assertEquals(found.results[0].driver.name, "Олег");
  assertEquals(found.results[0].driver.isNew, true);
  assertEquals((await ok(PASS, "search", { pickup: FAR, drop: D, at: soon() })).results.length, 0);
  assertEquals((await ok(DRIVER, "search", { pickup: P, drop: D, at: soon() })).results.length, 0);

  // Запрос пассажира с точкой и фото; повторный запрос на тот же маршрут запрещён.
  const cap = found.results[0].cap;
  assertEquals(await err(PASS, "booking.create", { rideId: ride.id, pickup: { ...P, placeId: place.id }, drop: D, price: cap + 50 }), "price_over_cap");
  const bk = await ok(PASS, "booking.create", { rideId: ride.id, pickup: { ...P, placeId: place.id }, drop: D, price: 25 });
  assertEquals(await err(PASS, "booking.create", { rideId: ride.id, pickup: P, drop: D, price: 25 }), "already_requested");
  assert(sent.some((s) => s.chat === DRIVER && s.text.includes("Марина")), "водитель получил уведомление");

  // До согласия номер и госномер скрыты.
  const before = await ok(PASS, "booking.get", { id: bk.id });
  assertEquals(before.other.phone, null);
  assertEquals(before.car.plate, null);

  // Водитель видит запрос, но описание и фото места — только после согласия; чужой — никогда.
  const rideView = await ok(DRIVER, "ride.get", { id: ride.id });
  assertEquals(rideView.bookings.length, 1);
  assertEquals(rideView.bookings[0].hasPhoto, false);
  assertEquals(rideView.bookings[0].pickupNote, "");
  const [{ pickup_photo_id: photoId }] = await sql`select pickup_photo_id from poputi.bookings where id = ${bk.id}`;
  assertEquals(await err(DRIVER, "photo.get", { id: photoId }), "not_found");
  assertEquals(await err(STRANGER, "photo.get", { id: photoId }), "not_found");
  assertEquals(await err(STRANGER, "booking.get", { id: bk.id }), "forbidden");

  // Торг: водитель предлагает 30, пассажир соглашается.
  assertEquals(await err(PASS, "booking.respond", { id: bk.id, action: "accept" }), "forbidden");
  await ok(DRIVER, "booking.respond", { id: bk.id, action: "counter", price: 30 });
  await ok(PASS, "booking.answer", { id: bk.id, accept: true });
  const after = await ok(PASS, "booking.get", { id: bk.id });
  assertEquals(after.booking.status, "accepted");
  assertEquals(after.booking.price, 30);
  assertEquals(after.other.phone, `+38050000${DRIVER}`);
  assertEquals(after.car.plate, "AE 1234 XX");
  assertEquals((await ok(DRIVER, "ride.get", { id: ride.id })).ride.seatsLeft, 1);
  // После согласия водитель видит описание и фото места.
  const accView = await ok(DRIVER, "ride.get", { id: ride.id });
  assert(accView.bookings[0].hasPhoto);
  assertEquals(accView.bookings[0].pickupNote, P.note);
  assert((await ok(DRIVER, "photo.get", { id: photoId })).dataUrl.startsWith("data:image/jpeg"));

  // Чат: повтор из офлайн-очереди не создаёт дубль; гео с подменой помечается.
  const cid = crypto.randomUUID();
  await ok(PASS, "msg.send", { bookingId: bk.id, clientId: cid, kind: "text", text: "Стою под навесом" });
  const again = await ok(PASS, "msg.send", { bookingId: bk.id, clientId: cid, kind: "text", text: "Стою под навесом" });
  assertEquals(again.duplicate, true);
  await ok(PASS, "msg.send", { bookingId: bk.id, clientId: crypto.randomUUID(), kind: "geo", lat: 50.45, lng: 30.52, accuracy: 20, takenAt: Date.now() });
  await ok(PASS, "msg.send", { bookingId: bk.id, clientId: crypto.randomUUID(), kind: "geo", lat: P.lat, lng: P.lng, accuracy: 12, takenAt: Date.now() });
  await ok(PASS, "msg.send", { bookingId: bk.id, clientId: crypto.randomUUID(), kind: "photo", photo: TINY_JPEG });
  await ok(PASS, "msg.send", { bookingId: bk.id, clientId: crypto.randomUUID(), kind: "arrived" });
  const chat = await ok(DRIVER, "booking.get", { id: bk.id });
  assertEquals(chat.messages.length, 5);
  assertEquals(chat.messages[1].suspicious, true);
  assertEquals(chat.messages[2].suspicious, false);
  assert((await ok(DRIVER, "photo.get", { id: chat.messages[3].photoId })).dataUrl);
  const newer = await ok(DRIVER, "booking.get", { id: bk.id, after: chat.messages[2].id });
  assertEquals(newer.messages.length, 2);

  // Отзывы: до завершения нельзя; отзыв скрыт, пока не оценит вторая сторона.
  assertEquals(await err(PASS, "review.create", { bookingId: bk.id, stars: 5 }), "bad_state");
  await ok(PASS, "booking.finish", { id: bk.id });
  await ok(PASS, "review.create", { bookingId: bk.id, stars: 5, tags: ["on_time", "polite", "hacker_tag"] });
  assertEquals(await err(PASS, "review.create", { bookingId: bk.id, stars: 1 }), "already_reviewed");
  assertEquals((await ok(DRIVER, "me.get")).rating.reviews, 0);
  await ok(DRIVER, "review.create", { bookingId: bk.id, stars: 4, tags: ["easy_to_find"] });
  const drvMe = await ok(DRIVER, "me.get");
  assertEquals(drvMe.rating.reviews, 1);
  assertEquals(drvMe.rating.rating, 5);
  assertEquals(drvMe.rating.tags.map((t: { tag: string }) => t.tag).sort(), ["on_time", "polite"]);
});

Deno.test("лимит 4 попутчика в день у водителя", async () => {
  const drv = 4004;
  await ok(drv, "me.get", {}, "Лимит");
  await bot(contact(drv, drv, "+380504004004"));
  await ok(drv, "me.save", { firstName: "Лимит", role: "driver", rulesAccepted: true, car: { makeModel: "Lanos", color: "белый", plate: "AE0000AA", seats: 4 } });
  const ride = await ok(drv, "ride.create", { from: A, to: B, departAt: soon(), seats: 4, price: 40 });
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) {
    const pid = 5000 + i;
    await ok(pid, "me.get", {}, "П" + i);
    await bot(contact(pid, pid, `+38067${pid}`));
    await ok(pid, "me.save", { firstName: "П" + i, role: "passenger", rulesAccepted: true });
    ids.push((await ok(pid, "booking.create", { rideId: ride.id, pickup: P, drop: D, price: 25 })).id);
  }
  for (let i = 0; i < 4; i++) await ok(drv, "booking.respond", { id: ids[i], action: "accept" });
  // Места кончились раньше лимита; проверяем лимит на новом маршруте.
  const ride2 = await ok(drv, "ride.create", { from: A, to: B, departAt: soon() + 60000, seats: 1, price: 40 });
  const b2 = await ok(5004, "booking.create", { rideId: ride2.id, pickup: P, drop: D, price: 25 });
  assertEquals(await err(drv, "booking.respond", { id: b2.id, action: "accept" }), "daily_limit");
});

Deno.test("жалобы от трёх людей ставят аккаунт на паузу, блокировка скрывает маршруты", async () => {
  const bad = 6006;
  await ok(bad, "me.get", {}, "Грубиян");
  await bot(contact(bad, bad, "+380506006006"));
  await ok(bad, "me.save", { firstName: "Грубиян", role: "driver", rulesAccepted: true, car: { makeModel: "Golf", color: "чёрный", plate: "AE6666AA", seats: 3 } });
  const ride = await ok(bad, "ride.create", { from: A, to: B, departAt: soon(), seats: 3, price: 40 });
  const victims = [7001, 7002, 7003];
  for (const v of victims) {
    await ok(v, "me.get", {}, "Ж" + v);
    await bot(contact(v, v, `+38050${v}`));
    await ok(v, "me.save", { firstName: "Ж" + v, role: "passenger", rulesAccepted: true });
    const b = await ok(v, "booking.create", { rideId: ride.id, pickup: P, drop: D, price: 25 });
    await ok(v, "complaint.create", { bookingId: b.id, text: "грубил" });
    // Пожаловавшийся больше не видит этого водителя.
    assertEquals((await ok(v, "search", { pickup: P, drop: D, at: soon() })).results.filter((r: { driver: { id: number } }) => r.driver.id === bad).length, 0);
  }
  assertEquals(await err(bad, "ride.create", { from: A, to: B, departAt: soon(), seats: 1, price: 40 }), "paused");
  const [u] = await sql`select paused from poputi.users where id = ${bad}`;
  assertEquals(u.paused, true);
});

Deno.test("багаж: чемодан не предлагается машине без места", async () => {
  const drv = 8008, pas = 8009;
  for (const [id, n] of [[drv, "Багажник"], [pas, "Чемодан"]] as const) {
    await ok(id, "me.get", {}, n);
    await bot(contact(id, id, `+38050${id}`));
  }
  await ok(drv, "me.save", { firstName: "Багажник", role: "driver", rulesAccepted: true, car: { makeModel: "Daewoo Matiz", color: "red", plate: "AE8008AA", seats: 3 } });
  await ok(pas, "me.save", { firstName: "Чемодан", role: "passenger", rulesAccepted: true });
  const small = await ok(drv, "ride.create", { from: A, to: B, departAt: soon(), seats: 2, price: 40, maxLuggage: 1 });
  const all = await ok(pas, "search", { pickup: P, drop: D, at: soon(), luggage: 0 });
  assert(all.results.some((r: { rideId: string }) => r.rideId === small.id));
  const big = await ok(pas, "search", { pickup: P, drop: D, at: soon(), luggage: 2 });
  assert(!big.results.some((r: { rideId: string }) => r.rideId === small.id), "машина с местом только под сумку не должна показываться");
  assertEquals(await err(pas, "booking.create", { rideId: small.id, pickup: P, drop: D, price: 25, luggage: 2 }), "luggage_no_room");
  const b = await ok(pas, "booking.create", { rideId: small.id, pickup: P, drop: D, price: 25, luggage: 1 });
  assertEquals((await ok(drv, "ride.get", { id: small.id })).bookings[0].luggage, 1);

  // Автоактуализация: заявка без ответа 15 минут снимается, пассажиру приходит сообщение.
  await sql`update poputi.bookings set created_at = now() - interval '16 minutes' where id = ${b.id}`;
  sent.length = 0;
  await app.tick(true);
  assertEquals((await ok(pas, "booking.get", { id: b.id })).booking.status, "expired");
  assert(sent.some((s) => s.chat === pas && s.text.includes("запрос снят")), "пассажир получил уведомление о снятии");

  // Напоминание водителю за 10 минут до выезда — ровно один раз.
  await sql`update poputi.rides set depart_at = now() + interval '5 minutes' where id = ${small.id}`;
  sent.length = 0;
  await app.tick(true);
  await app.tick(true);
  assertEquals(sent.filter((s) => s.chat === drv && s.text.includes("ещё в силе")).length, 1);

  // Принятая, но забытая поездка завершается сама и просит оценку у обоих.
  const b2 = await ok(pas, "booking.create", { rideId: small.id, pickup: P, drop: D, price: 25 });
  await ok(drv, "booking.respond", { id: b2.id, action: "accept" });
  await sql`update poputi.rides set depart_at = now() - interval '4 hours' where id = ${small.id}`;
  sent.length = 0;
  await app.tick(true);
  assertEquals((await ok(pas, "booking.get", { id: b2.id })).booking.status, "done");
  assertEquals(sent.filter((s) => s.text.includes("Оцените")).length, 2);
  assertEquals((await ok(drv, "ride.get", { id: small.id })).ride.status, "done");
});

Deno.test("карты: адреса, маршрут с пробками и подбор в пределах 500 м от маршрута", async () => {
  const drv = 9001, pas = 9002;
  for (const [id, n] of [[drv, "Маршрут"], [pas, "Пешеход"]] as const) {
    await ok(id, "me.get", {}, n);
    await bot(contact(id, id, `+38050${id}`));
  }
  await ok(drv, "me.save", { firstName: "Маршрут", role: "driver", rulesAccepted: true, car: { makeModel: "Kia Rio", color: "white", plate: "AE9001AA", seats: 3 } });
  await ok(pas, "me.save", { firstName: "Пешеход", role: "passenger", rulesAccepted: true });

  // Подсказки адресов: только Днепр, Киев отфильтрован.
  const found = await ok(pas, "geo.search", { q: "Мост" });
  assertEquals(found.results.length, 2);
  assert(found.results[0].label.includes("Мост"));
  assertEquals((await ok(pas, "geo.search", { q: "ab" })).results.length, 0); // короче 3 букв — не тратим лимит
  assertEquals((await ok(pas, "geo.reverse", { lat: 48.46, lng: 35.04 })).label, "вулиця Тестова, 1");

  // Маршрут с вариантами: у первого есть пробка, у каждого — свой предел цены.
  const plan = await ok(drv, "route.plan", { from: A, to: B, alternatives: true });
  assertEquals(plan.routes.length, 3);
  assertEquals(plan.routes[0].jams.length, 1);
  assertEquals(plan.routes[0].jams[0].level, 2);
  assert(plan.routes[0].points.length < 61, "линия упрощена");
  assert(plan.routes[0].cap >= 20);
  // Повторный запрос берётся из кеша, TomTom не дёргается.
  const before = ttLog.length;
  await ok(drv, "route.plan", { from: A, to: B, alternatives: true });
  assertEquals(ttLog.length, before);

  // Водитель выбирает вариант, крюк запрещён, пешком до 500 м.
  const ride = await ok(drv, "ride.create", { from: A, to: B, departAt: soon(), seats: 2, price: 30, maxDetourMin: 0, walkRadiusM: 500, routeIndex: 0 });
  const view = await ok(drv, "ride.get", { id: ride.id });
  assert(Array.isArray(view.ride.route) && view.ride.route.length > 1, "маршрут сохранён");
  assertEquals(view.ride.walkRadiusM, 500);

  const near = { lat: 48.43901, lng: 34.99461 };  // ~300 м от линии
  const far = { lat: 48.44246, lng: 34.99023 };   // ~800 м от линии
  const drop = { lat: 48.46123, lng: 35.04008, label: "Центр" };
  const mine = (r: { results: { rideId: string }[] }) => r.results.filter((x) => x.rideId === ride.id);
  const hit = mine(await ok(pas, "search", { pickup: near, drop, at: soon() }));
  assertEquals(hit.length, 1);
  assertEquals((hit[0] as unknown as { mode: string }).mode, "walk");
  const walk = (hit[0] as unknown as { walkM: number }).walkM;
  assert(walk > 250 && walk < 350, `пешком ${walk} м`);
  assertEquals(mine(await ok(pas, "search", { pickup: far, drop, at: soon() })).length, 0);
  // В обратную сторону — не по пути.
  assertEquals(mine(await ok(pas, "search", { pickup: { lat: drop.lat, lng: drop.lng }, drop: { ...near, label: "назад" }, at: soon() })).length, 0);

  // Запрос сохраняет точку встречи на маршруте; водитель видит, сколько пассажиру идти.
  const bk = await ok(pas, "booking.create", { rideId: ride.id, pickup: near, drop, price: 20 });
  const req = (await ok(drv, "ride.get", { id: ride.id })).bookings[0];
  assert(req.meet && Math.abs(req.meet.lat - near.lat) > 0.0005, "точка встречи — на маршруте, а не у пассажира");
  assertEquals(req.walkM, walk);
  assertEquals(await err(pas, "booking.create", { rideId: ride.id, pickup: far, drop, price: 20 }), "not_on_route");
  void bk;
});

Deno.test("без ключа TomTom карты честно недоступны, а поездки работают как раньше", async () => {
  const bare = createApp({ sql, botToken: BOT, webhookSecret: SECRET, appUrl: "", fuelPrice: 60, sendTelegram: async () => {} });
  const res = await bare(new Request("https://x/poputi/api", { method: "POST", body: JSON.stringify({ initData: await initFor(9002, "Пешеход"), action: "geo.search", params: { q: "Мост" } }) }));
  assertEquals((await res.json()).error, "maps_unavailable");
});

Deno.test("администратор: поддержка через бота, команды, жалобы, статистика", async () => {
  const ADMIN = 684084025, USER = 9101, OTHER = 9102;
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  let mid = 1000;
  const adm = createApp({
    sql, botToken: BOT, webhookSecret: SECRET, appUrl: "https://example.test/app", fuelPrice: 60, adminIds: [ADMIN],
    tgApi: async (method: string, body: Record<string, unknown>) => { calls.push({ method, body }); return { message_id: ++mid, username: "poputka_agent" }; },
  });
  const hook = async (message: Record<string, unknown>) => {
    const r = await adm(new Request("https://x/poputi/bot", { method: "POST", headers: { "x-telegram-bot-api-secret-token": SECRET }, body: JSON.stringify({ message }) }));
    assertEquals(r.status, 200);
  };
  const pm = (id: number, extra: Record<string, unknown>) => ({ from: { id, first_name: "U" + id, language_code: "ru" }, chat: { id, type: "private" }, message_id: ++mid, ...extra });
  const textsTo = (id: number) => calls.filter((c) => c.method === "sendMessage" && c.body.chat_id === id).map((c) => String(c.body.text));

  // Обычный человек не может пользоваться командами администратора.
  await hook(pm(USER, { text: "/stats" }));
  assert(textsTo(USER).some((x) => x.includes("только для администратора")));

  // Вопрос в поддержку: администратору приходят заголовок и копия, человеку — подтверждение.
  calls.length = 0;
  await hook(pm(USER, { text: "Не могу найти машину" }));
  const copy = calls.find((c) => c.method === "copyMessage" && c.body.chat_id === ADMIN);
  assert(copy, "копия вопроса у администратора");
  assert(textsTo(ADMIN).some((x) => x.includes("Обращение от") && x.includes(String(USER))));
  assert(textsTo(USER).some((x) => x.includes("Передали в поддержку")));
  const copyId = mid - 1; // copyMessage вернул предпоследний id (последний — подтверждение пользователю)
  // Администратор отвечает ответом на копию — ответ уходит человеку.
  calls.length = 0;
  await hook({ ...pm(ADMIN, { text: "Попробуйте выбрать время «Через 15 мин»" }), reply_to_message: { message_id: copyId } });
  assert(calls.some((c) => c.method === "copyMessage" && c.body.chat_id === USER && c.body.from_chat_id === ADMIN), "ответ дошёл");
  assert(textsTo(USER).some((x) => x.includes("Ответ поддержки")));

  // Сообщения из групп бот игнорирует.
  calls.length = 0;
  await hook({ from: { id: USER, first_name: "U" }, chat: { id: -100123, type: "supergroup" }, message_id: 5, text: "привет" });
  assertEquals(calls.length, 0);

  // Ссылки на группы: неверную не принимает, верную сохраняет, человек видит кнопки по своей роли.
  calls.length = 0;
  await hook(pm(ADMIN, { text: "/setgroup drivers http://evil.example" }));
  assert(textsTo(ADMIN).some((x) => x.includes("Пример")));
  await hook(pm(ADMIN, { text: "/setgroup drivers https://t.me/+Drivers123" }));
  await hook(pm(ADMIN, { text: "/setgroup all https://t.me/poputi_dnipro" }));
  calls.length = 0;
  await hook(pm(USER, { text: "/groups" }));
  const kb = JSON.stringify(calls.find((c) => c.body.chat_id === USER)?.body.reply_markup);
  // Пассажир видит общую группу, а группу водителей — нет.
  assert(kb.includes("https://t.me/poputi_dnipro") && !kb.includes("Drivers123"), "кнопки групп по роли");

  // Статистика для администратора.
  calls.length = 0;
  await hook(pm(ADMIN, { text: "/stats" }));
  assert(textsTo(ADMIN).some((x) => x.includes("Статистика") && x.includes("Карты сегодня")));
  const api = async (id: number, action: string, params: unknown = {}) => {
    const r = await adm(new Request("https://x/poputi/api", { method: "POST", body: JSON.stringify({ initData: await initFor(id, "U" + id), action, params }) }));
    return await r.json();
  };
  const st = await api(ADMIN, "admin.stats");
  assert(st.ok && st.data.users.total > 0 && st.data.byHour.length === 24);
  assertEquals((await api(USER, "admin.stats")).error, "forbidden");
  const me = await api(ADMIN, "me.get");
  assertEquals(me.data.admin, true);
  assertEquals(me.data.groups.drivers, "https://t.me/+Drivers123");
  assertEquals((await api(USER, "me.get")).data.admin, false);

  // Пауза и снятие паузы командой.
  await hook(pm(ADMIN, { text: `/pause ${OTHER}` }));
  await ok(OTHER, "me.get", {}, "Другой");
  await hook(pm(ADMIN, { text: `/pause ${OTHER}` }));
  assertEquals((await ok(OTHER, "me.get")).user.paused, true);
  await hook(pm(ADMIN, { text: `/unpause ${OTHER}` }));
  assertEquals((await ok(OTHER, "me.get")).user.paused, false);
});

Deno.test("режим тестирования, скрытие заметки до согласия, удаление данных", async () => {
  const ADMIN = 684084025;
  const adm = createApp({ sql, botToken: BOT, webhookSecret: SECRET, appUrl: "", fuelPrice: 60, adminIds: [ADMIN], tgApi: async () => ({ message_id: 1 }) });
  const api = async (id: number, action: string, params: unknown = {}) => {
    const r = await adm(new Request("https://x/poputi/api", { method: "POST", body: JSON.stringify({ initData: await initFor(id, "Адмін"), action, params }) }));
    const j = await r.json();
    if (!j.ok) throw new Error(action + " -> " + j.error);
    return j.data;
  };
  await api(ADMIN, "me.get");
  await bot(contact(ADMIN, ADMIN, "+380684084025"));
  await api(ADMIN, "me.save", { firstName: "Адмін", role: "driver", rulesAccepted: true, car: { makeModel: "Tesla Model 3", color: "white", plate: "AE0001AA", seats: 4 } });
  const ride = await api(ADMIN, "ride.create", { from: A, to: B, departAt: soon(), seats: 2, price: 40 });
  // Без режима тестирования своя поездка не находится.
  assert(!(await api(ADMIN, "search", { pickup: P, drop: D, at: soon() })).results.some((r: { rideId: string }) => r.rideId === ride.id));
  await api(ADMIN, "admin.testMode", { on: true });
  assert((await api(ADMIN, "search", { pickup: P, drop: D, at: soon() })).results.some((r: { rideId: string }) => r.rideId === ride.id));
  const bk = await api(ADMIN, "booking.create", { rideId: ride.id, pickup: { ...P, note: "Синий навес" }, drop: D, price: 25 });
  // Водитель до согласия не видит заметку о месте; пассажир свою видит.
  assertEquals((await api(ADMIN, "ride.get", { id: ride.id })).bookings[0].pickupNote, "");
  assertEquals((await api(ADMIN, "booking.get", { id: bk.id, as: "driver" })).booking.pickup.note, "");
  assertEquals((await api(ADMIN, "booking.get", { id: bk.id })).booking.pickup.note, "Синий навес");
  await api(ADMIN, "booking.respond", { id: bk.id, action: "accept" });
  assertEquals((await api(ADMIN, "ride.get", { id: ride.id })).bookings[0].pickupNote, "Синий навес");
  await api(ADMIN, "booking.finish", { id: bk.id });
  assertEquals((await api(ADMIN, "review.create", { bookingId: bk.id, stars: 1 })).test, true); // себе не ставим
  assertEquals((await api(ADMIN, "me.get")).rating.reviews, 0);
  // Тестовые поездки не портят статистику.
  const before = (await api(ADMIN, "admin.stats")).bookings.d7;
  await api(ADMIN, "admin.testMode", { on: false });

  // Удаление данных: активная поездка отменяется, собеседник предупреждён, аккаунт стёрт.
  const del = 9201;
  await ok(del, "me.get", {}, "Удаляюсь");
  await bot(contact(del, del, "+380509201000"));
  await ok(del, "me.save", { firstName: "Удаляюсь", role: "passenger", rulesAccepted: true });
  const b2 = await ok(del, "booking.create", { rideId: ride.id, pickup: P, drop: D, price: 25 });
  await ok(del, "me.delete");
  const [gone] = await sql`select 1 from poputi.users where id = ${del}`;
  assertEquals(gone, undefined);
  const [bb] = await sql`select 1 from poputi.bookings where id = ${b2.id}`;
  assertEquals(bb, undefined);
  assertEquals((await api(ADMIN, "admin.stats")).bookings.d7, before);
});

Deno.test("health отвечает и прибирает", async () => {
  const res = await app(new Request("https://x/functions/v1/poputi/health"));
  assertEquals((await res.json()).ok, true);
});

globalThis.addEventListener("unload", () => sql.end());
