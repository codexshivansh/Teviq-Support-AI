-- Reuse the signed native regional cycle. No provider actions or exposure.
do $regional_postpaid_consent$
<<fixture>>
declare
  brand constant text := 'regional-admission-native';
  actor constant text := 'user_RegionalAdmissionNative';
  successor constant text := 'user_RegionalPostpaidSuccessor';
  operator constant text := 'user_RegionalPostpaidOperator';
  staff constant text := 'user_RegionalPostpaidStaff';
  contract constant uuid := 'beef0000-0000-4000-8000-000000000031';
  terms_one constant uuid := 'bd900acf-0000-4000-8000-000000000001';
  terms_two constant uuid := 'bd900acf-0000-4000-8000-000000000002';
  consent constant uuid := 'bd900acf-0000-4000-8000-000000000003';
  payment constant text := 'pay_AdmissionNative';
  currency constant text := coalesce(nullif(current_setting('teviq.fixture_admission_currency',true),''),'USD');
  rate constant bigint := case when currency='INR' then 20000 else 399 end;
  first_digest constant text := repeat('1',64);
  amended_digest constant text := repeat('2',64);
  consent_digest constant text := repeat('3',64);
  terms_deadline constant timestamptz := clock_timestamp()+interval '1 hour';
  consent_deadline constant timestamptz := clock_timestamp()+interval '10 minutes';
  offer jsonb;
  result text;
begin
  if has_table_privilege('service_role','teviq_billing_private.regional_postpaid_owner_consents','select,insert,update,delete')
    or has_function_privilege('authenticated',
      'teviq_billing_private.read_regional_postpaid_consent_offer(text,text)','execute')
    or has_function_privilege('anon',
      'teviq_billing_private.revoke_regional_postpaid_owner_consent(uuid,text,text)','execute')
  then raise exception 'Regional postpaid consent escaped its private database boundary'; end if;

  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at) values
    (operator,'platform_owner','active','fixture','fixture',clock_timestamp()-interval '1 minute'),
    (staff,'cofounder_admin','active','fixture','fixture',clock_timestamp()-interval '1 minute');
  update teviq_billing_private.regional_paid_cycles set period_end=period_start+interval '31 days' where payment_id=payment;
  if teviq_billing_private.read_regional_postpaid_consent_offer(brand,actor) is not null
    or teviq_billing_private.record_reviewed_regional_postpaid_terms(
      terms_one,staff,currency,'postpaid-v1',first_digest,'qualified-review:fixture',terms_deadline,null)
      is distinct from 'terms_unavailable'
  then raise exception 'Unreviewed or unprivileged terms became usable'; end if;
  result := teviq_billing_private.record_reviewed_regional_postpaid_terms(
    terms_one,operator,currency,'postpaid-v1',first_digest,'qualified-review:fixture',terms_deadline,null);
  if result is distinct from 'recorded' then raise exception 'Could not record reviewed terms: %',result; end if;
  offer := teviq_billing_private.read_regional_postpaid_consent_offer(brand,actor);
  if (offer->>'currency',offer->>'paidCyclePaymentId',offer->>'termsReviewId')
    is distinct from (currency,payment,terms_one::text)
    or teviq_billing_private.read_regional_postpaid_consent_offer(brand,successor) is not null
  then raise exception 'Current owner or signed original-currency consent scope was lost'; end if;

  result := teviq_billing_private.record_regional_postpaid_owner_consent(
    consent,brand,actor,contract,'pay_ForeignCycle',terms_one,first_digest,500,consent_digest,consent_deadline);
  if result is distinct from 'terms_or_cycle_changed' then raise exception 'Foreign cycle accepted: %',result; end if;
  result := teviq_billing_private.record_regional_postpaid_owner_consent(
    consent,brand,actor,contract,payment,terms_one,first_digest,500,consent_digest,terms_deadline+interval '1 second');
  if result is distinct from 'consent_unavailable' then raise exception 'Consent exceeded reviewed expiry: %',result; end if;

  result := teviq_billing_private.record_reviewed_regional_postpaid_terms(
    terms_two,operator,currency,'postpaid-v2',amended_digest,'qualified-review:amended',terms_deadline,terms_one);
  if result is distinct from 'recorded' then raise exception 'Could not replace exact reviewed terms: %',result; end if;
  result := teviq_billing_private.record_regional_postpaid_owner_consent(
    consent,brand,actor,contract,payment,terms_one,first_digest,500,consent_digest,consent_deadline);
  if result is distinct from 'terms_or_cycle_changed' then raise exception 'Stale reviewed terms accepted: %',result; end if;
  result := teviq_billing_private.record_regional_postpaid_owner_consent(
    consent,brand,actor,contract,payment,terms_two,amended_digest,500,consent_digest,consent_deadline);
  if result is distinct from 'recorded' then raise exception 'Exact signed-cycle owner consent failed: %',result; end if;
  if not exists (
    select from teviq_billing_private.regional_postpaid_owner_consents row
    where row.id=consent and row.currency=fixture.currency and row.rate_amount_minor=rate
      and row.rate_token_quantity=1000000 and row.cap_minor=500 and row.paid_cycle_payment_id=payment
  ) then raise exception 'Original currency, rate, ceiling or cycle changed'; end if;

  result := teviq_billing_private.record_regional_postpaid_owner_consent(
    consent,brand,actor,contract,payment,terms_two,amended_digest,501,consent_digest,consent_deadline);
  if result is distinct from 'conflict' then raise exception 'Replay changed the approved cap: %',result; end if;
  result := teviq_billing_private.record_regional_postpaid_owner_consent(
    consent,brand,actor,contract,payment,terms_two,amended_digest,500,consent_digest,consent_deadline);
  if result is distinct from 'already_recorded' then raise exception 'Exact consent replay failed: %',result; end if;

  update public.client_workspace_owners set owner_user_id=successor where brand_id=brand;
  if teviq_billing_private.read_regional_postpaid_consent_offer(brand,actor) is not null
    or teviq_billing_private.revoke_regional_postpaid_owner_consent(consent,brand,actor) is distinct from 'consent_unavailable'
  then raise exception 'Former owner retained consent access'; end if;
  result := teviq_billing_private.revoke_regional_postpaid_owner_consent(consent,brand,successor);
  if result is distinct from 'revoked' then raise exception 'Successor could not revoke archived consent: %',result; end if;
  result := teviq_billing_private.revoke_regional_postpaid_owner_consent(consent,brand,successor);
  if result is distinct from 'already_revoked' then raise exception 'Revocation replay failed: %',result; end if;
  update public.client_workspace_owners set owner_user_id=actor where brand_id=brand;
  result := teviq_billing_private.record_regional_postpaid_owner_consent(
    consent,brand,actor,contract,payment,terms_two,amended_digest,500,consent_digest,consent_deadline);
  if result is distinct from 'revoked' then raise exception 'Returning owner resurrected revoked consent: %',result; end if;
end;
$regional_postpaid_consent$;
