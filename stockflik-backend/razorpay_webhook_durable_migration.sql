-- Apply after supabase_schema.sql. This upgrades the historical webhook log
-- without deleting its payloads; legacy rows are retained but never replayed.
begin;

alter table public.webhook_events
  add column if not exists provider_event_id text,
  add column if not exists processing_status text,
  add column if not exists attempt_count integer not null default 0,
  add column if not exists lease_until timestamptz,
  add column if not exists claim_token uuid,
  add column if not exists next_attempt_at timestamptz,
  add column if not exists processed_at timestamptz,
  add column if not exists last_error text;

alter table public.subscribers
  add column if not exists razorpay_state_event_at timestamptz,
  add column if not exists razorpay_claimed_at timestamptz,
  add column if not exists razorpay_previous_subscription_id text,
  add column if not exists razorpay_previous_plan_type text,
  add column if not exists razorpay_claim_snapshot_captured boolean not null default false;
update public.subscribers set razorpay_claimed_at = now()
where razorpay_claimed_at is null and razorpay_subscription_id like 'pending:%';
update public.subscribers set razorpay_state_event_at = now()
where razorpay_state_event_at is null and razorpay_subscription_id is not null
  and razorpay_subscription_id not like 'pending:%';

update public.webhook_events
set processing_status = case when processed then 'completed' else 'failed' end,
    last_error = case when processed then null else 'Legacy record has no verified provider event ID; not replayable.' end,
    processed_at = case when processed then created_at else null end
where processing_status is null;

alter table public.webhook_events alter column processing_status set default 'pending';
alter table public.webhook_events alter column processing_status set not null;
alter table public.webhook_events drop constraint if exists webhook_events_processing_status_check;
alter table public.webhook_events add constraint webhook_events_processing_status_check
  check (processing_status in ('pending', 'processing', 'completed', 'failed'));
create unique index if not exists webhook_events_provider_event_id_key
  on public.webhook_events(provider_event_id) where provider_event_id is not null;
create index if not exists webhook_events_queue_due_idx
  on public.webhook_events(processing_status, next_attempt_at, created_at)
  where provider_event_id is not null and processing_status in ('pending', 'failed', 'processing');

alter table public.webhook_events enable row level security;
revoke all on public.webhook_events from public, anon, authenticated;
grant select, insert, update on public.webhook_events to service_role;

create or replace function public.enqueue_razorpay_webhook_event(
  p_provider_event_id text, p_event_type text, p_payload jsonb
) returns jsonb language plpgsql security definer set search_path = public as $$
declare v_id uuid; v_inserted boolean := false;
begin
  if p_provider_event_id is null or length(p_provider_event_id) < 1 or length(p_provider_event_id) > 200
     or p_event_type is null or p_payload is null then
    raise exception 'invalid webhook event';
  end if;
  insert into public.webhook_events(provider_event_id, event_type, payload, processed, processing_status)
  values (p_provider_event_id, p_event_type, p_payload, false, 'pending')
  on conflict (provider_event_id) where provider_event_id is not null do nothing
  returning id into v_id;
  if v_id is not null then v_inserted := true;
  else select id into v_id from public.webhook_events where provider_event_id = p_provider_event_id; end if;
  return jsonb_build_object('id', v_id, 'inserted', v_inserted);
end $$;

create or replace function public.renew_razorpay_webhook_event(p_event_id uuid, p_claim_token uuid)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  update public.webhook_events set lease_until = now() + interval '2 minutes'
  where id = p_event_id and processing_status = 'processing' and claim_token = p_claim_token;
  return found;
end $$;

create or replace function public.claim_razorpay_webhook_events(p_limit integer default 10)
returns setof public.webhook_events language plpgsql security definer set search_path = public as $$
begin
  return query
  with candidates as (
    select id from public.webhook_events
    where provider_event_id is not null
      and attempt_count < 10
      and ((processing_status = 'pending' and coalesce(next_attempt_at, now()) <= now())
        or (processing_status = 'failed' and coalesce(next_attempt_at, now()) <= now())
        or (processing_status = 'processing' and lease_until < now()))
    order by created_at
    for update skip locked
    limit greatest(1, least(coalesce(p_limit, 10), 50))
  )
  update public.webhook_events e
    set processing_status = 'processing', attempt_count = e.attempt_count + 1, claim_token = gen_random_uuid(),
        lease_until = now() + interval '2 minutes', next_attempt_at = null,
        last_error = null
  from candidates c where e.id = c.id
  returning e.*;
end $$;

create or replace function public.finish_razorpay_webhook_event(
  p_event_id uuid, p_status text, p_error text default null, p_claim_token uuid default null
) returns boolean language plpgsql security definer set search_path = public as $$
declare v_attempt integer;
begin
  if p_status not in ('completed', 'failed') then raise exception 'invalid terminal status'; end if;
  select attempt_count into v_attempt from public.webhook_events where id = p_event_id
    and processing_status = 'processing' and claim_token = p_claim_token for update;
  if not found then return false; end if;
  update public.webhook_events set
    processing_status = p_status,
    processed = (p_status = 'completed'),
    processed_at = case when p_status = 'completed' then now() else null end,
    lease_until = null, claim_token = null,
    next_attempt_at = case when p_status = 'failed' and v_attempt < 10
      then now() + make_interval(secs => least(3600, (30 * power(2, greatest(0, v_attempt - 1)))::integer)) else null end,
    last_error = case when p_status = 'failed' then left(coalesce(p_error, 'processing failed'), 500) else null end
  where id = p_event_id and processing_status = 'processing' and claim_token = p_claim_token;
  return true;
end $$;

create or replace function public.get_razorpay_webhook_metrics()
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'pending_count', (select count(*) from public.webhook_events where provider_event_id is not null and processing_status in ('pending','processing')),
    'failed_count', (select count(*) from public.webhook_events where provider_event_id is not null and processing_status = 'failed'),
    'oldest_pending_at', (select min(created_at) from public.webhook_events where provider_event_id is not null and processing_status in ('pending','processing')),
    'last_success_at', (select max(processed_at) from public.webhook_events where provider_event_id is not null and processing_status = 'completed'),
    'unreconciled_subscription_claims', (select count(*) from public.subscribers where razorpay_subscription_id like 'pending:%' and razorpay_claimed_at < now() - interval '15 minutes')
  )
$$;

create or replace function public.apply_razorpay_subscription_state(
  p_subscriber_id uuid, p_subscription_id text, p_state text, p_event_at timestamptz,
  p_trial_ends_at timestamptz default null, p_payment_id text default null, p_expires_at timestamptz default null
) returns boolean language plpgsql security definer set search_path = public as $$
declare v_sub public.subscribers%rowtype;
begin
  if p_state not in ('trial', 'paid', 'paused') or p_event_at is null then raise exception 'invalid subscription transition'; end if;
  select * into v_sub from public.subscribers where id = p_subscriber_id
    and razorpay_subscription_id = p_subscription_id for update;
  if not found or v_sub.status = 'deleted' then return false; end if;
  if v_sub.razorpay_state_event_at is not null and p_event_at < v_sub.razorpay_state_event_at then return false; end if;
  if p_state = 'trial' and v_sub.status in ('paid', 'paused') then return false; end if;
  update public.subscribers set
    status = p_state,
    trial_ends_at = case when p_state = 'trial' then coalesce(v_sub.trial_ends_at, p_trial_ends_at) else v_sub.trial_ends_at end,
    paid_at = case when p_state = 'paid' then coalesce(v_sub.paid_at, now()) else v_sub.paid_at end,
    razorpay_payment_id = case when p_state = 'paid' then coalesce(p_payment_id, v_sub.razorpay_payment_id) else v_sub.razorpay_payment_id end,
    subscription_expires_at = case when p_state = 'paid' then coalesce(p_expires_at, v_sub.subscription_expires_at) else v_sub.subscription_expires_at end,
    paused_at = case when p_state = 'paused' then coalesce(v_sub.paused_at, now()) else v_sub.paused_at end,
    razorpay_state_event_at = p_event_at
  where id = p_subscriber_id;
  return true;
end $$;

create or replace function public.record_razorpay_payment(p_payment jsonb)
returns boolean language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  insert into public.payments as current_payment (
    subscriber_id, phone, razorpay_order_id, razorpay_payment_id,
    razorpay_subscription_id, amount, currency, status, payment_method, event_type, raw_payload
  ) values (
    nullif(p_payment->>'subscriber_id','')::uuid, p_payment->>'phone', p_payment->>'razorpay_order_id',
    p_payment->>'razorpay_payment_id', p_payment->>'razorpay_subscription_id',
    nullif(p_payment->>'amount','')::integer, coalesce(p_payment->>'currency','INR'),
    p_payment->>'status', p_payment->>'payment_method', p_payment->>'event_type', p_payment->'raw_payload'
  )
  on conflict (razorpay_payment_id) where razorpay_payment_id is not null do update set
    subscriber_id = coalesce(current_payment.subscriber_id, excluded.subscriber_id),
    phone = coalesce(excluded.phone, current_payment.phone),
    razorpay_order_id = coalesce(excluded.razorpay_order_id, current_payment.razorpay_order_id),
    razorpay_subscription_id = coalesce(excluded.razorpay_subscription_id, current_payment.razorpay_subscription_id),
    amount = coalesce(excluded.amount, current_payment.amount),
    currency = coalesce(excluded.currency, current_payment.currency),
    status = case when current_payment.status in ('captured','paid') and excluded.status not in ('captured','paid')
      then current_payment.status else excluded.status end,
    payment_method = coalesce(excluded.payment_method, current_payment.payment_method),
    event_type = coalesce(excluded.event_type, current_payment.event_type),
    raw_payload = coalesce(excluded.raw_payload, current_payment.raw_payload)
  where current_payment.subscriber_id is null or excluded.subscriber_id is null
    or current_payment.subscriber_id = excluded.subscriber_id
  returning id into v_id;
  return v_id is not null;
end $$;

create or replace function public.reconcile_pending_razorpay_subscription(
  p_subscriber_id uuid, p_expected_claim text, p_subscription_id text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare v_linked uuid; v_requeued integer := 0;
begin
  if p_expected_claim not like 'pending:%' or p_subscription_id is null then
    raise exception 'invalid reconciliation request';
  end if;
  if exists (select 1 from public.subscribers where razorpay_subscription_id = p_subscription_id and id <> p_subscriber_id) then
    return jsonb_build_object('linked', false, 'requeued', 0, 'reason', 'subscription_already_owned');
  end if;
  update public.subscribers set razorpay_subscription_id = p_subscription_id, razorpay_claimed_at = null,
    razorpay_previous_subscription_id = null, razorpay_previous_plan_type = null, razorpay_claim_snapshot_captured = false
  where id = p_subscriber_id and razorpay_subscription_id = p_expected_claim
  returning id into v_linked;
  if v_linked is null then return jsonb_build_object('linked', false, 'requeued', 0, 'reason', 'claim_changed'); end if;
  update public.webhook_events set processing_status = 'pending', processed = false,
    next_attempt_at = null, lease_until = null, claim_token = null, last_error = null, attempt_count = 0
  where provider_event_id is not null and processing_status = 'failed'
    and payload->'payload'->'subscription'->'entity'->>'id' = p_subscription_id;
  get diagnostics v_requeued = row_count;
  return jsonb_build_object('linked', true, 'requeued', v_requeued);
end $$;

-- Manual-only escape hatch. Invoke only after an operator has checked the
-- Razorpay Dashboard and established that the reserved provider subscription
-- does not exist. Snapshot check prevents losing a previous terminal binding.
create or replace function public.release_pending_razorpay_claim_after_absence_check(
  p_subscriber_id uuid, p_expected_claim text, p_confirmed_absent boolean
) returns boolean language plpgsql security definer set search_path = public as $$
begin
  if p_confirmed_absent is not true then raise exception 'provider absence must be confirmed'; end if;
  update public.subscribers set
    razorpay_subscription_id = razorpay_previous_subscription_id,
    plan_type = razorpay_previous_plan_type,
    razorpay_claimed_at = null,
    razorpay_previous_subscription_id = null,
    razorpay_previous_plan_type = null,
    razorpay_claim_snapshot_captured = false
  where id = p_subscriber_id and razorpay_subscription_id = p_expected_claim
    and p_expected_claim like 'pending:%'
    and razorpay_claimed_at < now() - interval '15 minutes'
    and razorpay_claim_snapshot_captured = true;
  return found;
end $$;

revoke all on function public.enqueue_razorpay_webhook_event(text,text,jsonb) from public, anon, authenticated;
revoke all on function public.claim_razorpay_webhook_events(integer) from public, anon, authenticated;
revoke all on function public.finish_razorpay_webhook_event(uuid,text,text,uuid) from public, anon, authenticated;
revoke all on function public.renew_razorpay_webhook_event(uuid,uuid) from public, anon, authenticated;
revoke all on function public.get_razorpay_webhook_metrics() from public, anon, authenticated;
revoke all on function public.apply_razorpay_subscription_state(uuid,text,text,timestamptz,timestamptz,text,timestamptz) from public, anon, authenticated;
revoke all on function public.record_razorpay_payment(jsonb) from public, anon, authenticated;
revoke all on function public.reconcile_pending_razorpay_subscription(uuid,text,text) from public, anon, authenticated;
revoke all on function public.release_pending_razorpay_claim_after_absence_check(uuid,text,boolean) from public, anon, authenticated;
grant execute on function public.enqueue_razorpay_webhook_event(text,text,jsonb) to service_role;
grant execute on function public.claim_razorpay_webhook_events(integer) to service_role;
grant execute on function public.finish_razorpay_webhook_event(uuid,text,text,uuid) to service_role;
grant execute on function public.renew_razorpay_webhook_event(uuid,uuid) to service_role;
grant execute on function public.get_razorpay_webhook_metrics() to service_role;
grant execute on function public.apply_razorpay_subscription_state(uuid,text,text,timestamptz,timestamptz,text,timestamptz) to service_role;
grant execute on function public.record_razorpay_payment(jsonb) to service_role;
grant execute on function public.reconcile_pending_razorpay_subscription(uuid,text,text) to service_role;
grant execute on function public.release_pending_razorpay_claim_after_absence_check(uuid,text,boolean) to service_role;

commit;
