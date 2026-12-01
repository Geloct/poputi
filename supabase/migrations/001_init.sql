-- «По пути» — схема базы данных.
-- Всё лежит в отдельной схеме poputi: она не открыта наружу через API Supabase,
-- доступ к данным есть только у нашей серверной функции.

create extension if not exists pgcrypto;
create schema if not exists poputi;
revoke all on schema poputi from public;

set search_path = poputi;

create table if not exists users (
  id                bigint primary key,            -- id пользователя в Telegram
  first_name        text not null default '',
  username          text,
  lang              text not null default 'uk' check (lang in ('uk', 'ru')),
  role              text not null default 'passenger' check (role in ('passenger', 'driver')),
  phone             text,
  phone_verified_at timestamptz,
  rules_accepted_at timestamptz,
  registered_at     timestamptz,
  min_driver_rating numeric(2,1) not null default 4.5,
  paused            boolean not null default false, -- на проверке после жалоб
  created_at        timestamptz not null default now(),
  last_seen_at      timestamptz not null default now()
);

create table if not exists cars (
  user_id    bigint primary key references users(id) on delete cascade,
  make_model text not null,
  color      text not null,
  plate      text not null,
  seats      int  not null check (seats between 1 and 6),
  updated_at timestamptz not null default now()
);

-- Фото хранятся прямо в базе в сжатом виде (до 350 КБ). Фото из чатов удаляются через 7 дней.
create table if not exists photos (
  id         uuid primary key default gen_random_uuid(),
  owner_id   bigint not null references users(id) on delete cascade,
  kind       text not null check (kind in ('place', 'chat')),
  mime       text not null,
  data       bytea not null,
  created_at timestamptz not null default now()
);

-- Сохранённые точки: «Дом», «Работа» — с описанием и фото, чтобы найти друг друга без GPS.
create table if not exists places (
  id         uuid primary key default gen_random_uuid(),
  user_id    bigint not null references users(id) on delete cascade,
  title      text not null,
  note       text not null default '',
  lat        double precision not null,
  lng        double precision not null,
  photo_id   uuid references photos(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists places_user on places(user_id);

-- Маршрут водителя.
create table if not exists rides (
  id                   uuid primary key default gen_random_uuid(),
  driver_id            bigint not null references users(id) on delete cascade,
  from_lat             double precision not null,
  from_lng             double precision not null,
  from_label           text not null,
  to_lat               double precision not null,
  to_lng               double precision not null,
  to_label             text not null,
  depart_at            timestamptz not null,
  seats_total          int not null check (seats_total between 1 and 6),
  seats_left           int not null check (seats_left >= 0),
  price                int not null check (price > 0),
  max_detour_min       int not null default 5 check (max_detour_min between 0 and 30),
  min_passenger_rating numeric(2,1),
  status               text not null default 'open' check (status in ('open', 'cancelled', 'done')),
  created_at           timestamptz not null default now()
);
create index if not exists rides_open on rides(status, depart_at);

-- Запрос пассажира к конкретному маршруту, с торгом по цене.
create table if not exists bookings (
  id                  uuid primary key default gen_random_uuid(),
  ride_id             uuid not null references rides(id) on delete cascade,
  passenger_id        bigint not null references users(id) on delete cascade,
  pickup_lat          double precision not null,
  pickup_lng          double precision not null,
  pickup_note         text not null default '',
  pickup_photo_id     uuid references photos(id) on delete set null,
  drop_lat            double precision not null,
  drop_lng            double precision not null,
  drop_label          text not null,
  price               int not null check (price > 0),
  counter_price       int,
  detour_min          int not null default 0,
  pickup_eta          timestamptz,
  status              text not null default 'pending'
                      check (status in ('pending', 'countered', 'accepted', 'declined', 'cancelled', 'done')),
  created_at          timestamptz not null default now(),
  accepted_at         timestamptz,
  finished_at         timestamptz,
  driver_notified_at    timestamptz,
  passenger_notified_at timestamptz
);
create index if not exists bookings_ride on bookings(ride_id);
create index if not exists bookings_passenger on bookings(passenger_id, status);
-- Не больше одного активного запроса пассажира на один маршрут.
create unique index if not exists bookings_one_active
  on bookings(ride_id, passenger_id) where status in ('pending', 'countered', 'accepted');

-- Чат поездки. client_id нужен, чтобы сообщение из офлайн-очереди не задвоилось при повторной отправке.
create table if not exists messages (
  id         bigserial primary key,
  booking_id uuid not null references bookings(id) on delete cascade,
  sender_id  bigint not null references users(id) on delete cascade,
  client_id  uuid not null unique,
  kind       text not null check (kind in ('text', 'geo', 'photo', 'arrived')),
  text       text,
  lat        double precision,
  lng        double precision,
  accuracy   double precision,
  taken_at   timestamptz,
  suspicious boolean not null default false,       -- координаты похожи на подмену GPS
  photo_id   uuid references photos(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists messages_booking on messages(booking_id, id);

-- Отзывы с обеих сторон.
create table if not exists reviews (
  id         bigserial primary key,
  booking_id uuid not null references bookings(id) on delete cascade,
  author_id  bigint not null references users(id) on delete cascade,
  target_id  bigint not null references users(id) on delete cascade,
  stars      smallint not null check (stars between 1 and 5),
  tags       text[] not null default '{}',
  text       text not null default '',
  created_at timestamptz not null default now(),
  unique (booking_id, author_id)
);
create index if not exists reviews_target on reviews(target_id);

create table if not exists blocks (
  user_id    bigint not null references users(id) on delete cascade,
  blocked_id bigint not null references users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, blocked_id)
);

create table if not exists complaints (
  id         bigserial primary key,
  author_id  bigint not null references users(id) on delete cascade,
  target_id  bigint not null references users(id) on delete cascade,
  booking_id uuid references bookings(id) on delete set null,
  text       text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists complaints_target on complaints(target_id, created_at);

-- Отзыв виден, когда второй участник тоже оставил отзыв, или через 48 часов.
-- Так никто не ставит плохую оценку в ответ на чужую.
create or replace view visible_reviews as
select r.*
from reviews r
where r.created_at < now() - interval '48 hours'
   or exists (select 1 from reviews r2
              where r2.booking_id = r.booking_id and r2.author_id = r.target_id);

create or replace view user_ratings as
select target_id as user_id,
       round(avg(stars)::numeric, 1) as rating,
       count(*)::int as reviews
from visible_reviews
group by target_id;

-- Защита на случай, если схему когда-нибудь откроют наружу: без политик RLS никто, кроме сервера, данных не увидит.
alter table users      enable row level security;
alter table cars       enable row level security;
alter table photos     enable row level security;
alter table places     enable row level security;
alter table rides      enable row level security;
alter table bookings   enable row level security;
alter table messages   enable row level security;
alter table reviews    enable row level security;
alter table blocks     enable row level security;
alter table complaints enable row level security;

reset search_path;
