-- Reuse the rehearsal's synthetic quote, owner, key, window and signed receipt.
do $posting$
declare
  target constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e53';
  brand constant text := 'qa-regional-contract-india';
  actor constant text := 'user_RegionalContractVerifier';
  quote_owner constant text := 'user_RegionalContractindia';
  key_id constant text := 'rzp_test_Fixture';
  observed jsonb;
  evidence jsonb;
  plan_id text;
  package_id text;
  grant_at timestamptz;
  outcome text;
  replay text;
  role_name text;
begin
  foreach role_name in array array['anon','authenticated'] loop
    if has_function_privilege(role_name,'public.post_reviewed_regional_prepaid_capture(text,text,uuid,text,jsonb)','execute')
      or has_function_privilege(role_name,'public.read_regional_prepaid_operator_posting_evidence(text,text,uuid,text)','execute')
    then raise exception 'Operator posting exposed to an untrusted role'; end if;
  end loop;

  select provider_plan_id into strict plan_id
    from teviq_billing_private.regional_credit_contract_reservations where brand_id=brand;
  select authorized_at into strict grant_at
    from teviq_billing_private.regional_prepaid_checkout_windows where order_id=target;
  -- Checkout times are historical in the synthetic rehearsal fixture.
  update teviq_billing_private.regional_credit_test_plan_attestations
    set verified_at=grant_at-interval '10 seconds' where provider_plan_id=plan_id;
  select package_version into strict package_id from teviq_billing_private.regional_prepaid_quotes where id=target;
  update teviq_billing_private.regional_prepaid_packages
    set effective_at=grant_at-interval '10 seconds' where package_version=package_id;

  delete from teviq_billing_private.regional_prepaid_adjustments where provider_event_id='evt_rehearsal_dispute';
  observed := public.read_regional_prepaid_operator_posting_evidence(brand,actor,target,key_id);
  evidence := observed->'evidence';
  if observed->>'status' is distinct from 'ready'
    or observed is distinct from public.read_regional_prepaid_reconciliation_evidence(brand,actor,target,key_id)
  then raise exception 'Posting and rehearsal disagree on the eligible payment snapshot: %',observed; end if;

  if public.post_reviewed_regional_prepaid_capture(brand,actor,target,'rzp_test_Rotated',evidence)
      is distinct from 'review_unavailable'
    or public.post_reviewed_regional_prepaid_capture(brand,quote_owner,target,key_id,evidence)
      is distinct from 'operator_unavailable'
    or public.post_reviewed_regional_prepaid_capture('qa-regional-contract-global',actor,target,key_id,evidence)
      is distinct from 'review_unavailable'
    or public.post_reviewed_regional_prepaid_capture(
      brand,actor,target,key_id,jsonb_set(evidence,'{receipt,providerPaymentId}','"pay_Conflicting"')
    ) is distinct from 'review_mismatch'
  then raise exception 'Operator write accepted changed authority, merchant key, or tuple'; end if;

  update public.platform_team_members set status='suspended' where user_id=actor;
  if public.post_reviewed_regional_prepaid_capture(brand,actor,target,key_id,evidence) is distinct from 'operator_unavailable'
  then raise exception 'Operator revocation after evidence read did not deny posting'; end if;
  update public.platform_team_members set status='active' where user_id=actor;

  update public.client_workspace_owners set owner_user_id='user_RegionalPostingNewOwner' where brand_id=brand;
  if public.post_reviewed_regional_prepaid_capture(brand,actor,target,key_id,evidence) is distinct from 'review_unavailable'
  then raise exception 'Owner transfer after evidence read did not deny posting'; end if;
  update public.client_workspace_owners set owner_user_id=quote_owner where brand_id=brand;

  insert into teviq_billing_private.regional_prepaid_adjustments(provider_event_id,order_id,provider_payment_id,event_kind)
    values ('evt_operator_posting_adjusted',target,'pay_Window3','dispute');
  if public.post_reviewed_regional_prepaid_capture(brand,actor,target,key_id,evidence) is distinct from 'review_unavailable'
    or exists (select from teviq_billing_private.regional_prepaid_credits where order_id=target)
  then raise exception 'A signed adjustment after evidence read did not fence posting'; end if;
  delete from teviq_billing_private.regional_prepaid_adjustments where provider_event_id='evt_operator_posting_adjusted';

  update teviq_billing_private.regional_prepaid_packages
    set withdrawn_at=clock_timestamp() where package_version=package_id;
  if public.post_reviewed_regional_prepaid_capture(brand,actor,target,key_id,evidence) is distinct from 'review_unavailable'
    or exists (select from teviq_billing_private.regional_prepaid_credits where order_id=target)
  then raise exception 'A package withdrawal after evidence read did not fence posting'; end if;
  update teviq_billing_private.regional_prepaid_packages set withdrawn_at=null where package_version=package_id;

  update teviq_billing_private.regional_credit_test_plan_attestations
    set withdrawn_at=clock_timestamp() where provider_plan_id=plan_id;
  if public.post_reviewed_regional_prepaid_capture(brand,actor,target,key_id,evidence) is distinct from 'review_unavailable'
    or exists (select from teviq_billing_private.regional_prepaid_credits where order_id=target)
  then raise exception 'A withdrawal after evidence read did not fence posting'; end if;
  update teviq_billing_private.regional_credit_test_plan_attestations set withdrawn_at=null where provider_plan_id=plan_id;

  outcome := public.post_reviewed_regional_prepaid_capture(brand,actor,target,key_id,evidence);
  replay := public.post_reviewed_regional_prepaid_capture(brand,actor,target,key_id,evidence);
  if outcome is distinct from 'posted' or replay is distinct from 'already_posted'
    or (select count(*) from teviq_billing_private.regional_prepaid_credits where order_id=target
      and provider_payment_id='pay_Window3') <> 1
  then raise exception 'Exact operator posting or replay failed: %, %',outcome,replay; end if;

  insert into teviq_billing_private.regional_prepaid_adjustments(provider_event_id,order_id,provider_payment_id,event_kind)
    values ('evt_operator_posting_adjusted_after',target,'pay_Window3','dispute');
  if public.post_reviewed_regional_prepaid_capture(brand,actor,target,key_id,evidence) is distinct from 'review_unavailable'
  then raise exception 'Posted payment appeared safe after a signed adjustment'; end if;
  delete from teviq_billing_private.regional_prepaid_adjustments where provider_event_id='evt_operator_posting_adjusted_after';

  update teviq_billing_private.regional_credit_test_plan_attestations
    set withdrawn_at=clock_timestamp() where provider_plan_id=plan_id;
  if public.post_reviewed_regional_prepaid_capture(brand,actor,target,key_id,evidence) is distinct from 'review_unavailable'
    or (select count(*) from teviq_billing_private.regional_prepaid_credits where order_id=target
      and provider_payment_id='pay_Window3') <> 1
  then raise exception 'Withdrawn attestation altered immutable posting evidence or gave a safe replay verdict'; end if;
end;
$posting$;
