-- Обновление базы до этапов А, Б и В одним запуском. Можно запускать повторно — ничего не сломается.

-- Этап А: багаж, истёкшие заявки, напоминания водителю.
set search_path = poputi;

-- Багаж: 0 — нет, 1 — сумка, 2 — чемодан, 3 — крупный груз.
-- У маршрута — сколько помещается в багажник, у заявки — что везёт пассажир.
alter table rides    add column if not exists max_luggage smallint not null default 2 check (max_luggage between 0 and 3);
alter table rides    add column if not exists reminded_at timestamptz;
alter table bookings add column if not exists luggage     smallint not null default 0 check (luggage between 0 and 3);

-- Новый статус: заявка, на которую не ответили вовремя, снимается сама.
alter table bookings drop constraint if exists bookings_status_check;
alter table bookings add constraint bookings_status_check
  check (status in ('pending', 'countered', 'accepted', 'declined', 'cancelled', 'done', 'expired'));

reset search_path;

-- Этап Б: реальный маршрут водителя и точка встречи на нём.
set search_path = poputi;

-- Маршрут, который выбрал водитель (упрощённая линия [[lat, lng], …]), его длина и время в пути.
alter table rides add column if not exists route         jsonb;
alter table rides add column if not exists route_len_m   int;
alter table rides add column if not exists route_time_s  int;
-- Сколько пассажир может пройти пешком до маршрута (0 — только если водитель заедет сам).
alter table rides add column if not exists walk_radius_m int not null default 500 check (walk_radius_m between 0 and 1500);

-- Где именно водитель подберёт пассажира: точка на маршруте и сколько до неё идти.
alter table bookings add column if not exists meet_lat double precision;
alter table bookings add column if not exists meet_lng double precision;
alter table bookings add column if not exists walk_m   int not null default 0;

reset search_path;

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
