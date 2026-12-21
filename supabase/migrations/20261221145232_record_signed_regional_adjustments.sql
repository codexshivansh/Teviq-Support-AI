alter table teviq_billing_private.regional_prepaid_adjustments
  add column webhook_body_digest text check (webhook_body_digest ~ '^[a-f0-9]{64}$'),
  add column provider_adjustment_id text check (provider_adjustment_id ~ '^(rfnd|disp)_[A-Za-z0-9]{1,80}$'),
  add column adjustment_minor bigint check (adjustment_minor > 0),
  add column webhook_event_type text,
  add constraint regional_adjustment_signed_evidence_complete check (
    num_nonnulls(webhook_body_digest, provider_adjustment_id, adjustment_minor, webhook_event_type) in (0, 4)
  );

create unique index regional_adjustment_signed_body_idx
  on teviq_billing_private.regional_prepaid_adjustments (order_id, webhook_body_digest)
  where webhook_body_digest is not null;

-- The webhook authenticates the event and reads the original payment before
-- calling here. This RPC records a hold, even for a later failed/closed event.
-- Resolution and credit reversal are handled separately from observation.
create function public.record_signed_regional_prepaid_adjustment(
  p_brand text, p_order text, p_payment text, p_currency text, p_total_minor bigint,
  p_event text, p_event_type text, p_adjustment text, p_adjustment_minor bigint, p_body_digest text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  issued teviq_billing_private.regional_prepaid_orders%rowtype;
  kind text;
begin
  if p_event_type in ('refund.created','refund.processed','refund.failed','refund.speed_changed')
    and p_adjustment ~ '^rfnd_[A-Za-z0-9]{1,80}$' then kind := 'refund';
  elsif p_event_type in ('payment.dispute.created','payment.dispute.under_review','payment.dispute.action_required',
    'payment.dispute.won','payment.dispute.lost','payment.dispute.closed')
    and p_adjustment ~ '^disp_[A-Za-z0-9]{1,80}$' then kind := 'dispute';
  else return 'adjustment_mismatch'; end if;

  if p_payment is null or p_payment !~ '^pay_[A-Za-z0-9]{1,80}$'
    or p_event is null or p_event !~ '^[A-Za-z0-9_-]{1,128}$'
    or p_body_digest is null or p_body_digest !~ '^[a-f0-9]{64}$'
    or p_adjustment_minor is null or p_adjustment_minor <= 0
  then return 'adjustment_mismatch'; end if;

  select * into issued from teviq_billing_private.regional_prepaid_orders
    where brand_id = p_brand and provider_order_id = p_order for update;
  if not found then return 'unmatched'; end if;
  if (issued.currency, issued.total_minor) is distinct from (p_currency, p_total_minor)
    or p_adjustment_minor > issued.total_minor then return 'adjustment_mismatch'; end if;

  if exists (select from teviq_billing_private.regional_prepaid_adjustments
    where order_id = issued.id and webhook_body_digest = p_body_digest
      and (provider_payment_id, provider_adjustment_id, adjustment_minor, webhook_event_type)
        = (p_payment, p_adjustment, p_adjustment_minor, p_event_type))
  then return 'already_recorded'; end if;

  insert into teviq_billing_private.regional_prepaid_adjustments
    (provider_event_id, order_id, provider_payment_id, event_kind,
     webhook_body_digest, provider_adjustment_id, adjustment_minor, webhook_event_type)
  values (p_event, issued.id, p_payment, kind, p_body_digest, p_adjustment, p_adjustment_minor, p_event_type)
  on conflict do nothing;
  if not found then return 'adjustment_conflict'; end if;
  return 'recorded';
end;
$$;

revoke all on function public.record_signed_regional_prepaid_adjustment(text,text,text,text,bigint,text,text,text,bigint,text)
  from public, anon, authenticated, service_role;
grant execute on function public.record_signed_regional_prepaid_adjustment(text,text,text,text,bigint,text,text,text,bigint,text)
  to service_role;
