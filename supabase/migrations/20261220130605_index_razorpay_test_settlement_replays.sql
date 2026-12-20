-- Project confirmed provider identities into a private index once per snapshot.
-- The evidence remains in the immutable report.
lock table public.razorpay_test_settlement_reports in share row exclusive mode;

create table public.razorpay_test_settled_entry_keys (
  report_id uuid not null references public.razorpay_test_settlement_reports(id) on delete cascade,
  source_key_fingerprint text not null,
  report_day date not null,
  entry_type text not null check (entry_type in ('payment','refund')),
  entity_id text not null,
  primary key (report_id,entry_type,entity_id)
);
alter table public.razorpay_test_settled_entry_keys enable row level security;
revoke all on table public.razorpay_test_settled_entry_keys from public, anon, authenticated, service_role;
create index razorpay_test_settled_entry_source_identity_idx
  on public.razorpay_test_settled_entry_keys(source_key_fingerprint,entry_type,entity_id,report_day);

create function public.index_razorpay_test_settled_entry_keys()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.razorpay_test_settled_entry_keys(report_id,source_key_fingerprint,report_day,entry_type,entity_id)
  select distinct new.id,new.source_key_fingerprint,new.report_day,entry->>'entryType',entry->>'entityId'
  from jsonb_array_elements(new.entries) as source(entry)
  where entry->>'entryType' in ('payment','refund')
    and entry->'settled'='true'::jsonb and entry->'onHold'='false'::jsonb;
  return null;
end;
$$;
revoke all on function public.index_razorpay_test_settled_entry_keys() from public, anon, authenticated, service_role;
create trigger index_razorpay_test_settled_entry_keys_after_insert
  after insert on public.razorpay_test_settlement_reports
  for each row execute function public.index_razorpay_test_settled_entry_keys();

insert into public.razorpay_test_settled_entry_keys(report_id,source_key_fingerprint,report_day,entry_type,entity_id)
select distinct report.id,report.source_key_fingerprint,report.report_day,entry->>'entryType',entry->>'entityId'
from public.razorpay_test_settlement_reports report
cross join lateral jsonb_array_elements(report.entries) source(entry)
where entry->>'entryType' in ('payment','refund')
  and entry->'settled'='true'::jsonb and entry->'onHold'='false'::jsonb;

create or replace function public.reconcile_razorpay_test_settlement_report(p_source_key_fingerprint text,p_day date,p_entries jsonb,p_record boolean)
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
  review := coalesce(previous.needs_review,false);
  -- Exact replays need only equality. For revisions, use a set difference
  -- and join any removed pending lines to their final evidence once.
  if not review and previous.entries is not null and previous.entries is distinct from snapshot then
    with removed as materialized (
      select entry from jsonb_array_elements(previous.entries) as old(entry)
      except
      select entry from jsonb_array_elements(snapshot) as current(entry)
    ), confirmed as materialized (
      select entry,entry-array['settled','onHold','settlementId','settledAt'] as unchanged_fields
      from jsonb_array_elements(snapshot) as current(entry)
      where entry->'settled'='true'::jsonb and entry->'onHold'='false'::jsonb
    ), refinements as (
      select old.entry,count(new.entry) as finalizations
      from removed old
      left join confirmed new on new.unchanged_fields=old.entry-array['settled','onHold','settlementId','settledAt']
        and (old.entry->>'settlementId' is null or old.entry->>'settlementId'=new.entry->>'settlementId')
        and (old.entry->>'settledAt' is null or old.entry->>'settledAt'=new.entry->>'settledAt')
      group by old.entry
    )
    select exists (select from refinements
      where (entry->'settled'='true'::jsonb and entry->'onHold'='false'::jsonb) or finalizations<>1)
    into review;
  end if;
  if not review then
    select exists (
      select from jsonb_array_elements(snapshot) as source(entry)
      join public.razorpay_test_settled_entry_keys other
        on other.source_key_fingerprint=p_source_key_fingerprint
        and other.entry_type=entry->>'entryType' and other.entity_id=entry->>'entityId' and other.report_day<>p_day
      where entry->>'entryType' in ('payment','refund')
        and entry->'settled'='true'::jsonb and entry->'onHold'='false'::jsonb
    ) into review;
  end if;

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

