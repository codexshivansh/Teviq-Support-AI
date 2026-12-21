-- Expiry ends session evidence. Keep the issuer event and opaque proof digest
-- for replay exclusion because the original issuer retention window is unknown.
alter table teviq_billing_private.regional_website_bootstrap_proofs
  drop constraint regional_website_bootstrap_unconsumed_session_check,
  add column session_fingerprint_expired_at timestamptz
    check (session_fingerprint_expired_at is null or (
      isfinite(session_fingerprint_expired_at) and session_fingerprint_expired_at>=expires_at and consumed_at is null
    )),
  add constraint regional_website_bootstrap_session_retention_check check (
    (session_fingerprint is null)=(consumed_at is not null or session_fingerprint_expired_at is not null)
  );

create index regional_website_bootstrap_pending_expiry_idx
  on teviq_billing_private.regional_website_bootstrap_proofs(expires_at,proof_digest)
  where session_fingerprint is not null;

-- Extend the existing guarded wallet maintenance RPC and retain its count of
-- expired widget operations and erasure tombstones.
create or replace function public.purge_expired_widget_chat_operations()
returns integer language plpgsql security definer set search_path='' as $$
declare
  removed integer;
  expired_sessions integer;
begin
  with expired as (
    select id from teviq_billing_private.widget_chat_operations
      where expires_at<=statement_timestamp() order by expires_at,id limit 10000 for update skip locked
  )
  delete from teviq_billing_private.widget_chat_operations operation using expired
    where operation.id=expired.id;
  get diagnostics removed = row_count;

  with expired as (
    select brand_id,customer_digest from teviq_billing_private.erased_widget_sessions
      where expires_at<=statement_timestamp() order by expires_at,brand_id,customer_digest
      limit 10000 for update skip locked
  )
  delete from teviq_billing_private.erased_widget_sessions tombstone using expired
    where tombstone.brand_id=expired.brand_id and tombstone.customer_digest=expired.customer_digest;
  get diagnostics expired_sessions = row_count;

  with expired as (
    select proof_digest from teviq_billing_private.regional_website_bootstrap_proofs
      where expires_at<=statement_timestamp() and session_fingerprint is not null
      order by expires_at,proof_digest limit 10000 for update skip locked
  )
  update teviq_billing_private.regional_website_bootstrap_proofs proof
    set session_fingerprint=null,session_fingerprint_expired_at=statement_timestamp()
    from expired where proof.proof_digest=expired.proof_digest;

  return removed+expired_sessions;
end;
$$;
