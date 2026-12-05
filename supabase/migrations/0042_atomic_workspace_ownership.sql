-- New self-service workspaces have one owner. The brand and ownership claim are
-- created in the same database transaction, so concurrent requests from one
-- user cannot create two orphaned client workspaces.
create table public.client_workspace_owners (
  owner_user_id text primary key check (length(owner_user_id) > 0),
  brand_id text not null unique references public.brands(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.client_workspace_owners enable row level security;
revoke all on public.client_workspace_owners from public, anon, authenticated;
grant select on public.client_workspace_owners to service_role;

create function public.create_client_workspace(
  p_owner_user_id text,
  p_brand_id text,
  p_brand_name text,
  p_brand_category text,
  p_support_language text,
  p_escalation_whatsapp text
) returns text language plpgsql security definer set search_path = public as $$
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
  insert into public.client_workspace_owners(owner_user_id, brand_id)
  values (p_owner_user_id, p_brand_id);
  return p_brand_id;
end $$;
revoke all on function public.create_client_workspace(text,text,text,text,text,text) from public, anon, authenticated;
grant execute on function public.create_client_workspace(text,text,text,text,text,text) to service_role;

-- The older billing fallback intentionally preserves manually onboarded
-- workspaces. Newly claimed self-service workspaces must not inherit it before
-- trial authorization or a verified paid order.
create or replace function public.billing_channel_allowed(p_brand text, p_channel text)
returns boolean language plpgsql security definer set search_path = public as $$
declare f jsonb;
begin
  if exists(select 1 from public.billing_subscriptions where brand_id=p_brand and review_required) then return false; end if;
  select features into f from public.billing_subscriptions where brand_id=p_brand;
  if found then
    return (f ? p_channel) and exists(
      select 1 from public.ai_trial_limits
      where brand_id=p_brand and enabled and access_mode in ('trial','paid')
        and starts_at<=now() and ends_at>now()
    );
  end if;
  select features into f from public.billing_orders
    where brand_id=p_brand and status='activated'
    order by activated_at desc,id desc limit 1;
  if found then return f ? p_channel; end if;
  if exists(select 1 from public.client_workspace_owners where brand_id=p_brand) then return false; end if;
  return true;
end $$;
