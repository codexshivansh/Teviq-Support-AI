create table public.groq_invoice_allocation_batches (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null,
  invoice_revision integer not null,
  allocation_revision integer not null check (allocation_revision>0),
  archive_ref text not null check (archive_ref ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$'),
  archive_sha256 text not null check (archive_sha256 ~ '^[a-f0-9]{64}$'),
  reviewed_by text not null references public.platform_team_members(user_id) on delete restrict,
  reviewed_at timestamptz not null,
  scope_ids uuid[] not null,
  foreign key(invoice_id,invoice_revision) references public.groq_billing_invoice_revisions(invoice_id,revision) on delete restrict,
  unique(invoice_id,invoice_revision,allocation_revision)
);
create index groq_invoice_allocation_archive_idx on public.groq_invoice_allocation_batches(archive_sha256);

create table public.groq_invoice_allocation_lines (
  batch_id uuid not null references public.groq_invoice_allocation_batches(id) on delete restrict,
  brand_id text not null references public.brands(id) on delete restrict,
  project_ref text not null check (project_ref ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$'),
  subtotal_minor bigint not null check (subtotal_minor between 0 and 999999999999999999),
  tax_minor bigint not null check (tax_minor between 0 and 999999999999999999),
  credits_minor bigint not null check (credits_minor between 0 and 999999999999999999),
  total_minor bigint generated always as (subtotal_minor+tax_minor-credits_minor) stored,
  check (total_minor between 0 and 999999999999999999 and subtotal_minor+tax_minor>0),
  primary key(batch_id,brand_id,project_ref)
);
create index groq_invoice_allocation_workspace_idx on public.groq_invoice_allocation_lines(brand_id,batch_id);

create table public.groq_invoice_allocation_reads (
  id uuid primary key default gen_random_uuid(),
  actor_user_id text not null references public.platform_team_members(user_id) on delete restrict,
  brand_id text references public.brands(id) on delete restrict,
  invoice_id uuid references public.groq_billing_invoices(id) on delete restrict,
  scope_ids uuid[] not null,
  accessed_at timestamptz not null,
  check ((brand_id is not null)<>(invoice_id is not null))
);

alter table public.groq_invoice_allocation_batches enable row level security;
alter table public.groq_invoice_allocation_lines enable row level security;
alter table public.groq_invoice_allocation_reads enable row level security;
revoke all on table public.groq_invoice_allocation_batches,public.groq_invoice_allocation_lines,public.groq_invoice_allocation_reads
  from public, anon, authenticated, service_role;

-- Callers authorize and lock the Platform member before use. Select at most
-- one current grant for each exact workspace, retaining overlap fallback.
create function public.lock_groq_allocation_grants(p_actor text,p_brands text[],p_role text)
returns table(brand_id text,scope_id uuid,expires_at timestamptz)
language sql security definer set search_path = '' as $$
  with eligible as materialized (
    select scope.brand_id,scope.id,scope.expires_at
    from public.platform_team_workspace_scopes scope
    join public.brands brand on brand.id=scope.brand_id and brand.is_active
    where scope.user_id=p_actor and scope.brand_id=any(p_brands) and scope.revoked_at is null
      and scope.granted_at<=clock_timestamp() and scope.expires_at>clock_timestamp()
      and (p_role='platform_owner' or (p_role='cofounder_admin' and not exists (
        select from public.platform_workspace_read_restrictions r
        where r.user_id=p_actor and r.brand_id=scope.brand_id and r.permission='subscription_finance'
      )))
    order by scope.brand_id,scope.id for share of scope,brand
  )
  select distinct on (eligible.brand_id) eligible.brand_id,eligible.id,eligible.expires_at
    from eligible where eligible.expires_at>clock_timestamp()
    order by eligible.brand_id,eligible.expires_at desc,eligible.id
$$;

create function public.groq_allocation_review_lines(p_batch uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('brandId',brand_id,'projectRef',project_ref,
    'subtotalMinor',subtotal_minor::text,'taxMinor',tax_minor::text,'creditsMinor',credits_minor::text)
    order by brand_id,project_ref),'[]'::jsonb)
  from public.groq_invoice_allocation_lines where batch_id=p_batch
$$;

create function public.record_groq_workspace_allocation(
  p_actor text,p_invoice uuid,p_invoice_revision integer,p_expected_allocation_revision integer,
  p_archive text,p_sha256 text,p_lines jsonb
)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
  invoice public.groq_billing_invoice_revisions%rowtype;
  existing public.groq_invoice_allocation_batches%rowtype;
  targets text[];
  authorized_scopes uuid[];
  expiry timestamptz;
  canonical jsonb;
  new_batch uuid;
  next_revision integer;
  subtotal numeric;
  tax numeric;
  credits numeric;
  bad_amount boolean;
begin
  perform 1 from public.platform_team_members where user_id=p_actor and status='active'
    and role='platform_owner' and verified_at<=statement_timestamp() for share;
  if not found then return null; end if;

  if p_invoice is null or coalesce(p_invoice_revision,0)<1 or coalesce(p_expected_allocation_revision,-1)<0
    or coalesce(p_archive,'') !~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$'
    or coalesce(p_sha256,'') !~ '^[a-f0-9]{64}$'
    or jsonb_typeof(p_lines) is distinct from 'array' then raise exception 'invalid_groq_allocation'; end if;
  if jsonb_array_length(p_lines)>100 then raise exception 'invalid_groq_allocation'; end if;
  if exists(select from jsonb_array_elements(p_lines) line
    where jsonb_typeof(line)<>'object') then raise exception 'invalid_groq_allocation'; end if;
  if exists(select from jsonb_array_elements(p_lines) line
    where not (line ?& array['brandId','projectRef','subtotalMinor','taxMinor','creditsMinor'])
      or line-array['brandId','projectRef','subtotalMinor','taxMinor','creditsMinor']<>'{}'::jsonb
      or jsonb_typeof(line->'brandId')<>'string' or (line->>'brandId') !~ '^[A-Za-z0-9_-]{1,200}$'
      or jsonb_typeof(line->'projectRef')<>'string' or (line->>'projectRef') !~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$'
      or exists(select from unnest(array['subtotalMinor','taxMinor','creditsMinor']) field
        where jsonb_typeof(line->field)<>'string' or line->>field !~ '^(0|[1-9][0-9]{0,17})$')
  ) then raise exception 'invalid_groq_allocation'; end if;
  if exists(select from jsonb_array_elements(p_lines) line group by line->>'brandId',line->>'projectRef'
    having count(*)>1) then raise exception 'duplicate_groq_workspace_project'; end if;

  perform pg_advisory_xact_lock(hashtextextended('groq-allocation-archive:'||p_sha256,0));
  perform 1 from public.groq_billing_invoices where id=p_invoice for update;
  if not found then return jsonb_build_object('status','invoice_unavailable'); end if;
  select * into invoice from public.groq_billing_invoice_revisions
    where invoice_id=p_invoice order by revision desc limit 1;
  if not found or invoice.revision<>p_invoice_revision then
    return jsonb_build_object('status','invoice_revision_conflict');
  end if;
  select * into existing from public.groq_invoice_allocation_batches
    where invoice_id=p_invoice and invoice_revision=p_invoice_revision order by allocation_revision desc limit 1;

  -- Replacing the batch can also remove previously attributed costs.
  select coalesce(array_agg(brand_id order by brand_id),'{}') into targets from (
    select line->>'brandId' as brand_id from jsonb_array_elements(p_lines) line
    union select line.brand_id from public.groq_invoice_allocation_lines line where batch_id=existing.id
  ) target;
  select coalesce(array_agg(scope_id order by brand_id),'{}'),min(expires_at)
    into authorized_scopes,expiry from public.lock_groq_allocation_grants(p_actor,targets,'platform_owner');
  if cardinality(targets)<>cardinality(authorized_scopes) or expiry<=clock_timestamp() then return null; end if;

  select coalesce(jsonb_agg(line order by line->>'brandId',line->>'projectRef'),'[]'::jsonb),
    coalesce(sum((line->>'subtotalMinor')::numeric),0),coalesce(sum((line->>'taxMinor')::numeric),0),
    coalesce(sum((line->>'creditsMinor')::numeric),0),
    coalesce(bool_or(s+t=0 or s+t-c not between 0 and 999999999999999999),false)
    into canonical,subtotal,tax,credits,bad_amount
  from jsonb_array_elements(p_lines) line
  cross join lateral (
    select (line->>'subtotalMinor')::numeric s,(line->>'taxMinor')::numeric t,(line->>'creditsMinor')::numeric c
  ) amounts;
  if bad_amount or subtotal>invoice.subtotal_minor or tax>invoice.tax_minor or credits>invoice.applied_credits_minor
    or subtotal+tax-credits>invoice.total_minor then return jsonb_build_object('status','invoice_budget_exceeded'); end if;

  if exists(select from public.groq_invoice_allocation_batches b
    where b.archive_sha256=p_sha256 and b.invoice_id<>p_invoice)
  then return jsonb_build_object('status','archive_conflict'); end if;

  if existing.id is not null and existing.archive_ref=p_archive and existing.archive_sha256=p_sha256
    and public.groq_allocation_review_lines(existing.id)=canonical then
    return jsonb_build_object('status','replayed','allocationRevision',existing.allocation_revision);
  end if;
  if coalesce(existing.allocation_revision,0)<>p_expected_allocation_revision then
    return jsonb_build_object('status','allocation_revision_conflict');
  end if;
  if existing.id is null and cardinality(targets)=0 then return jsonb_build_object('status','empty_allocation'); end if;

  if expiry<=clock_timestamp() then return null; end if;
  next_revision:=coalesce(existing.allocation_revision,0)+1;
  insert into public.groq_invoice_allocation_batches(invoice_id,invoice_revision,allocation_revision,
    archive_ref,archive_sha256,reviewed_by,reviewed_at,scope_ids)
  values(p_invoice,p_invoice_revision,next_revision,p_archive,p_sha256,p_actor,clock_timestamp(),authorized_scopes)
  returning id into new_batch;
  insert into public.groq_invoice_allocation_lines(batch_id,brand_id,project_ref,subtotal_minor,tax_minor,credits_minor)
    select new_batch,line->>'brandId',line->>'projectRef',(line->>'subtotalMinor')::bigint,
      (line->>'taxMinor')::bigint,(line->>'creditsMinor')::bigint from jsonb_array_elements(canonical) line;
  return jsonb_build_object('status','recorded','allocationRevision',next_revision);
end;
$$;

create function public.read_groq_workspace_allocation_review(p_actor text,p_invoice uuid)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
  invoice public.groq_billing_invoice_revisions%rowtype;
  batch public.groq_invoice_allocation_batches%rowtype;
  invoice_currency text;
  targets text[];
  scope_ids uuid[];
  expiry timestamptz;
  unallocated record;
begin
  perform 1 from public.platform_team_members where user_id=p_actor and status='active'
    and role='platform_owner' and verified_at<=statement_timestamp() for share;
  if not found then return null; end if;
  select currency into invoice_currency from public.groq_billing_invoices where id=p_invoice for share;
  if not found then return jsonb_build_object('status','invoice_unavailable'); end if;
  select * into strict invoice from public.groq_billing_invoice_revisions where invoice_id=p_invoice order by revision desc limit 1;
  select * into batch from public.groq_invoice_allocation_batches where invoice_id=p_invoice and invoice_revision=invoice.revision
    order by allocation_revision desc limit 1;
  select coalesce(array_agg(distinct brand_id),'{}') into targets
    from public.groq_invoice_allocation_lines where batch_id=batch.id;
  select coalesce(array_agg(scope_id order by brand_id),'{}'),min(expires_at)
    into scope_ids,expiry from public.lock_groq_allocation_grants(p_actor,targets,'platform_owner');
  if cardinality(targets)<>cardinality(scope_ids) or expiry<=clock_timestamp() then return null; end if;
  select invoice.subtotal_minor-coalesce(sum(subtotal_minor),0) subtotal,
    invoice.tax_minor-coalesce(sum(tax_minor),0) tax,invoice.applied_credits_minor-coalesce(sum(credits_minor),0) credits,
    invoice.total_minor-coalesce(sum(total_minor),0) total
    into unallocated from public.groq_invoice_allocation_lines where batch_id=batch.id;
  if expiry<=clock_timestamp() then return null; end if;
  insert into public.groq_invoice_allocation_reads(actor_user_id,invoice_id,scope_ids,accessed_at)
    values(p_actor,p_invoice,scope_ids,clock_timestamp());
  return jsonb_build_object('invoiceId',p_invoice,'invoiceRevision',invoice.revision,'currency',invoice_currency,
    'allocationRevision',coalesce(batch.allocation_revision,0),'scopeExpiresAt',expiry,
    'archiveRef',batch.archive_ref,'archiveSha256',batch.archive_sha256,'reviewedAt',batch.reviewed_at,
    'reviewedBy',batch.reviewed_by,'lines',public.groq_allocation_review_lines(batch.id),
    'unallocated',jsonb_build_object('subtotalMinor',unallocated.subtotal::text,'taxMinor',unallocated.tax::text,
      'creditsMinor',unallocated.credits::text,'totalMinor',unallocated.total::text));
end;
$$;

create function public.read_workspace_groq_billed_cost(p_actor text,p_brand text,p_from date,p_through date)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
  actor_role text;
  chosen_scope uuid;
  expiry timestamptz;
  amounts jsonb;
begin
  select role into actor_role from public.platform_team_members where user_id=p_actor and status='active'
    and role in ('platform_owner','cofounder_admin') and verified_at<=statement_timestamp() for share;
  if not found then return null; end if;
  select scope_id,expires_at into chosen_scope,expiry from public.lock_groq_allocation_grants(p_actor,array[p_brand],actor_role);
  if not found then return null; end if;
  if p_from is null or p_through is null or not isfinite(p_from) or not isfinite(p_through)
    or p_through-p_from not between 0 and 92 or p_through>(clock_timestamp() at time zone 'UTC')::date then
    raise exception 'invalid_groq_allocated_cost_period';
  end if;

  with totals as (
    select invoice.currency,count(distinct source.invoice_id) invoices,sum(line.subtotal_minor) subtotal,
      sum(line.tax_minor) tax,sum(line.credits_minor) credits,sum(line.total_minor) total
    from public.groq_invoice_allocation_lines line
    join public.groq_invoice_allocation_batches batch on batch.id=line.batch_id
    join public.groq_billing_invoice_revisions source on (source.invoice_id,source.revision)=(batch.invoice_id,batch.invoice_revision)
    join public.groq_billing_invoices invoice on invoice.id=source.invoice_id
    where line.brand_id=p_brand and source.issued_on between p_from and p_through
      and not exists (select from public.groq_billing_invoice_revisions newer where newer.invoice_id=source.invoice_id
        and newer.revision>source.revision)
      and not exists (select from public.groq_invoice_allocation_batches newer where newer.invoice_id=batch.invoice_id
        and newer.invoice_revision=batch.invoice_revision and newer.allocation_revision>batch.allocation_revision)
    group by invoice.currency
  )
  select coalesce(jsonb_agg(jsonb_build_object('currency',currency,'invoices',invoices,'subtotalMinor',subtotal::text,
    'taxMinor',tax::text,'creditsMinor',credits::text,'totalMinor',total::text) order by currency),'[]'::jsonb)
    into amounts from totals;
  if expiry<=clock_timestamp() then return null; end if;
  insert into public.groq_invoice_allocation_reads(actor_user_id,brand_id,scope_ids,accessed_at)
    values(p_actor,p_brand,array[chosen_scope],clock_timestamp());
  return jsonb_build_object('basis','reviewed_invoice_allocation','brandId',p_brand,'scopeExpiresAt',expiry,
    'from',to_char(p_from,'YYYY-MM-DD'),'through',to_char(p_through,'YYYY-MM-DD'),'currencies',amounts);
end;
$$;

revoke all on function public.lock_groq_allocation_grants(text,text[],text),public.groq_allocation_review_lines(uuid),
  public.record_groq_workspace_allocation(text,uuid,integer,integer,text,text,jsonb),
  public.read_groq_workspace_allocation_review(text,uuid),public.read_workspace_groq_billed_cost(text,text,date,date)
  from public, anon, authenticated, service_role;
grant execute on function public.record_groq_workspace_allocation(text,uuid,integer,integer,text,text,jsonb),
  public.read_groq_workspace_allocation_review(text,uuid),public.read_workspace_groq_billed_cost(text,text,date,date)
  to service_role;
