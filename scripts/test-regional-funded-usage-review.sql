do $regional_review$
declare
  brand constant text := 'regional-admission-native';
  other_brand constant text := 'regional-review-other';
  owner_id constant text := 'user_RegionalReviewPlatformOwner';
  staff_id constant text := 'user_RegionalReviewTechnicalAdmin';
  scope_id constant uuid := 'beef0000-0000-4000-8000-000000000151';
  contract constant uuid := 'beef0000-0000-4000-8000-000000000031';
  lot constant uuid := 'beef0000-0000-4000-8000-000000000033';
  actor constant uuid := 'beef0000-0000-4000-8000-000000000011';
  old_at constant timestamptz := date_trunc('minute',clock_timestamp())-interval '10 minutes';
  currency constant text := coalesce(nullif(current_setting('teviq.fixture_admission_currency',true),''),'USD');
  rate constant integer := case currency when 'INR' then 20000 else 399 end;
  charge constant bigint := case currency when 'INR' then 10000 else 500 end;
  price constant text := case currency when 'INR' then 'credit-recharge-inr-v2' else 'credit-recharge-usd-v1' end;
  ids uuid[] := array(select ('beef0000-0000-4000-8001-' || lpad(n::text,12,'0'))::uuid from generate_series(1,28) n);
  attempt uuid;
  fund_mode text;
  result jsonb;
  page jsonb;
  total jsonb;
  row_count bigint;
  pos integer;
  scope_action_count bigint;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (other_brand,'Other regional review','fashion','English',true);
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
  values (owner_id,'platform_owner','active','fixture','fixture',now()),
    (staff_id,'technical_admin','active','fixture','fixture',now());
  insert into public.platform_team_workspace_scopes(id,user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
  values (scope_id,owner_id,brand,owner_id,'fixture',now(),now()+interval '1 hour'),
    (gen_random_uuid(),staff_id,brand,owner_id,'fixture',now(),now()+interval '1 hour');
  select count(*) into scope_action_count from public.platform_team_workspace_access_audit;

  for pos in 1..28 loop
    fund_mode := case when pos in (24,28) then 'paid_included_prepaid' else 'paid_included' end;
    insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,reserved_tokens,status,created_at)
    values(ids[pos],brand,current_date,'whatsapp','fixture-sensitive-model',100,
      case when pos<=22 then 'unknown' else 'reserved' end,old_at);
    if fund_mode='paid_included_prepaid' and teviq_billing_private.hold_regional_prepaid_tokens(
      brand,currency,ids[pos],lot,75) is distinct from 'held'
    then raise exception 'Could not create a fixture hold'; end if;
    insert into teviq_billing_private.regional_funded_admissions
      (reservation_id,brand_id,currency,channel,contract_request_id,paid_cycle_payment_id,
       inbox_id,reply_operation_id,usage_price_version,rate_subminor_per_token,maximum_tokens,admitted_at,execution_before,
       funding_mode,included_hold_tokens)
    values (ids[pos],brand,currency,'whatsapp',contract,'pay_AdmissionNative',200+pos,ids[pos],price,rate,100,
      old_at,old_at+interval '15 minutes',fund_mode,case when fund_mode='paid_included_prepaid' then 25 end);

    if pos not in (23,25,26,27,28) then continue; end if;
    insert into teviq_billing_private.regional_groq_dispatches(reservation_id,worker_id,claimed_at,dispatch_before)
    values(ids[pos],actor,old_at,old_at+case when pos=26 then interval '1 minute' else interval '15 minutes' end)
    returning dispatch_id into attempt;
    if pos in (25,26) then continue; end if;
    if teviq_billing_private.record_regional_groq_receipt(brand,ids[pos],actor,attempt,
      'req_fixtureReviewPrivate'||pos,'chatcmpl-fixtureReviewPrivate'||pos,200,
      case when pos=23 then 110 else 75 end,0,case when pos=23 then 110 else 75 end,null,null)
      is distinct from (case when pos=23 then 'over_ceiling' else 'recorded' end)
    then raise exception 'Could not bind a fixture receipt'; end if;

    if pos=28 then
      -- Preserve the original prepaid settlement that the still-open included
      -- receipt will attempt to correct. This is a projection fixture.
      if teviq_billing_private.finalize_regional_prepaid_tokens(brand,currency,ids[pos],lot,50,repeat('a',64))
        is distinct from 'settled' then raise exception 'Could not finalize fixture prepaid usage'; end if;
      insert into teviq_billing_private.regional_paid_funding_settlements
        (reservation_id,event_sequence,included_tokens,settled_at,receipt_digest)
      values(ids[pos],nextval('teviq_billing_private.regional_paid_funding_event_sequence'),25,old_at,repeat('a',64));
      update public.ai_usage_events set status='completed',total_tokens=75,completed_at=old_at where id=ids[pos];
    end if;
  end loop;

  if public.record_signed_regional_prepaid_adjustment(brand,'order_AdmissionNative','pay_AdmissionNativeTopup',currency,charge,
    'evt_RegionalReviewAdjustment','refund.processed','rfnd_RegionalReviewAdjustment',1,repeat('e',64))
    is distinct from 'recorded' then raise exception 'Could not bind a signed adjustment fixture'; end if;

  select count(*) into row_count from teviq_billing_private.regional_prepaid_allocations;
  result := teviq_billing_private.read_regional_funded_usage_review(owner_id,brand,null,null);
  page := teviq_billing_private.read_regional_funded_usage_review(owner_id,brand,old_at,ids[21]);
  total := jsonb_build_object('currency',currency,'holdCount','26','includedTokensHeld','2525',
    'prepaidTokensHeld','75','prepaidSubminorHeld',(75*rate)::text,'adjustedPrepaidTokensHeld','75');

  if jsonb_array_length(result->'items') is distinct from 21
    or result#>>'{items,0,id}' is distinct from ids[1]::text
    or result#>>'{items,20,id}' is distinct from ids[21]::text
    or jsonb_array_length(page->'items') is distinct from 5
    or page#>>'{items,1,id}' is distinct from ids[23]::text
    or page#>>'{items,1,overCeiling}' is distinct from 'true'
    or page#>>'{items,1,recordedTokens}' is distinct from '110'
    or page#>>'{items,2,adjustedPrepaidTokensHeld}' is distinct from '75'
    or page#>>'{items,3,id}' is distinct from ids[26]::text
    or page#>>'{items,3,outcomeUnknown}' is distinct from 'true'
    or page#>>'{items,4,id}' is distinct from ids[27]::text
    or page#>>'{items,4,adjustmentBlocksReturn}' is distinct from 'true'
    or page#>>'{items,4,prepaidTokensHeld}' is distinct from '0'
    or result->'totalsByCurrency' is distinct from jsonb_build_array(total)
    or page->'totalsByCurrency' is distinct from jsonb_build_array(total)
    or page::text ~ 'req_fixture|chatcmpl-|fixture-sensitive-model|providerRequest|completionId|inboxId|replyOperation'
  then raise exception 'Regional review scope, hold valuation, redaction or cursor mismatch: %',page; end if;

  if teviq_billing_private.read_regional_funded_usage_review(owner_id,brand,old_at,null) is not null
    or teviq_billing_private.read_regional_funded_usage_review(owner_id,brand,'infinity',ids[21]) is not null
    or teviq_billing_private.read_regional_funded_usage_review(owner_id,other_brand,null,null) is not null
    or teviq_billing_private.read_regional_funded_usage_review(staff_id,brand,null,null) is not null
  then raise exception 'Unauthorized or malformed projection was accepted'; end if;

  update public.platform_team_workspace_scopes
    set granted_at=now()-interval '1 hour',expires_at=now()-interval '1 minute' where id=scope_id;
  if teviq_billing_private.read_regional_funded_usage_review(owner_id,brand,null,null) is not null
  then raise exception 'Expired platform scope can read regional holds'; end if;
  update public.platform_team_workspace_scopes set expires_at=now()+interval '1 hour',revoked_at=now() where id=scope_id;
  if teviq_billing_private.read_regional_funded_usage_review(owner_id,brand,null,null) is not null
    or (select count(*) from public.platform_team_workspace_access_audit)<>scope_action_count
    or (select count(*) from teviq_billing_private.regional_prepaid_allocations)<>row_count
    or (select count(*) from teviq_billing_private.regional_paid_funding_settlements)<>1
    or exists (select from teviq_billing_private.regional_prepaid_funding_returns)
    or exists (
      select from unnest(array['anon','authenticated','service_role']) app_role
      where has_function_privilege(app_role,'teviq_billing_private.read_regional_funded_usage_review(text,text,timestamptz,uuid)','execute')
    )
  then raise exception 'Regional funded review mutated data or exposed a private callable'; end if;
end;
$regional_review$;
