-- The existing support erasure leaves the inbox tombstone for deduplication.
-- Remove its reply proof in the same transaction without changing the funding
-- admission, receipt, or inbox reservation marker.
create function teviq_billing_private.erase_regional_meta_inbox_reply_proof()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  delete from teviq_billing_private.regional_meta_reply_proofs where inbox_id=new.id;
  return null;
end;
$$;

create trigger erase_regional_meta_inbox_reply_proof
after update of customer_id on public.channel_message_inbox
for each row when (
  new.regional_reservation_id is not null and new.customer_id='erased:'||new.id::text
    and new.reply is null and new.error_code='support_data_erased' and new.status='resolved'
)
execute function teviq_billing_private.erase_regional_meta_inbox_reply_proof();

revoke all on function teviq_billing_private.erase_regional_meta_inbox_reply_proof()
from public,anon,authenticated,service_role;

delete from teviq_billing_private.regional_meta_reply_proofs proof
using public.channel_message_inbox inbox
where proof.inbox_id=inbox.id and inbox.customer_id='erased:'||inbox.id::text;

-- Verified late usage can still be journaled against the exact dispatch.
-- An erased inbox cannot receive a new text proof or restore an old one.
create or replace function teviq_billing_private.record_regional_groq_meta_reply_receipt(
  p_brand text,p_reservation uuid,p_worker uuid,p_dispatch uuid,p_request text,p_completion_id text,
  p_http_status integer,p_prompt integer,p_completion integer,p_total integer,p_model text,p_cached integer,p_reply text
) returns text language plpgsql volatile set search_path='' as $$
declare
  event_id bigint;
  digest bytea;
  prior_digest bytea;
  outcome text;
begin
  if current_setting('transaction_isolation')<>'read committed' then return 'dispatch_unavailable'; end if;
  perform pg_advisory_xact_lock(71224701);
  perform 1 from public.brands where id=p_brand for update;
  if not found then return 'dispatch_unavailable'; end if;

  select inbox.id into event_id
    from teviq_billing_private.regional_funded_admissions admission
    join public.channel_message_inbox inbox on inbox.id=admission.inbox_id
      and inbox.regional_reservation_id=admission.reservation_id
      and (inbox.brand_id,inbox.channel,inbox.reply_operation_id)=
          (admission.brand_id,admission.channel,admission.reply_operation_id)
    where admission.reservation_id=p_reservation and admission.brand_id=p_brand
      and inbox.customer_id<>'erased:'||inbox.id::text
      and inbox.error_code is distinct from 'support_data_erased'
    for key share of inbox;

  outcome := teviq_billing_private.record_regional_groq_receipt(p_brand,p_reservation,p_worker,p_dispatch,p_request,
    p_completion_id,p_http_status,p_prompt,p_completion,p_total,p_model,p_cached);
  if outcome not in ('recorded','already_recorded') then return outcome; end if;
  if event_id is null or p_reply is null or p_reply !~ '[^[:space:]]' then return 'reply_proof_unavailable'; end if;
  digest := sha256(convert_to(p_reply,'UTF8'));

  if outcome='recorded' then
    insert into teviq_billing_private.regional_meta_reply_proofs(reservation_id,inbox_id,dispatch_id,reply_sha256)
    values (p_reservation,event_id,p_dispatch,digest);
    return 'recorded';
  end if;
  select reply_sha256 into prior_digest from teviq_billing_private.regional_meta_reply_proofs
    where reservation_id=p_reservation and inbox_id=event_id and dispatch_id=p_dispatch;
  if not found then return 'reply_proof_unavailable'; end if;
  return case when prior_digest=digest then 'already_recorded' else 'reply_conflict' end;
end;
$$;
