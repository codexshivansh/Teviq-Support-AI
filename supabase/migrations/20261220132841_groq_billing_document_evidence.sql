-- Reviewed invoice facts remain at provider-account scope. No charge or
-- evidence revision assigns expense to a workspace or proves payment.
create table public.groq_billing_invoices (
  id uuid primary key default gen_random_uuid(),
  account_ref text not null check (account_ref ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$'),
  invoice_ref text not null check (invoice_ref ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$'),
  currency text not null check (currency in ('USD','INR')),
  unique(account_ref,invoice_ref)
);

create table public.groq_billing_invoice_revisions (
  invoice_id uuid not null references public.groq_billing_invoices(id) on delete restrict,
  revision integer not null check (revision>0),
  issued_on date not null check (isfinite(issued_on)),
  period_from date not null check (isfinite(period_from)),
  period_through date not null check (isfinite(period_through)),
  subtotal_minor bigint not null check (subtotal_minor between 0 and 999999999999999999),
  tax_minor bigint not null check (tax_minor between 0 and 999999999999999999),
  applied_credits_minor bigint not null check (applied_credits_minor between 0 and 999999999999999999),
  total_minor bigint not null check (total_minor between 0 and 999999999999999999),
  document_ref text not null check (document_ref ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$'),
  document_sha256 text not null check (document_sha256 ~ '^[a-f0-9]{64}$'),
  reviewed_by text not null references public.platform_team_members(user_id) on delete restrict,
  reviewed_at timestamptz not null,
  check (period_through-period_from between 0 and 366 and issued_on>=period_from),
  check (subtotal_minor::numeric+tax_minor::numeric-applied_credits_minor::numeric=total_minor::numeric),
  primary key(invoice_id,revision)
);
create index groq_billing_document_digest_idx on public.groq_billing_invoice_revisions(document_sha256,invoice_id);
create index groq_billing_invoice_issue_idx on public.groq_billing_invoice_revisions(issued_on,invoice_id,revision);

create table public.groq_billing_evidence_reads (
  id uuid primary key default gen_random_uuid(),
  actor_user_id text not null references public.platform_team_members(user_id) on delete restrict,
  issued_from date not null,
  issued_through date not null,
  invoice_count bigint not null check (invoice_count>=0),
  accessed_at timestamptz not null
);

alter table public.groq_billing_invoices enable row level security;
alter table public.groq_billing_invoice_revisions enable row level security;
alter table public.groq_billing_evidence_reads enable row level security;
revoke all on table public.groq_billing_invoices,public.groq_billing_invoice_revisions,public.groq_billing_evidence_reads
  from public, anon, authenticated, service_role;

create function public.record_platform_groq_billing_invoice(
  p_actor text,p_account_ref text,p_invoice_ref text,p_currency text,p_issued_on date,p_period_from date,p_period_through date,
  p_subtotal_minor bigint,p_tax_minor bigint,p_applied_credits_minor bigint,p_total_minor bigint,
  p_document_ref text,p_document_sha256 text,p_expected_revision integer
)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
  identity public.groq_billing_invoices%rowtype;
  previous public.groq_billing_invoice_revisions%rowtype;
  next_revision integer;
begin
  -- Serialize with Platform Owner transfer or removal before writing.
  perform 1 from public.platform_team_members
    where user_id=p_actor and status='active' and role='platform_owner' and verified_at<=statement_timestamp()
    for share;
  if not found then return null; end if;
  if coalesce(p_account_ref,'') !~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$'
    or coalesce(p_invoice_ref,'') !~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$'
    or coalesce(p_document_ref,'') !~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$'
    or coalesce(p_document_sha256,'') !~ '^[a-f0-9]{64}$'
    or p_currency is null or p_currency not in ('USD','INR')
    or p_issued_on is null or not isfinite(p_issued_on) or p_issued_on>(clock_timestamp() at time zone 'UTC')::date
    or p_period_from is null or not isfinite(p_period_from) or p_period_from<date '2000-01-01'
    or p_period_through is null or not isfinite(p_period_through)
    or p_period_through-p_period_from not between 0 and 366 or p_issued_on<p_period_from
    or coalesce(p_subtotal_minor,-1) not between 0 and 999999999999999999
    or coalesce(p_tax_minor,-1) not between 0 and 999999999999999999
    or coalesce(p_applied_credits_minor,-1) not between 0 and 999999999999999999
    or coalesce(p_total_minor,-1) not between 0 and 999999999999999999
    or p_subtotal_minor::numeric+p_tax_minor::numeric-p_applied_credits_minor::numeric<>p_total_minor::numeric
    or (p_expected_revision is not null and p_expected_revision<1)
  then raise exception 'invalid_groq_billing_invoice'; end if;

  -- A document can support corrections to its own invoice, never a new
  -- expense under a different provider account or invoice identity.
  perform pg_advisory_xact_lock(hashtextextended('groq-billing-document:'||p_document_sha256,0));
  if exists (
    select from public.groq_billing_invoice_revisions r
    join public.groq_billing_invoices i on i.id=r.invoice_id
    where r.document_sha256=p_document_sha256 and (i.account_ref,i.invoice_ref)<>(p_account_ref,p_invoice_ref)
  ) then return jsonb_build_object('status','evidence_conflict'); end if;

  select * into identity from public.groq_billing_invoices
    where account_ref=p_account_ref and invoice_ref=p_invoice_ref for update;
  if not found then
    if p_expected_revision is not null then return jsonb_build_object('status','revision_conflict'); end if;
    insert into public.groq_billing_invoices(account_ref,invoice_ref,currency)
      values(p_account_ref,p_invoice_ref,p_currency) on conflict(account_ref,invoice_ref) do nothing;
    select * into strict identity from public.groq_billing_invoices
      where account_ref=p_account_ref and invoice_ref=p_invoice_ref for update;
  end if;
  if identity.currency<>p_currency then return jsonb_build_object('status','evidence_conflict'); end if;

  select * into previous from public.groq_billing_invoice_revisions
    where invoice_id=identity.id order by revision desc limit 1;
  if (previous.issued_on,previous.period_from,previous.period_through,previous.subtotal_minor,previous.tax_minor,
      previous.applied_credits_minor,previous.total_minor,previous.document_ref,previous.document_sha256)
    is not distinct from (p_issued_on,p_period_from,p_period_through,p_subtotal_minor,p_tax_minor,
      p_applied_credits_minor,p_total_minor,p_document_ref,p_document_sha256)
  then return jsonb_build_object('status','replayed','invoiceId',identity.id,'revision',previous.revision); end if;

  if previous.revision is distinct from p_expected_revision then
    return jsonb_build_object('status','revision_conflict');
  end if;
  next_revision := coalesce(previous.revision,0)+1;
  insert into public.groq_billing_invoice_revisions(invoice_id,revision,issued_on,period_from,period_through,
    subtotal_minor,tax_minor,applied_credits_minor,total_minor,document_ref,document_sha256,reviewed_by,reviewed_at)
  values(identity.id,next_revision,p_issued_on,p_period_from,p_period_through,p_subtotal_minor,p_tax_minor,
    p_applied_credits_minor,p_total_minor,p_document_ref,p_document_sha256,p_actor,clock_timestamp());
  return jsonb_build_object('status','recorded','invoiceId',identity.id,'revision',next_revision);
end;
$$;

create function public.read_platform_groq_billing_evidence(p_actor text,p_from date,p_through date)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  observed_at timestamptz;
  count_invoices bigint;
  evidence jsonb;
begin
  perform 1 from public.platform_team_members
    where user_id=p_actor and status='active' and role='platform_owner' and verified_at<=statement_timestamp()
    for share;
  if not found then return null; end if;
  observed_at := clock_timestamp();
  if p_from is null or p_through is null or not isfinite(p_from) or not isfinite(p_through)
    or p_through-p_from not between 0 and 92 or p_through>(observed_at at time zone 'UTC')::date then
    raise exception 'invalid_groq_billing_evidence_period'; end if;

  -- Select the current revision before filtering by issued date. A
  -- correction that moves dates must never leave the old amount in a total.
  with current_invoices as materialized (
    select invoice.account_ref,invoice.invoice_ref,invoice.currency,candidate.*
    from public.groq_billing_invoice_revisions candidate
    join public.groq_billing_invoices invoice on invoice.id=candidate.invoice_id
    where candidate.issued_on between p_from and p_through
      and not exists (
        select from public.groq_billing_invoice_revisions newer
        where newer.invoice_id=candidate.invoice_id and newer.revision>candidate.revision
      )
  ), totals as (
    select currency,count(*) as invoice_count,sum(subtotal_minor) as subtotal,sum(tax_minor) as tax,
      sum(applied_credits_minor) as applied_credits,sum(total_minor) as total
    from current_invoices group by currency
  ), recent as (
    select * from current_invoices order by issued_on desc,invoice_id desc limit 25
  )
  select coalesce((select sum(invoice_count) from totals),0),
    jsonb_build_object('basis','operator_reviewed_account_invoices','from',to_char(p_from,'YYYY-MM-DD'),
      'through',to_char(p_through,'YYYY-MM-DD'),
      'currencies',(select coalesce(jsonb_agg(jsonb_build_object('currency',currency,'invoices',invoice_count,
        'subtotalMinor',subtotal::text,'taxMinor',tax::text,'appliedCreditsMinor',applied_credits::text,
        'totalMinor',total::text) order by currency),'[]'::jsonb) from totals),
      'invoices',(select coalesce(jsonb_agg(jsonb_build_object('invoiceId',invoice_id,'accountRef',account_ref,
        'invoiceRef',invoice_ref,'currency',currency,'revision',revision,'issuedOn',to_char(issued_on,'YYYY-MM-DD'),
        'periodFrom',to_char(period_from,'YYYY-MM-DD'),'periodThrough',to_char(period_through,'YYYY-MM-DD'),
        'subtotalMinor',subtotal_minor::text,'taxMinor',tax_minor::text,'appliedCreditsMinor',applied_credits_minor::text,
        'totalMinor',total_minor::text,'documentRef',document_ref,'documentSha256',document_sha256,
        'reviewedAt',reviewed_at,'reviewedBy',reviewed_by) order by issued_on desc,invoice_id desc),'[]'::jsonb) from recent))
  into count_invoices,evidence;

  insert into public.groq_billing_evidence_reads(actor_user_id,issued_from,issued_through,invoice_count,accessed_at)
    values(p_actor,p_from,p_through,count_invoices,observed_at);
  return evidence || jsonb_build_object('totalInvoices',count_invoices);
end;
$$;

revoke all on function public.record_platform_groq_billing_invoice(text,text,text,text,date,date,date,bigint,bigint,bigint,bigint,text,text,integer),
  public.read_platform_groq_billing_evidence(text,date,date) from public, anon, authenticated, service_role;
grant execute on function public.record_platform_groq_billing_invoice(text,text,text,text,date,date,date,bigint,bigint,bigint,bigint,text,text,integer),
  public.read_platform_groq_billing_evidence(text,date,date) to service_role;
