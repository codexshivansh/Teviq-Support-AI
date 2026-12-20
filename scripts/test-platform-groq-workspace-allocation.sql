-- Rollback-only fixture for reviewed invoice budgets, corrections and scope.
do $$
declare
  tag text := replace(gen_random_uuid()::text,'-','');
  owner_id text := 'user_QaAllocOwner'||tag;
  peer_id text := 'user_QaAllocPeer'||tag;
  staff_id text := 'user_QaAllocStaff'||tag;
  brand_one text := 'qa-groq-alloc-one-'||tag;
  brand_two text := 'qa-groq-alloc-two-'||tag;
  account_ref text := 'qa-groq-alloc-'||tag;
  scope_one uuid := gen_random_uuid();
  scope_two uuid := gen_random_uuid();
  peer_scope uuid := gen_random_uuid();
  now_at timestamptz := statement_timestamp();
  issued date := date '2002-02-02';
  target_invoice uuid;
  other_invoice uuid;
  result jsonb;
  first_line jsonb;
  second_line jsonb;
  batch jsonb;
  archive_sha text := md5(tag||'allocation')||md5(tag||'allocation');
begin
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
  values (owner_id,'platform_owner','active',owner_id,account_ref,now_at),
    (peer_id,'cofounder_admin','active',owner_id,account_ref,now_at),
    (staff_id,'technical_admin','active',owner_id,account_ref,now_at);
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (brand_one,'QA One','fashion','English',true),(brand_two,'QA Two','fashion','English',true);
  insert into public.platform_team_workspace_scopes(id,user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
  values (scope_one,owner_id,brand_one,owner_id,account_ref,now_at,now_at+interval '30 minutes'),
    (peer_scope,peer_id,brand_one,owner_id,account_ref,now_at,now_at+interval '30 minutes');
  set local role service_role;

  result:=public.record_platform_groq_billing_invoice(owner_id,account_ref,'invoice-1','USD',issued,issued-1,issued,
    90071992547409945,40,5,90071992547409980,'invoice-file-'||tag,tag||tag,null);
  target_invoice:=(result->>'invoiceId')::uuid;
  first_line:=jsonb_build_object('brandId',brand_one,'projectRef','Groq-Project-1',
    'subtotalMinor','90071992547409933','taxMinor','10','creditsMinor','2');
  second_line:=jsonb_build_object('brandId',brand_two,'projectRef','Groq-Project-2',
    'subtotalMinor','10','taxMinor','0','creditsMinor','1');
  batch:=jsonb_build_array(first_line,second_line);
  if public.record_groq_workspace_allocation(peer_id,target_invoice,1,0,'archive-'||tag,archive_sha,batch) is not null
    or public.record_groq_workspace_allocation(owner_id,target_invoice,1,0,'archive-'||tag,archive_sha,batch) is not null
    or public.read_workspace_groq_billed_cost(staff_id,brand_one,issued,issued) is not null
    or public.read_workspace_groq_billed_cost(peer_id,brand_two,issued,issued) is not null
    or public.read_groq_workspace_allocation_review(peer_id,target_invoice) is not null
  then raise exception 'Cross-scope or invalid role admitted'; end if;
  reset role;
  insert into public.platform_team_workspace_scopes(id,user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
    values (scope_two,owner_id,brand_two,owner_id,account_ref,now_at,now_at+interval '30 minutes');
  set local role service_role;

  result:=public.record_groq_workspace_allocation(owner_id,target_invoice,1,0,'archive-'||tag,archive_sha,
    jsonb_build_array(first_line,second_line||'{"taxMinor":"31"}'::jsonb));
  if result->>'status' is distinct from 'invoice_budget_exceeded' then raise exception 'Tax budget exceeded'; end if;
  result:=public.record_groq_workspace_allocation(owner_id,target_invoice,1,0,'archive-'||tag,archive_sha,batch);
  if result is distinct from '{"status":"recorded","allocationRevision":1}'::jsonb then raise exception 'Allocation not created'; end if;

  result:=public.record_groq_workspace_allocation(owner_id,target_invoice,1,0,'archive-'||tag,archive_sha,
    jsonb_build_array(second_line,first_line));
  if result is distinct from '{"status":"replayed","allocationRevision":1}'::jsonb then raise exception 'Sorted replay made another allocation'; end if;
  result:=public.read_groq_workspace_allocation_review(owner_id,target_invoice);
  if result->>'allocationRevision' is distinct from '1' or result->'unallocated' is distinct from
    '{"subtotalMinor":"2","taxMinor":"30","creditsMinor":"2","totalMinor":"30"}'::jsonb
    or result->'lines' is distinct from batch then raise exception 'Invoice allocation and remainder disagree'; end if;

  result:=public.read_workspace_groq_billed_cost(peer_id,brand_one,issued,issued);
  if result->'currencies' is distinct from
    '[{"currency":"USD","invoices":1,"subtotalMinor":"90071992547409933","taxMinor":"10","creditsMinor":"2","totalMinor":"90071992547409941"}]'::jsonb
    or result::text like '%'||brand_two||'%' or result::text like '%Groq-Project-%'
  then raise exception 'Scoped cost changed currency, precision or disclosed other data'; end if;

  result:=public.record_platform_groq_billing_invoice(owner_id,account_ref,'invoice-2','INR',issued,issued-1,issued,
    100,10,1,109,'invoice-other-'||tag,md5(tag)||md5(tag),null);
  other_invoice:=(result->>'invoiceId')::uuid;
  result:=public.record_groq_workspace_allocation(owner_id,other_invoice,1,0,'archive-'||tag,archive_sha,
    jsonb_build_array(first_line||'{"subtotalMinor":"90","taxMinor":"5","creditsMinor":"1"}'::jsonb));
  if result->>'status' is distinct from 'archive_conflict' then raise exception 'Another invoice reused allocation evidence'; end if;
  result:=public.record_groq_workspace_allocation(owner_id,other_invoice,1,0,'archive-other-'||tag,
    md5(tag||'other')||md5(tag||'other'),jsonb_build_array(first_line||'{"subtotalMinor":"90","taxMinor":"5","creditsMinor":"1"}'::jsonb));
  if result->>'status' is distinct from 'recorded' then raise exception 'Original INR amounts were not recorded'; end if;
  result:=public.read_workspace_groq_billed_cost(peer_id,brand_one,issued,issued);
  if jsonb_array_length(result->'currencies')<>2 or result->'currencies'->0->>'totalMinor' is distinct from '94'
    or result->'currencies'->1->>'totalMinor' is distinct from '90071992547409941'
  then raise exception 'Currencies were merged or changed'; end if;
  reset role;

  update public.platform_team_workspace_scopes set revoked_at=clock_timestamp() where id=scope_two;
  set local role service_role;
  if public.read_groq_workspace_allocation_review(owner_id,target_invoice) is not null
    or public.record_groq_workspace_allocation(owner_id,target_invoice,1,1,'archive-'||tag,archive_sha,
      jsonb_build_array(first_line)) is not null then raise exception 'Removed grant allowed a foreign allocation read or reversal'; end if;
  reset role;

  update public.platform_team_workspace_scopes set revoked_at=null where id=scope_two;
  insert into public.platform_workspace_read_restrictions(user_id,brand_id,permission)
    values(peer_id,brand_one,'subscription_finance');
  set local role service_role;
  if public.read_workspace_groq_billed_cost(peer_id,brand_one,issued,issued) is not null
  then raise exception 'Co-founder restriction did not apply to reviewed costs'; end if;

  result:=public.record_groq_workspace_allocation(owner_id,target_invoice,1,0,'archive-'||tag,archive_sha,
    jsonb_build_array(first_line));
  if result->>'status' is distinct from 'allocation_revision_conflict' then raise exception 'Revision fence failed'; end if;
  result:=public.record_groq_workspace_allocation(owner_id,target_invoice,1,1,'archive-corrected-'||tag,
    md5(tag||'second')||md5(tag||'second'),jsonb_build_array(first_line));
  if result->>'allocationRevision' is distinct from '2' then raise exception 'New allocation revision missing'; end if;
  result:=public.read_workspace_groq_billed_cost(owner_id,brand_two,issued,issued);
  if result->'currencies' is distinct from '[]'::jsonb then raise exception 'Inactive batch still affects workspace costs'; end if;

  result:=public.record_platform_groq_billing_invoice(owner_id,account_ref,'invoice-1','USD',issued,issued-1,issued,
    90071992547409945,40,6,90071992547409979,'invoice-file-v2-'||tag,tag||tag,1);
  if result->>'revision' is distinct from '2' then raise exception 'Test invoice correction failed'; end if;
  result:=public.read_workspace_groq_billed_cost(owner_id,brand_one,issued,issued);
  if jsonb_array_length(result->'currencies')<>1 or result->'currencies'->0->>'currency' is distinct from 'INR'
  then raise exception 'Expense report read a superseded invoice revision'; end if;
  result:=public.read_groq_workspace_allocation_review(owner_id,target_invoice);
  if result->>'allocationRevision' is distinct from '0' or result->'unallocated'->>'totalMinor' is distinct from '90071992547409979'
  then raise exception 'Latest invoice is not shown with its reviewable remainder'; end if;
  reset role;

  if (select count(*) from public.groq_invoice_allocation_batches b where b.invoice_id=target_invoice)<>2
    or not exists(select from public.groq_invoice_allocation_reads where actor_user_id=peer_id and scope_ids=array[peer_scope])
    or not exists(select from public.groq_invoice_allocation_batches b where b.invoice_id=target_invoice
      and b.reviewed_by=owner_id and b.allocation_revision=2 and scope_two=any(b.scope_ids))
    or has_table_privilege('service_role','public.groq_invoice_allocation_lines','insert')
    or has_table_privilege('authenticated','public.groq_invoice_allocation_reads','select')
    or has_function_privilege('authenticated','public.read_workspace_groq_billed_cost(text,text,date,date)','execute')
    or has_function_privilege('service_role','public.groq_allocation_review_lines(uuid)','execute')
  then raise exception 'History, scope audit or privileges incorrectly configured'; end if;
end $$;
