alter table public.ai_wallet_auto_topup_registrations
  add column late_recovery_next_at timestamptz not null default now();

create index wallet_late_mandate_recovery_queue
  on public.ai_wallet_auto_topup_registrations (late_recovery_next_at, consent_id)
  where checkout_kind = 'standard_checkout' and late_payment_id is not null and late_token_closed_at is null;

-- Persist the next check before calling Razorpay so multiple workers and
-- interrupted runs do not poll the same payment immediately. The existing
-- reconciliation RPC owns the independent fence for provider cancellation.
create function public.claim_late_wallet_mandate_recovery(p_brand text)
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
    join public.billing_subscriptions s on s.id = c.subscription_id
      and s.brand_id = c.brand_id and s.owner_user_id = c.owner_user_id
    where c.brand_id = p_brand and c.verified_at is null
      and r.checkout_kind = 'standard_checkout' and r.late_token_closed_at is null
      and r.late_payment_id is not null and r.late_recovery_next_at <= action_at
    order by r.late_recovery_next_at, r.consent_id
    limit 3 for update of r skip locked
  )
  update public.ai_wallet_auto_topup_registrations r
    set late_recovery_next_at = action_at + interval '5 minutes'
    from candidates where r.consent_id = candidates.consent_id
    returning r.provider_order_id, r.late_payment_id;
end $$;

revoke all on function public.claim_late_wallet_mandate_recovery(text) from public, anon, authenticated;
grant execute on function public.claim_late_wallet_mandate_recovery(text) to service_role;
