-- Service-only review projection. It records no observation and cannot release a
-- hold, post a credit, or clear a one-shot provider claim.
create function public.list_regional_prepaid_reviews(p_brand text, p_operator text, p_after uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  result jsonb;
begin
  if public.platform_team_role(p_operator) is distinct from 'platform_owner'
  then return jsonb_build_object('status','operator_unavailable'); end if;
  if p_brand is null or p_brand = '' or p_brand = 'teviq'
    or not exists (select from public.brands where id=p_brand)
  then return jsonb_build_object('status','workspace_unavailable'); end if;

  with candidates as (
    select claim.quote_id, quote.currency, quote.terms->'totalMinor' as total_minor,
      'provider_create_unconfirmed'::text as reason, false as credit_posted
    from teviq_billing_private.regional_prepaid_provider_order_claims claim
    join teviq_billing_private.regional_prepaid_quotes quote
      on quote.id=claim.quote_id and quote.brand_id=claim.brand_id
    where claim.brand_id=p_brand and (p_after is null or claim.quote_id>p_after)
      and not exists (
        select from teviq_billing_private.regional_prepaid_orders bound where bound.id=claim.quote_id
      )
    union all
    select issued.id, issued.currency, to_jsonb(issued.total_minor),
      case
        when adjustment.present then 'adjustment_review_required'
        when credit.provider_payment_id is distinct from receipt.provider_payment_id and credit.order_id is not null
          then 'payment_conflict'
        when exists (
          select from teviq_billing_private.regional_prepaid_credits other
          where other.provider_payment_id=receipt.provider_payment_id and other.order_id<>issued.id
        ) then 'payment_conflict'
        when receipt.webhook_body_digest is null then 'signed_capture_evidence_incomplete'
        -- Match the whole-second proof required by the posting routine. A valid
        -- stored window still requires independent provider reconciliation.
        when not coalesce(
          receipt.provider_payment_created_epoch >= ceil(extract(epoch from checkout_window.authorized_at))
          and receipt.provider_event_created_epoch >= receipt.provider_payment_created_epoch
          and receipt.provider_event_created_epoch + 1 <= extract(epoch from checkout_window.checkout_before)
          and receipt.provider_event_created_epoch <= floor(extract(epoch from receipt.received_at)),
          false
        ) then 'capture_timing_review_required'
        else 'provider_capture_verification_required'
      end, credit.order_id is not null
    from teviq_billing_private.regional_prepaid_orders issued
    left join teviq_billing_private.regional_prepaid_capture_receipts receipt on receipt.order_id=issued.id
    left join teviq_billing_private.regional_prepaid_credits credit on credit.order_id=issued.id
    left join teviq_billing_private.regional_prepaid_checkout_windows checkout_window on checkout_window.order_id=issued.id
    cross join lateral (
      select exists (
        select from teviq_billing_private.regional_prepaid_adjustments adjustment where adjustment.order_id=issued.id
      ) as present
    ) adjustment
    where issued.brand_id=p_brand and (p_after is null or issued.id>p_after)
      and (adjustment.present or (receipt.order_id is not null
        and receipt.provider_payment_id is distinct from credit.provider_payment_id))
  ), page as (
    select *, row_number() over (order by quote_id) as row_number
    from candidates
    order by quote_id limit 26
  )
  select jsonb_build_object(
    'status','ok',
    'entries',coalesce(jsonb_agg(jsonb_build_object(
      'quoteId',quote_id,'currency',currency,'totalMinor',total_minor,'reason',reason,'creditPosted',credit_posted
    ) order by quote_id) filter (where row_number<=25),'[]'::jsonb),
    'nextAfterQuoteId',case when count(*)>25 then max(quote_id::text) filter (where row_number=25) end
  ) into result from page;
  return result;
end;
$$;

revoke all on function public.list_regional_prepaid_reviews(text,text,uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.list_regional_prepaid_reviews(text,text,uuid) to service_role;
