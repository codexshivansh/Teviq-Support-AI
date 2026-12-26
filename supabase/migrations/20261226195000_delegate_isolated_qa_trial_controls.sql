-- A staging-only QA operator can access trial records without a platform role
-- or a general workspace scope. The only target is the reviewed synthetic QA.
create table teviq_billing_private.qa_trial_delegations (
  id uuid primary key default gen_random_uuid(),
  brand_id text not null references public.brands(id) check (brand_id='teviq-billing-qa-5b5960340dba'),
  grantor_id text not null references public.platform_team_members(user_id),
  delegate_id text not null check (grantor_id<>delegate_id),
  review_reference text not null check (length(btrim(review_reference)) between 3 and 200),
  granted_at timestamptz not null,
  expires_at timestamptz not null check (expires_at>granted_at and expires_at<=granted_at+interval '2 hours'),
  revoked_at timestamptz,
  unique (brand_id,review_reference)
);

create table teviq_billing_private.qa_trial_delegation_audit (
  id uuid primary key default gen_random_uuid(),
  delegation_id uuid not null references teviq_billing_private.qa_trial_delegations(id),
  delegate_id text not null,
  trial_id uuid not null references teviq_billing_private.regional_trials(id),
  action text not null check (action in ('grant_pilot','adjust_caps')),
  reason text not null check (length(btrim(reason)) between 3 and 240),
  before_caps jsonb,
  after_caps jsonb not null,
  occurred_at timestamptz not null default clock_timestamp()
);

alter table teviq_billing_private.qa_trial_delegations enable row level security;
alter table teviq_billing_private.qa_trial_delegation_audit enable row level security;
revoke all on teviq_billing_private.qa_trial_delegations,teviq_billing_private.qa_trial_delegation_audit
  from public,anon,authenticated,service_role;

create function public.issue_qa_trial_delegation(p_grantor text,p_delegate text,p_reference text)
returns uuid language plpgsql security definer set search_path='' as $$
declare
  workspace constant text := 'teviq-billing-qa-5b5960340dba';
  issued_at timestamptz;
  delegation uuid;
begin
  if p_grantor is null or p_delegate is null or p_grantor=p_delegate
    or not coalesce(length(btrim(p_reference)) between 3 and 200,false)
    or not public.lock_platform_owner_for_wallet_refund(p_grantor)
  then return null; end if;
  perform 1 from public.brands where id=workspace and is_active for update;
  if not found then return null; end if;
  perform 1 from public.client_workspace_owners owner
    join teviq_billing_private.regional_credit_contract_reservations contract
      on (contract.brand_id,contract.workspace_owner_id)=(owner.brand_id,owner.owner_user_id)
    where owner.brand_id=workspace and owner.owner_user_id=p_delegate and contract.currency='INR'
    for share of owner,contract;
  if not found then return null; end if;
  issued_at:=clock_timestamp();
  -- An ambiguous response can recover the same grant but never extend it.
  select id into delegation from teviq_billing_private.qa_trial_delegations
    where brand_id=workspace and review_reference=btrim(p_reference);
  if found then
    return (select id from teviq_billing_private.qa_trial_delegations
      where id=delegation and grantor_id=p_grantor and delegate_id=p_delegate
        and revoked_at is null and expires_at>issued_at);
  end if;
  if exists(select from teviq_billing_private.qa_trial_delegations
      where brand_id=workspace and revoked_at is null and expires_at>issued_at)
  then return null; end if;
  insert into teviq_billing_private.qa_trial_delegations
    (brand_id,grantor_id,delegate_id,review_reference,granted_at,expires_at)
    values(workspace,p_grantor,p_delegate,btrim(p_reference),issued_at,issued_at+interval '90 minutes')
    returning id into delegation;
  return delegation;
end;
$$;

create function public.revoke_qa_trial_delegation(p_grantor text,p_scope uuid)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  if not public.lock_platform_owner_for_wallet_refund(p_grantor) then return false; end if;
  update teviq_billing_private.qa_trial_delegations set revoked_at=clock_timestamp()
    where id=p_scope and grantor_id=p_grantor and revoked_at is null;
  return found;
end;
$$;

create function public.apply_qa_trial_delegation(
  p_delegate text,p_scope uuid,p_action text,p_reason text,p_trial uuid,p_expires_at timestamptz,
  p_tokens bigint,p_cost bigint,p_expected_tokens bigint,p_expected_cost bigint
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  delegation teviq_billing_private.qa_trial_delegations%rowtype;
  trial teviq_billing_private.regional_trials%rowtype;
  result text;
  tallies record;
  previous jsonb;
  checked_at timestamptz;
begin
  if current_setting('transaction_isolation')<>'read committed' then return null; end if;
  select * into delegation from teviq_billing_private.qa_trial_delegations
    where id=p_scope and delegate_id=p_delegate and revoked_at is null and expires_at>clock_timestamp();
  if not found or not public.lock_platform_owner_for_wallet_refund(delegation.grantor_id) then return null; end if;
  perform 1 from public.brands where id=delegation.brand_id and is_active for update;
  if not found then return null; end if;
  select * into delegation from teviq_billing_private.qa_trial_delegations
    where id=p_scope and delegate_id=p_delegate and revoked_at is null and expires_at>clock_timestamp() for share;
  if not found then return null; end if;
  perform 1 from public.client_workspace_owners where brand_id=delegation.brand_id and owner_user_id=p_delegate for share;
  if not found then return null; end if;
  select * into trial from teviq_billing_private.regional_trials
    where brand_id=delegation.brand_id and owner_id=p_delegate for update;
  checked_at:=clock_timestamp();
  if delegation.expires_at<=checked_at then return null; end if;
  if p_action='read' then
    return jsonb_build_object('status','ok','scopeExpiresAt',delegation.expires_at,
      'trial',case when trial.id is not null then jsonb_build_object('id',trial.id,
      'tokenCap',trial.token_cap,'costCapMicrorupees',trial.cost_cap_microrupees,'expiresAt',trial.expires_at) end);
  end if;
  if not coalesce(length(btrim(p_reason)) between 3 and 240,false) then return '{"status":"invalid"}'; end if;

  if p_action='grant_pilot' then
    if p_trial is null or p_expires_at is null or p_expires_at<=checked_at or p_expires_at>delegation.expires_at
    then return '{"status":"invalid"}'; end if;
    -- The active, distinct approver sponsors the pilot under the existing
    -- business eligibility and lifetime guard. Log who performed the action.
    result:=public.grant_reviewed_regional_trial_pilot(
      delegation.brand_id,delegation.grantor_id,p_trial,p_expires_at,btrim(p_reason));
    if result<>'granted' then return jsonb_build_object('status',result); end if;
    select * into strict trial from teviq_billing_private.regional_trials where id=p_trial and brand_id=delegation.brand_id;
  elsif p_action='adjust_caps' then
    if not coalesce(p_tokens between 1 and 500000 and p_cost between 1 and 30000000,false)
    then return '{"status":"invalid"}'; end if;
    if trial.id is null or trial.source<>'manual_pilot' or trial.granted_by<>delegation.grantor_id
      or trial.starts_at<delegation.granted_at or trial.expires_at>delegation.expires_at
      or trial.expires_at<=checked_at or trial.suspended_at is not null
      or teviq_billing_private.has_verified_trial_conversion(trial)
    then return '{"status":"unavailable"}'; end if;
    if (p_expected_tokens,p_expected_cost) is distinct from (trial.token_cap,trial.cost_cap_microrupees)
    then return '{"status":"changed"}'; end if;
    select * into tallies from teviq_billing_private.platform_trial_tallies(trial.id);
    if p_tokens<tallies.used_tokens+tallies.held_tokens or p_cost<tallies.estimated_cost+tallies.held_cost
    then return '{"status":"cap_below_usage"}'; end if;
    previous:=jsonb_build_object('tokenCap',trial.token_cap,'costCapMicrorupees',trial.cost_cap_microrupees);
    update teviq_billing_private.regional_trials set token_cap=p_tokens,cost_cap_microrupees=p_cost
      where id=trial.id returning * into trial;
    result:='updated';
  else return '{"status":"invalid"}'; end if;

  if delegation.expires_at<=clock_timestamp() then raise exception 'qa_trial_delegation_expired'; end if;
  insert into teviq_billing_private.qa_trial_delegation_audit
    (delegation_id,delegate_id,trial_id,action,reason,before_caps,after_caps)
    values(delegation.id,p_delegate,trial.id,p_action,btrim(p_reason),previous,
      jsonb_build_object('tokenCap',trial.token_cap,'costCapMicrorupees',trial.cost_cap_microrupees));
  return jsonb_build_object('status',result);
end;
$$;

revoke all on function public.issue_qa_trial_delegation(text,text,text),public.revoke_qa_trial_delegation(text,uuid),
  public.apply_qa_trial_delegation(text,uuid,text,text,uuid,timestamptz,bigint,bigint,bigint,bigint)
  from public,anon,authenticated,service_role;
grant execute on function public.issue_qa_trial_delegation(text,text,text),public.revoke_qa_trial_delegation(text,uuid),
  public.apply_qa_trial_delegation(text,uuid,text,text,uuid,timestamptz,bigint,bigint,bigint,bigint) to service_role;
