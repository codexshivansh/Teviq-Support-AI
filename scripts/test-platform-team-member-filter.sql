\set ON_ERROR_STOP on
begin;
insert into public.platform_team_members (user_id, role, status, verified_at, verified_by, verification_reference)
values ('filter-qa-owner', 'platform_owner', 'active', statement_timestamp() - interval '1 second', 'filter-qa', 'fixture'),
  ('filter-qa-suspended', 'support_staff', 'suspended', statement_timestamp() - interval '1 second', 'filter-qa', 'fixture'),
  ('filter-qa-technical', 'technical_admin', 'active', statement_timestamp() - interval '1 second', 'filter-qa', 'fixture');
insert into public.platform_team_members (user_id, role, status, verified_at, verified_by, verification_reference)
select 'filter-qa-staff_' || lpad(n::text, 2, '0'), 'support_staff', 'active',
  statement_timestamp() - interval '1 second', 'filter-qa', 'fixture'
from generate_series(1, 55) n;

set local role service_role;
do $$
declare
  sample jsonb := public.filter_platform_team_members('filter-qa-owner', null,
    'support_staff', 'active', 'filter-qa-');
  page_two jsonb := public.filter_platform_team_members('filter-qa-owner', 'filter-qa-staff_50',
    'support_staff', 'active', 'filter-qa-');
begin
  if jsonb_array_length(sample) is distinct from 51
     or jsonb_array_length(page_two) is distinct from 5
     or page_two->0->>'userId' is distinct from 'filter-qa-staff_51'
     or page_two->4->>'userId' is distinct from 'filter-qa-staff_55'
     or sample::text like '%verification_reference%'
     or sample::text like '%filter-qa-suspended%'
     or sample::text like '%filter-qa-technical%'
     or public.filter_platform_team_members('filter-qa-staff_01', null, null, null, null) is not null
     or has_function_privilege('authenticated', 'public.filter_platform_team_members(text,text,text,text,text)', 'execute')
     or has_function_privilege('anon', 'public.filter_platform_team_members(text,text,text,text,text)', 'execute') then
    raise exception 'Platform directory isolation, filter or cursor assertion failed';
  end if;
end $$;
rollback;
