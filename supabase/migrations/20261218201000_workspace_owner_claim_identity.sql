-- Current ownership is scoped to a workspace. Provisioning retains the
-- original account uniqueness independently of later ownership changes.
alter table public.client_workspace_owners add column provisioned_by_user_id text;
update public.client_workspace_owners set provisioned_by_user_id = owner_user_id;
alter table public.client_workspace_owners
  alter column provisioned_by_user_id set not null,
  add constraint client_workspace_owners_provisioner_key unique (provisioned_by_user_id),
  drop constraint client_workspace_owners_pkey,
  drop constraint client_workspace_owners_brand_id_key,
  add constraint client_workspace_owners_pkey primary key (brand_id);
create index client_workspace_owners_owner_lookup_idx
  on public.client_workspace_owners (owner_user_id, created_at, brand_id);

create or replace function public.create_client_workspace(
  p_owner_user_id text,
  p_brand_id text,
  p_brand_name text,
  p_brand_category text,
  p_support_language text,
  p_escalation_whatsapp text
) returns text language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(p_owner_user_id, '') = ''
    or p_brand_id !~ '^[a-z0-9-]{1,60}$'
    or coalesce(trim(p_brand_name), '') = ''
    or coalesce(trim(p_brand_category), '') = ''
    or coalesce(trim(p_support_language), '') = '' then
    raise exception 'Invalid workspace setup';
  end if;

  insert into public.brands
    (id, brand_name, brand_category, support_language, escalation_whatsapp, is_active)
  values
    (p_brand_id, p_brand_name, p_brand_category, p_support_language, p_escalation_whatsapp, true);
  insert into public.client_workspace_owners(owner_user_id, brand_id, provisioned_by_user_id)
  values (p_owner_user_id, p_brand_id, p_owner_user_id);
  return p_brand_id;
end $$;
