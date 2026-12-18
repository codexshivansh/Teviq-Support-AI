create function public.disconnect_workspace_team_channel(p_brand_id text, p_actor text, p_channel text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if p_channel is null or p_channel not in ('instagram', 'whatsapp') then
    return false;
  end if;

  perform 1 from public.brands where id = p_brand_id for update;
  if public.workspace_team_role(p_actor, p_brand_id) is distinct from 'owner' then
    return false;
  end if;

  if p_channel = 'instagram' then
    delete from public.instagram_connections where brand_id = p_brand_id;
  else
    update public.whatsapp_connections set is_active = false, updated_at = clock_timestamp()
    where brand_id = p_brand_id and is_active;
  end if;
  return true;
end;
$$;
revoke all on function public.disconnect_workspace_team_channel(text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.disconnect_workspace_team_channel(text, text, text) to service_role;
