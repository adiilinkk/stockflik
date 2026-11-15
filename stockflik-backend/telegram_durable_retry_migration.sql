-- Durable Telegram retry payloads and restart recovery.
-- Apply manually to staging first. This migration is additive and does not
-- modify WhatsApp, payment, signup, or existing delivery history.

alter table public.telegram_delivery_logs
  add column if not exists message_text text,
  add column if not exists post_send_status text;

alter table public.telegram_delivery_logs
  drop constraint if exists telegram_delivery_logs_post_send_status_check;
alter table public.telegram_delivery_logs
  add constraint telegram_delivery_logs_post_send_status_check
  check (post_send_status is null or post_send_status in ('paused'));

create index if not exists telegram_delivery_due_idx
  on public.telegram_delivery_logs(next_attempt_at, created_at)
  where status = 'failed' and message_text is not null;

create or replace function public.reserve_telegram_delivery_v2(
  p_subscriber_id uuid,
  p_message_type text,
  p_idempotency_key text,
  p_message_text text,
  p_post_send_status text default null
) returns table(delivery_id bigint, lease_token uuid, attempt_number integer)
language plpgsql security invoker set search_path = pg_catalog, public
as $$
declare v_row public.telegram_delivery_logs%rowtype;
begin
  if p_message_text is null or length(p_message_text) = 0 then
    raise exception 'Telegram retry payload is required';
  end if;
  if p_post_send_status is not null and p_post_send_status <> 'paused' then
    raise exception 'Unsupported Telegram post-send status';
  end if;

  insert into public.telegram_delivery_logs(
    subscriber_id, message_type, idempotency_key, status, attempt_count,
    lease_token, lease_expires_at, message_text, post_send_status
  ) values (
    p_subscriber_id, p_message_type, p_idempotency_key, 'pending', 1,
    gen_random_uuid(), now() + interval '3 minutes', p_message_text, p_post_send_status
  ) on conflict (subscriber_id, idempotency_key) where idempotency_key is not null
    do nothing returning * into v_row;

  if found then
    return query select v_row.id, v_row.lease_token, v_row.attempt_count;
    return;
  end if;

  select * into v_row from public.telegram_delivery_logs
    where subscriber_id = p_subscriber_id and idempotency_key = p_idempotency_key
    for update;
  if not found then return; end if;

  -- Expired in-flight sends are uncertain and must never be resent.
  if v_row.status = 'pending' then
    if v_row.lease_expires_at is not null and v_row.lease_expires_at <= now() then
      update public.telegram_delivery_logs set status = 'unknown',
        error_message = 'outcome_uncertain_after_interruption',
        lease_token = null, lease_expires_at = null
        where id = v_row.id and status = 'pending';
    end if;
    return;
  end if;

  if v_row.status <> 'failed' or v_row.attempt_count >= 3 or
      v_row.next_attempt_at is null or v_row.next_attempt_at > now() then
    return;
  end if;

  update public.telegram_delivery_logs set status = 'pending',
    attempt_count = attempt_count + 1, lease_token = gen_random_uuid(),
    lease_expires_at = now() + interval '3 minutes', next_attempt_at = null,
    message_text = coalesce(v_row.message_text, p_message_text),
    post_send_status = coalesce(v_row.post_send_status, p_post_send_status),
    error_message = null
    where id = v_row.id
    returning * into v_row;
  return query select v_row.id, v_row.lease_token, v_row.attempt_count;
end;
$$;

create or replace function public.claim_due_telegram_retries(p_limit integer default 25)
returns table(
  delivery_id bigint,
  subscriber_id uuid,
  idempotency_key text,
  message_text text,
  post_send_status text,
  lease_token uuid,
  attempt_number integer
)
language plpgsql security invoker set search_path = pg_catalog, public
as $$
begin
  return query
  with due as (
    select d.id
    from public.telegram_delivery_logs d
    where d.status = 'failed'
      and d.message_type = 'daily_briefing'
      and d.message_text is not null
      and d.next_attempt_at is not null
      and d.next_attempt_at <= now()
      and d.attempt_count < 3
    order by d.next_attempt_at, d.id
    limit least(greatest(coalesce(p_limit, 25), 1), 100)
    for update skip locked
  )
  update public.telegram_delivery_logs d
    set status = 'pending',
        attempt_count = d.attempt_count + 1,
        lease_token = gen_random_uuid(),
        lease_expires_at = now() + interval '3 minutes',
        next_attempt_at = null,
        error_message = null
  from due
  where d.id = due.id
  returning d.id, d.subscriber_id, d.idempotency_key, d.message_text,
            d.post_send_status, d.lease_token, d.attempt_count;
end;
$$;

create or replace function public.complete_telegram_summary_delivery_v2(
  p_log_id bigint,
  p_lease_token uuid,
  p_message_ids bigint[],
  p_post_send_status text default null
) returns boolean
language plpgsql security invoker set search_path = pg_catalog, public
as $$
declare v_subscriber_id uuid;
begin
  if coalesce(cardinality(p_message_ids), 0) = 0 then return false; end if;
  if p_post_send_status is not null and p_post_send_status <> 'paused' then
    return false;
  end if;

  select subscriber_id into v_subscriber_id
  from public.telegram_delivery_logs
  where id = p_log_id and message_type = 'daily_briefing'
    and idempotency_key is not null and status = 'pending'
    and lease_token = p_lease_token and lease_expires_at > now()
  for update;
  if not found or v_subscriber_id is null then return false; end if;

  update public.subscribers
  set summary_count = coalesce(summary_count, 0) + 1,
      last_sent = now(),
      status = coalesce(p_post_send_status, status)
  where id = v_subscriber_id;
  if not found then return false; end if;

  update public.telegram_delivery_logs
  set status = 'sent',
      telegram_message_ids = coalesce(p_message_ids, '{}'),
      error_message = null,
      sent_at = now(),
      next_attempt_at = null,
      lease_token = null,
      lease_expires_at = null
  where id = p_log_id and status = 'pending' and lease_token = p_lease_token;
  if not found then raise exception 'Telegram delivery claim changed during finalization'; end if;
  return true;
end;
$$;

revoke all on function public.reserve_telegram_delivery_v2(uuid, text, text, text, text),
  public.claim_due_telegram_retries(integer),
  public.complete_telegram_summary_delivery_v2(bigint, uuid, bigint[], text)
  from public, anon, authenticated;
grant execute on function public.reserve_telegram_delivery_v2(uuid, text, text, text, text),
  public.claim_due_telegram_retries(integer),
  public.complete_telegram_summary_delivery_v2(bigint, uuid, bigint[], text)
  to service_role;
