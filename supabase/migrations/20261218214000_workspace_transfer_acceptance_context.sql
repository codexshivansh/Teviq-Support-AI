create function public.workspace_transfer_acceptance_context(p_brand text, p_actor text, p_request uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  transfer public.workspace_ownership_transfer_requests%rowtype;
  blockers text[];
begin
  select * into transfer from public.workspace_ownership_transfer_requests
    where id=p_request and brand_id=p_brand and recipient_user_id=p_actor;
  if not found then return null; end if;
  if transfer.accepted_at is not null then
    if public.workspace_team_role(p_actor,p_brand)='owner' then
      return jsonb_build_object('accepted',true);
    end if;
    return null;
  end if;
  if transfer.cancelled_at is not null or transfer.expires_at<=statement_timestamp()
    or public.workspace_team_role(transfer.owner_user_id,p_brand) is distinct from 'owner'
    or not exists (select from public.workspace_team_members where brand_id=p_brand and user_id=p_actor and status='active')
  then return null; end if;

  blockers := public.workspace_transfer_billing_blockers(p_brand,transfer.owner_user_id);
  return jsonb_build_object('accepted',false,'blocked',blockers is distinct from '{}'::text[],
    'snapshot',public.workspace_transfer_billing_snapshot(p_brand,transfer.owner_user_id));
end;
$$;

revoke all on function public.workspace_transfer_acceptance_context(text,text,uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.workspace_transfer_acceptance_context(text,text,uuid) to service_role;
grant execute on function public.accept_workspace_ownership_transfer(text,text,uuid,text,timestamptz) to service_role;
