-- Separate WhatsApp consent state. Existing subscribers are deliberately not
-- backfilled: absence of a row means consent is unknown and outbound is denied.
create table if not exists public.whatsapp_consents (
  subscriber_id uuid primary key references public.subscribers(id) on delete cascade,
  consent_status text not null default 'unknown'
    check (consent_status in ('unknown', 'opted_in', 'opted_out')),
  consent_source text,
  consent_at timestamptz,
  opt_out_at timestamptz,
  opt_out_source text,
  updated_at timestamptz not null default now(),
  check (consent_status <> 'opted_in' or (consent_source is not null and consent_at is not null)),
  check (consent_status <> 'opted_out' or (opt_out_source is not null and opt_out_at is not null))
);

create table if not exists public.whatsapp_consent_events (
  message_id text primary key,
  phone text not null,
  consent_status text not null check (consent_status in ('opted_in', 'opted_out')),
  source text not null,
  occurred_at timestamptz not null
);
create index if not exists whatsapp_consent_events_phone_idx
  on public.whatsapp_consent_events(phone, occurred_at desc);

alter table public.whatsapp_consents enable row level security;
revoke all on public.whatsapp_consents from public, anon, authenticated;
grant all on public.whatsapp_consents to service_role;

alter table public.whatsapp_consent_events enable row level security;
revoke all on public.whatsapp_consent_events from public, anon, authenticated;
grant all on public.whatsapp_consent_events to service_role;

-- Applies a single explicit consent event and deduplicates webhook retries by
-- the provider's inbound message ID. Repeating STOP does not refresh opt-out
-- timestamps; a later explicit opt-in preserves the prior opt-out audit data.
-- Opt-outs win timestamp ties because provider timestamps have second precision.
create or replace function public.set_whatsapp_consent(
  p_phone text,
  p_consent_status text,
  p_source text,
  p_message_id text,
  p_occurred_at timestamptz
)
returns boolean
language plpgsql
security invoker
set search_path = pg_catalog
as $$
declare
  v_subscriber_id uuid;
begin
  if p_consent_status not in ('opted_in', 'opted_out')
     or p_source is null or length(trim(p_source)) = 0
     or p_message_id is null or length(trim(p_message_id)) = 0
     or p_occurred_at is null then
    raise exception 'invalid WhatsApp consent event';
  end if;

  insert into public.whatsapp_consent_events(message_id, phone, consent_status, source, occurred_at)
  values (p_message_id, p_phone, p_consent_status, p_source, p_occurred_at)
  on conflict (message_id) do nothing;
  if not found then
    return true;
  end if;

  select s.id into v_subscriber_id
  from public.subscribers s
  where s.phone = p_phone;
  if not found then
    return false;
  end if;

  if p_consent_status = 'opted_in' then
    insert into public.whatsapp_consents(
      subscriber_id, consent_status, consent_source, consent_at, updated_at
    ) values (
      v_subscriber_id, 'opted_in', p_source, p_occurred_at, p_occurred_at
    )
    on conflict (subscriber_id) do update
      set consent_status = 'opted_in',
          consent_source = excluded.consent_source,
          consent_at = excluded.consent_at,
          updated_at = excluded.updated_at
      where excluded.consent_at > greatest(
           coalesce(public.whatsapp_consents.consent_at, '-infinity'::timestamptz),
           coalesce(public.whatsapp_consents.opt_out_at, '-infinity'::timestamptz)
         );
  else
    insert into public.whatsapp_consents(
      subscriber_id, consent_status, opt_out_at, opt_out_source, updated_at
    ) values (
      v_subscriber_id, 'opted_out', p_occurred_at, p_source, p_occurred_at
    )
    on conflict (subscriber_id) do update
      set consent_status = 'opted_out',
          opt_out_at = excluded.opt_out_at,
          opt_out_source = excluded.opt_out_source,
          updated_at = excluded.updated_at
      where excluded.opt_out_at >= greatest(
           coalesce(public.whatsapp_consents.consent_at, '-infinity'::timestamptz),
           coalesce(public.whatsapp_consents.opt_out_at, '-infinity'::timestamptz)
         );
  end if;

  return true;
end;
$$;

revoke all on function public.set_whatsapp_consent(text, text, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.set_whatsapp_consent(text, text, text, text, timestamptz)
  to service_role;
