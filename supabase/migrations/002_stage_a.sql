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
