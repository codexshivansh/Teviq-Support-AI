-- The read requires exact workspace authority. The second mode revalidates
-- and audits authority after the API rechecks Clerk without repeating the financial query.
do $regional_review_rpc$
begin
  create function public.read_platform_regional_funded_usage_review(
    p_actor text,p_brand text,p_after_at timestamptz,p_after_id uuid,p_check_only boolean
  ) returns jsonb language plpgsql volatile security definer set search_path='' set timezone='UTC' as $$
  declare
    exact_scope_id uuid;
    scope_expires_at timestamptz;
    checked_at timestamptz;
  begin
    if p_check_only is false then
      return teviq_billing_private.read_regional_funded_usage_review(p_actor,p_brand,p_after_at,p_after_id);
    end if;
    if p_check_only is distinct from true or p_after_at is not null or p_after_id is not null
      or current_setting('transaction_isolation')<>'read committed' or p_brand is null or p_brand='teviq'
      or not public.lock_platform_owner_for_wallet_refund(p_actor)
    then return null; end if;

    select scope.id,scope.expires_at into exact_scope_id,scope_expires_at
    from public.platform_team_workspace_scopes scope
    where scope.user_id=p_actor and scope.brand_id=p_brand and scope.revoked_at is null
      and scope.granted_at<=statement_timestamp() and scope.expires_at>statement_timestamp()
    order by scope.expires_at desc,scope.id limit 1 for share;
    if not found then return null; end if;

    perform 1 from public.brands where id=p_brand and is_active for share;
    if not found then return null; end if;
    checked_at := clock_timestamp();
    if scope_expires_at<=checked_at then return null; end if;

    -- The service calls this mode after its fresh Clerk and MFA checks.
    -- Record the actor and the exact grant without storing any review values.
    insert into public.platform_team_workspace_access_audit
      (actor_user_id,actor_role,brand_id,scope_id,action,accessed_at)
    values(p_actor,'platform_owner',p_brand,exact_scope_id,'workspace.funded_usage_review.read',checked_at);
    return to_jsonb(scope_expires_at);
  end;
  $$;

  revoke all on function public.read_platform_regional_funded_usage_review(text,text,timestamptz,uuid,boolean)
    from public,anon,authenticated,service_role;
  grant execute on function public.read_platform_regional_funded_usage_review(text,text,timestamptz,uuid,boolean)
    to service_role;
end;
$regional_review_rpc$;
