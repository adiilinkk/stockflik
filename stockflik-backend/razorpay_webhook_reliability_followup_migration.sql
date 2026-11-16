-- Apply after razorpay_webhook_durable_migration.sql.
-- Additive follow-up for lease terminalization, explicit state outcomes, and
-- event-level payment ledger idempotency. Existing payment rows are untouched.
begin;

alter table public.payments
  add column if not exists razorpay_webhook_event_id text;

create unique index if not exists payments_razorpay_webhook_event_id_key
  on public.payments(razorpay_webhook_event_id)
  where razorpay_webhook_event_id is not null;

-- A crashed tenth attempt becomes terminal and visible on the next queue poll.
-- Lower attempts may be reclaimed after lease expiry; a final attempt is never
-- started more than once and cannot remain stuck in processing forever.
update public.webhook_events
set processing_status = 'failed', processed = false, processed_at = null,
    lease_until = null, claim_token = null, next_attempt_at = null,
    last_error = coalesce(last_error, 'Final-attempt lease expired; retry limit reached.')
where provider_event_id is not null and processing_status = 'processing'
  and attempt_count >= 10 and (lease_until is null or lease_until <= now());

create or replace function public.claim_razorpay_webhook_events(p_limit integer default 1)
returns setof public.webhook_events language plpgsql security definer set search_path = public as $$
begin
  update public.webhook_events set
    processing_status = 'failed', processed = false, processed_at = null,
    lease_until = null, claim_token = null, next_attempt_at = null,
    last_error = coalesce(last_error, 'Final-attempt lease expired; retry limit reached.')
  where provider_event_id is not null and processing_status = 'processing'
    and attempt_count >= 10 and (lease_until is null or lease_until <= now());

  return query
  with candidates as (
    select id from public.webhook_events
    where provider_event_id is not null and attempt_count < 10
      and ((processing_status in ('pending', 'failed') and coalesce(next_attempt_at, now()) <= now())
        or (processing_status = 'processing' and lease_until <= now()))
    order by created_at
    for update skip locked
    limit greatest(1, least(coalesce(p_limit, 1), 1))
  )
  update public.webhook_events e
    set processing_status = 'processing', attempt_count = e.attempt_count + 1,
        claim_token = gen_random_uuid(), lease_until = now() + interval '2 minutes',
        next_attempt_at = null, last_error = null
  from candidates c where e.id = c.id
  returning e.*;
end $$;

create or replace function public.apply_razorpay_subscription_state_v2(
  p_subscriber_id uuid, p_subscription_id text, p_state text, p_event_at timestamptz,
  p_trial_ends_at timestamptz default null, p_payment_id text default null, p_expires_at timestamptz default null
) returns text language plpgsql security definer set search_path = public as $$
declare v_sub public.subscribers%rowtype;
begin
  if p_state is null or p_state not in ('trial', 'paid', 'paused') or p_event_at is null then
    raise exception 'invalid subscription transition';
  end if;
  select * into v_sub from public.subscribers where id = p_subscriber_id for update;
  if not found then return 'missing_subscriber'; end if;
  if v_sub.razorpay_subscription_id is distinct from p_subscription_id then return 'ownership_conflict'; end if;
  if v_sub.status = 'deleted' then return 'deleted'; end if;
  if v_sub.razorpay_state_event_at is not null then
    if p_event_at < v_sub.razorpay_state_event_at then return 'stale'; end if;
    if p_event_at = v_sub.razorpay_state_event_at then
      if v_sub.status = p_state then return 'already_applied'; end if;
      return 'stale';
    end if;
  end if;
  if p_state = 'trial' and v_sub.status in ('paid', 'paused') then return 'blocked'; end if;

  update public.subscribers set
    status = p_state,
    trial_ends_at = case when p_state = 'trial' then coalesce(v_sub.trial_ends_at, p_trial_ends_at) else v_sub.trial_ends_at end,
    paid_at = case when p_state = 'paid' then coalesce(v_sub.paid_at, now()) else v_sub.paid_at end,
    razorpay_payment_id = case when p_state = 'paid' then coalesce(p_payment_id, v_sub.razorpay_payment_id) else v_sub.razorpay_payment_id end,
    subscription_expires_at = case when p_state = 'paid' then coalesce(p_expires_at, v_sub.subscription_expires_at) else v_sub.subscription_expires_at end,
    paused_at = case when p_state = 'paused' then coalesce(v_sub.paused_at, now()) else v_sub.paused_at end,
    razorpay_state_event_at = p_event_at
  where id = p_subscriber_id;
  return 'applied';
end $$;

create or replace function public.record_razorpay_payment_v2(p_payment jsonb)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
  v_payment_id text := nullif(p_payment->>'razorpay_payment_id', '');
  v_event_id text := nullif(p_payment->>'webhook_event_id', '');
begin
  -- Serialize retries of the same provider event before checking/inserting.
  -- The unique index remains the final integrity guard.
  if v_event_id is not null then
    perform pg_advisory_xact_lock(hashtextextended(v_event_id, 0));
  end if;

  if v_event_id is not null and exists (
    select 1 from public.payments where razorpay_webhook_event_id = v_event_id
  ) then return true; end if;

  if v_payment_id is not null then
    insert into public.payments as current_payment (
      subscriber_id, phone, razorpay_order_id, razorpay_payment_id, razorpay_subscription_id,
      amount, currency, status, payment_method, event_type, raw_payload, razorpay_webhook_event_id
    ) values (
      nullif(p_payment->>'subscriber_id','')::uuid, p_payment->>'phone', p_payment->>'razorpay_order_id',
      v_payment_id, p_payment->>'razorpay_subscription_id', nullif(p_payment->>'amount','')::integer,
      coalesce(p_payment->>'currency','INR'), p_payment->>'status', p_payment->>'payment_method',
      p_payment->>'event_type', p_payment->'raw_payload', v_event_id
    )
    on conflict (razorpay_payment_id) where razorpay_payment_id is not null do update set
      subscriber_id = coalesce(current_payment.subscriber_id, excluded.subscriber_id),
      phone = coalesce(excluded.phone, current_payment.phone),
      razorpay_order_id = coalesce(excluded.razorpay_order_id, current_payment.razorpay_order_id),
      razorpay_subscription_id = coalesce(excluded.razorpay_subscription_id, current_payment.razorpay_subscription_id),
      amount = coalesce(excluded.amount, current_payment.amount),
      currency = coalesce(excluded.currency, current_payment.currency),
      status = case when current_payment.status in ('captured','paid')
          and excluded.status is distinct from 'captured' and excluded.status is distinct from 'paid'
        then current_payment.status else excluded.status end,
      payment_method = coalesce(excluded.payment_method, current_payment.payment_method),
      event_type = coalesce(excluded.event_type, current_payment.event_type),
      raw_payload = coalesce(excluded.raw_payload, current_payment.raw_payload),
      razorpay_webhook_event_id = coalesce(excluded.razorpay_webhook_event_id, current_payment.razorpay_webhook_event_id)
    where current_payment.subscriber_id is null or excluded.subscriber_id is null
      or current_payment.subscriber_id = excluded.subscriber_id
    returning id into v_id;
    return v_id is not null;
  end if;

  if v_event_id is not null then
    insert into public.payments as current_payment (
      subscriber_id, phone, razorpay_order_id, razorpay_subscription_id, amount,
      currency, status, payment_method, event_type, raw_payload, razorpay_webhook_event_id
    ) values (
      nullif(p_payment->>'subscriber_id','')::uuid, p_payment->>'phone', p_payment->>'razorpay_order_id',
      p_payment->>'razorpay_subscription_id', nullif(p_payment->>'amount','')::integer,
      coalesce(p_payment->>'currency','INR'), p_payment->>'status', p_payment->>'payment_method',
      p_payment->>'event_type', p_payment->'raw_payload', v_event_id
    ) on conflict (razorpay_webhook_event_id) where razorpay_webhook_event_id is not null do nothing
    returning id into v_id;
    if v_id is not null then return true; end if;
    return exists (select 1 from public.payments where razorpay_webhook_event_id = v_event_id);
  end if;

  insert into public.payments (
    subscriber_id, phone, razorpay_order_id, razorpay_subscription_id, amount,
    currency, status, payment_method, event_type, raw_payload
  ) values (
    nullif(p_payment->>'subscriber_id','')::uuid, p_payment->>'phone', p_payment->>'razorpay_order_id',
    p_payment->>'razorpay_subscription_id', nullif(p_payment->>'amount','')::integer,
    coalesce(p_payment->>'currency','INR'), p_payment->>'status', p_payment->>'payment_method',
    p_payment->>'event_type', p_payment->'raw_payload'
  );
  return true;
end $$;

revoke all on function public.claim_razorpay_webhook_events(integer) from public, anon, authenticated;
revoke all on function public.apply_razorpay_subscription_state_v2(uuid,text,text,timestamptz,timestamptz,text,timestamptz) from public, anon, authenticated;
revoke all on function public.record_razorpay_payment_v2(jsonb) from public, anon, authenticated;
grant execute on function public.claim_razorpay_webhook_events(integer) to service_role;
grant execute on function public.apply_razorpay_subscription_state_v2(uuid,text,text,timestamptz,timestamptz,text,timestamptz) to service_role;
grant execute on function public.record_razorpay_payment_v2(jsonb) to service_role;

commit;
