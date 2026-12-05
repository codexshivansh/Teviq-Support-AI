-- Store owner confirmations per workspace so setup progress survives a new browser.
create table public.workspace_setup_progress (
  brand_id text primary key references public.brands(id) on delete cascade,
  playground_confirmed_at timestamptz,
  widget_installed_at timestamptz,
  live_message_confirmed_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint live_requires_install check (live_message_confirmed_at is null or widget_installed_at is not null)
);
alter table public.workspace_setup_progress enable row level security;
revoke all on public.workspace_setup_progress from public, anon, authenticated;
grant select, insert, update on public.workspace_setup_progress to service_role;

create function public.confirm_workspace_setup(p_brand_id text, p_flag text)
returns public.workspace_setup_progress
language plpgsql security definer set search_path = public as $$
declare state public.workspace_setup_progress%rowtype;
begin
  if p_flag not in ('playground', 'install', 'live') then
    raise exception 'Invalid setup flag';
  end if;
  insert into public.workspace_setup_progress(brand_id) values(p_brand_id)
  on conflict(brand_id) do nothing;
  select * into strict state from public.workspace_setup_progress where brand_id=p_brand_id for update;
  if p_flag='live' and state.widget_installed_at is null then
    raise exception 'Installation is not confirmed';
  end if;
  update public.workspace_setup_progress set
    playground_confirmed_at=case when p_flag='playground' then coalesce(state.playground_confirmed_at,now()) else state.playground_confirmed_at end,
    widget_installed_at=case when p_flag='install' then coalesce(state.widget_installed_at,now()) else state.widget_installed_at end,
    live_message_confirmed_at=case when p_flag='live' then coalesce(state.live_message_confirmed_at,now()) else state.live_message_confirmed_at end,
    updated_at=now()
  where brand_id=p_brand_id returning * into state;
  return state;
end $$;
revoke all on function public.confirm_workspace_setup(text,text) from public,anon,authenticated;
grant execute on function public.confirm_workspace_setup(text,text) to service_role;
