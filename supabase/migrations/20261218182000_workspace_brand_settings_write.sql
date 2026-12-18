create function public.update_workspace_brand_settings(p_brand_id text, p_actor text, p_patch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  settings public.brands%rowtype;
begin
  if jsonb_typeof(p_patch) is distinct from 'object'
    or (p_patch ? 'widget_appearance' and jsonb_typeof(p_patch->'widget_appearance') is distinct from 'object')
    or (p_patch ? 'quick_replies' and jsonb_typeof(p_patch->'quick_replies') is distinct from 'array')
    or (p_patch - array['widget_appearance', 'input_placeholder', 'welcome_title', 'welcome_body',
      'quick_replies', 'contact_phone', 'contact_email', 'business_hours', 'theme_color']) <> '{}'::jsonb then
    return null;
  end if;

  perform 1 from public.billing_subscriptions where brand_id = p_brand_id for update;
  perform 1 from public.brands where id = p_brand_id for update;
  if coalesce(public.workspace_team_operational_role(p_actor, p_brand_id), '') not in ('owner', 'admin') then
    return null;
  end if;

  update public.brands as brand set
    widget_appearance = brand.widget_appearance || coalesce(p_patch->'widget_appearance', '{}'::jsonb),
    quick_replies = coalesce(p_patch->'quick_replies', brand.quick_replies),
    input_placeholder = case when p_patch ? 'input_placeholder' then p_patch->>'input_placeholder' else brand.input_placeholder end,
    welcome_title = case when p_patch ? 'welcome_title' then p_patch->>'welcome_title' else brand.welcome_title end,
    welcome_body = case when p_patch ? 'welcome_body' then p_patch->>'welcome_body' else brand.welcome_body end,
    contact_phone = case when p_patch ? 'contact_phone' then p_patch->>'contact_phone' else brand.contact_phone end,
    contact_email = case when p_patch ? 'contact_email' then p_patch->>'contact_email' else brand.contact_email end,
    business_hours = case when p_patch ? 'business_hours' then p_patch->>'business_hours' else brand.business_hours end,
    theme_color = case when p_patch ? 'theme_color' then p_patch->>'theme_color' else brand.theme_color end
  where brand.id = p_brand_id
  returning brand.* into settings;

  return to_jsonb(settings);
end;
$$;
revoke all on function public.update_workspace_brand_settings(text, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.update_workspace_brand_settings(text, text, jsonb) to service_role;
