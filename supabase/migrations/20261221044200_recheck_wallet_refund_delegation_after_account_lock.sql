create or replace function public.recover_scoped_wallet_recharge_refund(
  p_actor text,p_brand text,p_delegation uuid,p_recharge uuid,p_order text,p_payment text,p_currency text,p_gross bigint,
  p_refund_ids text[],p_refund_paise bigint[]
)
returns text language plpgsql security definer set search_path='' set lock_timeout='5s' as $$
declare
  authority record;
  recharge public.ai_wallet_recharges%rowtype;
  outcome text;
  initial_refunds bigint;
begin
  if p_delegation is null then return 'wallet_refund_permission_required'; end if;
  select * into authority from public.lock_platform_wallet_refund_delegate(p_actor,p_brand,p_delegation);
  if not found then return 'wallet_refund_permission_required'; end if;
  select * into recharge from public.ai_wallet_recharges where id=p_recharge and brand_id=p_brand and status='paid' for update;
  if not found then return 'not_found'; end if;
  -- The first call can write a review hold in the recharge update trigger
  -- even when the caller has no refund list yet. Take the same wallet lock
  -- as that trigger before checking the expiry for either write path.
  if recharge.refund_reversed_at is null then
    perform 1 from public.ai_credit_accounts where brand_id=p_brand for update;
  end if;
  if authority.expires_at<=clock_timestamp() then return 'wallet_refund_permission_required'; end if;

  if p_refund_ids is not null then
    select count(*) into initial_refunds from public.ai_wallet_refund_events where recharge_id=p_recharge;
  end if;
  outcome:=public.recover_full_wallet_recharge_refund(
    p_recharge,p_brand,p_order,p_payment,p_currency,p_gross,p_actor,p_refund_ids,p_refund_paise
  );
  if p_refund_ids is not null and (select count(*) from public.ai_wallet_refund_events where recharge_id=p_recharge)>initial_refunds then
    insert into public.platform_wallet_refund_activity(delegation_id,actor_user_id,recharge_id,action,occurred_at)
      values(p_delegation,p_actor,p_recharge,'evidence_recorded',clock_timestamp());
  end if;
  if outcome='reversed' then
    insert into public.platform_wallet_refund_activity(delegation_id,actor_user_id,recharge_id,action,occurred_at)
      values(p_delegation,p_actor,p_recharge,'credit_reversed',clock_timestamp());
  elsif not recharge.review_required and outcome in ('incomplete_processed_refunds','review_required',
    'dispute_requires_review','insufficient_available_credit') then
    insert into public.platform_wallet_refund_activity(delegation_id,actor_user_id,recharge_id,action,occurred_at)
      values(p_delegation,p_actor,p_recharge,'review_held',clock_timestamp());
  end if;
  return outcome;
end;
$$;
