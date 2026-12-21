-- Retain opaque identities across rails without introducing a financial
-- parent or changing the legacy receipt schema, FK or recovery projection.
create table teviq_billing_private.groq_receipt_identities (
  reservation_id uuid primary key,
  funding_rail text not null check (funding_rail in ('legacy_wallet','regional')),
  provider_request_id text unique check (provider_request_id ~ '^(req|rq)_[A-Za-z0-9_-]{6,100}$'),
  completion_id text unique check (completion_id ~ '^chatcmpl-[A-Za-z0-9_-]{6,100}$')
);
alter table teviq_billing_private.groq_receipt_identities enable row level security;
revoke all on teviq_billing_private.groq_receipt_identities from public,anon,authenticated,service_role;

create function teviq_billing_private.record_legacy_groq_receipt_identity()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  if tg_op='UPDATE' then
    if (old.reservation_id,old.provider_request_id,old.completion_id)
      is distinct from (new.reservation_id,new.provider_request_id,new.completion_id)
    then raise exception using errcode='23514',message='Groq receipt identity is immutable'; end if;
    return new;
  end if;

  insert into teviq_billing_private.groq_receipt_identities
    (reservation_id,funding_rail,provider_request_id,completion_id)
  values (new.reservation_id,'legacy_wallet',new.provider_request_id,new.completion_id)
  on conflict (reservation_id) do nothing;
  if not found and not exists (
    select from teviq_billing_private.groq_receipt_identities identity
    where identity.reservation_id=new.reservation_id and identity.funding_rail='legacy_wallet'
      and (identity.provider_request_id,identity.completion_id)
        is not distinct from (new.provider_request_id,new.completion_id)
  ) then raise exception using errcode='23505',message='Conflicting Groq receipt identity'; end if;
  return new;
end;
$$;
revoke all on function teviq_billing_private.record_legacy_groq_receipt_identity()
  from public,anon,authenticated,service_role;

-- The lock, historical projection and trigger installation are one statement.
-- Legacy receipts written before this lock are included in the bootstrap;
-- writers that wait for it register their identities through the trigger.
do $install_groq_identity_registry$
begin
  lock table public.ai_groq_request_receipts in share row exclusive mode;
  insert into teviq_billing_private.groq_receipt_identities
    (reservation_id,funding_rail,provider_request_id,completion_id)
  select reservation_id,'legacy_wallet',provider_request_id,completion_id from public.ai_groq_request_receipts;

  create trigger register_legacy_groq_receipt_identity
    after insert or update of reservation_id,provider_request_id,completion_id on public.ai_groq_request_receipts
    for each row execute function teviq_billing_private.record_legacy_groq_receipt_identity();
end;
$install_groq_identity_registry$;
