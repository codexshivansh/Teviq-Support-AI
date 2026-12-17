create index wallet_unobserved_checkout_recovery_queue
  on public.ai_wallet_auto_topup_registrations (late_recovery_next_at, consent_id)
  where checkout_kind = 'standard_checkout' and checkout_opened_at is not null
    and late_payment_id is null and late_token_closed_at is null;

-- An exposed checkout can still be paid after Teviq stops accepting it.
-- A missing capture event or a failed payment is never proof of closure.
-- Keep the old RPC available during rollout while both use the same cooldown.
create function public.claim_unresolved_wallet_checkout_recovery(p_brand text)
returns table (order_id text, payment_id text)
language plpgsql security definer set search_path = '' as $$
declare
  action_at timestamptz := clock_timestamp();
begin
  return query
  with candidates as (
    select r.consent_id
    from public.ai_wallet_auto_topup_registrations r
    join public.ai_wallet_auto_topup_consents c on c.id = r.consent_id
    join public.billing_subscriptions s on s.id = c.subscription_id and s.brand_id = c.brand_id
      and s.owner_user_id = c.owner_user_id and s.currency = c.currency
    where c.brand_id = p_brand and c.verified_at is null and r.checkout_kind = 'standard_checkout'
      and r.checkout_opened_at is not null and r.late_token_closed_at is null
      and r.late_recovery_next_at <= action_at
      and (r.late_payment_id is not null or (
        r.mandate_expires_at > action_at and (c.disabled_at is not null or r.checkout_expires_at <= action_at)
      ))
    order by r.late_recovery_next_at, r.consent_id
    limit 3 for update of r skip locked
  )
  update public.ai_wallet_auto_topup_registrations r
    set late_recovery_next_at = action_at + case when r.late_payment_id is null
      then interval '30 minutes' else interval '5 minutes' end
    from candidates where r.consent_id = candidates.consent_id
    returning r.provider_order_id, r.late_payment_id;
end $$;

revoke all on function public.claim_unresolved_wallet_checkout_recovery(text) from public, anon, authenticated;
grant execute on function public.claim_unresolved_wallet_checkout_recovery(text) to service_role;
