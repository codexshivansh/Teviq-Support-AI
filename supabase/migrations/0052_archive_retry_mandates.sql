-- Keep a trace of each provider mandate retired before a full-trial retry.
create table public.billing_subscription_attempt_archive (
 id bigint generated always as identity primary key,
 subscription_id uuid not null references public.billing_subscriptions(id),
 attempt_no integer not null check(attempt_no > 0),
 provider_subscription_id text not null unique,
 trial_ends_at timestamptz not null,
 closed_at timestamptz not null default now(),
 reason text not null check(reason='insufficient_trial_time'),
 unique(subscription_id,attempt_no)
);
alter table public.billing_subscription_attempt_archive enable row level security;
revoke all on public.billing_subscription_attempt_archive from public,anon,authenticated;
grant select,insert on public.billing_subscription_attempt_archive to service_role;
alter table public.billing_subscriptions add column attempt_no integer not null default 1 check(attempt_no > 0);

-- Called only after a fresh provider read-back confirms a terminal mandate and
-- confirms that no recurring invoice has been paid. Row locking makes retries
-- idempotent at the database boundary.
create function public.restart_subscription_setup(p_id uuid,p_provider text,p_consent text)
returns void language plpgsql security definer set search_path=public as $$
declare s public.billing_subscriptions%rowtype; reset_at timestamptz;
begin
 select * into strict s from public.billing_subscriptions where id=p_id for update;
 if not s.retry_required or s.review_required or s.provider_subscription_id is distinct from p_provider
    or s.provider_status not in ('cancelled','expired') or s.access_started_at is not null
    or s.paid_until is not null or s.attempt_no>=10 or coalesce(p_consent,'')='' then
   raise exception 'Mandate retry requires review';
 end if;
 if exists(select 1 from public.billing_subscription_payments where subscription_id=p_id) then
   raise exception 'Paid mandate cannot be retried';
 end if;
 insert into public.billing_subscription_attempt_archive(subscription_id,attempt_no,provider_subscription_id,trial_ends_at,reason)
 values(s.id,s.attempt_no,s.provider_subscription_id,s.trial_ends_at,'insufficient_trial_time');
 reset_at:=date_trunc('second',now());
 update public.billing_subscriptions set
   provider_subscription_id=null,provider_status='creating',attempt_no=attempt_no+1,
   trial_started_at=reset_at,trial_ends_at=reset_at+interval '78 hours',
   consent_version=p_consent,consent_at=now(),cancel_requested_at=null,cancelled_at=null,
   retry_required=false,last_checked_at=null
 where id=p_id;
end $$;
revoke all on function public.restart_subscription_setup(uuid,text,text) from public,anon,authenticated;
grant execute on function public.restart_subscription_setup(uuid,text,text) to service_role;
