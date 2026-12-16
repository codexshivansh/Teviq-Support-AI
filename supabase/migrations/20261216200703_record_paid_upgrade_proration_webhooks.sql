-- Keep provider delivery evidence without storing raw bodies or PII.
alter table public.billing_paid_upgrade_intents
  add column proration_partial_review_at timestamptz,
  add constraint paid_upgrade_partial_receipt_blocks_unpaid_closure check (
    proration_partial_review_at is null
    or (proration_bound_at is not null and proration_partial_review_at >= proration_bound_at
        and coalesce(proration_outcome,'') not in ('cancelled','expired'))
  );

create table public.billing_paid_upgrade_webhook_receipts (
  body_sha256 text primary key check (body_sha256 ~ '^[a-f0-9]{64}$'),
  quote_id uuid not null references public.billing_paid_upgrade_intents(quote_id),
  provider_link_id text not null references public.billing_paid_upgrade_intents(proration_link_id),
  provider_event_id text check (provider_event_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  event_type text not null check (event_type in (
    'payment_link.paid','payment_link.partially_paid','payment_link.cancelled','payment_link.expired'
  )),
  result text not null check (result in ('captured','unpaid','partial_review')),
  reconciled_at timestamptz not null default clock_timestamp()
);
create index billing_paid_upgrade_webhook_quote_time_idx
  on public.billing_paid_upgrade_webhook_receipts(quote_id,reconciled_at desc);
alter table public.billing_paid_upgrade_webhook_receipts enable row level security;
revoke all on table public.billing_paid_upgrade_webhook_receipts from public, anon, authenticated, service_role;
grant select on table public.billing_paid_upgrade_webhook_receipts to service_role;

create function public.record_paid_upgrade_webhook_receipt(
  p_quote uuid, p_subscription uuid, p_link text, p_digest text, p_event text, p_event_id text, p_result text
) returns void language plpgsql security definer set search_path = '' as $$
declare
  i public.billing_paid_upgrade_intents%rowtype;
begin
  perform 1 from public.billing_subscriptions where id = p_subscription for update;
  if not found then raise exception 'paid_upgrade_webhook_subscription_missing'; end if;
  select * into strict i from public.billing_paid_upgrade_intents
    where quote_id = p_quote and subscription_id = p_subscription;
  if i.proration_bound_at is null or p_link is distinct from i.proration_link_id
     or coalesce(p_result,'') not in ('captured','unpaid','partial_review')
     or (p_result = 'captured' and i.proration_outcome is distinct from 'captured')
     or (p_result = 'partial_review' and i.proration_outcome is not null)
     or (p_result = 'unpaid' and (coalesce(i.proration_outcome,'') not in ('cancelled','expired')
       or coalesce(p_event,'') not in ('payment_link.cancelled','payment_link.expired'))) then
    raise exception 'paid_upgrade_webhook_evidence_missing';
  end if;
  insert into public.billing_paid_upgrade_webhook_receipts
    (body_sha256,quote_id,provider_link_id,provider_event_id,event_type,result)
    values (p_digest,p_quote,p_link,p_event_id,p_event,p_result)
    on conflict (body_sha256) do nothing;
  if p_result = 'partial_review' then
    update public.billing_paid_upgrade_intents
      set proration_partial_review_at = clock_timestamp()
      where quote_id = p_quote and proration_partial_review_at is null;
  end if;
end $$;
revoke all on function public.record_paid_upgrade_webhook_receipt(uuid,uuid,text,text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.record_paid_upgrade_webhook_receipt(uuid,uuid,text,text,text,text,text)
  to service_role;
