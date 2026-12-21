-- The regional endpoint authenticates the raw Test Mode body before intake.
create table teviq_billing_private.regional_renewal_receipts (
  body_digest text primary key check (body_digest ~ '^[a-f0-9]{64}$'),
  provider_event_id text not null unique check (provider_event_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  provider_subscription_id text not null references teviq_billing_private.regional_paid_mandates(provider_subscription_id),
  provider_plan_id text not null,
  first_debit_at timestamptz not null,
  event_kind text not null,
  provider_status text not null,
  provider_observed_at timestamptz not null,
  paid_payment_id text references teviq_billing_private.regional_paid_cycles(payment_id),
  received_at timestamptz not null default clock_timestamp(),
  unique (body_digest,paid_payment_id,provider_status,provider_observed_at)
);
alter table teviq_billing_private.regional_renewal_receipts enable row level security;
revoke all on teviq_billing_private.regional_renewal_receipts from public,anon,authenticated,service_role;

-- Enforce the signed receipt for new observations and preserve historical rows.
alter table teviq_billing_private.regional_renewal_observations
  add constraint regional_renewal_observation_signed_receipt_fkey
  foreign key (receipt_digest,paid_payment_id,provider_status,provider_observed_at)
  references teviq_billing_private.regional_renewal_receipts
    (body_digest,paid_payment_id,provider_status,provider_observed_at)
  not valid;

create function public.record_regional_renewal_receipt(
  p_brand text,p_subscription text,p_plan text,p_first_debit timestamptz,
  p_kind text,p_status text,p_at timestamptz,p_event text,p_digest text
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  mandate teviq_billing_private.regional_paid_mandates%rowtype;
  cycle teviq_billing_private.regional_paid_cycles%rowtype;
  receipt teviq_billing_private.regional_renewal_receipts%rowtype;
  expected_status text := case p_kind
    when 'subscription.pending' then 'pending'
    when 'subscription.halted' then 'halted'
    when 'subscription.activated' then 'active'
    when 'subscription.resumed' then 'active'
    when 'subscription.cancelled' then 'cancelled'
    when 'subscription.paused' then 'paused'
    when 'subscription.completed' then 'completed'
    when 'subscription.expired' then 'expired'
  end;
begin
  if expected_status is null or p_status is distinct from expected_status
    or p_event is null or p_event !~ '^[A-Za-z0-9_-]{1,128}$'
    or p_digest is null or p_digest !~ '^[a-f0-9]{64}$'
    or p_at is null or not isfinite(p_at) or p_at<= 'epoch'::timestamptz
    or p_at>clock_timestamp() or p_at<>date_trunc('second',p_at)
  then return jsonb_build_object('status','receipt_mismatch'); end if;

  perform 1 from public.brands where id=p_brand and is_active for update;
  if not found then return jsonb_build_object('status','unmatched'); end if;
  select * into mandate from teviq_billing_private.regional_paid_mandates
    where provider_subscription_id=p_subscription and brand_id=p_brand for update;
  if not found then return jsonb_build_object('status','unmatched'); end if;
  if (mandate.provider_plan_id,mandate.first_debit_at) is distinct from (p_plan,p_first_debit)
  then return jsonb_build_object('status','receipt_mismatch'); end if;
  if mandate.revoked_at is not null or mandate.review_required then
    return jsonb_build_object('status','mandate_unavailable');
  end if;
  perform 1 from public.client_workspace_owners
    where brand_id=p_brand and owner_user_id=mandate.owner_id for share;
  if not found or public.resolve_reviewed_workspace_billing_market(p_brand,mandate.owner_id) is null
  then return jsonb_build_object('status','mandate_unavailable'); end if;

  insert into teviq_billing_private.regional_renewal_receipts
    (body_digest,provider_event_id,provider_subscription_id,provider_plan_id,first_debit_at,
      event_kind,provider_status,provider_observed_at)
  values (p_digest,p_event,p_subscription,p_plan,p_first_debit,p_kind,p_status,p_at)
  on conflict do nothing;
  select * into receipt from teviq_billing_private.regional_renewal_receipts where body_digest=p_digest;
  if not found or (receipt.provider_subscription_id,receipt.provider_plan_id,receipt.first_debit_at,
      receipt.event_kind,receipt.provider_status,receipt.provider_observed_at)
    is distinct from (p_subscription,p_plan,p_first_debit,p_kind,p_status,p_at)
  then return jsonb_build_object('status','receipt_conflict'); end if;

  if exists (select from teviq_billing_private.regional_renewal_observations evidence
    where (evidence.receipt_digest,evidence.paid_payment_id,evidence.provider_status,evidence.provider_observed_at)
      = (receipt.body_digest,receipt.paid_payment_id,receipt.provider_status,receipt.provider_observed_at))
  then return jsonb_build_object('status','complete'); end if;

  select * into cycle from teviq_billing_private.regional_paid_cycles
    where provider_subscription_id=p_subscription and currency=mandate.currency and total_minor=mandate.total_minor
    order by period_end desc limit 1;
  if not found or p_at<cycle.period_end
    or (receipt.paid_payment_id is not null and receipt.paid_payment_id<>cycle.payment_id)
    or not exists (
      select from teviq_billing_private.regional_subscription_charge_receipts charge
      where cycle.receipt_reference='sha256:'||charge.body_digest
        and (cycle.provider_subscription_id,cycle.payment_id,cycle.invoice_id,cycle.currency,cycle.total_minor)
          = (charge.provider_subscription_id,charge.payment_id,charge.invoice_id,charge.currency,charge.total_minor)
    )
  then return jsonb_build_object('status','await_cycle'); end if;

  update teviq_billing_private.regional_renewal_receipts set paid_payment_id=cycle.payment_id
    where body_digest=p_digest and paid_payment_id is null;
  return jsonb_build_object('status','ready','mandate',jsonb_build_object(
    'providerSubscriptionId',mandate.provider_subscription_id,'providerPlanId',mandate.provider_plan_id,
    'currency',mandate.currency,'totalMinor',mandate.total_minor,'firstDebitAt',mandate.first_debit_at,
    'paidThrough',cycle.period_end
  ));
end;
$$;
revoke all on function public.record_regional_renewal_receipt(text,text,text,timestamptz,text,text,timestamptz,text,text)
  from public,anon,authenticated,service_role;
grant execute on function public.record_regional_renewal_receipt(text,text,text,timestamptz,text,text,timestamptz,text,text)
  to service_role;
