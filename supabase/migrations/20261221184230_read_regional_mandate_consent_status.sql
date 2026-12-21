-- Recover consent after a lost response or reload. Evidence from another owner,
-- contract or revision cannot authorize the current terms.
create function public.read_regional_mandate_consent_status(p_brand text,p_actor text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  reviewed jsonb;
  accepted boolean;
begin
  reviewed := teviq_billing_private.read_current_regional_mandate_consent(p_brand,p_actor);
  if reviewed is null then return null; end if;

  select exists (
    select from teviq_billing_private.regional_mandate_owner_consents consent
    where consent.review_id=(reviewed#>>'{terms,reviewId}')::uuid
      and consent.owner_id=p_actor
      and consent.contract_request_id=(reviewed->>'contractRequestId')::uuid
      and consent.accepted_contract_terms=reviewed->'contractTerms'
      and consent.accepted_terms=reviewed->'terms'
      and consent.tax_review_reference=reviewed->>'taxReviewReference'
      and consent.authorization_review_reference=reviewed->>'authorizationReviewReference'
  ) into accepted;
  return jsonb_build_object('terms',reviewed->'terms','accepted',accepted);
end;
$$;

revoke all on function public.read_regional_mandate_consent_status(text,text)
  from public,anon,authenticated,service_role;
grant execute on function public.read_regional_mandate_consent_status(text,text) to service_role;
