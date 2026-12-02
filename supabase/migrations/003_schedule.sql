-- Раз в минуту база сама вызывает /tick: снимает забытые заявки, напоминает водителям,
-- закрывает прошедшие маршруты. Выполняется только в Supabase (нужны расширения pg_cron и pg_net).
create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule('poputi-tick') where exists (select 1 from cron.job where jobname = 'poputi-tick');
select cron.schedule(
  'poputi-tick',
  '* * * * *',
  $$ select net.http_get('https://fbtmkjnzyiplxmtodowl.supabase.co/functions/v1/poputi/tick') $$
);
