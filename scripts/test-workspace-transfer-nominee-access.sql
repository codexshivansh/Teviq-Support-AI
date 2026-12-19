begin;

insert into public.brands (id, brand_name, brand_category, support_language, is_active)
values ('qa-transfer-nominee-access', 'Transfer nominee access QA', 'fashion', 'English', true);
insert into public.client_workspace_owners (brand_id, owner_user_id, provisioned_by_user_id)
values ('qa-transfer-nominee-access', 'qa-transfer-nominee-owner', 'qa-transfer-fixture');
insert into public.workspace_team_members (brand_id, user_id, role, status)
values ('qa-transfer-nominee-access', 'qa-transfer-original-nominee', 'agent', 'active'),
       ('qa-transfer-nominee-access', 'qa-transfer-successor-nominee', 'admin', 'active');

do $$
declare
  function_oid regprocedure;
begin
  foreach function_oid in array array[
    'public.list_workspace_ownership_transfers(text)'::regprocedure,
    'public.cancel_workspace_ownership_transfer(text,text,uuid)'::regprocedure
  ] loop
    if has_function_privilege('anon', function_oid, 'execute')
      or has_function_privilege('authenticated', function_oid, 'execute')
      or not has_function_privilege('service_role', function_oid, 'execute') then
      raise exception 'Only the service role should have transfer execution privileges';
    end if;
  end loop;
end;
$$;

set local role service_role;
do $$
declare
  workspace constant text := 'qa-transfer-nominee-access';
  owner_id constant text := 'qa-transfer-nominee-owner';
  original constant text := 'qa-transfer-original-nominee';
  successor constant text := 'qa-transfer-successor-nominee';
  request_id uuid;
  replacement_id uuid;
begin
  request_id := public.request_workspace_ownership_transfer(workspace, owner_id, original);
  if request_id is null or not exists (
    select from public.list_workspace_ownership_transfers(original)
    where id = request_id and direction = 'incoming'
  ) then
    raise exception 'An active nominee did not receive the pending request';
  end if;

  if public.change_workspace_team_member_status(workspace, owner_id, original, 'suspended') is distinct from true then
    raise exception 'The owner could not suspend the synthetic nominee';
  end if;
  if exists (select from public.list_workspace_ownership_transfers(original) where id = request_id)
    or not exists (
      select from public.list_workspace_ownership_transfers(owner_id)
      where id = request_id and direction = 'outgoing'
    )
    or exists (select from public.list_workspace_ownership_transfers(successor) where id = request_id)
    or public.workspace_transfer_acceptance_context(workspace, original, request_id) is not null
    or public.cancel_workspace_ownership_transfer(workspace, original, request_id)
    or public.cancel_workspace_ownership_transfer(workspace, successor, request_id)
    or public.cancel_workspace_ownership_transfer('unrelated-workspace', owner_id, request_id)
    or public.request_workspace_ownership_transfer(workspace, owner_id, successor) is not null then
    raise exception 'Suspended nominee isolation or pending request ownership was not enforced';
  end if;

  if not public.cancel_workspace_ownership_transfer(workspace, owner_id, request_id) then
    raise exception 'The owner could not close the original request';
  end if;
  if not public.cancel_workspace_ownership_transfer(workspace, owner_id, request_id) then
    raise exception 'The owner could not close the original request idempotently';
  end if;
  if exists (select from public.list_workspace_ownership_transfers(owner_id) where id = request_id) then
    raise exception 'The closed request still appears in the owner list';
  end if;

  replacement_id := public.request_workspace_ownership_transfer(workspace, owner_id, successor);
  if replacement_id is null or replacement_id = request_id or not exists (
    select from public.list_workspace_ownership_transfers(successor)
    where id = replacement_id and direction = 'incoming'
  ) then
    raise exception 'The new active nominee did not receive the replacement';
  end if;
  if not public.cancel_workspace_ownership_transfer(workspace, successor, replacement_id) then
    raise exception 'The new active nominee could not decline the replacement';
  end if;
end;
$$;
reset role;

do $$
begin
  if (select count(*) from public.workspace_ownership_transfer_requests
      where brand_id = 'qa-transfer-nominee-access' and cancelled_at is not null) <> 2
    or not exists (
      select from public.workspace_ownership_transfer_requests
      where brand_id = 'qa-transfer-nominee-access' and recipient_user_id = 'qa-transfer-original-nominee'
        and cancelled_by = 'qa-transfer-nominee-owner'
    )
    or not exists (
      select from public.client_workspace_owners
      where brand_id = 'qa-transfer-nominee-access' and owner_user_id = 'qa-transfer-nominee-owner'
    ) then
    raise exception 'Cancellation attribution or ownership changed unexpectedly';
  end if;
end;
$$;

rollback;
