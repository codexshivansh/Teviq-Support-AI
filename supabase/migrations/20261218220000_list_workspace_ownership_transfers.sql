create function public.list_workspace_ownership_transfers(p_actor text)
returns table (id uuid, brand_id text, brand_name text, recipient_user_id text,
  direction text, expires_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select t.id,t.brand_id,b.brand_name,t.recipient_user_id,
    case when t.owner_user_id=p_actor then 'outgoing' else 'incoming' end,t.expires_at
  from public.workspace_ownership_transfer_requests t
  join public.brands b on b.id=t.brand_id and b.is_active
  where p_actor in (t.owner_user_id,t.recipient_user_id)
    and t.accepted_at is null and t.cancelled_at is null and t.expires_at>statement_timestamp()
    and public.workspace_team_role(t.owner_user_id,t.brand_id)='owner'
    and exists(select from public.workspace_team_members m
      where m.brand_id=t.brand_id and m.user_id=t.recipient_user_id and m.status='active')
  order by t.expires_at,t.id
  limit 100;
$$;

revoke all on function public.list_workspace_ownership_transfers(text) from public, anon, authenticated, service_role;
grant execute on function public.list_workspace_ownership_transfers(text) to service_role;
