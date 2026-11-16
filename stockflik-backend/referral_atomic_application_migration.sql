-- Required by routes/auth.js referral application RPC.
-- Review and apply manually to Supabase before deploying the application code.

create or replace function public.apply_subscriber_referral(
  p_subscriber_id uuid,
  p_referral_code text
)
returns text
language plpgsql
security invoker
set search_path = pg_catalog, public
as $$
declare
  v_code text := upper(btrim(p_referral_code));
  v_referrer_id uuid;
  v_referrer public.subscribers%rowtype;
  v_referred public.subscribers%rowtype;
  v_updated integer;
  v_now timestamptz := clock_timestamp();
begin
  if v_code is null or v_code !~ '^[A-Z0-9]{4,16}$' then
    return 'invalid_code';
  end if;

  select s.id into v_referrer_id
  from public.subscribers as s
  where s.referral_code = v_code;

  if not found then
    return 'invalid_code';
  end if;
  if v_referrer_id = p_subscriber_id then
    return 'self_referral';
  end if;

  -- Lock both rows in a stable order to serialize retries and avoid opposite
  -- referrals deadlocking while each transaction locks the other account.
  perform s.id
  from public.subscribers as s
  where s.id in (p_subscriber_id, v_referrer_id)
  order by s.id
  for update;

  select s.* into v_referred
  from public.subscribers as s
  where s.id = p_subscriber_id;
  if not found or v_referred.status = 'deleted' then
    return 'subscriber_not_found';
  end if;
  if v_referred.referred_by is not null then
    return 'already_applied';
  end if;

  select s.* into v_referrer
  from public.subscribers as s
  where s.id = v_referrer_id;
  if not found or v_referrer.referral_code is distinct from v_code or v_referrer.status = 'deleted' then
    return 'ineligible_referrer';
  end if;

  update public.subscribers
  set referred_by = v_code
  where id = p_subscriber_id and referred_by is null;
  get diagnostics v_updated = row_count;
  if v_updated <> 1 then
    return 'already_applied';
  end if;

  update public.subscribers
  set total_referred = coalesce(total_referred, 0) + 1,
      trial_ends_at = case
        when trial_ends_at is not null then greatest(trial_ends_at, v_now) + interval '30 days'
        when subscription_expires_at is null then v_now + interval '30 days'
        else null
      end,
      subscription_expires_at = case
        when subscription_expires_at is not null then greatest(subscription_expires_at, v_now) + interval '30 days'
        else null
      end,
      status = case
        when trial_ends_at is null and subscription_expires_at is null then 'trial'
        else status
      end
  where id = v_referrer_id and status <> 'deleted';
  get diagnostics v_updated = row_count;
  if v_updated <> 1 then
    raise exception 'referrer became ineligible during referral application';
  end if;

  return 'applied';
end;
$$;

revoke all on function public.apply_subscriber_referral(uuid, text) from public, anon, authenticated;
grant execute on function public.apply_subscriber_referral(uuid, text) to service_role;
