-- Preserve the approval provenance separately from the business trial ledger.
-- The verification source and the approved record stay in the private archive.
create table teviq_billing_private.staging_verified_business_bindings (
  brand_id text primary key,
  business_id uuid not null references public.billing_verified_businesses(id),
  workspace_owner_id text not null,
  operator_user_id text not null,
  approval_reference text not null constraint staging_verified_business_approval_key unique,
  bound_at timestamptz not null default clock_timestamp()
);
alter table teviq_billing_private.staging_verified_business_bindings enable row level security;
revoke all on teviq_billing_private.staging_verified_business_bindings from public,anon,authenticated,service_role;

create function teviq_billing_private.bind_staging_verified_business(
  p_brand text,p_business uuid,p_workspace_owner text,p_operator text,p_approval text
) returns text language plpgsql set search_path = '' as $$
declare
  existing teviq_billing_private.staging_verified_business_bindings%rowtype;
  failed_constraint text;
begin
  if p_brand is null or p_brand !~ '^teviq-billing-qa-[a-f0-9]{12}$'
    or p_business is null
    or p_workspace_owner is null or p_workspace_owner !~ '^user_[A-Za-z0-9]{1,195}$'
    or p_approval is null or p_approval !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$' then
    return 'invalid_input';
  end if;

  perform 1 from public.platform_team_members
    where user_id=p_operator and role='platform_owner' and status='active'
      and verified_at<=statement_timestamp() for share;
  if not found then return 'operator_unavailable'; end if;

  -- The first trial and workspace ownership transfer also lock the brand.
  perform 1 from public.brands where id=p_brand and is_active for update;
  if not found or public.workspace_team_role(p_workspace_owner,p_brand) is distinct from 'owner' then
    return 'workspace_unavailable';
  end if;

  select * into existing from teviq_billing_private.staging_verified_business_bindings where brand_id=p_brand;
  if found then
    if (existing.business_id,existing.workspace_owner_id,existing.operator_user_id,existing.approval_reference)
      is not distinct from (p_business,p_workspace_owner,p_operator,p_approval)
      and exists (select from public.billing_verified_business_workspaces where brand_id=p_brand and business_id=p_business) then
      return 'already_bound';
    end if;
    return 'workspace_binding_conflict';
  end if;
  if exists (select from public.billing_verified_business_workspaces where brand_id=p_brand) then
    return 'workspace_binding_conflict';
  end if;
  if exists (select from public.billing_subscriptions where brand_id=p_brand)
    or exists (select from public.billing_orders where brand_id=p_brand)
    or exists (select from public.ai_wallet_recharges where brand_id=p_brand) then
    return 'billing_history_requires_review';
  end if;

  -- Existing canonical identities keep their trial consumption and pending attempt.
  insert into public.billing_verified_businesses(id) values(p_business) on conflict(id) do nothing;
  insert into public.billing_verified_business_workspaces(brand_id,business_id) values(p_brand,p_business);
  insert into teviq_billing_private.staging_verified_business_bindings
    (brand_id,business_id,workspace_owner_id,operator_user_id,approval_reference)
    values(p_brand,p_business,p_workspace_owner,p_operator,p_approval);
  return 'bound';
exception when unique_violation then
  get stacked diagnostics failed_constraint=constraint_name;
  if failed_constraint='staging_verified_business_approval_key' then return 'approval_conflict'; end if;
  raise;
end;
$$;
revoke all on function teviq_billing_private.bind_staging_verified_business(text,uuid,text,text,text)
  from public,anon,authenticated,service_role;
