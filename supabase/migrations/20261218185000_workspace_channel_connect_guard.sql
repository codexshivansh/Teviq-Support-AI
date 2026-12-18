create function public.connect_workspace_team_channel(p_brand_id text, p_actor text, p_channel text, p_connection jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  ig public.instagram_connections%rowtype;
  wa public.whatsapp_connections%rowtype;
begin
  if p_channel is null or p_channel not in ('instagram', 'whatsapp')
     or jsonb_typeof(p_connection) is distinct from 'object'
     or coalesce(btrim(p_connection->>'access_token_encrypted'), '') = '' then
    return null;
  end if;

  perform 1 from public.brands where id = p_brand_id for update;
  if public.workspace_team_role(p_actor, p_brand_id) is distinct from 'owner' then
    return null;
  end if;

  if p_channel = 'instagram' then
    ig := jsonb_populate_record(null::public.instagram_connections, p_connection);
    insert into public.instagram_connections as connection
      (brand_id, instagram_user_id, username, access_token_encrypted, scopes, status,
       installed_by_clerk_user_id, connected_at, updated_at, token_issued_at, token_expires_at)
    values (p_brand_id, ig.instagram_user_id, ig.username, ig.access_token_encrypted, ig.scopes, 'active',
      p_actor, clock_timestamp(), clock_timestamp(), ig.token_issued_at, ig.token_expires_at)
    on conflict (brand_id) do update set
      instagram_user_id = excluded.instagram_user_id, username = excluded.username,
      access_token_encrypted = excluded.access_token_encrypted, scopes = excluded.scopes,
      status = excluded.status, installed_by_clerk_user_id = excluded.installed_by_clerk_user_id,
      connected_at = excluded.connected_at, updated_at = excluded.updated_at,
      token_issued_at = excluded.token_issued_at, token_expires_at = excluded.token_expires_at
    returning connection.* into ig;
    return to_jsonb(ig);
  end if;

  wa := jsonb_populate_record(null::public.whatsapp_connections, p_connection);
  if exists (
    select 1 from public.whatsapp_connections where brand_id = p_brand_id and is_active
      and phone_number_id <> wa.phone_number_id
  ) then
    raise exception using errcode = 'PT409', message = 'whatsapp_already_connected';
  end if;

  insert into public.whatsapp_connections as connection
    (brand_id, phone_number_id, waba_id, display_phone_number, verified_name, business_mode,
     access_token, access_token_encrypted, is_active, installed_by_clerk_user_id)
  values (p_brand_id, wa.phone_number_id, wa.waba_id, wa.display_phone_number, wa.verified_name,
    'd2c', null, wa.access_token_encrypted, true, p_actor)
  on conflict (phone_number_id) do update set
    waba_id = excluded.waba_id, display_phone_number = excluded.display_phone_number,
    verified_name = excluded.verified_name, business_mode = excluded.business_mode,
    access_token = null, access_token_encrypted = excluded.access_token_encrypted, is_active = true,
    installed_by_clerk_user_id = excluded.installed_by_clerk_user_id, updated_at = clock_timestamp()
  where connection.brand_id = p_brand_id
  returning connection.* into wa;
  if not found then
    raise exception using errcode = 'PT409', message = 'whatsapp_number_already_linked';
  end if;
  return to_jsonb(wa);
end;
$$;
revoke all on function public.connect_workspace_team_channel(text, text, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.connect_workspace_team_channel(text, text, text, jsonb) to service_role;
