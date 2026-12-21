-- One audited authorization window per bound order. A replay can reuse its
-- original deadline, never move it forward.
create table teviq_billing_private.regional_prepaid_checkout_windows (
  order_id uuid primary key references teviq_billing_private.regional_prepaid_orders(id),
  owner_id text not null,
  access_mode text not null check (access_mode in ('paid','grace')),
  authorized_at timestamptz not null check (isfinite(authorized_at)),
  checkout_before timestamptz not null check (isfinite(checkout_before) and checkout_before > authorized_at)
);
alter table teviq_billing_private.regional_prepaid_checkout_windows enable row level security;
revoke all on teviq_billing_private.regional_prepaid_checkout_windows from public, anon, authenticated, service_role;

create function public.authorize_regional_prepaid_checkout(
  p_brand text, p_actor text, p_quote uuid, p_test_key_id text, p_verified_order text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  eligibility jsonb;
  authorized teviq_billing_private.regional_prepaid_checkout_windows%rowtype;
  now_at timestamptz;
  deadline timestamptz;
begin
  eligibility := public.read_eligible_regional_prepaid_checkout(p_brand,p_actor,p_quote,p_test_key_id);
  if eligibility is null or p_verified_order is null or eligibility->>'providerOrderId' is distinct from p_verified_order
  then return null; end if;

  now_at := clock_timestamp();
  deadline := (eligibility->>'checkoutBefore')::timestamptz;
  select * into authorized from teviq_billing_private.regional_prepaid_checkout_windows where order_id=p_quote;
  if found then
    if authorized.owner_id is distinct from p_actor or authorized.checkout_before <= now_at or deadline < authorized.checkout_before
    then return null; end if;
    return jsonb_build_object('accessMode',authorized.access_mode,'checkoutBefore',authorized.checkout_before);
  end if;
  if deadline <= now_at then return null; end if;

  insert into teviq_billing_private.regional_prepaid_checkout_windows (order_id,owner_id,access_mode,authorized_at,checkout_before)
    values (p_quote,p_actor,eligibility->>'accessMode',now_at,deadline);
  return jsonb_build_object('accessMode',eligibility->>'accessMode','checkoutBefore',deadline);
end;
$$;

alter table teviq_billing_private.regional_prepaid_capture_receipts
  add column provider_payment_created_epoch bigint check (provider_payment_created_epoch between 1 and 253402300799),
  add column provider_event_created_epoch bigint check (provider_event_created_epoch between 1 and 253402300799);

-- Missing or inconsistent provider times do not discard the signed receipt.
-- Posting is fail-closed and the original receipt remains available for review.
create function public.record_verified_regional_prepaid_capture(
  p_brand text, p_order text, p_payment text, p_currency text, p_total_minor bigint,
  p_event text, p_body_digest text, p_payment_created_epoch bigint, p_event_created_epoch bigint
) returns text language plpgsql security definer set search_path = '' as $$
declare
  recorded text;
begin
  recorded := public.record_verified_regional_prepaid_capture(
    p_brand,p_order,p_payment,p_currency,p_total_minor,p_event,p_body_digest
  );
  if recorded='recorded' then
    update teviq_billing_private.regional_prepaid_capture_receipts
    set provider_payment_created_epoch=case when p_payment_created_epoch between 1 and 253402300799 then p_payment_created_epoch end,
        provider_event_created_epoch=case when p_event_created_epoch between 1 and 253402300799 then p_event_created_epoch end
    where provider_event_id=p_event and webhook_body_digest=p_body_digest;
  end if;
  return recorded;
end;
$$;

revoke execute on function public.record_verified_regional_prepaid_capture(text,text,text,text,bigint,text,text)
  from service_role;
revoke all on function public.record_verified_regional_prepaid_capture(text,text,text,text,bigint,text,text,bigint,bigint),
  public.authorize_regional_prepaid_checkout(text,text,uuid,text,text) from public, anon, authenticated, service_role;
grant execute on function public.record_verified_regional_prepaid_capture(text,text,text,text,bigint,text,text,bigint,bigint),
  public.authorize_regional_prepaid_checkout(text,text,uuid,text,text) to service_role;

create or replace function public.post_verified_regional_prepaid_capture(
  p_id uuid, p_brand text, p_order text, p_payment text, p_price_version text, p_currency text, p_total_minor bigint
) returns text language plpgsql security definer set search_path = '' as $$
declare
  issued teviq_billing_private.regional_prepaid_orders%rowtype;
  posted_payment text;
begin
  if p_payment is null or p_payment !~ '^pay_[A-Za-z0-9]{1,80}$' then return 'capture_mismatch'; end if;

  select * into issued from teviq_billing_private.regional_prepaid_orders
    where id = p_id and brand_id = p_brand for update;
  if not found or (issued.provider_order_id, issued.price_version, issued.currency, issued.total_minor)
    is distinct from (p_order, p_price_version, p_currency, p_total_minor)
  then return 'capture_mismatch'; end if;

  -- The matching adjustment writer takes this same order lock.
  if exists (select from teviq_billing_private.regional_prepaid_adjustments where order_id = issued.id)
  then return 'adjustment_review_required'; end if;

  select provider_payment_id into posted_payment from teviq_billing_private.regional_prepaid_credits where order_id = issued.id;
  if found then
    if posted_payment = p_payment then return 'already_posted'; end if;
    return 'payment_conflict';
  end if;

  if not exists (select from teviq_billing_private.regional_prepaid_capture_receipts
    where order_id = issued.id and provider_payment_id = p_payment)
  then return 'capture_receipt_required'; end if;

  if not exists (
    select from teviq_billing_private.regional_prepaid_capture_receipts receipt
    join teviq_billing_private.regional_prepaid_checkout_windows authorized on authorized.order_id=receipt.order_id
    where receipt.order_id=issued.id and receipt.provider_payment_id=p_payment
      -- Whole-second timestamps have to prove the payment began after the
      -- grant and the signed captured event existed before the deadline.
      and receipt.provider_payment_created_epoch >= ceil(extract(epoch from authorized.authorized_at))
      and receipt.provider_event_created_epoch >= receipt.provider_payment_created_epoch
      and receipt.provider_event_created_epoch + 1 <= extract(epoch from authorized.checkout_before)
      and receipt.provider_event_created_epoch <= floor(extract(epoch from receipt.received_at))
  ) then return 'capture_timing_review_required'; end if;

  insert into teviq_billing_private.regional_prepaid_credits (order_id, provider_payment_id)
    values (issued.id, p_payment) on conflict (provider_payment_id) do nothing;
  if not found then return 'payment_conflict'; end if;
  return 'posted';
end;
$$;

