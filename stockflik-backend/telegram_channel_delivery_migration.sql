-- Independent public Telegram channel delivery records and bounded retries.
-- Apply manually to staging first. No subscriber identifiers or private message
-- payloads are stored in this table.
BEGIN;
create table if not exists public.telegram_channel_delivery_logs (
  id bigint generated always as identity primary key,
  idempotency_key text not null unique,
  message_text text not null,
  status text not null check (status in ('pending', 'sent', 'failed', 'unknown', 'skipped')),
  attempt_count integer not null default 0 check (attempt_count >= 0),
  lease_token uuid,
  lease_expires_at timestamptz,
  next_attempt_at timestamptz,
  telegram_message_ids bigint[] not null default '{}',
  error_message text,
  created_at timestamptz not null default now(),
  sent_at timestamptz
);

create index if not exists telegram_channel_delivery_due_idx
  on public.telegram_channel_delivery_logs(next_attempt_at, id)
  where status = 'failed' and next_attempt_at is not null;
create index if not exists telegram_channel_delivery_history_idx
  on public.telegram_channel_delivery_logs(created_at desc);

alter table public.telegram_channel_delivery_logs enable row level security;
revoke all on public.telegram_channel_delivery_logs from public, anon, authenticated;
grant select, insert, update, delete on public.telegram_channel_delivery_logs to service_role;
grant usage, select on sequence public.telegram_channel_delivery_logs_id_seq to service_role;

create or replace function public.reserve_telegram_channel_delivery(
  p_idempotency_key text, p_message_text text
) returns table(delivery_id bigint, lease_token uuid, attempt_number integer)
language plpgsql security invoker set search_path = pg_catalog, public
as $$
declare v_row public.telegram_channel_delivery_logs%rowtype;
begin
  if p_idempotency_key is null or length(p_idempotency_key) = 0 or
     p_message_text is null or length(p_message_text) = 0 then
    raise exception 'Channel delivery key and public message are required';
  end if;

  insert into public.telegram_channel_delivery_logs(
    idempotency_key, message_text, status, attempt_count, lease_token, lease_expires_at
  ) values (
    p_idempotency_key, p_message_text, 'pending', 1, gen_random_uuid(), now() + interval '3 minutes'
  ) on conflict (idempotency_key) do nothing returning * into v_row;
  if found then
    return query select v_row.id, v_row.lease_token, v_row.attempt_count;
    return;
  end if;

  select * into v_row from public.telegram_channel_delivery_logs
    where idempotency_key = p_idempotency_key for update;
  if not found then return; end if;
  if v_row.status = 'pending' then
    if v_row.lease_expires_at is not null and v_row.lease_expires_at <= now() then
      update public.telegram_channel_delivery_logs set status = 'unknown',
        error_message = 'outcome_uncertain_after_interruption', lease_token = null, lease_expires_at = null
        where id = v_row.id and status = 'pending';
    end if;
    return;
  end if;
  if v_row.status <> 'failed' or v_row.attempt_count >= 3 or
     v_row.next_attempt_at is null or v_row.next_attempt_at > now() then
    return;
  end if;

  update public.telegram_channel_delivery_logs set status = 'pending',
    attempt_count = attempt_count + 1, lease_token = gen_random_uuid(),
    lease_expires_at = now() + interval '3 minutes', next_attempt_at = null,
    error_message = null
    where id = v_row.id returning * into v_row;
  return query select v_row.id, v_row.lease_token, v_row.attempt_count;
end;
$$;

create or replace function public.finish_telegram_channel_delivery(
  p_log_id bigint, p_lease_token uuid, p_status text,
  p_message_ids bigint[], p_error_message text
) returns boolean language plpgsql security invoker set search_path = pg_catalog, public
as $$
begin
  if p_status not in ('sent', 'failed', 'unknown', 'skipped') then return false; end if;
  update public.telegram_channel_delivery_logs set status = p_status,
    telegram_message_ids = coalesce(p_message_ids, '{}'), error_message = p_error_message,
    sent_at = case when p_status = 'sent' then now() else null end,
    next_attempt_at = case
      when p_status = 'failed' and attempt_count = 1 then now() + interval '1 minute'
      when p_status = 'failed' and attempt_count = 2 then now() + interval '5 minutes'
      else null end,
    lease_token = null, lease_expires_at = null
    where id = p_log_id and status = 'pending' and lease_token = p_lease_token
      and lease_expires_at > now();
  return found;
end;
$$;

create or replace function public.renew_telegram_channel_delivery_lease(p_log_id bigint, p_lease_token uuid)
returns boolean language plpgsql security invoker set search_path = pg_catalog, public
as $$
begin
  update public.telegram_channel_delivery_logs set lease_expires_at = now() + interval '3 minutes'
    where id = p_log_id and status = 'pending' and lease_token = p_lease_token
      and lease_expires_at > now();
  return found;
end;
$$;

create or replace function public.claim_due_telegram_channel_retries(p_limit integer default 5)
returns table(delivery_id bigint, idempotency_key text, message_text text, lease_token uuid, attempt_number integer)
language plpgsql security invoker set search_path = pg_catalog, public
as $$
begin
  return query
  with due as (
    select d.id from public.telegram_channel_delivery_logs d
    where d.status = 'failed' and d.next_attempt_at is not null
      and d.next_attempt_at <= now() and d.attempt_count < 3
    order by d.next_attempt_at, d.id
    limit least(greatest(coalesce(p_limit, 5), 1), 25)
    for update skip locked
  )
  update public.telegram_channel_delivery_logs d set status = 'pending',
    attempt_count = d.attempt_count + 1, lease_token = gen_random_uuid(),
    lease_expires_at = now() + interval '3 minutes', next_attempt_at = null,
    error_message = null
  from due where d.id = due.id
  returning d.id, d.idempotency_key, d.message_text, d.lease_token, d.attempt_count;
end;
$$;

revoke all on function public.reserve_telegram_channel_delivery(text, text),
  public.finish_telegram_channel_delivery(bigint, uuid, text, bigint[], text),
  public.renew_telegram_channel_delivery_lease(bigint, uuid),
  public.claim_due_telegram_channel_retries(integer)
  from public, anon, authenticated;
grant execute on function public.reserve_telegram_channel_delivery(text, text),
  public.finish_telegram_channel_delivery(bigint, uuid, text, bigint[], text),
  public.renew_telegram_channel_delivery_lease(bigint, uuid),
  public.claim_due_telegram_channel_retries(integer)
  to service_role;
COMMIT;