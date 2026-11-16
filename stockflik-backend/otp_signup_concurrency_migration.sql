-- Required by routes/auth.js OTP request reservation and verification claims.
-- Review and apply manually in Supabase before deploying application code.

-- supabase_schema.sql predates the authenticated signup flow. Provision its
-- pending-signup table here so this migration can be run on a production base
-- schema as well as on staging_setup.sql without depending on the latter.
create table if not exists public.pending_signups (
  phone text primary key,
  email text not null,
  name text not null,
  password_hash text not null,
  otp_session_id text not null,
  otp_expires_at timestamptz not null,
  otp_requests_count integer not null default 0 check (otp_requests_count between 0 and 3),
  last_otp_sent_at timestamptz not null,
  otp_verify_attempts integer not null default 0 check (otp_verify_attempts between 0 and 5),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  verify_claim_id uuid,
  verify_claimed_at timestamptz,
  constraint pending_signups_claim_pair
    check ((verify_claim_id is null) = (verify_claimed_at is null))
);
create unique index if not exists pending_signups_email_unique
  on public.pending_signups (lower(email));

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
alter table public.pending_signups enable row level security;
revoke all on public.pending_signups from public, anon, authenticated;
grant all on public.pending_signups to service_role;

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
