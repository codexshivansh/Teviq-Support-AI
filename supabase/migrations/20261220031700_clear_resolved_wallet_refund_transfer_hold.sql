-- Advisory evidence from stored state. Acceptance must repeat the checks
-- while holding its write locks and require independent provider evidence.
create or replace function public.workspace_transfer_billing_blockers(p_brand text, p_actor text)
returns text[] language plpgsql stable security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  checked_at timestamptz := statement_timestamp();
  blockers text[] := '{}';
begin
  if public.workspace_team_role(p_actor, p_brand) is distinct from 'owner' then
    return null;
  end if;

  select * into subscription from public.billing_subscriptions where brand_id = p_brand;
  if found then
    if subscription.provider_status not in ('cancelled', 'completed', 'expired')
      or subscription.provider_subscription_id is null or subscription.last_checked_at is null then
      blockers := array_append(blockers, 'subscription_mandate_unresolved');
    end if;
    if subscription.review_required or subscription.renewal_charge_review_required
      or subscription.subscription_refund_review_required then
      blockers := array_append(blockers, 'subscription_payment_review');
    end if;
    if exists (select from public.billing_mandate_replacements where subscription_id = subscription.id
      and activated_at is null and closed_at is null) then
      blockers := array_append(blockers, 'replacement_mandate_unresolved');
    end if;
    if exists (select from public.billing_paid_upgrade_intents where subscription_id = subscription.id
      and ((applied_at is null and closed_unstarted_at is null and closed_aborted_at is null)
        or proration_financial_review_at is not null or proration_partial_review_at is not null)) then
      blockers := array_append(blockers, 'paid_upgrade_unresolved');
    end if;
  end if;

  if exists (select from public.billing_orders where brand_id = p_brand and status = 'pending')
    or exists (select from public.ai_wallet_recharges where brand_id = p_brand
      and (status in ('intent', 'order_created', 'review') or review_required)) then
    blockers := array_append(blockers, 'checkout_unresolved');
  end if;

  if exists (select from public.ai_wallet_auto_topup_consents c
    left join public.ai_wallet_auto_topup_registrations r on r.consent_id = c.id
    where c.brand_id = p_brand and (
      c.disabled_at is null
      or (c.provider_token_id is not null and c.provider_revoked_at is null
        and c.provider_expires_at > checked_at)
      or (r.late_token_closed_at is null and c.provider_revoked_at is null and (
        (r.checkout_kind = 'standard_checkout' and r.checkout_opened_at is not null
          and r.mandate_expires_at > checked_at)
        or (r.checkout_kind <> 'standard_checkout' and r.provider_cancelled_at is null
          and r.checkout_expires_at > checked_at)
      ))
    )) or exists (select from public.ai_wallet_auto_topup_reservations
      where brand_id = p_brand and ((released_at is null and completed_at is null)
        or (financial_review_at is not null and financial_resolved_at is null)
        or recovery_review_at is not null)) then
    blockers := array_append(blockers, 'auto_topup_unresolved');
  end if;

  if exists (select from public.ai_wallet_alert_emails where brand_id = p_brand
    and status = 'queued' and payload_fingerprint is not null) then
    blockers := array_append(blockers, 'wallet_alert_delivery_pending');
  end if;

  return blockers;
end;
$$;

revoke all on function public.workspace_transfer_billing_blockers(text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.workspace_transfer_billing_blockers(text,text) to service_role;
