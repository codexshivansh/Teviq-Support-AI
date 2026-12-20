-- Delegate reconciliation of a processed manual wallet refund. The original
-- payment, dispute, available-credit and immutable ledger checks still apply.
create table public.platform_wallet_refund_delegations (
  id uuid primary key default gen_random_uuid(),
  scope_id uuid not null references public.platform_team_workspace_scopes(id) on delete restrict,
  granted_by text not null references public.platform_team_members(user_id) on delete restrict,
  granted_at timestamptz not null,
  revoked_at timestamptz check (revoked_at>=granted_at),
  revoked_by text references public.platform_team_members(user_id) on delete restrict,
  revoked_reason text check (revoked_reason in ('owner_revoked','authority_changed')),
  check ((revoked_at is null)=(revoked_reason is null)),
  check ((revoked_by is not null)=coalesce(revoked_reason='owner_revoked',false))
);
create unique index platform_wallet_refund_delegation_active_scope_idx
  on public.platform_wallet_refund_delegations(scope_id) where revoked_at is null;
create index platform_wallet_refund_delegation_grantor_idx
  on public.platform_wallet_refund_delegations(granted_by) where revoked_at is null;

create table public.platform_wallet_refund_activity (
  id uuid primary key default gen_random_uuid(),
  delegation_id uuid not null references public.platform_wallet_refund_delegations(id) on delete restrict,
  actor_user_id text not null references public.platform_team_members(user_id) on delete restrict,
  recharge_id uuid not null references public.ai_wallet_recharges(id) on delete restrict,
  action text not null check (action in ('evidence_read','review_held','evidence_recorded','credit_reversed')),
  occurred_at timestamptz not null
);
create index platform_wallet_refund_activity_target_idx
  on public.platform_wallet_refund_activity(recharge_id,occurred_at desc);

alter table public.platform_wallet_refund_delegations enable row level security;
alter table public.platform_wallet_refund_activity enable row level security;
revoke all on table public.platform_wallet_refund_delegations,public.platform_wallet_refund_activity
  from public, anon, authenticated, service_role;

create function public.retire_wallet_refund_delegation_on_authority_change()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  if old.status='active' and old.role in ('platform_owner','cofounder_admin')
    and (new.status<>'active' or old.role<>new.role) then
    update public.platform_wallet_refund_delegations d set revoked_at=clock_timestamp(),revoked_reason='authority_changed'
    from public.platform_team_workspace_scopes s
    where s.id=d.scope_id and d.revoked_at is null and (d.granted_by=old.user_id or s.user_id=old.user_id);
  end if;
  return new;
end;
$$;
revoke all on function public.retire_wallet_refund_delegation_on_authority_change() from public,anon,authenticated,service_role;
create trigger retire_wallet_refund_delegation_on_authority_change
  after update of role,status on public.platform_team_members for each row
  execute function public.retire_wallet_refund_delegation_on_authority_change();

create function public.read_platform_wallet_refund_delegation(p_actor text,p_scope uuid,p_brand text)
returns jsonb language plpgsql security definer set search_path='' set lock_timeout='5s' as $$
declare
  scoped public.platform_team_workspace_scopes%rowtype;
  entry public.platform_wallet_refund_delegations%rowtype;
begin
  perform 1 from public.platform_team_members where user_id=p_actor and role='platform_owner'
    and status='active' and verified_at<=statement_timestamp() for share;
  if not found then return null; end if;
  select * into scoped from public.platform_team_workspace_scopes where id=p_scope and brand_id=p_brand for share;
  if not found or scoped.revoked_at is not null or scoped.expires_at<=clock_timestamp() then return null; end if;
  select * into entry from public.platform_wallet_refund_delegations where scope_id=p_scope and revoked_at is null for share;
  return jsonb_build_object('eligible',coalesce(public.platform_team_role(scoped.user_id)='cofounder_admin',false),
    'delegationId',entry.id,'expiresAt',scoped.expires_at,'grantedAt',entry.granted_at,'grantedBy',entry.granted_by);
end;
$$;

create function public.set_platform_wallet_refund_delegation(p_actor text,p_scope uuid,p_brand text,p_allowed boolean)
returns boolean language plpgsql security definer set search_path='' set lock_timeout='5s' as $$
declare
  scoped public.platform_team_workspace_scopes%rowtype;
begin
  if p_allowed is null then return false; end if;
  select * into scoped from public.platform_team_workspace_scopes where id=p_scope and brand_id=p_brand;
  if not found or scoped.user_id=p_actor then return false; end if;
  perform 1 from public.platform_team_members where user_id in (p_actor,scoped.user_id) order by user_id for update;
  if public.platform_team_role(p_actor) is distinct from 'platform_owner' then return false; end if;
  select * into scoped from public.platform_team_workspace_scopes where id=p_scope and brand_id=p_brand for update;
  if not found then return false; end if;

  if p_allowed then
    if scoped.revoked_at is not null or scoped.granted_at>clock_timestamp() or scoped.expires_at<=clock_timestamp()
      or public.platform_team_role(scoped.user_id) is distinct from 'cofounder_admin'
      or not exists(select from public.brands where id=p_brand and is_active)
      or exists(select from public.platform_workspace_read_restrictions
        where user_id=scoped.user_id and brand_id=p_brand and permission='subscription_finance') then return false; end if;
    insert into public.platform_wallet_refund_delegations(scope_id,granted_by,granted_at)
      values(p_scope,p_actor,clock_timestamp()) on conflict(scope_id) where revoked_at is null do nothing;
  else
    update public.platform_wallet_refund_delegations
      set revoked_at=clock_timestamp(),revoked_by=p_actor,revoked_reason='owner_revoked'
      where scope_id=p_scope and revoked_at is null;
  end if;
  return true;
end;
$$;

-- Select the candidate before taking locks. An observed grant that is revoked,
-- expired or replaced cannot authorize this operation under a different ID.
create function public.lock_platform_wallet_refund_delegate(p_actor text,p_brand text,p_delegation uuid)
returns table(delegation_id uuid,expires_at timestamptz) language plpgsql security definer set search_path='' as $$
declare
  candidate public.platform_wallet_refund_delegations%rowtype;
  scope_expiry timestamptz;
begin
  if public.platform_team_role(p_actor) is distinct from 'cofounder_admin' then return; end if;
  select d.* into candidate from public.platform_wallet_refund_delegations d
    join public.platform_team_workspace_scopes s on s.id=d.scope_id
    where s.user_id=p_actor and s.brand_id=p_brand and s.revoked_at is null
      and s.granted_at<=clock_timestamp() and s.expires_at>clock_timestamp()
      and d.revoked_at is null and (p_delegation is null or d.id=p_delegation)
      and public.platform_team_role(d.granted_by)='platform_owner'
    order by s.expires_at desc,d.id limit 1;
  if not found then return; end if;

  perform 1 from public.platform_team_members where user_id in (p_actor,candidate.granted_by) order by user_id for share;
  if public.platform_team_role(p_actor) is distinct from 'cofounder_admin'
    or public.platform_team_role(candidate.granted_by) is distinct from 'platform_owner' then return; end if;
  select s.expires_at into scope_expiry from public.platform_team_workspace_scopes s
    join public.brands b on b.id=s.brand_id and b.is_active
    where s.id=candidate.scope_id and s.user_id=p_actor and s.brand_id=p_brand and s.revoked_at is null
      and s.granted_at<=clock_timestamp() and s.expires_at>clock_timestamp()
    for share of s,b;
  if not found then return; end if;
  perform 1 from public.platform_wallet_refund_delegations d where d.id=candidate.id and d.revoked_at is null for share;
  if not found or scope_expiry<=clock_timestamp()
    or exists(select from public.platform_workspace_read_restrictions
      where user_id=p_actor and brand_id=p_brand and permission='subscription_finance') then return; end if;
  return query select candidate.id,scope_expiry;
end;
$$;
revoke all on function public.lock_platform_wallet_refund_delegate(text,text,uuid) from public,anon,authenticated,service_role;

create function public.read_scoped_wallet_refund_target(p_actor text,p_brand text,p_reference text,p_delegation uuid)
returns jsonb language plpgsql security definer set search_path='' set lock_timeout='5s' as $$
declare
  authority record;
  recharge public.ai_wallet_recharges%rowtype;
  target_id uuid;
begin
  select * into authority from public.lock_platform_wallet_refund_delegate(p_actor,p_brand,p_delegation);
  if not found then return null; end if;
  if p_reference is null then return jsonb_build_object('delegationId',authority.delegation_id,'expiresAt',authority.expires_at); end if;

  if p_reference ~ '^pay_[A-Za-z0-9]{1,100}$' then
    select * into recharge from public.ai_wallet_recharges
      where brand_id=p_brand and provider_payment_id=p_reference and status='paid' for share;
  elsif p_reference ~ '^[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$' then
    target_id:=p_reference::uuid;
    select * into recharge from public.ai_wallet_recharges where brand_id=p_brand and id=target_id and status='paid' for share;
  else
    raise exception 'invalid_scoped_wallet_refund_reference';
  end if;
  if authority.expires_at<=clock_timestamp() then return null; end if;
  if recharge.id is null then return jsonb_build_object('status','not_found'); end if;

  insert into public.platform_wallet_refund_activity(delegation_id,actor_user_id,recharge_id,action,occurred_at)
    values(authority.delegation_id,p_actor,recharge.id,'evidence_read',clock_timestamp());
  return jsonb_build_object('delegationId',authority.delegation_id,'expiresAt',authority.expires_at,'brandId',recharge.brand_id,
    'rechargeId',recharge.id,'providerOrderId',recharge.provider_order_id,'providerPaymentId',recharge.provider_payment_id,
    'totalPaise',recharge.total_paise::text,'currency',recharge.currency,'reviewRequired',recharge.review_required,
    'refundReversed',recharge.refund_reversed_at is not null);
end;
$$;

create function public.recover_scoped_wallet_recharge_refund(
  p_actor text,p_brand text,p_delegation uuid,p_recharge uuid,p_order text,p_payment text,p_currency text,p_gross bigint,
  p_refund_ids text[],p_refund_paise bigint[]
)
returns text language plpgsql security definer set search_path='' set lock_timeout='5s' as $$
declare
  authority record;
  recharge public.ai_wallet_recharges%rowtype;
  outcome text;
  initial_refunds bigint;
begin
  if p_delegation is null then return 'wallet_refund_permission_required'; end if;
  select * into authority from public.lock_platform_wallet_refund_delegate(p_actor,p_brand,p_delegation);
  if not found then return 'wallet_refund_permission_required'; end if;
  select * into recharge from public.ai_wallet_recharges where id=p_recharge and brand_id=p_brand and status='paid' for update;
  if not found then return 'not_found'; end if;
  -- Match the existing financial lock order and recheck the clock after waiting.
  if p_refund_ids is not null and recharge.refund_reversed_at is null then
    perform 1 from public.ai_credit_accounts where brand_id=p_brand for update;
  end if;
  if authority.expires_at<=clock_timestamp() then return 'wallet_refund_permission_required'; end if;

  if p_refund_ids is not null then
    select count(*) into initial_refunds from public.ai_wallet_refund_events where recharge_id=p_recharge;
  end if;
  outcome:=public.recover_full_wallet_recharge_refund(
    p_recharge,p_brand,p_order,p_payment,p_currency,p_gross,p_actor,p_refund_ids,p_refund_paise
  );
  if p_refund_ids is not null and (select count(*) from public.ai_wallet_refund_events where recharge_id=p_recharge)>initial_refunds then
    insert into public.platform_wallet_refund_activity(delegation_id,actor_user_id,recharge_id,action,occurred_at)
      values(p_delegation,p_actor,p_recharge,'evidence_recorded',clock_timestamp());
  end if;
  if outcome='reversed' then
    insert into public.platform_wallet_refund_activity(delegation_id,actor_user_id,recharge_id,action,occurred_at)
      values(p_delegation,p_actor,p_recharge,'credit_reversed',clock_timestamp());
  elsif not recharge.review_required and outcome in ('incomplete_processed_refunds','review_required',
    'dispute_requires_review','insufficient_available_credit') then
    insert into public.platform_wallet_refund_activity(delegation_id,actor_user_id,recharge_id,action,occurred_at)
      values(p_delegation,p_actor,p_recharge,'review_held',clock_timestamp());
  end if;
  return outcome;
end;
$$;

revoke all on function public.read_platform_wallet_refund_delegation(text,uuid,text),
  public.set_platform_wallet_refund_delegation(text,uuid,text,boolean),
  public.read_scoped_wallet_refund_target(text,text,text,uuid),
  public.recover_scoped_wallet_recharge_refund(text,text,uuid,uuid,text,text,text,bigint,text[],bigint[])
  from public, anon, authenticated, service_role;
grant execute on function public.read_platform_wallet_refund_delegation(text,uuid,text),
  public.set_platform_wallet_refund_delegation(text,uuid,text,boolean),
  public.read_scoped_wallet_refund_target(text,text,text,uuid),
  public.recover_scoped_wallet_recharge_refund(text,text,uuid,uuid,text,text,text,bigint,text[],bigint[])
  to service_role;
