-- Stockflik fresh staging setup only.
-- Apply only to a new, empty staging Supabase project. Do not use for production.
-- This script includes the repository base schema, closes its broad client policies,
-- creates OTP pending-signup storage, and applies the OTP concurrency RPC migration.

begin;
-- ============================================================
-- Stockflik — Supabase Schema
-- Run once in: Supabase Dashboard → SQL Editor → New Query
-- ============================================================

-- ── Tables ───────────────────────────────────────────────────────────────────

create table if not exists subscribers (
  id                   uuid        primary key default gen_random_uuid(),
  phone                text        unique not null,
  name                 text,
  email                text,
  status               text        not null default 'free'
                                   check (status in ('free', 'paid', 'paused', 'deleted')),
  summary_count        integer     not null default 0,
  last_sent            timestamptz,
  created_at           timestamptz not null default now(),
  razorpay_payment_id  text,
  paid_at              timestamptz
);

create table if not exists message_logs (
  id                   uuid        primary key default gen_random_uuid(),
  subscriber_id        uuid        references subscribers(id) on delete set null,
  phone                text,
  message              text,
  status               text        check (status in ('sent', 'failed')),
  whatsapp_message_id  text,
  error_message        text,
  sent_at              timestamptz not null default now()
);

create table if not exists configs (
  key                  text        primary key,
  value                text,
  updated_at           timestamptz not null default now()
);

create table if not exists whatsapp_webhooks (
  id                   uuid        primary key default gen_random_uuid(),
  message_id           text,
  phone                text,
  event_type           text,
  status               text,
  raw_payload          jsonb,
  created_at           timestamptz not null default now()
);

create table if not exists payments (
  id                       uuid        primary key default gen_random_uuid(),
  subscriber_id            uuid        references subscribers(id) on delete set null,
  razorpay_order_id        text,
  razorpay_payment_id      text,
  razorpay_subscription_id text,
  amount                   integer,
  status                   text,
  event_type               text,
  raw_payload              jsonb,
  created_at               timestamptz not null default now()
);

-- ── Subscription columns (idempotent, safe to re-run) ────────────────────────

alter table subscribers
  add column if not exists razorpay_subscription_id text,
  add column if not exists subscription_expires_at  timestamptz,
  add column if not exists trial_ends_at            timestamptz,
  add column if not exists razorpay_customer_id     text,
  add column if not exists email                    text,
  add column if not exists referred_by              text,
  add column if not exists referral_code            text,
  add column if not exists total_referred           integer not null default 0,
  add column if not exists plan_type                text default 'annual',
  add column if not exists welcome_sent_at          timestamptz,
  add column if not exists trial_warning_3d_sent_at timestamptz,
  add column if not exists trial_warning_1d_sent_at timestamptz,
  add column if not exists referral_message_sent_at timestamptz,
  add column if not exists winback_sent_at          timestamptz,
  add column if not exists converted_sent_at        timestamptz,
  add column if not exists paused_at                timestamptz,
  add column if not exists password_hash            text;

-- Email uniqueness — only enforced when set so existing rows don't conflict.
do $$
begin
  if not exists (
    select 1 from pg_indexes
    where schemaname = 'public' and indexname = 'subscribers_email_unique'
  ) then
    create unique index subscribers_email_unique
      on subscribers(lower(email)) where email is not null;
  end if;
end $$;

-- ── Sessions table ───────────────────────────────────────────────────────────

create table if not exists sessions (
  token         text        primary key,
  subscriber_id uuid        not null references subscribers(id) on delete cascade,
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null,
  last_used_at  timestamptz
);

create index if not exists sessions_subscriber_id_idx on sessions(subscriber_id);
create index if not exists sessions_expires_at_idx    on sessions(expires_at);

-- Widen status check to allow 'trial' / 'new'
alter table subscribers drop constraint if exists subscribers_status_check;
alter table subscribers
  add constraint subscribers_status_check
  check (status in ('free', 'paid', 'paused', 'deleted', 'trial', 'new'));

-- Unique referral code (idempotent)
do $$
begin
  if not exists (
    select 1 from pg_indexes
    where schemaname = 'public' and indexname = 'subscribers_referral_code_key'
  ) then
    create unique index subscribers_referral_code_key
      on subscribers(referral_code) where referral_code is not null;
  end if;
end $$;

alter table payments
  add column if not exists razorpay_subscription_id text,
  add column if not exists event_type               text,
  add column if not exists raw_payload              jsonb,
  add column if not exists phone                    text,
  add column if not exists currency                 text default 'INR',
  add column if not exists payment_method           text;

-- Unique payment id (idempotent — only enforce when not null)
do $$
begin
  if not exists (
    select 1 from pg_indexes
    where schemaname = 'public' and indexname = 'payments_razorpay_payment_id_key'
  ) then
    create unique index payments_razorpay_payment_id_key
      on payments(razorpay_payment_id) where razorpay_payment_id is not null;
  end if;
end $$;

-- ── OTPs table ───────────────────────────────────────────────────────────────

create table if not exists otps (
  id          uuid        primary key default gen_random_uuid(),
  phone       text        not null,
  otp         text        not null,
  expires_at  timestamptz not null,
  created_at  timestamptz not null default now()
);

create index if not exists otps_phone_idx       on otps(phone);
create index if not exists otps_expires_at_idx  on otps(expires_at);

-- ── Webhook events log ───────────────────────────────────────────────────────

create table if not exists webhook_events (
  id          uuid        primary key default gen_random_uuid(),
  event_type  text,
  payload     jsonb,
  processed   boolean     not null default false,
  created_at  timestamptz not null default now()
);

create index if not exists webhook_events_event_type_idx on webhook_events(event_type);
create index if not exists webhook_events_created_at_idx on webhook_events(created_at desc);

-- ── Request audit log (payment + auth) ───────────────────────────────────────

create table if not exists request_logs (
  id          uuid        primary key default gen_random_uuid(),
  endpoint    text,
  method      text,
  ip          text,
  phone       text,
  status_code integer,
  note        text,
  created_at  timestamptz not null default now()
);

create index if not exists request_logs_endpoint_idx   on request_logs(endpoint);
create index if not exists request_logs_created_at_idx on request_logs(created_at desc);

-- ── Indexes ───────────────────────────────────────────────────────────────────

create index if not exists idx_subscribers_phone
  on subscribers(phone);

create index if not exists idx_subscribers_status
  on subscribers(status);

create index if not exists idx_message_logs_subscriber_id
  on message_logs(subscriber_id);

create index if not exists idx_message_logs_sent_at
  on message_logs(sent_at desc);

create index if not exists idx_whatsapp_webhooks_phone
  on whatsapp_webhooks(phone);

create index if not exists idx_whatsapp_webhooks_created_at
  on whatsapp_webhooks(created_at desc);

create index if not exists idx_subscribers_razorpay_subscription_id
  on subscribers(razorpay_subscription_id);

create index if not exists idx_payments_razorpay_subscription_id
  on payments(razorpay_subscription_id);

create index if not exists idx_payments_subscriber_id
  on payments(subscriber_id);

create index if not exists idx_subscribers_trial_ends_at
  on subscribers(trial_ends_at);

create index if not exists idx_subscribers_paused_at
  on subscribers(paused_at);

create index if not exists idx_subscribers_referred_by
  on subscribers(referred_by);

-- ── configs: updated_at trigger ──────────────────────────────────────────────

create or replace function set_configs_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_configs_updated_at on configs;
create trigger trg_configs_updated_at
  before update on configs
  for each row execute procedure set_configs_updated_at();

-- ── Default Config Rows ───────────────────────────────────────────────────────

insert into configs (key, value) values
  ('ai_engine',          'gemini'),
  ('gemini_model',       'gemini-1.5-flash'),
  ('send_time',          '08:15'),
  ('timezone',           'Asia/Kolkata'),
  ('free_summary_count', '10'),
  ('message_footer',     '— Stockflik 📈'),
  ('template_name',      'daily_market_brief'),
  ('gemini_prompt',      'You are a senior market analyst writing a WhatsApp pre-market brief for Indian retail investors — both beginners and experienced. Use the market data provided. Start with market mood: BULLISH/CAUTIOUS/BEARISH with one emoji and one sentence why. Then 4 sections: Global Cues (2-3 lines, what it means not just numbers), Nifty Outlook (likely open, key support, key resistance, what to watch), Sectors and Stocks to Watch (3 specific points with stock names and action guidance), One Thing to Avoid Today (one specific caution). End with: Key level to watch: Nifty [NUMBER]. Above = bullish. Below = stay cautious. Footer: Stockflik 📈. Rules: under 300 words, use WhatsApp bold with asterisks, never say buy or sell, sound like a knowledgeable warm friend, every section must use actual data provided.')
on conflict (key) do update
  set value      = excluded.value,
      updated_at = now();

-- ── Row Level Security ────────────────────────────────────────────────────────

alter table subscribers        enable row level security;
alter table message_logs       enable row level security;
alter table configs            enable row level security;
alter table whatsapp_webhooks  enable row level security;
alter table payments           enable row level security;
alter table otps               enable row level security;
alter table webhook_events     enable row level security;
alter table request_logs       enable row level security;
alter table sessions           enable row level security;

-- Allow all operations for now — tighten these policies before going to production.
-- The backend uses the service_role key which bypasses RLS entirely;
-- these policies cover any anon/authenticated client access.

drop policy if exists "allow_all_subscribers"       on subscribers;
drop policy if exists "allow_all_message_logs"      on message_logs;
drop policy if exists "allow_all_configs"           on configs;
drop policy if exists "allow_all_whatsapp_webhooks" on whatsapp_webhooks;
drop policy if exists "allow_all_payments"          on payments;
drop policy if exists "allow_all_otps"              on otps;
drop policy if exists "allow_all_webhook_events"    on webhook_events;
drop policy if exists "allow_all_request_logs"      on request_logs;
drop policy if exists "allow_all_sessions"          on sessions;

create policy "allow_all_subscribers"
  on subscribers for all using (true) with check (true);

create policy "allow_all_message_logs"
  on message_logs for all using (true) with check (true);

create policy "allow_all_configs"
  on configs for all using (true) with check (true);

create policy "allow_all_whatsapp_webhooks"
  on whatsapp_webhooks for all using (true) with check (true);

create policy "allow_all_payments"
  on payments for all using (true) with check (true);

create policy "allow_all_otps"
  on otps for all using (true) with check (true);

create policy "allow_all_webhook_events"
  on webhook_events for all using (true) with check (true);

create policy "allow_all_request_logs"
  on request_logs for all using (true) with check (true);

create policy "allow_all_sessions"
  on sessions for all using (true) with check (true);

-- Remove the nine broad policies installed by the base schema. RLS stays enabled;
-- backend access uses the service_role key, while anon/authenticated default to deny.
drop policy if exists "allow_all_subscribers" on public.subscribers;
drop policy if exists "allow_all_message_logs" on public.message_logs;
drop policy if exists "allow_all_configs" on public.configs;
drop policy if exists "allow_all_whatsapp_webhooks" on public.whatsapp_webhooks;
drop policy if exists "allow_all_payments" on public.payments;
drop policy if exists "allow_all_otps" on public.otps;
drop policy if exists "allow_all_webhook_events" on public.webhook_events;
drop policy if exists "allow_all_request_logs" on public.request_logs;
drop policy if exists "allow_all_sessions" on public.sessions;
-- Private OTP registration records. The concurrency migration below adds the
-- claim columns with IF NOT EXISTS; declaring them here keeps this table complete.
create table public.pending_signups (
  phone text primary key,
  email text not null,
  name text not null,
  password_hash text not null,
  otp_session_id text not null,
  otp_expires_at timestamptz not null,
  otp_requests_count integer not null default 0
    check (otp_requests_count between 0 and 3),
  last_otp_sent_at timestamptz not null,
  otp_verify_attempts integer not null default 0
    check (otp_verify_attempts between 0 and 5),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  verify_claim_id uuid,
  verify_claimed_at timestamptz,
  constraint pending_signups_claim_pair
    check ((verify_claim_id is null) = (verify_claimed_at is null))
);

create unique index pending_signups_email_unique
  on public.pending_signups (lower(email));

alter table public.pending_signups enable row level security;
revoke all on public.pending_signups from public, anon, authenticated;
grant all on public.pending_signups to service_role;
-- Required by routes/auth.js OTP request reservation and verification claims.
-- Review and apply manually in Supabase before deploying application code.

alter table public.pending_signups
  add column if not exists verify_claim_id uuid,
  add column if not exists verify_claimed_at timestamptz;

create table if not exists public.otp_signup_rate_limits (
  phone text primary key,
  window_started_at timestamptz not null,
  request_count integer not null default 0 check (request_count between 0 and 3),
  last_requested_at timestamptz,
  lock_id uuid,
  lock_expires_at timestamptz,
  previous_window_started_at timestamptz,
  previous_request_count integer,
  previous_last_requested_at timestamptz
);

alter table public.otp_signup_rate_limits
  add column if not exists previous_window_started_at timestamptz,
  add column if not exists previous_request_count integer,
  add column if not exists previous_last_requested_at timestamptz;

revoke all on public.otp_signup_rate_limits from public, anon, authenticated;
grant all on public.otp_signup_rate_limits to service_role;

create or replace function public.reserve_signup_otp_request(p_phone text, p_lock_id uuid)
returns table(allowed boolean, reason text, request_count integer, retry_after_seconds integer)
language plpgsql
security invoker
set search_path = pg_catalog
as $$
declare
  v_row public.otp_signup_rate_limits%rowtype;
  v_now timestamptz := clock_timestamp();
  v_count integer;
  v_window timestamptz;
  v_retry integer;
begin
  insert into public.otp_signup_rate_limits(phone, window_started_at, request_count)
  values (p_phone, v_now, 0)
  on conflict (phone) do nothing;

  select * into v_row
  from public.otp_signup_rate_limits
  where phone = p_phone
  for update;

  if v_row.lock_expires_at is not null and v_row.lock_expires_at > v_now then
    v_retry := greatest(1, ceil(extract(epoch from (v_row.lock_expires_at - v_now)))::integer);
    return query select false, 'busy'::text, v_row.request_count, v_retry;
    return;
  end if;

  if v_row.last_requested_at is not null and v_row.last_requested_at > v_now - interval '60 seconds' then
    v_retry := greatest(1, ceil(extract(epoch from (v_row.last_requested_at + interval '60 seconds' - v_now)))::integer);
    return query select false, 'cooldown'::text, v_row.request_count, v_retry;
    return;
  end if;

  if v_row.window_started_at <= v_now - interval '1 hour' then
    v_window := v_now;
    v_count := 0;
  else
    v_window := v_row.window_started_at;
    v_count := v_row.request_count;
  end if;

  if v_count >= 3 then
    v_retry := greatest(1, ceil(extract(epoch from (v_window + interval '1 hour' - v_now)))::integer);
    return query select false, 'hourly_limit'::text, v_count, v_retry;
    return;
  end if;

  v_count := v_count + 1;
  update public.otp_signup_rate_limits
  set window_started_at = v_window,
      request_count = v_count,
      last_requested_at = v_now,
      lock_id = p_lock_id,
      lock_expires_at = v_now + interval '2 minutes',
      previous_window_started_at = v_row.window_started_at,
      previous_request_count = v_row.request_count,
      previous_last_requested_at = v_row.last_requested_at
  where phone = p_phone;

  return query select true, 'reserved'::text, v_count, 0;
end;
$$;

create or replace function public.release_signup_otp_request(p_phone text, p_lock_id uuid)
returns boolean
language plpgsql
security invoker
set search_path = pg_catalog
as $$
begin
  update public.otp_signup_rate_limits
  set lock_id = null, lock_expires_at = null,
      previous_window_started_at = null,
      previous_request_count = null,
      previous_last_requested_at = null
  where phone = p_phone and lock_id = p_lock_id;
  return found;
end;
$$;

create or replace function public.cancel_signup_otp_request(p_phone text, p_lock_id uuid)
returns boolean
language plpgsql
security invoker
set search_path = pg_catalog
as $$
begin
  update public.otp_signup_rate_limits
  set window_started_at = coalesce(previous_window_started_at, window_started_at),
      request_count = coalesce(previous_request_count, greatest(0, request_count - 1)),
      last_requested_at = previous_last_requested_at,
      lock_id = null,
      lock_expires_at = null,
      previous_window_started_at = null,
      previous_request_count = null,
      previous_last_requested_at = null
  where phone = p_phone and lock_id = p_lock_id;
  return found;
end;
$$;

revoke all on function public.reserve_signup_otp_request(text, uuid) from public, anon, authenticated;
revoke all on function public.release_signup_otp_request(text, uuid) from public, anon, authenticated;
revoke all on function public.cancel_signup_otp_request(text, uuid) from public, anon, authenticated;
grant execute on function public.reserve_signup_otp_request(text, uuid) to service_role;
grant execute on function public.release_signup_otp_request(text, uuid) to service_role;
grant execute on function public.cancel_signup_otp_request(text, uuid) to service_role;
-- The migration revokes client grants and grants service_role access. RLS is
-- enabled as defense in depth; no anon/authenticated policies are created.
alter table public.otp_signup_rate_limits enable row level security;

commit;