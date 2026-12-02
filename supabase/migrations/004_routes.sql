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
