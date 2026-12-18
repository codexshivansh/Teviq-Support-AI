\set ON_ERROR_STOP on
begin;
insert into public.platform_team_members (user_id, role, status, verified_at, verified_by, verification_reference)
values ('count-qa-owner', 'platform_owner', 'active', statement_timestamp() - interval '1 second', 'count-qa', 'fixture'),
  ('count-qa-staff', 'support_staff', 'active', statement_timestamp() - interval '1 second', 'count-qa', 'fixture'),
  ('count-qa-suspended', 'technical_admin', 'suspended', statement_timestamp() - interval '1 second', 'count-qa', 'fixture'),
  ('count-qa-removed', 'operations_manager', 'removed', statement_timestamp() - interval '1 second', 'count-qa', 'fixture');

do $$
declare
  before jsonb := public.read_platform_team_member_counts('count-qa-owner');
  after jsonb;
begin
  if before is null or (before->>'active')::bigint < 2
     or (before->>'suspended')::bigint < 1 or (before->>'removed')::bigint < 1
     or public.read_platform_team_member_counts('count-qa-staff') is not null
     or public.read_platform_team_member_counts('count-qa-suspended') is not null
     or public.read_platform_team_member_counts('unknown-member') is not null
     or has_function_privilege('authenticated', 'public.read_platform_team_member_counts(text)', 'execute')
     or has_function_privilege('anon', 'public.read_platform_team_member_counts(text)', 'execute') then
    raise exception 'Platform counts or privilege check failed';
  end if;

  if not public.update_platform_team_member('count-qa-owner', 'count-qa-staff', null, 'suspended') then
    raise exception 'Expected owner suspension to succeed';
  end if;
  after := public.read_platform_team_member_counts('count-qa-owner');
  if (after->>'active')::bigint is distinct from (before->>'active')::bigint - 1
     or (after->>'suspended')::bigint is distinct from (before->>'suspended')::bigint + 1
     or after->>'removed' is distinct from before->>'removed' then
    raise exception 'Member counts did not reflect the status change';
  end if;
end $$;
rollback;
