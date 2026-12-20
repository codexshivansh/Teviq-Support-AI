-- Run within the staging rollback harness. Fixtures use a historical issue date.
do $$
declare
  suffix text := replace(gen_random_uuid()::text,'-','');
  owner_id text := 'user_QaGroqOwner'||suffix;
  cofounder_id text := 'user_QaGroqPeer'||suffix;
  account_name text := 'qa-groq-'||suffix;
  digest_one text := suffix||suffix;
  digest_two text := reverse(suffix)||reverse(suffix);
  digest_three text := md5(suffix)||md5(suffix);
  issued date := '2001-01-04';
  coverage date := '2001-01-01';
  evidence uuid;
  current_result jsonb;
  replay jsonb;
  first_document text := 'archive-'||suffix;
  invoice_total bigint := 90071992547409932;
begin
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
    values (owner_id,'platform_owner','active',owner_id,account_name,statement_timestamp()),
      (cofounder_id,'cofounder_admin','active',owner_id,account_name,statement_timestamp());

  set local role service_role;
  if public.read_platform_groq_billing_evidence(cofounder_id,issued,issued) is not null
    or public.record_platform_groq_billing_invoice(cofounder_id,account_name,'invoice-1','USD',issued,coverage,issued,
      invoice_total,20,20,invoice_total,first_document,digest_one,null) is not null
  then raise exception 'Co-founder received account-wide billing evidence access'; end if;

  current_result := public.record_platform_groq_billing_invoice(owner_id,account_name,'invoice-1','USD',
    issued,coverage,issued,invoice_total,20,20,invoice_total,first_document,digest_one,null);
  evidence := (current_result->>'invoiceId')::uuid;
  if current_result->>'status' is distinct from 'recorded' or current_result->>'revision' is distinct from '1'
    or evidence is null then raise exception 'Expected first invoice revision'; end if;
  replay := public.record_platform_groq_billing_invoice(owner_id,account_name,'invoice-1','USD',
    issued,coverage,issued,invoice_total,20,20,invoice_total,first_document,digest_one,null);
  if replay is distinct from current_result||'{"status":"replayed"}'::jsonb then raise exception 'Unexpected replay identity'; end if;

  if public.record_platform_groq_billing_invoice(owner_id,account_name||'-other','invoice-1','USD',
    issued,coverage,issued,invoice_total,20,20,invoice_total,first_document,digest_one,null)->>'status'
    is distinct from 'evidence_conflict' then raise exception 'Same document admitted a second expense'; end if;
  if public.record_platform_groq_billing_invoice(owner_id,account_name,'invoice-1','INR',
    issued,coverage,issued,invoice_total,20,20,invoice_total,first_document,digest_one,1)->>'status'
    is distinct from 'evidence_conflict' then raise exception 'An existing invoice changed currency'; end if;
  if public.record_platform_groq_billing_invoice(owner_id,account_name,'invoice-1','USD',
    issued,coverage,issued,invoice_total,20,19,invoice_total+1,first_document,digest_one,null)->>'status'
    is distinct from 'revision_conflict' then raise exception 'Stale caller could amend evidence'; end if;

  begin
    perform public.record_platform_groq_billing_invoice(owner_id,account_name,'invoice-1','USD',
      issued,coverage,issued,invoice_total,20,1,invoice_total,first_document,digest_one,1);
    raise exception 'Invalid arithmetic was accepted';
  exception when raise_exception then
    if sqlerrm is distinct from 'invalid_groq_billing_invoice' then raise; end if;
  end;

  current_result := public.record_platform_groq_billing_invoice(owner_id,account_name,'invoice-1','USD',
    issued+2,coverage,issued,invoice_total,22,20,invoice_total+2,first_document,digest_one,1);
  if current_result is distinct from jsonb_build_object('status','recorded','invoiceId',evidence,'revision',2)
  then raise exception 'Expected retained identity and revision 2'; end if;
  replay := public.record_platform_groq_billing_invoice(owner_id,account_name,'invoice-1','USD',
    issued+2,coverage,issued,invoice_total,22,20,invoice_total+2,first_document,digest_one,1);
  if replay is distinct from current_result||'{"status":"replayed"}'::jsonb
  then raise exception 'An interrupted correction cannot be retried'; end if;

  perform public.record_platform_groq_billing_invoice(owner_id,account_name,'invoice-2','USD',
    issued+2,coverage,issued,1000,2,5,997,'archive-second-'||suffix,digest_two,null);
  perform public.record_platform_groq_billing_invoice(owner_id,account_name,'invoice-3','INR',
    issued+2,coverage,issued,250,0,0,250,'archive-third-'||suffix,digest_three,null);
  current_result := public.read_platform_groq_billing_evidence(owner_id,issued,issued);
  if current_result->>'totalInvoices' is distinct from '0' then raise exception 'A stale invoice affected earlier totals'; end if;
  current_result := public.read_platform_groq_billing_evidence(owner_id,issued,issued+2);
  if current_result->>'totalInvoices' is distinct from '3'
    or current_result->'currencies' is distinct from jsonb_build_array(
      jsonb_build_object('currency','INR','invoices',1,'subtotalMinor','250','taxMinor','0','appliedCreditsMinor','0','totalMinor','250'),
      jsonb_build_object('currency','USD','invoices',2,'subtotalMinor',(invoice_total+1000)::text,'taxMinor','24',
        'appliedCreditsMinor','25','totalMinor',(invoice_total+999)::text))
    or not exists (select from jsonb_array_elements(current_result->'invoices') row
      where row->>'invoiceId'=evidence::text and row->>'revision'='2' and row->>'documentRef'=first_document
        and row->>'documentSha256'=digest_one and row->>'reviewedBy'=owner_id)
  then raise exception 'Account evidence did not reconcile signed-off each-currency totals and audit'; end if;
  reset role;

  if (select count(*) from public.groq_billing_invoice_revisions r
      join public.groq_billing_invoices i on i.id=r.invoice_id where i.account_ref=account_name)<>4
    or not exists(select from public.groq_billing_invoice_revisions where invoice_id=evidence and revision=1 and total_minor=invoice_total)
    or (select count(*) from public.groq_billing_evidence_reads where actor_user_id=owner_id and invoice_count in (0,3))<>2
    or exists(select from public.groq_billing_evidence_reads where actor_user_id=cofounder_id)
    or has_table_privilege('authenticated','public.groq_billing_invoices','select')
    or has_table_privilege('service_role','public.groq_billing_invoice_revisions','insert')
    or has_table_privilege('service_role','public.groq_billing_evidence_reads','select')
    or has_function_privilege('anon','public.read_platform_groq_billing_evidence(text,date,date)','execute')
  then raise exception 'Invalid evidence persistence, audit or grants'; end if;

  update public.platform_team_members set status='suspended' where user_id=owner_id;
  set local role service_role;
  if public.read_platform_groq_billing_evidence(owner_id,issued,issued+2) is not null
    or public.record_platform_groq_billing_invoice(owner_id,account_name,'invoice-1','USD',
      issued+2,coverage,issued,invoice_total,22,20,invoice_total+2,first_document,digest_one,2) is not null
  then raise exception 'Suspended owner retained invoice authority'; end if;
  reset role;
end
$$;
