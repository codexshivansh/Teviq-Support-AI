-- Website funding reuses the shared allowance, prepaid journal and receipt
-- identity. The opaque financial operation survives erasable widget state.
alter table teviq_billing_private.regional_funded_admissions
  alter column inbox_id drop not null,
  drop constraint regional_funded_admissions_channel_check,
  add constraint regional_funded_admission_channel_scope_check check (
    (channel in ('whatsapp','instagram') and inbox_id is not null)
    or (channel='widget' and inbox_id is null and reservation_id=reply_operation_id)
  );
alter table teviq_billing_private.regional_website_widget_operations add column bootstrap_before timestamptz
  check (isfinite(bootstrap_before) and bootstrap_before>verified_at
    and bootstrap_before<=verified_at+interval '2 minutes');

create or replace function teviq_billing_private.consume_regional_website_bootstrap(
  p_brand text,p_installation uuid,p_revision integer,p_origin text,p_session_fingerprint bytea,p_proof_digest bytea
) returns jsonb language plpgsql volatile set search_path='' as $$
declare
  reviewed_issuer text;
  proof teviq_billing_private.regional_website_bootstrap_proofs%rowtype;
  observed_at timestamptz;
begin
  if octet_length(p_session_fingerprint) is distinct from 32 or octet_length(p_proof_digest) is distinct from 32
  then return null; end if;
  reviewed_issuer := teviq_billing_private.lock_regional_website_installation(p_brand,p_installation,p_revision,p_origin);
  if reviewed_issuer is null then return null; end if;
  select * into proof from teviq_billing_private.regional_website_bootstrap_proofs
    where proof_digest=p_proof_digest and installation_id=p_installation and revision=p_revision
      and issuer_id=reviewed_issuer and session_fingerprint=p_session_fingerprint for update;
  if not found or proof.consumed_at is not null then return null; end if;
  observed_at := clock_timestamp();
  if observed_at>=proof.expires_at then return null; end if;

  update teviq_billing_private.regional_website_bootstrap_proofs set consumed_at=observed_at,session_fingerprint=null
    where proof_digest=p_proof_digest;
  return jsonb_build_object('brandId',p_brand,'installationId',p_installation,'revision',p_revision,
    'approvedOrigin',p_origin,'verifiedAt',observed_at,'bootstrapBefore',proof.expires_at);
end;
$$;

create or replace function teviq_billing_private.bind_regional_website_widget_operation(
  p_brand text,p_installation uuid,p_revision integer,p_origin text,p_session_version integer,
  p_session_fingerprint bytea,p_customer text,p_expires_at timestamptz,p_request uuid,p_request_fingerprint text,
  p_bootstrap_proof_digest bytea
) returns jsonb language plpgsql volatile set search_path='' as $$
declare
  existing teviq_billing_private.widget_chat_operations%rowtype;
  binding teviq_billing_private.regional_website_widget_operations%rowtype;
  evidence jsonb;
  observed_at timestamptz;
  new_operation_id uuid;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_session_version is distinct from 3
    or octet_length(p_session_fingerprint) is distinct from 32
    or p_customer is null or p_customer !~ '^widget_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    or p_request is null or p_request_fingerprint is null or p_request_fingerprint !~ '^[0-9a-f]{64}$'
    or p_expires_at is null or not isfinite(p_expires_at)
  then return jsonb_build_object('state','unavailable'); end if;

  -- The existing support erasure takes this workspace lock before redacting
  -- data. Legacy requests take its shared lock before writing operations.
  perform 1 from public.brands where id=p_brand and is_active and id<>'teviq' for update;
  if not found or teviq_billing_private.lock_regional_website_installation(
    p_brand,p_installation,p_revision,p_origin) is null
  then return jsonb_build_object('state','unavailable'); end if;

  observed_at := clock_timestamp();
  if p_expires_at<=observed_at or p_expires_at>observed_at+interval '24 hours'
  then return jsonb_build_object('state','unavailable'); end if;
  if exists (select from teviq_billing_private.erased_widget_sessions
    where brand_id=p_brand and customer_digest=sha256(convert_to(p_customer,'UTF8')) and expires_at>observed_at)
  then return jsonb_build_object('state','erased'); end if;

  select * into existing from teviq_billing_private.widget_chat_operations
    where brand_id=p_brand and customer_id=p_customer and request_id=p_request for update;
  if found then
    if (existing.regional_session_version,existing.expires_at,existing.request_fingerprint)
      is distinct from (3,p_expires_at,p_request_fingerprint)
    then return jsonb_build_object('state','conflict'); end if;
    select * into binding from teviq_billing_private.regional_website_widget_operations
      where operation_id=existing.id for share;
    if not found or (binding.installation_id,binding.installation_revision,binding.session_fingerprint)
      is distinct from (p_installation,p_revision,p_session_fingerprint)
    then return jsonb_build_object('state','conflict'); end if;
    if p_bootstrap_proof_digest is not null or p_expires_at<=clock_timestamp()
    then return jsonb_build_object('state','unavailable'); end if;
    return jsonb_build_object('state','recover_only','id',existing.id);
  end if;

  if octet_length(p_bootstrap_proof_digest) is distinct from 32 or exists (
    select from teviq_billing_private.regional_website_widget_operations where session_fingerprint=p_session_fingerprint
  ) then return jsonb_build_object('state','unavailable'); end if;

  begin
    evidence := teviq_billing_private.consume_regional_website_bootstrap(
      p_brand,p_installation,p_revision,p_origin,p_session_fingerprint,p_bootstrap_proof_digest
    );
    if evidence is null then return jsonb_build_object('state','unavailable'); end if;
    observed_at := clock_timestamp();
    if p_expires_at<=observed_at or (evidence->>'bootstrapBefore')::timestamptz<=observed_at then
      raise exception using errcode='RWO01',message='session_expired_before_binding';
    end if;
    insert into teviq_billing_private.widget_chat_operations(
      brand_id,customer_id,request_id,request_fingerprint,expires_at,regional_session_version
    ) values (p_brand,p_customer,p_request,p_request_fingerprint,p_expires_at,3) returning id into new_operation_id;
    insert into teviq_billing_private.regional_website_widget_operations(
      operation_id,installation_id,installation_revision,session_fingerprint,verified_at,bootstrap_before
    ) values (new_operation_id,p_installation,p_revision,p_session_fingerprint,(evidence->>'verifiedAt')::timestamptz,
      (evidence->>'bootstrapBefore')::timestamptz);
    return jsonb_build_object('state','started','id',new_operation_id);
  exception when sqlstate 'RWO01' then
    return jsonb_build_object('state','unavailable');
  end;
end;
$$;

-- The Website operation has no inbox worker. The private caller proves the
-- exact signed v3 session first, then uses its single durable operation ID.
create function teviq_billing_private.lock_regional_website_execution(
  p_brand text,p_operation uuid,p_session_fingerprint bytea,p_processing_only boolean
) returns jsonb language plpgsql volatile set search_path='' as $$
declare
  binding teviq_billing_private.regional_website_widget_operations%rowtype;
  operation teviq_billing_private.widget_chat_operations%rowtype;
  origin text;
  paused boolean;
  execution_before timestamptz;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_brand is null or p_brand='teviq'
    or p_operation is null or octet_length(p_session_fingerprint) is distinct from 32 or p_processing_only is null
  then return null; end if;

  perform 1 from public.brands where id=p_brand and is_active for update;
  if not found then return null; end if;
  select * into operation from teviq_billing_private.widget_chat_operations
    where id=p_operation and brand_id=p_brand and regional_session_version=3 for update;
  if not found or (p_processing_only and operation.response is not null) then return null; end if;
  select * into binding from teviq_billing_private.regional_website_widget_operations
    where operation_id=p_operation and session_fingerprint=p_session_fingerprint for share;
  if not found or binding.bootstrap_before is null then return null; end if;
  select approved_origin into origin from teviq_billing_private.regional_website_installation_revisions
    where installation_id=binding.installation_id and revision=binding.installation_revision;
  if not found or teviq_billing_private.lock_regional_website_installation(
    p_brand,binding.installation_id,binding.installation_revision,origin) is null
  then return null; end if;
  if exists (select from teviq_billing_private.erased_widget_sessions erased
    where erased.brand_id=p_brand and erased.customer_digest=sha256(convert_to(operation.customer_id,'UTF8'))
      and erased.expires_at>clock_timestamp())
  then return null; end if;
  begin
    select handoff.paused into paused from public.conversation_handoffs handoff
      where handoff.brand_id=p_brand and handoff.channel='widget' and handoff.customer_id=operation.customer_id
      for share nowait;
  exception when lock_not_available then return null;
  end;
  if paused then return null; end if;
  execution_before := case when p_processing_only then least(operation.expires_at,binding.bootstrap_before)
    else operation.expires_at end;
  if execution_before<=clock_timestamp() then return null; end if;
  return jsonb_build_object('operationId',p_operation,'executionBefore',execution_before);
end;
$$;

create function teviq_billing_private.admit_regional_active_paid(
  p_reservation uuid,p_brand text,p_currency text,p_channel text,p_model text,p_max_tokens integer,
  p_global_daily_max integer,p_inbox bigint,p_worker uuid,p_operation uuid,p_allow_prepaid boolean,p_website_session bytea
) returns text language plpgsql volatile set search_path='' as $$
declare
  prior record;
  billing jsonb;
  execution jsonb;
  safety jsonb;
  cycle_payment_id text;
  contract_request_id uuid;
  observed_at timestamptz;
  finish_before timestamptz;
  safety_day date;
  daily_calls bigint;
  daily_tokens numeric;
  included_tokens integer;
  prepaid_tokens integer;
  rate_version text;
  rate_per_token integer;
  cap jsonb;
  owner_day date;
  owner_day_start timestamptz;
  owner_day_end timestamptz;
  day_spent numeric;
  cycle_spent numeric;
  request_cost numeric;
  remaining bigint;
  principal bigint;
  takes bigint;
  lot_id uuid;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_brand is null or p_brand='teviq'
    or p_reservation is null or p_worker is null or p_operation is null
    or p_currency is null or p_currency not in ('INR','USD')
    or p_channel is null or p_channel not in ('whatsapp','instagram','widget')
    or (p_channel='widget' and (p_inbox is not null or p_worker is distinct from p_operation
      or p_reservation is distinct from p_operation or octet_length(p_website_session) is distinct from 32))
    or (p_channel<>'widget' and (p_inbox is null or p_website_session is not null))
    or p_model is null or p_model !~ '^[A-Za-z0-9][A-Za-z0-9_./:-]{0,127}$'
    or p_max_tokens is null or p_max_tokens<=0 or p_global_daily_max is null or p_global_daily_max<=0 or p_allow_prepaid is null
  then return 'invalid_admission'; end if;

  perform pg_advisory_xact_lock(71224701);
  select admission.*,event.model,event.brand_id as usage_brand into prior
    from teviq_billing_private.regional_funded_admissions admission
    join public.ai_usage_events event on event.id=admission.reservation_id
    where admission.reservation_id=p_reservation or admission.inbox_id=p_inbox
      or admission.reply_operation_id=p_operation
    order by (admission.reservation_id=p_reservation) desc limit 1;
  if found then
    if (prior.funding_mode='paid_included' or (p_allow_prepaid and prior.funding_mode='paid_included_prepaid'))
      and (prior.reservation_id,prior.brand_id,prior.usage_brand,prior.channel,prior.model,
        prior.currency,prior.inbox_id,prior.reply_operation_id,prior.maximum_tokens) is not distinct from
      (p_reservation,p_brand,p_brand,p_channel,p_model,p_currency,p_inbox,p_operation,p_max_tokens)
    then return 'recover_only'; end if;
    return 'admission_conflict';
  end if;

  if exists (select from public.ai_usage_events where id=p_reservation)
    or exists (select from public.ai_wallet_reservations where id=p_reservation
      or (brand_id=p_brand and channel=p_channel and chat_operation_id=p_operation))
  then return 'admission_conflict'; end if;

  billing := teviq_billing_private.resolve_signed_regional_paid_included_allowance(p_brand,p_currency,p_channel);
  if billing is null then return 'paid_ineligible'; end if;

  -- Own only an exclusively regional workspace under its current lock.
  -- An unattributed pending legacy event cannot be shown disjoint from the inbox.
  if public.billing_channel_allowed(p_brand,p_channel) is distinct from false
    or public.billing_grace_eligible(p_brand,p_channel) is distinct from false
    or exists (select from public.ai_usage_events event
      where event.brand_id=p_brand and event.status in ('reserved','unknown')
        and not exists (select from teviq_billing_private.regional_funded_admissions admission
          where admission.reservation_id=event.id))
  then return 'funding_history_requires_review'; end if;

  if p_channel='widget' then
    execution := teviq_billing_private.lock_regional_website_execution(p_brand,p_operation,p_website_session,true);
  else
    execution := teviq_billing_private.resolve_regional_meta_execution_evidence(
      p_brand,p_channel,p_inbox,p_worker,p_operation
    );
  end if;
  if execution is null then return 'execution_ineligible'; end if;
  cycle_payment_id := billing->>'paidCyclePaymentId';
  contract_request_id := (billing->>'contractRequestId')::uuid;
  safety := teviq_billing_private.resolve_regional_paid_daily_safety(p_brand,p_currency,contract_request_id,cycle_payment_id);
  if safety is null then return 'access_disabled'; end if;

  observed_at := clock_timestamp();
  safety_day := (observed_at at time zone 'Asia/Kolkata')::date;
  finish_before := least(
    (billing->>'evidenceBefore')::timestamptz,(execution->>'executionBefore')::timestamptz,
    (safety_day+1)::timestamp at time zone 'Asia/Kolkata'
  );
  if finish_before<=observed_at then return 'admission_deadline_passed'; end if;
  select count(*),coalesce(sum(coalesce(event.total_tokens,event.reserved_tokens)),0)
    into daily_calls,daily_tokens from public.ai_usage_events event
    where event.brand_id=p_brand and event.usage_day=safety_day;
  if daily_calls>=(safety->>'maxCallsPerDay')::integer
    or daily_tokens+p_max_tokens>(safety->>'maxTokensPerDay')::integer
  then return 'brand_limit'; end if;
  select coalesce(sum(coalesce(event.total_tokens,event.reserved_tokens)),0)
    into daily_tokens from public.ai_usage_events event where event.usage_day=safety_day
    and not (event.brand_id='teviq' and exists (
      select from public.ai_trial_limits where brand_id='teviq' and access_mode='internal'
    ));
  if daily_tokens+p_max_tokens>p_global_daily_max then return 'global_limit'; end if;

  included_tokens := least(p_max_tokens,(billing->>'includedAllowanceTokens')::bigint
    - teviq_billing_private.sum_regional_paid_included_commitments(cycle_payment_id));
  if included_tokens<0 then return 'funding_history_requires_review'; end if;
  prepaid_tokens := p_max_tokens-included_tokens;
  if prepaid_tokens>0 and not p_allow_prepaid then return 'insufficient_included_tokens'; end if;
  rate_version := case p_currency when 'INR' then 'credit-recharge-inr-v2' else 'credit-recharge-usd-v1' end;
  rate_per_token := case p_currency when 'INR' then 20000 else 399 end;

  if prepaid_tokens>0 then
    if exists (
      select from teviq_billing_private.regional_prepaid_allocations allocation
      join teviq_billing_private.regional_prepaid_orders issued on issued.id=allocation.order_id
      left join teviq_billing_private.regional_funded_admissions admission on admission.reservation_id=allocation.reservation_id
      where issued.brand_id=p_brand and (admission.reservation_id is null
        or (admission.brand_id,admission.currency) is distinct from (issued.brand_id,issued.currency))
    ) then return 'funding_history_requires_review'; end if;
    cap := teviq_billing_private.lock_regional_paid_usage_cap_policy(p_brand,contract_request_id,p_currency,rate_version);
    if coalesce(cap->>'status','') not in ('configured','disabled','unconfigured')
    then return 'cap_policy_unavailable'; end if;

    if cap->>'dailyCapSubminor' is not null then
      owner_day := (observed_at at time zone (cap->>'businessTimezone'))::date;
      owner_day_start := owner_day::timestamp at time zone (cap->>'businessTimezone');
      owner_day_end := (owner_day+1)::timestamp at time zone (cap->>'businessTimezone');
      finish_before := least(finish_before,owner_day_end);
    end if;
    select commitments.day_spent, commitments.cycle_spent into day_spent,cycle_spent
      from teviq_billing_private.read_regional_prepaid_cap_commitments(
        p_brand,p_currency,cycle_payment_id,owner_day_start,owner_day_end
      ) commitments;
    request_cost := prepaid_tokens::numeric*rate_per_token;
    if day_spent+request_cost>(cap->>'dailyCapSubminor')::bigint then return 'daily_spending_cap'; end if;
    if cycle_spent+request_cost>(cap->>'cycleCapSubminor')::bigint then return 'cycle_spending_cap'; end if;
  end if;

  -- An expired deadline or a short second lot rolls back every hold and the
  -- daily usage event. Grace never enters this active-paid transaction.
  begin
    insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,reserved_tokens,created_at)
    values(p_reservation,p_brand,safety_day,p_channel,p_model,p_max_tokens,observed_at);
    remaining := prepaid_tokens;
    if remaining>0 then
      for lot_id in
        select issued.id from teviq_billing_private.regional_prepaid_orders issued
        join teviq_billing_private.regional_prepaid_credits credit on credit.order_id=issued.id
        where issued.brand_id=p_brand and issued.currency=p_currency order by issued.id
      loop
        principal := teviq_billing_private.lock_regional_prepaid_funding_lot(p_brand,p_currency,lot_id);
        if principal is null then continue; end if;
        takes := least(remaining,principal-teviq_billing_private.sum_effective_regional_prepaid_commitments(lot_id));
        if takes<=0 then continue; end if;
        if teviq_billing_private.hold_regional_prepaid_tokens(p_brand,p_currency,p_reservation,lot_id,takes)
          is distinct from 'held'
        then raise exception 'Unexpected regional prepaid allocation result'; end if;
        remaining := remaining-takes;
        exit when remaining=0;
      end loop;
      if remaining<>0 then raise exception using errcode='TRP01',message='insufficient_prepaid_tokens'; end if;
    end if;

    observed_at := clock_timestamp();
    if observed_at>=finish_before then raise exception using errcode='TRP01',message='admission_deadline_passed'; end if;
    insert into teviq_billing_private.regional_funded_admissions(
      reservation_id,brand_id,currency,channel,contract_request_id,paid_cycle_payment_id,cap_policy_request_id,
      inbox_id,reply_operation_id,usage_price_version,rate_subminor_per_token,maximum_tokens,
      admitted_at,execution_before,funding_mode,included_hold_tokens
    ) values (
      p_reservation,p_brand,p_currency,p_channel,contract_request_id,cycle_payment_id,(cap->>'requestId')::uuid,
      p_inbox,p_operation,rate_version,rate_per_token,p_max_tokens,observed_at,finish_before,
      case when prepaid_tokens=0 then 'paid_included' else 'paid_included_prepaid' end,
      case when prepaid_tokens>0 then included_tokens end
    );
    return 'reserved';
  exception when sqlstate 'TRP01' then
    return sqlerrm;
  end;
end;
$$;

create function teviq_billing_private.admit_regional_prepaid_grace(
  p_reservation uuid,p_brand text,p_currency text,p_channel text,p_model text,p_max_tokens integer,
  p_global_daily_max integer,p_inbox bigint,p_worker uuid,p_operation uuid,p_website_session bytea
) returns text language plpgsql volatile set search_path = ''
as $$
declare
  prior record;
  billing jsonb;
  execution jsonb;
  cap jsonb;
  safety jsonb;
  paid_cycle teviq_billing_private.regional_paid_cycles%rowtype;
  price_version text;
  token_rate integer;
  observed_at timestamptz;
  finish_before timestamptz;
  safety_day date;
  owner_day date;
  cap_timezone text;
  owner_day_start timestamptz;
  owner_day_end timestamptz;
  day_spent numeric;
  cycle_spent numeric;
  request_cost numeric;
  daily_calls bigint;
  daily_tokens numeric;
  lot_id uuid;
  principal bigint;
  takes bigint;
  remaining bigint;
begin
  if current_setting('transaction_isolation') <> 'read committed' or p_brand is null or p_brand='teviq'
    or p_reservation is null or p_worker is null or p_operation is null
    or p_currency is null or p_currency not in ('INR','USD')
    or p_channel is null or p_channel not in ('whatsapp','instagram','widget')
    or (p_channel='widget' and (p_inbox is not null or p_worker is distinct from p_operation
      or p_reservation is distinct from p_operation or octet_length(p_website_session) is distinct from 32))
    or (p_channel<>'widget' and (p_inbox is null or p_website_session is not null))
    or p_model is null or p_model !~ '^[A-Za-z0-9][A-Za-z0-9_./:-]{0,127}$'
    or p_max_tokens is null or p_max_tokens<=0 or p_global_daily_max is null or p_global_daily_max<=0
  then return 'invalid_admission'; end if;

  -- Maintain the legacy shared token budget lock before the workspace lock.
  perform pg_advisory_xact_lock(71224701);
  select admission.*,event.model,event.brand_id as usage_brand into prior
    from teviq_billing_private.regional_funded_admissions admission
    join public.ai_usage_events event on event.id=admission.reservation_id
    where admission.reservation_id=p_reservation or admission.inbox_id=p_inbox
      or admission.reply_operation_id=p_operation
    order by (admission.reservation_id=p_reservation) desc limit 1;
  if found then
    if prior.funding_mode='prepaid_grace' and (prior.reservation_id,prior.brand_id,prior.usage_brand,prior.channel,prior.model,prior.currency,
        prior.inbox_id,prior.reply_operation_id,prior.maximum_tokens) is not distinct from
      (p_reservation,p_brand,p_brand,p_channel,p_model,p_currency,p_inbox,p_operation,p_max_tokens)
    then return 'recover_only'; end if;
    return 'admission_conflict';
  end if;
  if exists (select from public.ai_usage_events where id=p_reservation)
    or exists (select from public.ai_wallet_reservations where id=p_reservation)
  then return 'admission_conflict'; end if;

  billing := teviq_billing_private.resolve_signed_regional_ai_grace(p_brand,p_currency,p_channel);
  if billing is null then return 'grace_ineligible'; end if;
  if p_channel='widget' then
    execution := teviq_billing_private.lock_regional_website_execution(p_brand,p_operation,p_website_session,true);
  else
    execution := teviq_billing_private.resolve_regional_meta_execution_evidence(
      p_brand,p_channel,p_inbox,p_worker,p_operation
    );
  end if;
  if execution is null then return 'execution_ineligible'; end if;
  finish_before := least((billing->>'evidenceBefore')::timestamptz,(execution->>'executionBefore')::timestamptz);
  select * into strict paid_cycle from teviq_billing_private.regional_paid_cycles
    where payment_id=billing->>'paidCyclePaymentId';
  safety := teviq_billing_private.resolve_regional_paid_daily_safety(
    p_brand,p_currency,(billing->>'contractRequestId')::uuid,paid_cycle.payment_id
  );
  if safety is null then return 'access_disabled'; end if;

  price_version := case p_currency when 'INR' then 'credit-recharge-inr-v2' else 'credit-recharge-usd-v1' end;
  token_rate := case p_currency when 'INR' then 20000 else 399 end;
  cap := teviq_billing_private.lock_regional_paid_usage_cap_policy(
    p_brand,(billing->>'contractRequestId')::uuid,p_currency,price_version
  );
  if cap is null or coalesce(cap->>'status','') not in ('configured','disabled','unconfigured') then return 'cap_policy_unavailable'; end if;

  observed_at := clock_timestamp();
  if finish_before<=observed_at then return 'admission_deadline_passed'; end if;
  safety_day := (observed_at at time zone 'Asia/Kolkata')::date;
  select count(*),coalesce(sum(coalesce(event.total_tokens,event.reserved_tokens)),0)
    into daily_calls,daily_tokens from public.ai_usage_events event
    where event.brand_id=p_brand and event.usage_day=safety_day;
  if daily_calls>=(safety->>'maxCallsPerDay')::integer
    or daily_tokens+p_max_tokens>(safety->>'maxTokensPerDay')::integer
  then return 'brand_limit'; end if;
  select coalesce(sum(coalesce(event.total_tokens,event.reserved_tokens)),0)
    into daily_tokens from public.ai_usage_events event where event.usage_day=safety_day
    and not (event.brand_id='teviq' and exists (
      select from public.ai_trial_limits where brand_id='teviq' and access_mode='internal'
    ));
  if daily_tokens+p_max_tokens>p_global_daily_max then return 'global_limit'; end if;

  -- An unparented allocation cannot be assigned to a currency accounting
  -- period. A coexisting legacy reservation also needs a reviewed bridge.
  if exists (
    select from teviq_billing_private.regional_prepaid_allocations allocation
    join teviq_billing_private.regional_prepaid_orders issued on issued.id=allocation.order_id
    left join teviq_billing_private.regional_funded_admissions admission on admission.reservation_id=allocation.reservation_id
    where issued.brand_id=p_brand and (admission.reservation_id is null or
      (admission.brand_id,admission.currency) is distinct from (issued.brand_id,issued.currency))
  ) or exists (select from public.ai_wallet_reservations where brand_id=p_brand)
  then return 'funding_history_requires_review'; end if;

  if cap->>'dailyCapSubminor' is not null then cap_timezone := cap->>'businessTimezone'; end if;
  owner_day := (observed_at at time zone cap_timezone)::date;
  owner_day_start := owner_day::timestamp at time zone cap_timezone;
  owner_day_end := (owner_day+1)::timestamp at time zone cap_timezone;
  select commitments.day_spent,commitments.cycle_spent into day_spent,cycle_spent
    from teviq_billing_private.read_regional_prepaid_cap_commitments(
      p_brand,p_currency,paid_cycle.payment_id,owner_day_start,owner_day_end
    ) commitments;
  request_cost := p_max_tokens::numeric*token_rate;
  if day_spent+request_cost>(cap->>'dailyCapSubminor')::bigint then return 'daily_spending_cap'; end if;
  if cycle_spent+request_cost>(cap->>'cycleCapSubminor')::bigint then return 'cycle_spending_cap'; end if;

  -- Preserve the daily event on success only. Any expected denial after the
  -- first write rolls back every allocated lot with the event.
  begin
    insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,reserved_tokens,created_at)
    values(p_reservation,p_brand,safety_day,p_channel,p_model,p_max_tokens,observed_at);
    remaining := p_max_tokens;
    for lot_id in
      select issued.id from teviq_billing_private.regional_prepaid_orders issued
      join teviq_billing_private.regional_prepaid_credits credit on credit.order_id=issued.id
      where issued.brand_id=p_brand and issued.currency=p_currency
      order by issued.id
    loop
      principal := teviq_billing_private.lock_regional_prepaid_funding_lot(p_brand,p_currency,lot_id);
      if principal is null then continue; end if;
      select least(remaining,principal-teviq_billing_private.sum_effective_regional_prepaid_commitments(lot_id))::bigint
        into takes;
      if takes<=0 then continue; end if;
      if teviq_billing_private.hold_regional_prepaid_tokens(p_brand,p_currency,p_reservation,lot_id,takes)
        is distinct from 'held'
      then raise exception 'Unexpected regional prepaid allocation result'; end if;
      remaining := remaining-takes;
      exit when remaining=0;
    end loop;
    if remaining<>0 then raise exception using errcode='TRP01',message='insufficient_prepaid_tokens'; end if;

    observed_at := clock_timestamp();
    if observed_at>=finish_before or (observed_at at time zone 'Asia/Kolkata')::date<>safety_day
      or (cap_timezone is not null and (observed_at at time zone cap_timezone)::date<>owner_day)
    then raise exception using errcode='TRP01',message='admission_deadline_passed'; end if;
    insert into teviq_billing_private.regional_funded_admissions(
      reservation_id,brand_id,currency,channel,contract_request_id,paid_cycle_payment_id,signed_renewal_digest,
      cap_policy_request_id,inbox_id,reply_operation_id,usage_price_version,rate_subminor_per_token,maximum_tokens,
      admitted_at,execution_before
    ) values (
      p_reservation,p_brand,p_currency,p_channel,(billing->>'contractRequestId')::uuid,paid_cycle.payment_id,
      billing->>'signedRenewalDigest',(cap->>'requestId')::uuid,p_inbox,p_operation,price_version,token_rate,p_max_tokens,
      observed_at,finish_before
    );
    return 'reserved';
  exception when sqlstate 'TRP01' then
    return sqlerrm;
  end;
end;
$$;

create function teviq_billing_private.claim_regional_groq_dispatch_for_channel(p_brand text,p_reservation uuid,p_worker uuid,p_website_session bytea)
returns jsonb language plpgsql volatile set search_path='' as $$
declare
  admission teviq_billing_private.regional_funded_admissions%rowtype;
  usage_event public.ai_usage_events%rowtype;
  allocation teviq_billing_private.regional_prepaid_allocations%rowtype;
  dispatch teviq_billing_private.regional_groq_dispatches%rowtype;
  billing jsonb;
  included_only boolean;
  execution jsonb;
  safety jsonb;
  cap jsonb;
  daily_calls bigint;
  daily_tokens numeric;
  tokens numeric := 0;
  observed_at timestamptz;
  dispatch_before_at timestamptz;
  cap_timezone text;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_reservation is null or p_worker is null
  then return jsonb_build_object('status','dispatch_unavailable'); end if;

  -- Match admission's shared budget lock before taking any workspace lock.
  perform pg_advisory_xact_lock(71224701);
  perform 1 from public.brands where id=p_brand and is_active and id<>'teviq' for update;
  if not found then return jsonb_build_object('status','dispatch_unavailable'); end if;
  select * into admission from teviq_billing_private.regional_funded_admissions
    where reservation_id=p_reservation and brand_id=p_brand for share;
  if not found or (admission.channel='widget' and (p_worker is distinct from admission.reply_operation_id
      or octet_length(p_website_session) is distinct from 32))
    or (admission.channel<>'widget' and p_website_session is not null)
  then return jsonb_build_object('status','dispatch_unavailable'); end if;
  select * into dispatch from teviq_billing_private.regional_groq_dispatches where reservation_id=p_reservation;
  if found then
    return jsonb_build_object('status',case when dispatch.worker_id=p_worker then 'recover_only' else 'dispatch_unavailable' end);
  end if;

  included_only := admission.funding_mode='paid_included';
  if admission.funding_mode in ('paid_included','paid_included_prepaid') then
    billing := teviq_billing_private.resolve_signed_regional_paid_included_allowance(
      p_brand,admission.currency,admission.channel
    );
    if public.billing_channel_allowed(p_brand,admission.channel) is distinct from false
      or public.billing_grace_eligible(p_brand,admission.channel) is distinct from false
      or exists (select from public.ai_wallet_reservations
        where brand_id=p_brand and channel=admission.channel and chat_operation_id=admission.reply_operation_id)
      or exists (select from public.ai_usage_events event
        where event.brand_id=p_brand and event.status in ('reserved','unknown')
          and not exists (select from teviq_billing_private.regional_funded_admissions sealed
            where sealed.reservation_id=event.id))
    then return jsonb_build_object('status','dispatch_unavailable'); end if;
  elsif admission.funding_mode='prepaid_grace' then
    billing := teviq_billing_private.resolve_signed_regional_ai_grace(p_brand,admission.currency,admission.channel);
  else
    return jsonb_build_object('status','dispatch_unavailable');
  end if;
  if billing is null or (billing->>'contractRequestId',billing->>'paidCyclePaymentId',billing->>'signedRenewalDigest')
    is distinct from (admission.contract_request_id::text,admission.paid_cycle_payment_id,admission.signed_renewal_digest)
  then return jsonb_build_object('status','dispatch_unavailable'); end if;
  if admission.channel='widget' then
    execution := teviq_billing_private.lock_regional_website_execution(
      p_brand,admission.reply_operation_id,p_website_session,true
    );
  else
    execution := teviq_billing_private.resolve_regional_meta_execution_evidence(
      p_brand,admission.channel,admission.inbox_id,p_worker,admission.reply_operation_id
    );
  end if;
  safety := teviq_billing_private.resolve_regional_paid_daily_safety(
    p_brand,admission.currency,admission.contract_request_id,admission.paid_cycle_payment_id
  );
  if execution is null or safety is null then return jsonb_build_object('status','dispatch_unavailable'); end if;
  if not included_only then
    cap := teviq_billing_private.lock_regional_paid_usage_cap_policy(
      p_brand,admission.contract_request_id,admission.currency,admission.usage_price_version
    );
    if cap is null or (cap->>'requestId')::uuid is distinct from admission.cap_policy_request_id
    then return jsonb_build_object('status','dispatch_unavailable'); end if;
  end if;

  select * into usage_event from public.ai_usage_events where id=p_reservation and brand_id=p_brand for update;
  if not found or usage_event.status<>'reserved' or
    (usage_event.channel,usage_event.reserved_tokens) is distinct from (admission.channel,admission.maximum_tokens)
    or exists (select from public.ai_wallet_reservations where id=p_reservation)
    or exists (select from teviq_billing_private.groq_receipt_identities where reservation_id=p_reservation)
  then return jsonb_build_object('status','dispatch_unavailable'); end if;
  for allocation in select * from teviq_billing_private.regional_prepaid_allocations
    where reservation_id=p_reservation order by order_id
  loop
    if included_only or allocation.finalized_at is not null or teviq_billing_private.lock_regional_prepaid_funding_lot(
      p_brand,admission.currency,allocation.order_id) is null
    then return jsonb_build_object('status','dispatch_unavailable'); end if;
    tokens := tokens+allocation.held_tokens;
  end loop;
  if not included_only and tokens<>admission.maximum_tokens-coalesce(admission.included_hold_tokens,0)
  then return jsonb_build_object('status','dispatch_unavailable'); end if;

  -- The sealed reservation already contributes one call and its held tokens.
  select count(*),coalesce(sum(coalesce(event.total_tokens,event.reserved_tokens)),0)
    into daily_calls,daily_tokens from public.ai_usage_events event
    where event.brand_id=p_brand and event.usage_day=usage_event.usage_day;
  if daily_calls>(safety->>'maxCallsPerDay')::integer
    or daily_tokens>(safety->>'maxTokensPerDay')::integer
  then return jsonb_build_object('status','dispatch_unavailable'); end if;

  observed_at := clock_timestamp();
  if cap->>'dailyCapSubminor' is not null then cap_timezone := cap->>'businessTimezone'; end if;
  dispatch_before_at := least(
    admission.execution_before,
    (billing->>'evidenceBefore')::timestamptz,
    (execution->>'executionBefore')::timestamptz,
    (usage_event.usage_day+1)::timestamp at time zone 'Asia/Kolkata',
    (((admission.admitted_at at time zone cap_timezone)::date+1)::timestamp at time zone cap_timezone)
  );
  if dispatch_before_at<=observed_at or (observed_at at time zone 'Asia/Kolkata')::date<>usage_event.usage_day
    or (observed_at at time zone cap_timezone)::date<>(admission.admitted_at at time zone cap_timezone)::date
  then return jsonb_build_object('status','dispatch_unavailable'); end if;
  insert into teviq_billing_private.regional_groq_dispatches
    (reservation_id,worker_id,claimed_at,dispatch_before)
  values (p_reservation,p_worker,observed_at,dispatch_before_at) returning * into dispatch;
  return jsonb_build_object('status','claimed','dispatchId',dispatch.dispatch_id,'dispatchBefore',dispatch.dispatch_before);
end;
$$;

-- Existing callers retain their Meta-only signatures and behavior.
create or replace function teviq_billing_private.admit_regional_meta_active_paid(
  p_reservation uuid,p_brand text,p_currency text,p_channel text,p_model text,p_max_tokens integer,
  p_global_daily_max integer,p_inbox bigint,p_worker uuid,p_operation uuid,p_allow_prepaid boolean
) returns text language sql volatile set search_path='' as $$
  select teviq_billing_private.admit_regional_active_paid(p_reservation,p_brand,p_currency,p_channel,p_model,p_max_tokens,
    p_global_daily_max,p_inbox,p_worker,p_operation,p_allow_prepaid,null)
$$;

create or replace function teviq_billing_private.admit_regional_meta_prepaid_grace(
  p_reservation uuid,p_brand text,p_currency text,p_channel text,p_model text,p_max_tokens integer,
  p_global_daily_max integer,p_inbox bigint,p_worker uuid,p_operation uuid
) returns text language sql volatile set search_path='' as $$
  select teviq_billing_private.admit_regional_prepaid_grace(p_reservation,p_brand,p_currency,p_channel,p_model,p_max_tokens,
    p_global_daily_max,p_inbox,p_worker,p_operation,null)
$$;

create or replace function teviq_billing_private.claim_regional_groq_dispatch(p_brand text,p_reservation uuid,p_worker uuid)
returns jsonb language sql volatile set search_path='' as $$
  select teviq_billing_private.claim_regional_groq_dispatch_for_channel(p_brand,p_reservation,p_worker,null)
$$;

-- Enrollment, signed access, full funding and the one-shot dispatch are
-- verified together. An unacknowledged or replayed claim cannot start again.
create function teviq_billing_private.begin_regional_website_funded_call(
  p_brand text,p_operation uuid,p_session_fingerprint bytea,p_model text,
  p_reserved_tokens integer,p_global_daily_max integer
) returns jsonb language plpgsql volatile set search_path='' as $$
declare
  scope jsonb;
  paid jsonb;
  grace jsonb;
  currency text;
  outcome text;
  claim jsonb;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_operation is null
    or octet_length(p_session_fingerprint) is distinct from 32
  then return jsonb_build_object('status','routing_unavailable'); end if;
  perform pg_advisory_xact_lock(71224701);
  scope := teviq_billing_private.read_regional_meta_runtime_scope(p_brand);
  if scope->>'state' is distinct from 'enabled' or scope->>'brandId' is distinct from p_brand
    or teviq_billing_private.lock_regional_website_execution(p_brand,p_operation,p_session_fingerprint,false) is null
  then return jsonb_build_object('status','routing_unavailable'); end if;
  if exists (select from teviq_billing_private.regional_funded_admissions
    where reservation_id=p_operation or reply_operation_id=p_operation)
  then return jsonb_build_object('status','recover_only'); end if;
  currency := scope->>'currency';

  begin
    paid := teviq_billing_private.resolve_signed_regional_paid_included_allowance(p_brand,currency,'widget');
    grace := teviq_billing_private.resolve_signed_regional_ai_grace(p_brand,currency,'widget');
    if paid->>'contractRequestId'=scope->>'contractRequestId' and grace is null then
      outcome := teviq_billing_private.admit_regional_active_paid(p_operation,p_brand,currency,'widget',
        p_model,p_reserved_tokens,p_global_daily_max,null,p_operation,p_operation,true,p_session_fingerprint);
    elsif grace->>'contractRequestId'=scope->>'contractRequestId' and paid is null then
      outcome := teviq_billing_private.admit_regional_prepaid_grace(p_operation,p_brand,currency,'widget',
        p_model,p_reserved_tokens,p_global_daily_max,null,p_operation,p_operation,p_session_fingerprint);
    else
      return jsonb_build_object('status','routing_unavailable');
    end if;
    if outcome is distinct from 'reserved' then return jsonb_build_object('status',outcome); end if;
    claim := teviq_billing_private.claim_regional_groq_dispatch_for_channel(
      p_brand,p_operation,p_operation,p_session_fingerprint
    );
    if claim->>'status' is distinct from 'claimed'
    then raise exception using errcode='RWG01',message='website dispatch unavailable'; end if;
  exception when sqlstate 'RWG01' then
    return jsonb_build_object('status','dispatch_unavailable');
  end;
  return claim || jsonb_build_object('reservationId',p_operation);
end;
$$;

revoke all on function
  teviq_billing_private.lock_regional_website_execution(text,uuid,bytea,boolean),
  teviq_billing_private.admit_regional_active_paid(uuid,text,text,text,text,integer,integer,bigint,uuid,uuid,boolean,bytea),
  teviq_billing_private.admit_regional_prepaid_grace(uuid,text,text,text,text,integer,integer,bigint,uuid,uuid,bytea),
  teviq_billing_private.claim_regional_groq_dispatch_for_channel(text,uuid,uuid,bytea),
  teviq_billing_private.begin_regional_website_funded_call(text,uuid,bytea,text,integer,integer)
  from public,anon,authenticated,service_role;

create or replace function public.finalize_staged_regional_meta_call(
  p_brand text,p_reservation uuid,p_worker uuid,p_dispatch uuid,p_request text,p_completion_id text,
  p_http_status integer,p_prompt integer,p_completion integer,p_total integer,p_model text,p_cached integer,p_reply text
) returns text language plpgsql volatile security definer set search_path='' as $$
declare
  funding_mode text;
  recorded text;
  settled text;
begin
  if current_setting('transaction_isolation')<>'read committed' then return 'settlement_unavailable'; end if;
  perform pg_advisory_xact_lock(71224701);
  select admission.funding_mode into funding_mode from teviq_billing_private.regional_funded_admissions admission
    where admission.reservation_id=p_reservation and admission.brand_id=p_brand
      and admission.channel in ('whatsapp','instagram');
  if not found or teviq_billing_private.read_regional_meta_runtime_scope(p_brand) is null
  then return 'settlement_unavailable'; end if;

  if p_reply is null then
    recorded := teviq_billing_private.record_regional_groq_receipt(p_brand,p_reservation,p_worker,p_dispatch,
      p_request,p_completion_id,p_http_status,p_prompt,p_completion,p_total,p_model,p_cached);
  else
    recorded := teviq_billing_private.record_regional_groq_meta_reply_receipt(p_brand,p_reservation,p_worker,p_dispatch,
      p_request,p_completion_id,p_http_status,p_prompt,p_completion,p_total,p_model,p_cached,p_reply);
  end if;
  if recorded not in ('recorded','already_recorded','reply_proof_unavailable') then return recorded; end if;
  if funding_mode='paid_included' then
    settled := teviq_billing_private.settle_regional_paid_included_usage(p_brand,p_reservation,p_dispatch);
  elsif funding_mode='paid_included_prepaid' then
    settled := teviq_billing_private.settle_regional_paid_split_usage(p_brand,p_reservation,p_dispatch);
  elsif funding_mode='prepaid_grace' then
    settled := teviq_billing_private.settle_regional_groq_usage(p_brand,p_reservation,p_dispatch);
  else
    return 'settlement_unavailable';
  end if;
  return case when recorded='reply_proof_unavailable' then recorded else settled end;
end;
$$;
