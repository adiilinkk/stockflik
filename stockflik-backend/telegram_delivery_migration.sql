-- Telegram private delivery foundation. Manual review/application only.
-- Keep this staging database limited to synthetic/test accounts before applying.

create table if not exists public.telegram_connections (
  subscriber_id uuid primary key references public.subscribers(id) on delete cascade,
  telegram_user_id bigint not null check (telegram_user_id > 0),
  chat_id bigint not null check (chat_id > 0),
  connected_at timestamptz not null default now(),
  disconnected_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists telegram_connections_active_user_uidx
  on public.telegram_connections(telegram_user_id) where disconnected_at is null;
create unique index if not exists telegram_connections_active_chat_uidx
  on public.telegram_connections(chat_id) where disconnected_at is null;

create table if not exists public.telegram_link_tokens (
  token_hash text primary key check (token_hash ~ '^[a-f0-9]{64}$'),
  subscriber_id uuid not null references public.subscribers(id) on delete cascade,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists telegram_link_tokens_subscriber_idx
  on public.telegram_link_tokens(subscriber_id, created_at desc);

create table if not exists public.telegram_preferences (
  subscriber_id uuid primary key references public.subscribers(id) on delete cascade,
  briefing_enabled boolean not null default false,
  paused_at timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists public.telegram_delivery_logs (
  id bigint generated always as identity primary key,
  subscriber_id uuid references public.subscribers(id) on delete set null,
  message_type text not null,
  idempotency_key text,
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
create unique index if not exists telegram_delivery_dedupe_uidx
  on public.telegram_delivery_logs(subscriber_id, idempotency_key)
  where idempotency_key is not null;
create index if not exists telegram_delivery_history_idx
  on public.telegram_delivery_logs(created_at desc);

-- Safe if the earlier version of this unexecuted manual migration was applied.
alter table public.telegram_delivery_logs
  add column if not exists attempt_count integer not null default 0,
  add column if not exists lease_token uuid,
  add column if not exists lease_expires_at timestamptz,
  add column if not exists next_attempt_at timestamptz;

-- Rows from the pre-lease implementation cannot be proven safe to retry.
update public.telegram_delivery_logs set status = 'unknown',
  error_message = coalesce(error_message, 'outcome_uncertain_before_retry_policy')
  where attempt_count = 0 and status in ('pending', 'failed');

create table if not exists public.telegram_webhook_updates (
  update_id bigint primary key,
  processed_at timestamptz not null default now()
);

alter table public.telegram_connections enable row level security;
alter table public.telegram_link_tokens enable row level security;
alter table public.telegram_preferences enable row level security;
alter table public.telegram_delivery_logs enable row level security;
alter table public.telegram_webhook_updates enable row level security;
revoke all on public.telegram_connections, public.telegram_link_tokens,
  public.telegram_preferences, public.telegram_delivery_logs,
  public.telegram_webhook_updates from public, anon, authenticated;
grant all on public.telegram_connections, public.telegram_link_tokens,
  public.telegram_preferences, public.telegram_delivery_logs,
  public.telegram_webhook_updates to service_role;
grant usage, select on sequence public.telegram_delivery_logs_id_seq to service_role;

create or replace function public.create_telegram_link_token(p_token_hash text, p_subscriber_id uuid, p_expires_at timestamptz)
returns boolean language plpgsql security invoker set search_path = pg_catalog, public
as $$
begin
  delete from public.telegram_link_tokens where subscriber_id = p_subscriber_id and consumed_at is null;
  insert into public.telegram_link_tokens(token_hash, subscriber_id, expires_at)
  values (p_token_hash, p_subscriber_id, p_expires_at);
  return true;
end;
$$;

create or replace function public.consume_telegram_link_token(
  p_update_id bigint, p_token_hash text, p_telegram_user_id bigint, p_chat_id bigint
) returns text language plpgsql security invoker set search_path = pg_catalog, public
as $$
declare
  v_token public.telegram_link_tokens%rowtype;
  v_subscriber_status text;
begin
  insert into public.telegram_webhook_updates(update_id) values (p_update_id) on conflict do nothing;
  if not found then return 'duplicate'; end if;
  select * into v_token from public.telegram_link_tokens
    where token_hash = p_token_hash and consumed_at is null and expires_at > now()
    for update;
  if not found then return 'invalid'; end if;
  select status into v_subscriber_status from public.subscribers where id = v_token.subscriber_id for update;
  if not found or v_subscriber_status = 'deleted' then return 'invalid'; end if;
  update public.telegram_link_tokens set consumed_at = now() where token_hash = p_token_hash;
  if exists (select 1 from public.telegram_connections c
      where c.subscriber_id = v_token.subscriber_id and c.disconnected_at is null) then
    return 'already_connected';
  end if;
  if exists (select 1 from public.telegram_connections c
      where c.disconnected_at is null and c.subscriber_id <> v_token.subscriber_id
      and (c.telegram_user_id = p_telegram_user_id or c.chat_id = p_chat_id)) then
    return 'already_linked';
  end if;
  insert into public.telegram_connections(subscriber_id, telegram_user_id, chat_id, disconnected_at, connected_at, updated_at)
  values (v_token.subscriber_id, p_telegram_user_id, p_chat_id, null, now(), now())
  on conflict (subscriber_id) do update set telegram_user_id = excluded.telegram_user_id,
    chat_id = excluded.chat_id, disconnected_at = null, connected_at = now(), updated_at = now();
  insert into public.telegram_preferences(subscriber_id, briefing_enabled, paused_at, updated_at)
    values (v_token.subscriber_id, false, null, now()) on conflict (subscriber_id) do update
      set briefing_enabled = false, paused_at = null, updated_at = now();
  return 'linked';
end;
$$;

create or replace function public.process_telegram_command(
  p_update_id bigint, p_telegram_user_id bigint, p_chat_id bigint, p_action text
) returns text language plpgsql security invoker set search_path = pg_catalog, public
as $$
declare v_subscriber_id uuid;
begin
  insert into public.telegram_webhook_updates(update_id) values (p_update_id) on conflict do nothing;
  if not found then return 'duplicate'; end if;
  select subscriber_id into v_subscriber_id from public.telegram_connections
    where telegram_user_id = p_telegram_user_id and chat_id = p_chat_id and disconnected_at is null for update;
  if not found then return 'unlinked'; end if;
  if p_action in ('activate', 'resume') then
    insert into public.telegram_preferences(subscriber_id, briefing_enabled, paused_at, updated_at)
    values (v_subscriber_id, true, null, now()) on conflict (subscriber_id) do update
      set briefing_enabled = true, paused_at = null, updated_at = now();
  elsif p_action = 'stop' then
    insert into public.telegram_preferences(subscriber_id, briefing_enabled, paused_at, updated_at)
    values (v_subscriber_id, false, now(), now()) on conflict (subscriber_id) do update
      set briefing_enabled = false, paused_at = now(), updated_at = now();
  elsif p_action = 'disconnect' then
    update public.telegram_connections set disconnected_at = now(), updated_at = now()
      where subscriber_id = v_subscriber_id;
    update public.telegram_preferences set briefing_enabled = false, paused_at = now(), updated_at = now()
      where subscriber_id = v_subscriber_id;
  elsif p_action <> 'help' then
    return 'invalid';
  end if;
  return 'processed';
end;
$$;

create or replace function public.set_telegram_preference(p_subscriber_id uuid, p_action text)
returns text language plpgsql security invoker set search_path = pg_catalog, public
as $$
begin
  if not exists (select 1 from public.telegram_connections
      where subscriber_id = p_subscriber_id and disconnected_at is null) then
    return 'unlinked';
  end if;
  if p_action in ('activate', 'resume') then
    insert into public.telegram_preferences(subscriber_id, briefing_enabled, paused_at, updated_at)
    values (p_subscriber_id, true, null, now()) on conflict (subscriber_id) do update
      set briefing_enabled = true, paused_at = null, updated_at = now();
  elsif p_action = 'pause' then
    insert into public.telegram_preferences(subscriber_id, briefing_enabled, paused_at, updated_at)
    values (p_subscriber_id, false, now(), now()) on conflict (subscriber_id) do update
      set briefing_enabled = false, paused_at = now(), updated_at = now();
  elsif p_action = 'disconnect' then
    update public.telegram_connections set disconnected_at = now(), updated_at = now()
      where subscriber_id = p_subscriber_id;
    update public.telegram_preferences set briefing_enabled = false, paused_at = now(), updated_at = now()
      where subscriber_id = p_subscriber_id;
  else return 'invalid'; end if;
  return 'updated';
end;
$$;

drop function if exists public.reserve_telegram_delivery(uuid, text, text);
drop function if exists public.finish_telegram_delivery(bigint, text, bigint[], text);
drop function if exists public.finish_telegram_delivery(bigint, uuid, text, bigint[], text);

create function public.reserve_telegram_delivery(p_subscriber_id uuid, p_message_type text, p_idempotency_key text)
returns table(delivery_id bigint, lease_token uuid, attempt_number integer)
language plpgsql security invoker set search_path = pg_catalog, public
as $$
declare v_row public.telegram_delivery_logs%rowtype;
begin
  insert into public.telegram_delivery_logs(
    subscriber_id, message_type, idempotency_key, status, attempt_count,
    lease_token, lease_expires_at
  ) values (
    p_subscriber_id, p_message_type, p_idempotency_key, 'pending', 1,
    gen_random_uuid(), now() + interval '3 minutes'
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

  -- An expired in-flight claim may have reached Telegram; never resend it.
  if v_row.status = 'pending' then
    if v_row.lease_expires_at is not null and v_row.lease_expires_at <= now() then
      update public.telegram_delivery_logs set status = 'unknown',
        error_message = 'outcome_uncertain_after_interruption',
        lease_token = null, lease_expires_at = null
        where id = v_row.id and status = 'pending';
    end if;
    return;
  end if;

  -- Only definite failures retry, at most three total attempts, with bounded backoff.
  if v_row.status <> 'failed' or v_row.attempt_count >= 3 or
      v_row.next_attempt_at is null or v_row.next_attempt_at > now() then
    return;
  end if;

  update public.telegram_delivery_logs set status = 'pending',
    attempt_count = attempt_count + 1, lease_token = gen_random_uuid(),
    lease_expires_at = now() + interval '3 minutes', next_attempt_at = null,
    error_message = null
    where id = v_row.id
    returning * into v_row;
  return query select v_row.id, v_row.lease_token, v_row.attempt_count;
end;
$$;

create function public.finish_telegram_delivery(
  p_log_id bigint, p_lease_token uuid, p_status text,
  p_message_ids bigint[], p_error_message text
) returns boolean language plpgsql security invoker set search_path = pg_catalog, public
as $$
begin
  if p_status not in ('sent', 'failed', 'unknown', 'skipped') then return false; end if;
  update public.telegram_delivery_logs set status = p_status,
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

create or replace function public.renew_telegram_delivery_lease(p_log_id bigint, p_lease_token uuid)
returns boolean language plpgsql security invoker set search_path = pg_catalog, public
as $$
begin
  update public.telegram_delivery_logs set lease_expires_at = now() + interval '3 minutes'
    where id = p_log_id and status = 'pending' and lease_token = p_lease_token
      and lease_expires_at > now();
  return found;
end;
$$;

create or replace function public.complete_telegram_summary_delivery(
  p_log_id bigint, p_lease_token uuid, p_message_ids bigint[]
) returns boolean language plpgsql security invoker set search_path = pg_catalog, public
as $$
declare v_subscriber_id uuid;
begin
  if coalesce(cardinality(p_message_ids), 0) = 0 then return false; end if;
  select subscriber_id into v_subscriber_id from public.telegram_delivery_logs
    where id = p_log_id and message_type = 'daily_briefing'
      and idempotency_key is not null and status = 'pending'
      and lease_token = p_lease_token and lease_expires_at > now()
    for update;
  if not found then return false; end if;

  if v_subscriber_id is null then
    update public.telegram_delivery_logs set status = 'unknown',
      error_message = 'subscriber_missing_after_telegram_acceptance',
      lease_token = null, lease_expires_at = null
      where id = p_log_id and status = 'pending' and lease_token = p_lease_token;
    return false;
  end if;

  update public.subscribers set summary_count = coalesce(summary_count, 0) + 1,
    last_sent = now() where id = v_subscriber_id;
  if not found then
    update public.telegram_delivery_logs set status = 'unknown',
      error_message = 'subscriber_missing_after_telegram_acceptance',
      lease_token = null, lease_expires_at = null
      where id = p_log_id and status = 'pending' and lease_token = p_lease_token;
    return false;
  end if;

  update public.telegram_delivery_logs set status = 'sent',
    telegram_message_ids = coalesce(p_message_ids, '{}'), error_message = null,
    sent_at = now(), next_attempt_at = null, lease_token = null, lease_expires_at = null
    where id = p_log_id and status = 'pending' and lease_token = p_lease_token;
  if not found then raise exception 'Telegram delivery claim changed during finalization'; end if;
  return true;
end;
$$;

create or replace function public.log_telegram_delivery(
  p_subscriber_id uuid, p_message_type text, p_status text,
  p_error_message text, p_message_ids bigint[]
) returns bigint language plpgsql security invoker set search_path = pg_catalog, public
as $$
declare v_id bigint;
begin
  insert into public.telegram_delivery_logs(subscriber_id, message_type, status, error_message, telegram_message_ids, sent_at)
  values (p_subscriber_id, p_message_type, p_status, p_error_message, coalesce(p_message_ids, '{}'),
    case when p_status = 'sent' then now() else null end) returning id into v_id;
  return v_id;
end;
$$;

revoke all on function public.create_telegram_link_token(text, uuid, timestamptz),
  public.consume_telegram_link_token(bigint, text, bigint, bigint),
  public.process_telegram_command(bigint, bigint, bigint, text),
  public.set_telegram_preference(uuid, text),
  public.reserve_telegram_delivery(uuid, text, text),
  public.finish_telegram_delivery(bigint, uuid, text, bigint[], text),
  public.renew_telegram_delivery_lease(bigint, uuid),
  public.complete_telegram_summary_delivery(bigint, uuid, bigint[]),
  public.log_telegram_delivery(uuid, text, text, text, bigint[]) from public, anon, authenticated;
grant execute on function public.create_telegram_link_token(text, uuid, timestamptz),
  public.consume_telegram_link_token(bigint, text, bigint, bigint),
  public.process_telegram_command(bigint, bigint, bigint, text),
  public.set_telegram_preference(uuid, text),
  public.reserve_telegram_delivery(uuid, text, text),
  public.finish_telegram_delivery(bigint, uuid, text, bigint[], text),
  public.renew_telegram_delivery_lease(bigint, uuid),
  public.complete_telegram_summary_delivery(bigint, uuid, bigint[]),
  public.log_telegram_delivery(uuid, text, text, text, bigint[]) to service_role;
