-- New regional trials are provider-funded. They never post wallet value or
-- modify a subscription schedule. Existing mandates and legacy trials stay put.
create table teviq_billing_private.regional_trials (
  id uuid primary key,
  brand_id text not null unique,
  owner_id text not null,
  business_id uuid not null unique references public.billing_verified_businesses(id),
  currency text not null check (currency in ('INR','USD')),
  contract_request_id uuid not null unique
    references teviq_billing_private.regional_credit_contract_reservations(request_id),
  source text not null check (source in ('mandate','manual_pilot')),
  starts_at timestamptz not null check (isfinite(starts_at)),
  expires_at timestamptz not null check (isfinite(expires_at) and expires_at>starts_at),
  token_cap bigint not null default 500000 check (token_cap>0),
  cost_cap_microrupees bigint not null default 30000000 check (cost_cap_microrupees>0),
  reviewed_setup_id uuid unique references teviq_billing_private.regional_paid_mandate_reviews(id),
  provider_subscription_id text unique
    references teviq_billing_private.regional_paid_mandates(provider_subscription_id),
  granted_by text,
  grant_reason text check (char_length(btrim(grant_reason)) between 1 and 400),
  suspended_at timestamptz check (isfinite(suspended_at)),
  check ((source='mandate' and reviewed_setup_id is not null and provider_subscription_id is not null
            and granted_by is null and grant_reason is null)
    or (source='manual_pilot' and reviewed_setup_id is null and provider_subscription_id is null
            and granted_by is not null and grant_reason is not null))
);
create table teviq_billing_private.regional_trial_fx_rates (
  valid_from timestamptz primary key check (isfinite(valid_from)),
  valid_until timestamptz not null check (isfinite(valid_until) and valid_until>valid_from),
  usd_to_inr numeric(10,4) not null check (usd_to_inr between 1 and 1000),
  evidence_reference text not null unique check (evidence_reference ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'),
  exclude using gist (tstzrange(valid_from,valid_until,'[)') with &&)
);
create table teviq_billing_private.regional_trial_holds (
  reservation_id uuid primary key references public.ai_usage_events(id),
  trial_id uuid not null references teviq_billing_private.regional_trials(id),
  operation_id uuid not null unique,
  dispatch_id uuid not null unique default gen_random_uuid(),
  worker_id uuid not null,
  max_tokens integer not null check (max_tokens>0),
  held_cost_microrupees bigint not null check (held_cost_microrupees>=0),
  usd_to_inr numeric(10,4) not null,
  input_picousd integer not null,
  output_picousd integer not null,
  cached_input_picousd integer not null,
  dispatch_before timestamptz not null,
  actual_tokens integer check (actual_tokens between 0 and max_tokens),
  actual_cost_microrupees bigint check (actual_cost_microrupees between 0 and held_cost_microrupees),
  receipt_digest text check (receipt_digest ~ '^[a-f0-9]{64}$'),
  settled_at timestamptz check (isfinite(settled_at)),
  check ((settled_at is null and actual_tokens is null and actual_cost_microrupees is null and receipt_digest is null)
    or (settled_at is not null and actual_tokens is not null and actual_cost_microrupees is not null and receipt_digest is not null))
);
create index regional_trial_holds_trial_idx on teviq_billing_private.regional_trial_holds(trial_id);
alter table teviq_billing_private.regional_trials enable row level security;
alter table teviq_billing_private.regional_trial_fx_rates enable row level security;
alter table teviq_billing_private.regional_trial_holds enable row level security;
revoke all on teviq_billing_private.regional_trials,teviq_billing_private.regional_trial_fx_rates,
  teviq_billing_private.regional_trial_holds from public,anon,authenticated,service_role;

-- This trigger is future-only. The existing service verifies authorization
-- with Razorpay and records the reviewed mandate before the trial is created.
create function teviq_billing_private.activate_reviewed_regional_trial()
returns trigger language plpgsql set search_path='' as $$
declare
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
begin
  if new.reviewed_setup_id is null or new.provisioned_by is null or new.review_required or new.revoked_at is not null
    or new.authorized_at>clock_timestamp() or new.first_debit_at<=clock_timestamp()
    or (new.currency,new.commercial_version,new.first_debit_hours) not in (
      ('INR','credit-subscription-inr-v2',72),('USD','credit-subscription-usd-v1',78)
    )
  then return new; end if;

  select * into strict contract from teviq_billing_private.regional_credit_contract_reservations
    where brand_id=new.brand_id and workspace_owner_id=new.owner_id and currency=new.currency for share;
  update public.billing_verified_businesses
    set trial_subscription_id=new.reviewed_setup_id,trial_consumed_at=clock_timestamp()
    where id=contract.business_id and trial_consumed_at is null
      and (trial_subscription_id is null or trial_subscription_id=new.reviewed_setup_id);
  if not found then raise exception 'regional_trial_slot_unavailable'; end if;
  insert into teviq_billing_private.regional_trials (
    id,brand_id,owner_id,business_id,currency,contract_request_id,source,starts_at,expires_at,
    reviewed_setup_id,provider_subscription_id
  ) values (
    new.reviewed_setup_id,new.brand_id,new.owner_id,contract.business_id,new.currency,contract.request_id,
    'mandate',new.authorized_at,new.first_debit_at,new.reviewed_setup_id,new.provider_subscription_id
  );
  return new;
end;
$$;
create trigger activate_reviewed_regional_trial after insert on teviq_billing_private.regional_paid_mandates
  for each row execute function teviq_billing_private.activate_reviewed_regional_trial();

-- A pilot is an explicit grant to a verified business. It cannot coexist
-- with a reviewed mandate, paid access or any historical trial.
create function public.grant_reviewed_regional_trial_pilot(
  p_brand text,p_operator text,p_trial uuid,p_expires_at timestamptz,p_reason text
) returns text language plpgsql security definer set search_path='' as $$
declare
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  existing teviq_billing_private.regional_trials%rowtype;
  observed_at timestamptz;
begin
  if p_brand is null or p_brand='teviq' or p_trial is null or not coalesce(isfinite(p_expires_at),false)
    or not coalesce(char_length(btrim(p_reason)) between 1 and 400,false)
  then return 'invalid_grant'; end if;
  perform 1 from public.platform_team_members
    where user_id=p_operator and role='platform_owner' and status='active' and verified_at<=clock_timestamp() for share;
  if not found then return 'operator_unavailable'; end if;
  perform 1 from public.brands where id=p_brand and is_active for update;
  if not found then return 'trial_unavailable'; end if;
  select * into existing from teviq_billing_private.regional_trials where brand_id=p_brand for update;
  if found then
    if (existing.id,existing.source,existing.granted_by,existing.expires_at,existing.grant_reason)
      is not distinct from (p_trial,'manual_pilot',p_operator,p_expires_at,btrim(p_reason))
    then return 'already_granted'; end if;
    return 'trial_unavailable';
  end if;
  if exists (select from teviq_billing_private.regional_trials where id=p_trial)
  then return 'trial_unavailable'; end if;
  select * into contract from teviq_billing_private.regional_credit_contract_reservations
    where brand_id=p_brand for share;
  if not found or public.resolve_reviewed_workspace_billing_market(p_brand,contract.workspace_owner_id) is null
    or exists (select from public.billing_subscriptions where brand_id=p_brand)
    or exists (select from public.ai_trial_limits where brand_id=p_brand and enabled)
    or exists (select from teviq_billing_private.regional_paid_mandates where brand_id=p_brand)
    or exists (select from teviq_billing_private.regional_mandate_setup_claims where brand_id=p_brand)
  then return 'trial_unavailable'; end if;
  observed_at := clock_timestamp();
  if p_expires_at<=observed_at or p_expires_at>observed_at+interval '72 hours'
  then return 'invalid_grant'; end if;

  -- Reserve a request identity globally without giving it a second trial.
  -- Competing grants on another workspace cannot repost this request.
  insert into teviq_billing_private.regional_trials (
    id,brand_id,owner_id,business_id,currency,contract_request_id,source,starts_at,expires_at,granted_by,grant_reason
  )
  select p_trial,p_brand,contract.workspace_owner_id,contract.business_id,contract.currency,contract.request_id,
    'manual_pilot',observed_at,p_expires_at,p_operator,btrim(p_reason)
  from public.billing_verified_businesses business
  where business.id=contract.business_id and business.trial_consumed_at is null and business.trial_subscription_id is null
  on conflict do nothing;
  if not found then return 'trial_unavailable'; end if;
  update public.billing_verified_businesses set trial_subscription_id=p_trial,trial_consumed_at=observed_at
    where id=contract.business_id and trial_consumed_at is null and trial_subscription_id is null;
  if not found then raise exception 'regional_trial_slot_unavailable'; end if;
  return 'granted';
end;
$$;

-- One transaction claims the transport attempt and reserves the worst-case
-- list cost, with no daily monetary cap. Existing daily *shared provider*
-- tokens still apply across all rails through ai_usage_events and its lock.
create function public.claim_regional_trial_groq(
  p_brand text,p_reservation uuid,p_operation uuid,p_worker uuid,p_inbox bigint,p_session bytea,
  p_channel text,p_model text,p_max_tokens integer,p_global_daily_max integer
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  trial teviq_billing_private.regional_trials%rowtype;
  held teviq_billing_private.regional_trial_holds%rowtype;
  event public.ai_usage_events%rowtype;
  rate public.groq_list_rate_versions%rowtype;
  fx teviq_billing_private.regional_trial_fx_rates%rowtype;
  observed_at timestamptz;
  before_at timestamptz;
  budget_day date;
  execution jsonb;
  spent_tokens numeric;
  spent_cost numeric;
  max_cost bigint;
begin
  if current_setting('transaction_isolation')<>'read committed'
    or p_brand is null or p_brand='teviq' or p_reservation is null or p_operation is null or p_worker is null
    or p_channel is null or p_channel not in ('widget','whatsapp','instagram')
    or p_model is null or p_max_tokens is null or p_max_tokens<=0
    or p_global_daily_max is null or p_global_daily_max<=0
  then return jsonb_build_object('status','invalid_request'); end if;
  perform pg_advisory_xact_lock(71224701);
  perform 1 from public.brands where id=p_brand and is_active for update;
  if not found then return jsonb_build_object('status','trial_unavailable'); end if;
  select * into trial from teviq_billing_private.regional_trials where brand_id=p_brand for update;
  if not found then return jsonb_build_object('status','trial_unavailable'); end if;
  select * into held from teviq_billing_private.regional_trial_holds
    where reservation_id=p_reservation or operation_id=p_operation
    order by (reservation_id=p_reservation) desc limit 1;
  if found then
    select * into strict event from public.ai_usage_events where id=held.reservation_id;
    if (held.trial_id,held.reservation_id,held.operation_id,held.worker_id,held.max_tokens,event.channel,event.model)
      is not distinct from (trial.id,p_reservation,p_operation,p_worker,p_max_tokens,p_channel,p_model)
    then return jsonb_build_object('status','recover_only'); end if;
    return jsonb_build_object('status','admission_conflict');
  end if;
  if exists (select from public.ai_usage_events where id=p_reservation)
    or exists (select from public.ai_wallet_reservations where id=p_reservation)
    or exists (select from teviq_billing_private.groq_receipt_identities where reservation_id=p_reservation)
  then return jsonb_build_object('status','admission_conflict'); end if;
  if trial.suspended_at is not null or public.resolve_reviewed_workspace_billing_market(p_brand,trial.owner_id) is null
    or public.billing_channel_allowed(p_brand,p_channel) is distinct from false
    or public.billing_grace_eligible(p_brand,p_channel) is distinct from false
    or exists (select from teviq_billing_private.regional_paid_cycles where provider_subscription_id=trial.provider_subscription_id)
    or (trial.source='mandate' and not exists (
      select from teviq_billing_private.regional_paid_mandates mandate
      join teviq_billing_private.regional_paid_mandate_reviews review on review.id=mandate.reviewed_setup_id
      where mandate.provider_subscription_id=trial.provider_subscription_id and review.id=trial.reviewed_setup_id
        and not mandate.review_required and mandate.revoked_at is null and review.withdrawn_at is null
    ))
  then return jsonb_build_object('status','trial_unavailable'); end if;
  if p_channel='widget' and p_inbox is null and p_worker=p_operation then
    execution := teviq_billing_private.lock_regional_website_execution(p_brand,p_operation,p_session,true);
  elsif p_channel<>'widget' and p_session is null then
    execution := teviq_billing_private.resolve_regional_meta_execution_evidence(p_brand,p_channel,p_inbox,p_worker,p_operation);
  end if;
  if execution is null then return jsonb_build_object('status','execution_ineligible'); end if;

  observed_at := clock_timestamp();
  if observed_at<trial.starts_at or observed_at>=trial.expires_at
  then return jsonb_build_object('status','trial_unavailable'); end if;
  budget_day := (observed_at at time zone 'Asia/Kolkata')::date;
  select * into rate from public.groq_list_rate_versions
    where model=p_model and observed_at>=applies_from and observed_at<applies_until for share;
  select * into fx from teviq_billing_private.regional_trial_fx_rates
    where observed_at>=valid_from and observed_at<valid_until for share;
  if fx.valid_from is null or rate.applies_from is null then return jsonb_build_object('status','pricing_unavailable'); end if;
  before_at := least(
    trial.expires_at,(execution->>'executionBefore')::timestamptz,rate.applies_until,fx.valid_until,
    (budget_day+1)::timestamp at time zone 'Asia/Kolkata',observed_at+interval '30 seconds'
  );
  if before_at<=observed_at then return jsonb_build_object('status','execution_ineligible'); end if;

  max_cost := ceil(p_max_tokens::numeric*greatest(rate.input_picousd,rate.output_picousd)*fx.usd_to_inr/1000000);
  select coalesce(sum(coalesce(actual_tokens,max_tokens)),0),
    coalesce(sum(coalesce(actual_cost_microrupees,held_cost_microrupees)),0)
    into spent_tokens,spent_cost from teviq_billing_private.regional_trial_holds where trial_id=trial.id;
  if spent_tokens+p_max_tokens>trial.token_cap then return jsonb_build_object('status','trial_token_cap'); end if;
  if spent_cost>=trial.cost_cap_microrupees or spent_cost+max_cost>trial.cost_cap_microrupees
  then return jsonb_build_object('status','trial_cost_cap'); end if;
  select coalesce(sum(coalesce(total_tokens,reserved_tokens)),0) into spent_tokens
    from public.ai_usage_events where usage_day=budget_day and not (
      brand_id='teviq' and exists (select from public.ai_trial_limits where brand_id='teviq' and access_mode='internal')
    );
  if spent_tokens+p_max_tokens>p_global_daily_max then return jsonb_build_object('status','global_limit'); end if;

  insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,reserved_tokens,created_at)
  values (p_reservation,p_brand,budget_day,p_channel,p_model,p_max_tokens,observed_at);
  insert into teviq_billing_private.regional_trial_holds (
    reservation_id,trial_id,operation_id,worker_id,max_tokens,held_cost_microrupees,usd_to_inr,
    input_picousd,output_picousd,cached_input_picousd,dispatch_before
  ) values (
    p_reservation,trial.id,p_operation,p_worker,p_max_tokens,max_cost,fx.usd_to_inr,
    rate.input_picousd,rate.output_picousd,rate.cached_input_picousd,before_at
  ) returning * into held;
  return jsonb_build_object('status','claimed','dispatchId',held.dispatch_id,'dispatchBefore',held.dispatch_before);
end;
$$;

-- Only the trusted provider transport may submit usage evidence. Ambiguous,
-- inconsistent and over-ceiling responses leave their full hold reserved.
create function public.settle_regional_trial_groq(
  p_brand text,p_reservation uuid,p_worker uuid,p_dispatch uuid,p_request text,p_completion_id text,
  p_http_status integer,p_prompt integer,p_completion integer,p_total integer,p_model text,p_cached integer
) returns text language plpgsql security definer set search_path='' as $$
declare
  trial teviq_billing_private.regional_trials%rowtype;
  held teviq_billing_private.regional_trial_holds%rowtype;
  event public.ai_usage_events%rowtype;
  actual_cost bigint;
  digest text;
  settled_time timestamptz;
begin
  if current_setting('transaction_isolation')<>'read committed' then return 'settlement_unavailable'; end if;
  perform pg_advisory_xact_lock(71224701);
  perform 1 from public.brands where id=p_brand for update;
  if not found then return 'settlement_unavailable'; end if;
  select * into trial from teviq_billing_private.regional_trials where brand_id=p_brand for update;
  if not found then return 'settlement_unavailable'; end if;
  select * into held from teviq_billing_private.regional_trial_holds
    where trial_id=trial.id and reservation_id=p_reservation and worker_id=p_worker and dispatch_id=p_dispatch for update;
  if not found then return 'settlement_unavailable'; end if;
  select * into strict event from public.ai_usage_events where id=p_reservation and brand_id=p_brand for update;
  if p_http_status is distinct from 200 or p_request is null or p_completion_id is null
    or p_prompt is null or p_completion is null or p_total is null or p_model is null
  then return 'recovery_required'; end if;
  if p_request !~ '^(req|rq)_[A-Za-z0-9_-]{6,100}$' or p_completion_id !~ '^chatcmpl-[A-Za-z0-9_-]{6,100}$'
    or p_prompt<0 or p_completion<0 or p_total<>p_prompt::bigint+p_completion
    or p_model<>event.model or (p_cached is not null and p_cached not between 0 and p_prompt)
  then return 'invalid_receipt'; end if;
  if p_total>held.max_tokens then return 'over_ceiling'; end if;
  actual_cost := ceil((
    (p_prompt-coalesce(p_cached,0))::numeric*held.input_picousd
    + coalesce(p_cached,0)::numeric*held.cached_input_picousd
    + p_completion::numeric*held.output_picousd
  )*held.usd_to_inr/1000000);
  if actual_cost>held.held_cost_microrupees then return 'over_ceiling'; end if;
  digest := encode(sha256(convert_to(jsonb_build_array(
    'regional-trial-groq-v1',p_request,p_completion_id,p_prompt,p_completion,p_total,p_model,p_cached
  )::text,'UTF8')),'hex');
  if held.settled_at is not null then
    return case when held.receipt_digest=digest then 'already_settled' else 'receipt_conflict' end;
  end if;
  if event.status not in ('reserved','unknown') or event.prompt_tokens is not null or event.completion_tokens is not null
  then return 'receipt_conflict'; end if;
  insert into teviq_billing_private.groq_receipt_identities(reservation_id,funding_rail,provider_request_id,completion_id)
  values (p_reservation,'regional',p_request,p_completion_id) on conflict do nothing;
  if not found then return 'receipt_conflict'; end if;
  settled_time := clock_timestamp();
  update teviq_billing_private.regional_trial_holds
    set actual_tokens=p_total,actual_cost_microrupees=actual_cost,settled_at=settled_time,receipt_digest=digest
    where reservation_id=p_reservation;
  update public.ai_usage_events set prompt_tokens=p_prompt,completion_tokens=p_completion,total_tokens=p_total,
    status='completed',completed_at=settled_time where id=p_reservation;
  return 'settled';
end;
$$;

revoke all on function teviq_billing_private.activate_reviewed_regional_trial(),
  public.grant_reviewed_regional_trial_pilot(text,text,uuid,timestamptz,text),
  public.claim_regional_trial_groq(text,uuid,uuid,uuid,bigint,bytea,text,text,integer,integer),
  public.settle_regional_trial_groq(text,uuid,uuid,uuid,text,text,integer,integer,integer,integer,text,integer)
  from public,anon,authenticated,service_role;
grant execute on function public.grant_reviewed_regional_trial_pilot(text,text,uuid,timestamptz,text),
  public.claim_regional_trial_groq(text,uuid,uuid,uuid,bigint,bytea,text,text,integer,integer),
  public.settle_regional_trial_groq(text,uuid,uuid,uuid,text,text,integer,integer,integer,integer,text,integer)
  to service_role;
-- An exact previously activated mandate may still be verified and
-- replayed. A different request never reopens the consumed lifetime slot.
create or replace function teviq_billing_private.read_current_regional_mandate_review(p_brand text,p_operator text,p_review uuid)
returns jsonb language plpgsql set search_path = '' as $$
declare
  review teviq_billing_private.regional_paid_mandate_reviews%rowtype;
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  business public.billing_verified_businesses%rowtype;
  plan_expires_at timestamptz;
  net_minor bigint;
  setup_claim teviq_billing_private.regional_mandate_setup_claims%rowtype;
  debit_hours integer := 78;
  now_at timestamptz;
begin
  perform 1 from public.platform_team_members where user_id=p_operator and role='platform_owner' and status='active'
    and verified_at<=clock_timestamp() for share;
  if not found then return jsonb_build_object('status','operator_unavailable'); end if;
  perform 1 from public.brands where id=p_brand and is_active and id<>'teviq' for update;
  if not found then return jsonb_build_object('status','review_unavailable'); end if;
  select * into review from teviq_billing_private.regional_paid_mandate_reviews where id=p_review and brand_id=p_brand for share;
  if not found then return jsonb_build_object('status','review_unavailable'); end if;

  perform 1 from public.client_workspace_owners where brand_id=p_brand and owner_user_id=review.owner_id for share;
  if not found then return jsonb_build_object('status','review_unavailable'); end if;
  select * into contract from teviq_billing_private.regional_credit_contract_reservations
    where brand_id=p_brand and workspace_owner_id=review.owner_id and currency=review.currency for share;
  if not found then return jsonb_build_object('status','review_unavailable'); end if;
  select b.* into business from public.billing_verified_businesses b
    join public.billing_verified_business_workspaces link on link.business_id=b.id and link.brand_id=p_brand
    where b.id=contract.business_id for update of b;
  if not found or (business.trial_consumed_at is not null and not exists (
      select from teviq_billing_private.regional_trials trial
      where trial.business_id=business.id and trial.brand_id=p_brand and trial.owner_id=review.owner_id
        and trial.id=p_review and trial.provider_subscription_id=review.provider_subscription_id and trial.source='mandate'
    ))
    or (business.trial_subscription_id is not null and business.trial_subscription_id<>p_review)
    or public.resolve_reviewed_workspace_billing_market(p_brand,review.owner_id) is null
    or exists (select from public.billing_subscriptions where brand_id=p_brand or provider_subscription_id=review.provider_subscription_id)
    or exists (select from public.billing_orders where brand_id=p_brand)
    or exists (select from public.ai_wallet_recharges where brand_id=p_brand)
    or exists (select from public.ai_credit_ledger where brand_id=p_brand)
    or exists (select from public.ai_credit_accounts where brand_id=p_brand and (available_subpaise>0 or reserved_subpaise>0))
    or exists (select from public.ai_trial_limits where brand_id=p_brand and (access_mode='internal' or (enabled and ends_at>clock_timestamp())))
  then return jsonb_build_object('status','review_unavailable'); end if;

  select * into setup_claim from teviq_billing_private.regional_mandate_setup_claims
    where business_id=contract.business_id and first_debit_hours=72 for share;
  if found then
    if (setup_claim.request_id,setup_claim.brand_id,setup_claim.provider_subscription_id,setup_claim.setup_at)
      is distinct from (review.setup_request_id,review.brand_id,review.provider_subscription_id,review.setup_at)
      or setup_claim.evidence->>'ownerId' is distinct from review.owner_id
      or setup_claim.evidence->>'contractRequestId' is distinct from contract.request_id::text
      or setup_claim.evidence#>>'{contractTerms,providerPlanId}' is distinct from contract.provider_plan_id
      or (setup_claim.evidence#>>'{consentTerms,authorizationMinor}')::integer is distinct from review.authorization_minor
      or (setup_claim.evidence#>>'{consentTerms,taxMinor}')::integer is distinct from review.tax_minor
      or setup_claim.evidence->>'taxReviewReference' is distinct from review.tax_review_reference
    then return jsonb_build_object('status','review_unavailable'); end if;
    debit_hours := setup_claim.first_debit_hours;
  elsif review.setup_request_id is not null then
    return jsonb_build_object('status','review_unavailable');
  end if;

  select expires_at into plan_expires_at from teviq_billing_private.regional_credit_test_plan_attestations
    where provider_plan_id=contract.provider_plan_id and commercial_version=contract.commercial_version
      and withdrawn_at is null and verified_at<=clock_timestamp() for share;
  now_at := clock_timestamp();
  net_minor := (contract.terms->>'amountMinor')::bigint;
  if not found or plan_expires_at is null or least(plan_expires_at,review.expires_at,review.setup_at+make_interval(hours=>debit_hours))<=now_at
    or review.withdrawn_at is not null or review.authorized_at>now_at or net_minor+review.tax_minor>2147483647
  then return jsonb_build_object('status','review_unavailable'); end if;

  return jsonb_build_object('status','ready','review',jsonb_build_object(
    'reviewId',review.id,'businessId',business.id,'ownerId',review.owner_id,'providerSubscriptionId',review.provider_subscription_id,
    'providerCustomerId',review.provider_customer_id,'providerPlanId',contract.provider_plan_id,'commercialVersion',contract.commercial_version,
    'currency',review.currency,'netMinor',net_minor,'taxMinor',review.tax_minor,'totalMinor',net_minor+review.tax_minor,
    'authorizationPaymentId',review.authorization_payment_id,'authorizationOrderId',review.authorization_order_id,
    'authorizationMinor',review.authorization_minor,'setupAt',review.setup_at,'authorizedAt',review.authorized_at,
    'firstDebitAt',review.setup_at+make_interval(hours=>debit_hours),'expiresAt',least(plan_expires_at,review.expires_at,review.setup_at+make_interval(hours=>debit_hours)),
    'consentReference',review.consent_reference,'authorizationReference',review.authorization_reference,'taxReviewReference',review.tax_review_reference
  ) || case debit_hours when 72 then
    jsonb_build_object('setupRequestId',setup_claim.request_id,'firstDebitHoursFromSetup',debit_hours)
  else '{}'::jsonb end);
end;
$$;
