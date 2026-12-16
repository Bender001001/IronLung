-- IronLog push reminders (Today's adjustment, phase 2).
-- Adds two tables, two extensions and one cron job. Nothing existing is changed.
--
-- Rollback:
--   select cron.unschedule('push-reminders');
--   drop table public.push_subscriptions;
--   drop table public.push_config;

-- One row per phone/computer that turned reminders on. Each user sees only their own rows (same pattern as meal_log).
create table public.push_subscriptions (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  tz text not null default 'UTC',
  morning_on boolean not null default true,
  morning_hour smallint not null default 7 check (morning_hour between 0 and 23),
  walk_on boolean not null default true,
  last_morning_date date,
  last_walk_at timestamptz,
  created_at timestamptz not null default now()
);
create index push_subscriptions_user_idx on public.push_subscriptions (user_id);
alter table public.push_subscriptions enable row level security;
create policy own_rows on public.push_subscriptions for all to authenticated
  using (private.is_app_user() and user_id = (select auth.uid()))
  with check (private.is_app_user() and user_id = (select auth.uid()));

-- Server-only settings: the push key pair (created by the edge function on first use) and the cron secret.
-- RLS is on with NO policies and no grants, so only the service role can read it.
create table public.push_config (
  key text primary key,
  value text not null
);
alter table public.push_config enable row level security;
revoke all on public.push_config from anon, authenticated;
insert into public.push_config (key, value)
values ('cron_secret', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''));

-- Run the function every 15 minutes. The secret is read from push_config at call time, never stored in the job.
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.schedule(
  'push-reminders',
  '*/15 * * * *',
  $$ select net.http_post(
       url := 'https://qijapjafswogmjxxsbhw.supabase.co/functions/v1/push-reminders',
       headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', (select value from public.push_config where key = 'cron_secret')),
       body := '{}'::jsonb,
       timeout_milliseconds := 20000
     ) $$
);
