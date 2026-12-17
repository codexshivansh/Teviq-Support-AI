alter table public.ai_wallet_auto_topup_consents
  add column provider_revocation_requested_at timestamptz,
  add column provider_revoked_at timestamptz,
  add constraint wallet_mandate_revocation_after_disable check (
    (provider_revocation_requested_at is null and provider_revoked_at is null)
    or (
      verified_at is not null and disabled_at is not null
      and (provider_revocation_requested_at is null or provider_revocation_requested_at >= disabled_at)
      and (provider_revoked_at is null or provider_revoked_at >= disabled_at)
    )
  );

create function public.reconcile_wallet_mandate_revocation(
  p_id uuid, p_brand text, p_owner text, p_customer text, p_token text, p_provider_cancelled boolean
) returns text language plpgsql security definer set search_path = '' as $$
declare
  subscription uuid;
  consent public.ai_wallet_auto_topup_consents%rowtype;
  observed_at timestamptz;
begin
  select id into strict subscription from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict consent from public.ai_wallet_auto_topup_consents
    where id = p_id and subscription_id = subscription and brand_id = p_brand and owner_user_id = p_owner for update;
  if consent.disabled_at is null or consent.verified_at is null or p_provider_cancelled is null
    or consent.provider_customer_id is distinct from p_customer or consent.provider_token_id is distinct from p_token then
    raise exception 'wallet_auto_topup_revocation_evidence_mismatch';
  end if;
  if consent.provider_revoked_at is not null then return 'confirmed'; end if;

  observed_at := clock_timestamp();
  if p_provider_cancelled then
    update public.ai_wallet_auto_topup_consents set provider_revoked_at = observed_at where id = p_id;
    return 'confirmed';
  end if;
  -- Simultaneous refreshes and lost provider responses must not send
  -- multiple cancellation requests for the same customer mandate.
  if consent.provider_revocation_requested_at > observed_at - interval '60 seconds' then return 'pending'; end if;
  update public.ai_wallet_auto_topup_consents set provider_revocation_requested_at = observed_at where id = p_id;
  return 'claimed';
end $$;

revoke all on function public.reconcile_wallet_mandate_revocation(uuid,text,text,text,text,boolean)
  from public, anon, authenticated;
grant execute on function public.reconcile_wallet_mandate_revocation(uuid,text,text,text,text,boolean)
  to service_role;
