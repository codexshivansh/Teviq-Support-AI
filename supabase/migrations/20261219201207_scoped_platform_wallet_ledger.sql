alter table public.platform_team_workspace_access_audit
  drop constraint platform_team_workspace_access_audit_action_check,
  add constraint platform_team_workspace_access_audit_action_check check (
    action in ('workspace.directory.read','workspace.scope.granted','workspace.scope.revoked','workspace.setup.read',
      'workspace.delivery.retry','workspace.financial_summary.read','workspace.wallet_ledger.read',
      'workspace.assistant_settings.read','workspace.assistant_settings.updated',
      'workspace.permission.restricted','workspace.permission.restored')
    and (
      (action in ('workspace.permission.restricted','workspace.permission.restored')
        and permission is not null and permission in ('inbox_review','onboarding','subscription_support','support_activity','subscription_finance','assistant_settings'))
      or (action not in ('workspace.permission.restricted','workspace.permission.restored') and permission is null)
    )
  );

-- Subpaise amounts are serialized as strings. Balances and postings come
-- from a single database snapshot. Postings are credit movements, not cash.
create function public.read_platform_wallet_ledger(p_actor text, p_brand_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  scope public.platform_team_workspace_scopes%rowtype;
  observed_at timestamptz;
  ledger jsonb;
begin
  perform 1 from public.platform_team_members
  where user_id=p_actor and status='active' and role='platform_owner' and verified_at<=statement_timestamp()
  for share;
  if not found then return null; end if;

  select * into scope from public.platform_team_workspace_scopes
  where user_id=p_actor and brand_id=p_brand_id and revoked_at is null
    and granted_at<=statement_timestamp() and expires_at>statement_timestamp()
  order by expires_at desc,id limit 1 for share;
  if not found then return null; end if;

  perform 1 from public.brands where id=p_brand_id and is_active is true for share;
  if not found then return null; end if;
  observed_at := clock_timestamp();
  if scope.expires_at<=observed_at then return null; end if;

  select jsonb_build_object(
    'brandId',p_brand_id,
    'currency','INR',
    'availableSubpaise',coalesce(account.available_subpaise,0)::text,
    'reservedSubpaise',coalesce(account.reserved_subpaise,0)::text,
    'depositsSubpaise',coalesce(postings.deposits,0)::text,
    'usageSubpaise',coalesce(postings.usage,0)::text,
    'refundsSubpaise',coalesce(postings.refunds,0)::text,
    'correctionsSubpaise',coalesce(postings.corrections,0)::text
  ) into ledger
  from (
    select sum(amount_subpaise) filter (where entry_type='deposit') as deposits,
      sum(amount_subpaise) filter (where entry_type='usage') as usage,
      sum(amount_subpaise) filter (where entry_type='refund') as refunds,
      sum(amount_subpaise) filter (where entry_type='correction') as corrections
    from public.ai_credit_ledger
    where brand_id=p_brand_id and created_at between observed_at-interval '720 hours' and observed_at
  ) postings
  left join public.ai_credit_accounts account on account.brand_id=p_brand_id;

  if scope.expires_at<=clock_timestamp() then return null; end if;
  insert into public.platform_team_workspace_access_audit
    (actor_user_id,actor_role,brand_id,scope_id,action,accessed_at)
  values (p_actor,'platform_owner',p_brand_id,scope.id,'workspace.wallet_ledger.read',observed_at);
  return ledger;
end;
$$;

revoke all on function public.read_platform_wallet_ledger(text,text) from public,anon,authenticated;
grant execute on function public.read_platform_wallet_ledger(text,text) to service_role;
