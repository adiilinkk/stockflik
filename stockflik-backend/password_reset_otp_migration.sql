-- Dedicated OTP password recovery state and rate limits. Apply manually before
-- enabling the recovery endpoints; no signup OTP tables are reused.
-- Staging deployments expose the configured synthetic OTP, so staging databases
-- must contain synthetic/test accounts only. Verify this manually before use.

create table if not exists public.password_reset_requests (
  phone text primary key,
  subscriber_id uuid references public.subscribers(id) on delete set null,
  otp_session_id text not null,
  expires_at timestamptz not null,
  attempt_count integer not null default 0 check (attempt_count between 0 and 5),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists password_reset_requests_expires_at_idx
  on public.password_reset_requests(expires_at);

alter table public.password_reset_requests enable row level security;
revoke all on public.password_reset_requests from public, anon, authenticated;
grant all on public.password_reset_requests to service_role;

create table if not exists public.password_reset_rate_limits (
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
create index if not exists password_reset_rate_limits_window_started_at_idx
  on public.password_reset_rate_limits(window_started_at);

-- Durable local-database queue. Claimed work is never automatically retried:
-- a provider timeout may happen after an SMS was delivered.
create table if not exists public.password_reset_delivery_queue (
  id uuid primary key,
  phone text not null,
  state text not null default 'pending' check (state in ('pending', 'processing', 'sent', 'ignored', 'failed')),
  created_at timestamptz not null default now(),
  processed_at timestamptz
);
create unique index if not exists password_reset_delivery_active_phone_idx
  on public.password_reset_delivery_queue(phone)
  where state in ('pending', 'processing');
create index if not exists password_reset_delivery_pending_idx
  on public.password_reset_delivery_queue(created_at)
  where state = 'pending';
alter table public.password_reset_delivery_queue enable row level security;
revoke all on public.password_reset_delivery_queue from public, anon, authenticated;
grant all on public.password_reset_delivery_queue to service_role;

alter table public.password_reset_rate_limits enable row level security;
revoke all on public.password_reset_rate_limits from public, anon, authenticated;
grant all on public.password_reset_rate_limits to service_role;

create or replace function public.reserve_password_reset_request(p_phone text, p_lock_id uuid)
returns table(allowed boolean, reason text, request_count integer, retry_after_seconds integer)
language plpgsql
security invoker
set search_path = pg_catalog
as $$
declare
  v_row public.password_reset_rate_limits%rowtype;
  v_now timestamptz := clock_timestamp();
  v_count integer;
  v_window timestamptz;
  v_retry integer;
begin
  delete from public.password_reset_requests
  where expires_at <= clock_timestamp();
  delete from public.password_reset_rate_limits
  where window_started_at <= clock_timestamp() - interval '24 hours'
    and (lock_expires_at is null or lock_expires_at <= clock_timestamp());
  delete from public.password_reset_delivery_queue
  where state in ('sent', 'ignored', 'failed')
    and processed_at <= clock_timestamp() - interval '24 hours';

  insert into public.password_reset_rate_limits(phone, window_started_at, request_count)
  values (p_phone, v_now, 0)
  on conflict (phone) do nothing;

  select * into v_row
  from public.password_reset_rate_limits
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
  update public.password_reset_rate_limits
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

create or replace function public.release_password_reset_request(p_phone text, p_lock_id uuid)
returns boolean
language plpgsql
security invoker
set search_path = pg_catalog
as $$
begin
  update public.password_reset_rate_limits
  set lock_id = null, lock_expires_at = null,
      previous_window_started_at = null,
      previous_request_count = null,
      previous_last_requested_at = null
  where phone = p_phone and lock_id = p_lock_id;
  return found;
end;
$$;

create or replace function public.cancel_password_reset_request(p_phone text, p_lock_id uuid)
returns boolean
language plpgsql
security invoker
set search_path = pg_catalog
as $$
begin
  update public.password_reset_rate_limits
  set window_started_at = coalesce(previous_window_started_at, window_started_at),
      request_count = coalesce(previous_request_count, greatest(0, request_count - 1)),
      last_requested_at = previous_last_requested_at,
      lock_id = null, lock_expires_at = null,
      previous_window_started_at = null,
      previous_request_count = null,
      previous_last_requested_at = null
  where phone = p_phone and lock_id = p_lock_id;
  return found;
end;
$$;

create or replace function public.save_password_reset_request(
  p_phone text,
  p_subscriber_id uuid,
  p_otp_session_id text,
  p_expires_at timestamptz
)
returns boolean
language plpgsql
security invoker
set search_path = pg_catalog
as $$
begin
  if p_subscriber_id is not null and not exists (
    select 1 from public.subscribers s
    where s.id = p_subscriber_id and s.phone = p_phone
  ) then
    raise exception 'password reset subscriber does not match phone';
  end if;

  insert into public.password_reset_requests(phone, subscriber_id, otp_session_id, expires_at, attempt_count, updated_at)
  values (p_phone, p_subscriber_id, p_otp_session_id, p_expires_at, 0, clock_timestamp())
  on conflict (phone) do update
    set subscriber_id = excluded.subscriber_id,
        otp_session_id = excluded.otp_session_id,
        expires_at = excluded.expires_at,
        attempt_count = 0,
        updated_at = clock_timestamp();
  return true;
end;
$$;

create or replace function public.reserve_password_reset_attempt(p_phone text, p_otp_session_id text)
returns integer
language plpgsql
security invoker
set search_path = pg_catalog
as $$
declare
  v_attempt_count integer;
begin
  update public.password_reset_requests
  set attempt_count = attempt_count + 1, updated_at = clock_timestamp()
  where phone = p_phone and otp_session_id = p_otp_session_id
    and expires_at > clock_timestamp() and attempt_count < 5
  returning attempt_count into v_attempt_count;
  return v_attempt_count;
end;
$$;

create or replace function public.release_password_reset_attempt(
  p_phone text,
  p_otp_session_id text,
  p_attempt_number integer
)
returns boolean
language plpgsql
security invoker
set search_path = pg_catalog
as $$
begin
  update public.password_reset_requests
  set attempt_count = attempt_count - 1, updated_at = clock_timestamp()
  where phone = p_phone and otp_session_id = p_otp_session_id
    and attempt_count = p_attempt_number and attempt_count > 0
    and expires_at > clock_timestamp();
  return found;
end;
$$;

-- Lock and validate this exact, unexpired OTP once. The following consume,
-- password update, and session revocation run in the same transaction.
create or replace function public.complete_password_reset(
  p_phone text,
  p_otp_session_id text,
  p_password_hash text
)
returns boolean
language plpgsql
security invoker
set search_path = pg_catalog
as $$
declare
  v_subscriber_id uuid;
  v_updated_id uuid;
  v_request_found boolean;
begin
  select subscriber_id into v_subscriber_id
  from public.password_reset_requests
  where phone = p_phone and otp_session_id = p_otp_session_id
    and expires_at > clock_timestamp() and attempt_count between 1 and 5
  for update;

  if not found then
    return false;
  end if;

  if v_subscriber_id is null then
    return false;
  end if;

  perform 1 from public.subscribers s
  where s.id = v_subscriber_id and s.phone = p_phone and s.status <> 'deleted'
  for update;
  if not found then
    return false;
  end if;

  delete from public.password_reset_requests
  where phone = p_phone and otp_session_id = p_otp_session_id
  returning true into v_request_found;
  if not coalesce(v_request_found, false) then
    return false;
  end if;

  update public.subscribers
  set password_hash = p_password_hash
  where id = v_subscriber_id and phone = p_phone and status <> 'deleted'
  returning id into v_updated_id;

  if not found then
    raise exception 'password reset subscriber identity changed';
  end if;

  delete from public.sessions where subscriber_id = v_subscriber_id;
  return true;
end;
$$;

create or replace function public.enqueue_password_reset_delivery(p_phone text, p_request_id uuid)
returns boolean
language plpgsql
security invoker
set search_path = pg_catalog
as $$
begin
  insert into public.password_reset_delivery_queue(id, phone)
  values (p_request_id, p_phone)
  on conflict do nothing;
  return found;
end;
$$;

create or replace function public.claim_password_reset_delivery()
returns table(queue_id uuid, phone text)
language plpgsql
security invoker
set search_path = pg_catalog
as $$
begin
  return query
  with next_job as (
    select q.id
    from public.password_reset_delivery_queue q
    where q.state = 'pending'
    order by q.created_at
    limit 1
    for update skip locked
  )
  update public.password_reset_delivery_queue q
  set state = 'processing'
  from next_job
  where q.id = next_job.id
  returning q.id, q.phone;
end;
$$;

create or replace function public.finish_password_reset_delivery(p_request_id uuid, p_result text)
returns boolean
language plpgsql
security invoker
set search_path = pg_catalog
as $$
begin
  if p_result is null or p_result not in ('sent', 'ignored', 'failed') then
    return false;
  end if;
  update public.password_reset_delivery_queue
  set state = p_result, processed_at = clock_timestamp()
  where id = p_request_id and state = 'processing';
  return found;
end;
$$;

revoke all on function public.reserve_password_reset_request(text, uuid) from public, anon, authenticated;
revoke all on function public.release_password_reset_request(text, uuid) from public, anon, authenticated;
revoke all on function public.cancel_password_reset_request(text, uuid) from public, anon, authenticated;
revoke all on function public.save_password_reset_request(text, uuid, text, timestamptz) from public, anon, authenticated;
revoke all on function public.reserve_password_reset_attempt(text, text) from public, anon, authenticated;
revoke all on function public.release_password_reset_attempt(text, text, integer) from public, anon, authenticated;
revoke all on function public.complete_password_reset(text, text, text) from public, anon, authenticated;
revoke all on function public.enqueue_password_reset_delivery(text, uuid) from public, anon, authenticated;
revoke all on function public.claim_password_reset_delivery() from public, anon, authenticated;
revoke all on function public.finish_password_reset_delivery(uuid, text) from public, anon, authenticated;

grant execute on function public.reserve_password_reset_request(text, uuid) to service_role;
grant execute on function public.release_password_reset_request(text, uuid) to service_role;
grant execute on function public.cancel_password_reset_request(text, uuid) to service_role;
grant execute on function public.save_password_reset_request(text, uuid, text, timestamptz) to service_role;
grant execute on function public.reserve_password_reset_attempt(text, text) to service_role;
grant execute on function public.release_password_reset_attempt(text, text, integer) to service_role;
grant execute on function public.complete_password_reset(text, text, text) to service_role;
grant execute on function public.enqueue_password_reset_delivery(text, uuid) to service_role;
grant execute on function public.claim_password_reset_delivery() to service_role;
grant execute on function public.finish_password_reset_delivery(uuid, text) to service_role;
