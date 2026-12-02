-- Этап В: настройки (ссылки на группы), поддержка через бота, учёт лимита карт, режим тестирования.
set search_path = poputi;

-- Настройки, которые администратор меняет командами бота: ссылки на группы и т. п.
create table if not exists settings (
  key        text primary key,
  value      text not null,
  updated_at timestamptz not null default now()
);

-- Поддержка: какое сообщение у администратора к какому пользователю относится,
-- чтобы ответ на него ушёл нужному человеку.
create table if not exists support_threads (
  admin_chat_id    bigint not null,
  admin_message_id bigint not null,
  user_id          bigint not null references users(id) on delete cascade,
  created_at       timestamptz not null default now(),
  primary key (admin_chat_id, admin_message_id)
);

-- Сколько запросов к TomTom ушло за день (без учёта кеша) — чтобы видеть запас бесплатного лимита.
create table if not exists api_usage (
  day  date not null,
  kind text not null,
  n    int  not null default 0,
  primary key (day, kind)
);

-- Режим тестирования: администратор может быть сразу водителем и пассажиром своей поездки.
alter table users add column if not exists test_mode boolean not null default false;

alter table settings        enable row level security;
alter table support_threads enable row level security;
alter table api_usage       enable row level security;

reset search_path;
