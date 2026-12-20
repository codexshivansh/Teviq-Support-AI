alter table public.billing_renewal_charge_review_events
  drop constraint billing_renewal_charge_review_events_check,
  add constraint billing_renewal_charge_review_events_check check (
    (source = 'renewal_after_cancellation' and reason = 'charge_after_cancellation' and replacement_id is null)
    or (source in ('subscription_reactivation', 'scheduled_downgrade', 'same_plan_renewal')
      and replacement_id is not null
      and reason in ('payment_requires_review', 'invoice_requires_review', 'atomic_application_rejected'))
  );

create function public.record_same_plan_renewal_terminal_observation(
  p_subscription uuid, p_replacement uuid, p_predecessor text, p_provider text,
  p_expected_status text, p_expected_cancel_requested_at timestamptz, p_terminal_status text,
  p_requires_review boolean, p_invoice text, p_payment text
) returns boolean language plpgsql security definer set search_path = '' as $$
declare
  replacement public.billing_mandate_replacements%rowtype;
begin
  if p_terminal_status is null or p_terminal_status not in ('cancelled','expired','completed')
    or p_requires_review is null or (p_terminal_status = 'completed' and not p_requires_review)
    or (not p_requires_review and (p_invoice is not null or p_payment is not null))
  then return false; end if;

  perform 1 from public.billing_subscriptions
    where id = p_subscription and provider_subscription_id = p_predecessor for update;
  if not found then return false; end if;

  select * into replacement from public.billing_mandate_replacements
    where id = p_replacement and subscription_id = p_subscription
      and old_provider_subscription_id = p_predecessor and provider_subscription_id = p_provider
      and consent_version = 'renewal-autopay-2026-11-21-v1'
      and reactivation_checkout_expires_at is null and downgrade_plan is null
    for update;
  if not found or replacement.activated_at is not null
    or (replacement.closed_at is not null and not p_requires_review)
    or (replacement.closed_at is null and (replacement.provider_status is distinct from p_expected_status
      or replacement.cancel_requested_at is distinct from p_expected_cancel_requested_at))
  then return false; end if;

  if p_requires_review then
    insert into public.billing_renewal_charge_review_events(
      subscription_id,current_provider_subscription_id,observed_provider_subscription_id,
      replacement_id,source,reason,reported_invoice_id,reported_payment_id
    ) values (
      p_subscription,p_predecessor,p_provider,p_replacement,'same_plan_renewal','payment_requires_review',
      case when p_invoice ~ '^inv_[A-Za-z0-9_]{1,128}$' then p_invoice end,
      case when p_payment ~ '^pay_[A-Za-z0-9_]{1,128}$' then p_payment end
    ) on conflict do nothing;
    update public.billing_subscriptions set renewal_charge_review_required = true
      where id = p_subscription and not renewal_charge_review_required;
    update public.billing_mandate_replacements set provider_status = p_terminal_status
      where id = p_replacement and closed_at is null;
  else
    if exists (
      select 1 from public.billing_renewal_charge_review_events
      where replacement_id = p_replacement and source = 'same_plan_renewal'
    ) then return false; end if;
    update public.billing_mandate_replacements
      set provider_status = p_terminal_status, closed_at = clock_timestamp()
      where id = p_replacement;
  end if;
  return true;
end $$;

revoke all on function public.record_same_plan_renewal_terminal_observation(
  uuid,uuid,text,text,text,timestamptz,text,boolean,text,text
) from public, anon, authenticated;
grant execute on function public.record_same_plan_renewal_terminal_observation(
  uuid,uuid,text,text,text,timestamptz,text,boolean,text,text
) to service_role;
