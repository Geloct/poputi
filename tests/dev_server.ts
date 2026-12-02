// Локальный запуск для проверки: сервер + мини-приложение на одном порту, тестовые пользователи.
// POPUTI_TEST=1 DB_URL=postgres://... deno run -A tests/dev_server.ts
import postgres from "npm:postgres@3.4.5";
Deno.env.set("POPUTI_TEST", "1");
const { createApp, signInitData } = await import("../supabase/functions/poputi/index.ts");

const BOT = "123456:DEV-TOKEN", SECRET = "dev-secret";
const sql = postgres(Deno.env.get("DB_URL") ?? "postgres://postgres:test@localhost:5432/poputi_test", { onnotice: () => {} });
await sql.unsafe("drop schema if exists poputi cascade");
for (const m of ["001_init.sql", "002_stage_a.sql", "004_routes.sql", "005_admin.sql"]) {
  await sql.unsafe(await Deno.readTextFile(new URL("../supabase/migrations/" + m, import.meta.url)));
}

import { fakeTomTom } from "./fake_tomtom.ts";
const sent: unknown[] = [];
const api = createApp({
  sql, botToken: BOT, webhookSecret: SECRET, appUrl: "http://localhost:8787/", fuelPrice: 60,
  tomtomKey: "dev", fetch: fakeTomTom() as typeof fetch, adminIds: [1001],
  sendTelegram: async (chat: number, text: string) => { sent.push({ chat, text }); console.log("TG →", chat, text); },
});

const USERS: Record<string, string> = { "1001": "Олег", "2002": "Марина", "3003": "Новичок" };
// Номера телефонов подтверждаем так же, как это делает бот.
for (const id of Object.keys(USERS)) {
  await api(new Request("http://x/poputi/bot", {
    method: "POST", headers: { "x-telegram-bot-api-secret-token": SECRET },
    body: JSON.stringify({ message: { from: { id: Number(id), first_name: USERS[id], language_code: "ru" }, chat: { id: Number(id), type: "private" }, contact: { user_id: Number(id), phone_number: "+38050" + id + "000" } } }),
  }));
}

const root = new URL("../web/", import.meta.url);
const types: Record<string, string> = { html: "text/html", js: "text/javascript", css: "text/css" };

Deno.serve({ port: 8787 }, async (req) => {
  const url = new URL(req.url);
  if (url.pathname.startsWith("/api") || url.pathname.startsWith("/poputi")) return await api(new Request(new URL("/poputi/api", url), req));
  if (url.pathname === "/sent") return Response.json(sent);
  if (url.pathname === "/config.js") {
    const data: Record<string, string> = {};
    for (const [id, name] of Object.entries(USERS)) {
      data[id] = await signInitData({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: Number(id), first_name: name, language_code: "ru" }) }, BOT);
    }
    return new Response(`window.POPUTI_CONFIG = { apiUrl: location.origin + "/api", devInitData: (${JSON.stringify(data)})[new URLSearchParams(location.search).get("as")] };`, { headers: { "content-type": "text/javascript" } });
  }
  const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  try {
    const body = await Deno.readFile(new URL(file, root));
    return new Response(body, { headers: { "content-type": types[file.split(".").pop()!] ?? "application/octet-stream" } });
  } catch { return new Response("not found", { status: 404 }); }
});
