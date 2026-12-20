-- Append-only provider observations. Test reports can never post wallet credit,
-- activate subscriptions, or serve as evidence of real bank receipt.
create table public.razorpay_test_settlement_reports (
  id uuid primary key default gen_random_uuid(),
  source_key_fingerprint text not null check (source_key_fingerprint ~ '^[a-f0-9]{64}$'),
  report_day date not null check (isfinite(report_day)),
  revision integer not null check (revision>0),
  observed_at timestamptz not null,
  needs_review boolean not null,
  entries jsonb not null check (jsonb_typeof(entries)='array'),
  unique (source_key_fingerprint,report_day,revision)
);
create index razorpay_test_settlement_entries_gin
  on public.razorpay_test_settlement_reports using gin(entries jsonb_path_ops);
alter table public.razorpay_test_settlement_reports enable row level security;
revoke all on table public.razorpay_test_settlement_reports from public, anon, authenticated, service_role;

create function public.normalize_razorpay_test_settlement_report(p_entries jsonb)
returns jsonb language plpgsql immutable set search_path = '' as $$
declare
  canonical jsonb;
  duplicates boolean;
  fields constant text[] := array['entryType','entityId','currency','amountMinor','creditMinor','debitMinor',
    'feeMinor','taxMinor','onHold','settled','createdAt','settledAt','settlementId','paymentId','orderId'];
begin
  if jsonb_typeof(p_entries) is distinct from 'array' or jsonb_array_length(p_entries)>10000 then
    raise exception 'invalid_settlement_recon_report';
  end if;
  if exists (
    select from jsonb_array_elements(p_entries) as source(entry)
    where jsonb_typeof(entry)<>'object' or not (entry ?& fields) or (entry-fields)<>'{}'::jsonb
      or coalesce(entry->>'entryType','') !~ '^[a-z][a-z0-9_]{0,39}$'
      or coalesce(entry->>'entityId','') !~ '^[A-Za-z0-9]{2,16}_[A-Za-z0-9]{1,100}$'
      or (entry->>'entryType'='payment' and entry->>'entityId' !~ '^pay_[A-Za-z0-9]{1,100}$')
      or (entry->>'entryType'='refund' and entry->>'entityId' !~ '^rfnd_[A-Za-z0-9]{1,100}$')
      or coalesce(entry->>'currency','') !~ '^[A-Z]{3}$'
      or jsonb_typeof(entry->'onHold')<>'boolean' or jsonb_typeof(entry->'settled')<>'boolean'
      or jsonb_typeof(entry->'createdAt')<>'number' or coalesce(entry->>'createdAt','') !~ '^[1-9][0-9]{0,9}$'
      or (entry->>'settledAt' is not null and
          (jsonb_typeof(entry->'settledAt')<>'number' or entry->>'settledAt' !~ '^[1-9][0-9]{0,9}$'))
      or (entry->>'settled'='true' and (entry->>'settlementId' is null or entry->>'settledAt' is null))
      or (entry->>'settlementId' is not null and entry->>'settlementId' !~ '^setl_[A-Za-z0-9]{1,100}$')
      or (entry->>'paymentId' is not null and entry->>'paymentId' !~ '^pay_[A-Za-z0-9]{1,100}$')
      or (entry->>'orderId' is not null and entry->>'orderId' !~ '^order_[A-Za-z0-9]{1,100}$')
      or exists (
        select from unnest(array['amountMinor','creditMinor','debitMinor','feeMinor','taxMinor']) as keys(key)
        where jsonb_typeof(entry->key)<>'string' or coalesce(entry->>key,'') !~ '^(0|[1-9][0-9]{0,15})$'
      )
  ) then raise exception 'invalid_settlement_recon_entry'; end if;

  if exists (
    select from jsonb_array_elements(p_entries) as source(entry)
    where (entry->>'createdAt')::bigint>=4102444800
      or (entry->>'settledAt')::bigint>=4102444800
      or (entry->>'settledAt')::bigint<(entry->>'createdAt')::bigint
      or exists (
        select from unnest(array['amountMinor','creditMinor','debitMinor','feeMinor','taxMinor']) as keys(key)
        where (entry->>key)::bigint>9007199254740991
      )
  ) then raise exception 'invalid_settlement_recon_entry'; end if;

  select coalesce(jsonb_agg(entry order by entry->>'entryType',entry->>'entityId',entry->>'settlementId'),'[]'::jsonb),
    count(*)<>count(distinct (entry->>'entryType',entry->>'entityId',entry->>'settlementId'))
  into canonical,duplicates
  from jsonb_array_elements(p_entries) as source(entry);
  if duplicates then raise exception 'duplicate_settlement_recon_entry'; end if;
  return canonical;
end;
$$;

-- Exact linked provider IDs are the only candidate source. An ambiguous
-- source, original currency mismatch or unposted transaction cannot match.
create function public.match_razorpay_test_settlement_entries(p_entries jsonb)
returns table (
  brand_id text, currency text, state text, credit_minor bigint, debit_minor bigint, fee_minor bigint, tax_minor bigint
)
language sql stable set search_path = '' as $$
  with lines as (
    select entry->>'entryType' as kind,entry->>'entityId' as entity_id,entry->>'paymentId' as payment_id,
      entry->>'orderId' as order_id,entry->>'currency' as currency,
      (entry->>'amountMinor')::bigint as amount_minor,
      (entry->>'creditMinor')::bigint as credit_minor,(entry->>'debitMinor')::bigint as debit_minor,
      (entry->>'feeMinor')::bigint as fee_minor,(entry->>'taxMinor')::bigint as tax_minor,
      (entry->>'settled')::boolean as settled,(entry->>'onHold')::boolean as on_hold,
      count(*) over (partition by entry->>'entryType',entry->>'entityId') as report_multiplicity
    from jsonb_array_elements(p_entries) as source(entry)
  ), classified as (
    select source.brand_id,line.currency,line.credit_minor,line.debit_minor,line.fee_minor,line.tax_minor,
      case
        when line.kind not in ('payment','refund') then 'unallocated'
        when line.on_hold or not line.settled then 'pending'
        when line.report_multiplicity<>1 or source.candidates>1 then 'review'
        when source.candidates=0 then 'unallocated'
        when source.exact_matches<>1 or line.amount_minor<=0 then 'review'
        when line.kind='payment' and (line.debit_minor<>0 or line.credit_minor>line.amount_minor) then 'review'
        when line.kind='refund' and (line.credit_minor<>0 or line.debit_minor<line.amount_minor) then 'review'
        else 'matched'
      end as state
    from lines line
    cross join lateral (
      select count(*) as candidates,min(candidate.brand_id) as brand_id,
        count(*) filter (where candidate.currency=line.currency and candidate.amount_minor=line.amount_minor
          and case when line.kind='refund' then candidate.payment_id=line.payment_id
            else line.payment_id is null or line.payment_id=line.entity_id end
          and (candidate.order_id is null or line.order_id is null or candidate.order_id=line.order_id)) as exact_matches
      from (
        select subscription.brand_id,subscription.currency,payment.amount_paise::bigint as amount_minor,
          payment.payment_id,null::text as order_id
        from public.billing_subscription_payments payment
        join public.billing_subscriptions subscription on subscription.id=payment.subscription_id
        where line.kind='payment' and payment.payment_id=line.entity_id
        union all
        select legacy.brand_id,legacy.currency,legacy.amount_paise,legacy.provider_payment_id,legacy.provider_order_id
        from public.billing_orders legacy
        where line.kind='payment' and legacy.provider_payment_id=line.entity_id and legacy.status='activated'
        union all
        select wallet.brand_id,wallet.currency,wallet.total_paise,wallet.provider_payment_id,wallet.provider_order_id
        from public.ai_wallet_recharges wallet
        where line.kind='payment' and wallet.provider_payment_id=line.entity_id and wallet.status='paid'
        union all
        select reservation.brand_id,reservation.currency,reservation.total_paise,
          reservation.provider_payment_id,reservation.provider_order_id
        from public.ai_wallet_auto_topup_reservations reservation
        where line.kind='payment' and reservation.provider_payment_id=line.entity_id and reservation.completed_at is not null
        union all
        select subscription.brand_id,quote.currency,quote.total_paise,upgrade.proration_payment_id,upgrade.proration_order_id
        from public.billing_paid_upgrade_intents upgrade
        join public.billing_paid_upgrade_quotes quote on quote.id=upgrade.quote_id
        join public.billing_subscriptions subscription on subscription.id=upgrade.subscription_id
        where line.kind='payment' and upgrade.proration_payment_id=line.entity_id and upgrade.proration_outcome='captured'
        union all
        select subscription.brand_id,refund.currency,refund.amount_paise,payment.payment_id,null::text
        from public.billing_subscription_refund_events refund
        join public.billing_subscription_payments payment on payment.payment_id=refund.payment_id
        join public.billing_subscriptions subscription on subscription.id=payment.subscription_id
        where line.kind='refund' and refund.provider_refund_id=line.entity_id
        union all
        select wallet.brand_id,refund.currency,refund.amount_paise,refund.provider_payment_id,wallet.provider_order_id
        from public.ai_wallet_refund_events refund
        join public.ai_wallet_recharges wallet on wallet.id=refund.recharge_id and wallet.provider_payment_id=refund.provider_payment_id
        where line.kind='refund' and refund.provider_refund_id=line.entity_id and wallet.status='paid'
        union all
        select reservation.brand_id,adjustment.currency,adjustment.amount_paise,adjustment.provider_payment_id,reservation.provider_order_id
        from public.ai_wallet_auto_topup_adjustments adjustment
        join public.ai_wallet_auto_topup_reservations reservation on reservation.id=adjustment.reservation_id
          and reservation.provider_payment_id=adjustment.provider_payment_id
        where line.kind='refund' and adjustment.kind='refund' and adjustment.provider_id=line.entity_id
          and reservation.completed_at is not null
        union all
        select subscription.brand_id,refund.currency,refund.amount_paise,refund.provider_payment_id,refund.provider_order_id
        from public.billing_paid_upgrade_refunds refund
        join public.billing_paid_upgrade_intents upgrade on upgrade.quote_id=refund.quote_id
          and upgrade.proration_payment_id=refund.provider_payment_id and upgrade.proration_order_id=refund.provider_order_id
        join public.billing_subscriptions subscription on subscription.id=upgrade.subscription_id
        where line.kind='refund' and refund.provider_refund_id=line.entity_id and upgrade.proration_outcome='captured'
      ) candidate
    ) source
  )
  select case when state='matched' then brand_id end,currency,state,credit_minor,debit_minor,fee_minor,tax_minor
  from classified;
$$;

-- A closed reporting day can gain late entries or confirm a pending or
-- held line with the same financial facts. Other changes require review.
create function public.reconcile_razorpay_test_settlement_report(p_source_key_fingerprint text,p_day date,p_entries jsonb,p_record boolean)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
  snapshot jsonb;
  previous public.razorpay_test_settlement_reports%rowtype;
  review boolean;
  saved_revision integer;
  summary jsonb;
begin
  if coalesce(p_source_key_fingerprint,'') !~ '^[a-f0-9]{64}$' then
    raise exception 'invalid_settlement_report_source';
  end if;
  if p_day is null or not isfinite(p_day) or p_day<date '2000-01-01'
    or p_day>=(clock_timestamp() at time zone 'Asia/Kolkata')::date or p_record is null then
    raise exception 'invalid_settlement_report_day';
  end if;
  snapshot := public.normalize_razorpay_test_settlement_report(p_entries);
  if exists (
    select from jsonb_array_elements(snapshot) as source(entry)
    where greatest((entry->>'settledAt')::bigint,(entry->>'createdAt')::bigint)>extract(epoch from clock_timestamp())
  ) then raise exception 'future_settlement_report_evidence'; end if;

  if p_record then
    perform pg_advisory_xact_lock(hashtextextended('razorpay-test-settlement-report:' || p_source_key_fingerprint,0));
  end if;
  select * into previous from public.razorpay_test_settlement_reports
    where source_key_fingerprint=p_source_key_fingerprint and report_day=p_day order by revision desc limit 1;
  review := coalesce(previous.needs_review,false) or exists (
    select from jsonb_array_elements(previous.entries) as old(entry)
    where not snapshot @> jsonb_build_array(old.entry) and (
      (old.entry->'settled'='true'::jsonb and old.entry->'onHold'='false'::jsonb)
      or 1 <> (select count(*) from jsonb_array_elements(snapshot) as next(entry)
        where next.entry->'settled'='true'::jsonb and next.entry->'onHold'='false'::jsonb
          and (old.entry->>'settlementId' is null or old.entry->>'settlementId'=next.entry->>'settlementId')
          and (old.entry->>'settledAt' is null or old.entry->>'settledAt'=next.entry->>'settledAt')
          and (next.entry-array['settled','onHold','settlementId','settledAt'])
            = (old.entry-array['settled','onHold','settlementId','settledAt']))
    )
  ) or exists (
    select from jsonb_array_elements(snapshot) as source(entry)
    join public.razorpay_test_settlement_reports other on other.source_key_fingerprint=p_source_key_fingerprint
      and other.report_day<>p_day and other.entries @> jsonb_build_array(jsonb_build_object(
        'entryType',entry->>'entryType','entityId',entry->>'entityId','settled',true,'onHold',false))
    where entry->>'entryType' in ('payment','refund')
      and entry->'settled'='true'::jsonb and entry->'onHold'='false'::jsonb
  );

  if p_record then
    if previous.entries is distinct from snapshot or previous.needs_review is distinct from review then
      saved_revision := coalesce(previous.revision,0)+1;
      insert into public.razorpay_test_settlement_reports(source_key_fingerprint,report_day,revision,observed_at,needs_review,entries)
      values (p_source_key_fingerprint,p_day,saved_revision,clock_timestamp(),review,snapshot);
    else
      saved_revision := previous.revision;
    end if;
  end if;

  with totals as (
    select currency,count(*) filter (where state='matched') as matched,
      count(*) filter (where state='unallocated') as unallocated,
      count(*) filter (where state='pending') as pending,
      count(*) filter (where state='review') as needs_review,
      sum(credit_minor) filter (where state='matched') as credits,
      sum(debit_minor) filter (where state='matched') as debits,
      sum(fee_minor) filter (where state='matched') as fees,
      sum(tax_minor) filter (where state='matched') as taxes,
      sum(credit_minor) filter (where state<>'matched') as unallocated_credits,
      sum(debit_minor) filter (where state<>'matched') as unallocated_debits
    from public.match_razorpay_test_settlement_entries(snapshot)
    group by currency
  )
  select coalesce(jsonb_agg(jsonb_build_object('currency',currency,'matched',matched,'unallocated',unallocated,
    'pending',pending,'needsReview',needs_review,
    'creditMinor',case when not review then coalesce(credits,0)::text end,
    'debitMinor',case when not review then coalesce(debits,0)::text end,
    'feeMinor',case when not review then coalesce(fees,0)::text end,
    'taxMinor',case when not review then coalesce(taxes,0)::text end,
    'unallocatedCreditMinor',coalesce(unallocated_credits,0)::text,
    'unallocatedDebitMinor',coalesce(unallocated_debits,0)::text) order by currency),'[]'::jsonb)
  into summary from totals;

  return jsonb_build_object('mode','test','reportDay',to_char(p_day,'YYYY-MM-DD'),
    'recordedRevision',saved_revision,'reportNeedsReview',review,'rows',jsonb_array_length(snapshot),'currencies',summary);
end;
$$;

revoke all on function public.normalize_razorpay_test_settlement_report(jsonb),
  public.match_razorpay_test_settlement_entries(jsonb),
  public.reconcile_razorpay_test_settlement_report(text,date,jsonb,boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.reconcile_razorpay_test_settlement_report(text,date,jsonb,boolean) to service_role;
