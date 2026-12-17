alter table public.ai_wallet_auto_topup_consents
  add column verified_mandate_recovery_next_at timestamptz not null default now();

create index wallet_verified_mandate_recovery_queue
  on public.ai_wallet_auto_topup_consents (brand_id, verified_mandate_recovery_next_at, id)
  where verified_at is not null and provider_revoked_at is null;

-- The service role can read consent rows. This RPC gives it only the write
-- needed to schedule the next check, without exposing provider credentials.
create function public.claim_verified_wallet_mandate_recovery(p_brand text)
returns table (consent_id uuid, owner_user_id text)
language plpgsql security definer set search_path = '' as $$
declare
  action_at timestamptz := clock_timestamp();
begin
  return query
  with candidates as (
    select c.id
    from public.ai_wallet_auto_topup_consents c
    join public.billing_subscriptions s on s.id = c.subscription_id and s.brand_id = c.brand_id
      and s.owner_user_id = c.owner_user_id and s.currency = c.currency
    join public.ai_wallet_auto_topup_registrations r on r.consent_id = c.id
      and r.provider_customer_id = c.provider_customer_id and r.bound_at is not null
    where c.brand_id = p_brand and c.verified_at is not null and c.provider_revoked_at is null
      and c.provider_expires_at > action_at and c.verified_mandate_recovery_next_at <= action_at
    order by c.verified_mandate_recovery_next_at, c.id
    limit 3 for update of c skip locked
  )
  update public.ai_wallet_auto_topup_consents c
    set verified_mandate_recovery_next_at = action_at + interval '5 minutes'
    from candidates where c.id = candidates.id
    returning c.id, c.owner_user_id;
end $$;

revoke all on function public.claim_verified_wallet_mandate_recovery(text) from public, anon, authenticated;
grant execute on function public.claim_verified_wallet_mandate_recovery(text) to service_role;
