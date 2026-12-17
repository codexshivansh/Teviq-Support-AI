-- Historical mandate terms come from immutable upgrade evidence, never the
-- subscription's current tier. Require exactly one lookup key per call.
create index billing_paid_upgrade_quotes_provider_idx
  on public.billing_paid_upgrade_quotes(provider_subscription_id);

create function public.list_paid_upgrade_mandates(
  p_subscription uuid, p_provider text
) returns table (
  subscription_id uuid, quote_id uuid, provider_id text, plan_id text,
  start_at timestamptz, ended_at timestamptz, created_at timestamptz,
  expires_at timestamptz, period_start timestamptz, period_end timestamptz,
  source_payment_id text, amount_paise integer, currency text, kind text
) language sql stable security invoker set search_path = '' as $$
  select i.subscription_id, q.id, q.provider_subscription_id, i.predecessor_provider_plan_id,
    i.predecessor_provider_start_at, i.predecessor_provider_ended_at,
    null::timestamptz, null::timestamptz, q.period_start, q.period_end, q.source_payment_id,
    q.current_amount_paise, q.currency, 'paid_upgrade_predecessor'::text
  from public.billing_paid_upgrade_quotes q
  join public.billing_paid_upgrade_intents i on (i.quote_id, i.subscription_id) = (q.id, q.subscription_id)
  where i.applied_at is not null
    and ((p_provider is null and i.subscription_id = p_subscription)
      or (p_subscription is null and q.provider_subscription_id = p_provider))
  union all
  select i.subscription_id, q.id, i.provider_subscription_id, i.target_provider_plan_id,
    q.period_end, null, i.provider_created_at, date_trunc('second', q.expires_at), null, null,
    null, q.target_amount_paise, q.currency,
    case when coalesce(i.abort_candidate_closed_at, i.paid_handoff_candidate_closed_at) is not null
      then 'paid_upgrade_closed_candidate' else 'paid_upgrade_pending_candidate' end
  from public.billing_paid_upgrade_quotes q
  join public.billing_paid_upgrade_intents i on (i.quote_id, i.subscription_id) = (q.id, q.subscription_id)
  where i.applied_at is null and i.provider_create_claimed_at is not null
    and ((p_provider is null and i.subscription_id = p_subscription)
      or (p_subscription is null and i.provider_subscription_id = p_provider))
  limit 21
$$;

revoke all on function public.list_paid_upgrade_mandates(uuid,text) from public, anon, authenticated;
grant execute on function public.list_paid_upgrade_mandates(uuid,text) to service_role;

-- A refund can arrive before a late charge is posted. Reuse the existing
-- refund evidence ledger, locking the subscription before resolving its terms.
create or replace function public.record_unposted_subscription_refund(
  p_id uuid, p_provider text, p_payment text, p_invoice text, p_refund text, p_payment_amount integer,
  p_refund_amount integer, p_currency text, p_cumulative_refunded integer
) returns text language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  replacement public.billing_mandate_replacements%rowtype;
  existing public.billing_unposted_subscription_refunds%rowtype;
  expected_amount integer;
  recorded_total bigint;
begin
  select * into strict s from public.billing_subscriptions where id = p_id for update;
  if exists (select 1 from public.billing_subscription_payments where payment_id = p_payment) then
    return 'payment_already_posted';
  end if;
  expected_amount := s.amount_paise;
  if s.provider_subscription_id is distinct from p_provider then
    select * into replacement from public.billing_mandate_replacements
      where subscription_id = p_id and provider_subscription_id = p_provider
        and activated_at is null and closed_at is null for update;
    if found then
      expected_amount := coalesce((replacement.downgrade_plan->>'amount_paise')::integer,
        (replacement.reactivation_plan->>'amount_paise')::integer, expected_amount);
    else
      select case when count(*) = 1 then min(history.amount_paise) end into expected_amount
        from public.list_paid_upgrade_mandates(null,p_provider) history
        where history.subscription_id = s.id;
      if expected_amount is null then raise exception 'unposted_refund_mandate_changed'; end if;
    end if;
  end if;
  if expected_amount is distinct from p_payment_amount or s.currency is distinct from p_currency or
    p_refund_amount is null or p_refund_amount <= 0 or p_cumulative_refunded is null or
    p_cumulative_refunded < p_refund_amount or p_cumulative_refunded > p_payment_amount
  then raise exception 'unposted_subscription_refund_evidence_mismatch'; end if;

  select * into existing from public.billing_unposted_subscription_refunds where provider_refund_id = p_refund;
  if found then
    if existing.subscription_id is distinct from p_id or existing.provider_subscription_id is distinct from p_provider or
       existing.payment_id is distinct from p_payment or existing.invoice_id is distinct from p_invoice or
       existing.amount_paise is distinct from p_refund_amount or existing.currency is distinct from p_currency
    then raise exception 'unposted_subscription_refund_identity_conflict'; end if;
    return 'already_recorded';
  end if;

  select coalesce(sum(amount_paise), 0) into recorded_total from public.billing_unposted_subscription_refunds
    where subscription_id = p_id and invoice_id = p_invoice and payment_id = p_payment;
  if recorded_total + p_refund_amount > p_cumulative_refunded then
    raise exception 'unposted_subscription_refund_total_exceeds_evidence';
  end if;
  insert into public.billing_unposted_subscription_refunds(provider_refund_id, subscription_id,
    provider_subscription_id, payment_id, invoice_id, amount_paise, currency)
    values (p_refund, p_id, p_provider, p_payment, p_invoice, p_refund_amount, p_currency);
  update public.billing_subscriptions set subscription_refund_review_required = true where id = p_id;
  return 'recorded';
end
$$;
