-- Keep credit and legacy wallet messages distinct so an ambiguous send always
-- retries with the same original message and provider idempotency key.
create table public.credit_billing_notification_preferences (
  brand_id text primary key references public.brands(id),
  usage_since timestamptz,
  payments_since timestamptz,
  updated_at timestamptz not null,
  updated_by text not null
);
alter table public.credit_billing_notification_preferences enable row level security;
revoke all on public.credit_billing_notification_preferences from public,anon,authenticated,service_role;

alter table public.ai_wallet_usage_alerts
  add column credit_recharge_id uuid references public.ai_wallet_recharges(id),
  drop constraint ai_wallet_usage_alert_kind_check,
  add constraint ai_wallet_usage_alert_kind_check check (
    (credit_recharge_id is null and (
      (kind='included_usage' and cycle_id is not null and window_ends_at is null
        and threshold_percent is not null and threshold_percent in (50,80,90,95,100))
      or (kind='credit_included_usage' and cycle_id is not null and window_ends_at is null
        and threshold_percent is not null and threshold_percent in (75,90,100))
      or (kind='low_prepaid' and cycle_id is null and window_ends_at is null and threshold_percent is null)
      or (kind in ('daily_spending_cap','credit_daily_cap') and cycle_id is not null
        and window_ends_at is not null and threshold_percent is null)
      or (kind in ('cycle_spending_cap','insufficient_credit','credit_cycle_cap','credit_shortfall','credit_exhausted')
        and cycle_id is not null and window_ends_at is null and threshold_percent is null)
    ))
    or (kind='credit_recharge_paid' and credit_recharge_id is not null and cycle_id is null
      and window_ends_at is null and threshold_percent is null)
  );
create unique index ai_wallet_alert_credit_daily_once
  on public.ai_wallet_usage_alerts(brand_id,window_ends_at) where kind='credit_daily_cap';
create unique index ai_wallet_alert_credit_cycle_once
  on public.ai_wallet_usage_alerts(cycle_id,kind) where kind in ('credit_cycle_cap','credit_shortfall','credit_exhausted');
create unique index ai_wallet_alert_credit_recharge_once
  on public.ai_wallet_usage_alerts(credit_recharge_id) where credit_recharge_id is not null;

alter table public.ai_wallet_alert_emails
  drop constraint ai_wallet_alert_emails_last_error_check,
  add constraint ai_wallet_alert_emails_last_error_check check (last_error in (
    'recipient_unverified','recipient_or_payload_changed','provider_rejected','provider_uncertain',
    'lookup_unavailable','send_window_expired','wallet_balance_recovered','provider_receipt_conflict',
    'credit_notification_obsolete'
  ));

create function public.credit_notification_enabled(p_brand text,p_kind text,p_created_at timestamptz)
returns boolean language sql stable set search_path = '' as $$
  select case
    when p_kind not in ('credit_included_usage','credit_daily_cap','credit_cycle_cap',
      'credit_shortfall','credit_exhausted','credit_recharge_paid') then true
    when not exists(select from public.billing_subscriptions
      where brand_id=p_brand and plan_version='credit-subscription-inr-v1') then false
    else coalesce((select coalesce(p_created_at >=
      case when p_kind='credit_recharge_paid' then p.payments_since else p.usage_since end,false)
      from public.credit_billing_notification_preferences p where p.brand_id=p_brand),true)
  end;
$$;

create function public.read_customer_credit_notifications(p_brand text,p_actor text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  settings public.credit_billing_notification_preferences%rowtype;
begin
  if public.workspace_team_role(p_actor,p_brand) is distinct from 'owner'
    or not exists(select from public.billing_subscriptions
      where brand_id=p_brand and plan_version='credit-subscription-inr-v1') then return null; end if;
  select * into settings from public.credit_billing_notification_preferences where brand_id=p_brand;
  return jsonb_build_object(
    'usage',settings.brand_id is null or settings.usage_since is not null,
    'payments',settings.brand_id is null or settings.payments_since is not null,
    'events',coalesce((
      select jsonb_agg(jsonb_build_object('id',id,'kind',kind,'threshold',threshold_percent,'at',created_at)
        order by created_at desc,id desc)
      from (select id,kind,threshold_percent,created_at from public.ai_wallet_usage_alerts
        where brand_id=p_brand and kind in ('credit_included_usage','credit_daily_cap','credit_cycle_cap',
          'credit_shortfall','credit_exhausted','credit_recharge_paid')
        order by created_at desc,id desc limit 12) recent
    ),'[]'::jsonb)
  );
end;
$$;

create function public.update_customer_credit_notifications(
  p_brand text,p_actor text,p_usage boolean,p_payments boolean
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  changed_at timestamptz;
begin
  if p_usage is null or p_payments is null then raise exception 'invalid_credit_notification_preferences'; end if;
  perform 1 from public.brands where id=p_brand and is_active for no key update;
  if not found or public.workspace_team_role(p_actor,p_brand) is distinct from 'owner'
    or not exists(select from public.billing_subscriptions
      where brand_id=p_brand and plan_version='credit-subscription-inr-v1') then return null; end if;
  changed_at:=clock_timestamp();
  insert into public.credit_billing_notification_preferences as p(brand_id,usage_since,payments_since,updated_at,updated_by)
    values(p_brand,case when p_usage then '-infinity'::timestamptz end,
      case when p_payments then '-infinity'::timestamptz end,changed_at,p_actor)
  on conflict (brand_id) do update set
    usage_since=case when p_usage then coalesce(p.usage_since,changed_at) end,
    payments_since=case when p_payments then coalesce(p.payments_since,changed_at) end,
    updated_at=changed_at,updated_by=p_actor
  where (p.usage_since is not null,p.payments_since is not null) is distinct from (p_usage,p_payments);
  return public.read_customer_credit_notifications(p_brand,p_actor);
end;
$$;

-- Count settled remaining units, including any provisional holds. Review blocks
-- and inactive cycles have no balance alert context.
create function public.credit_notification_balance(p_brand text,p_cycle uuid)
returns numeric language sql stable set search_path = '' as $$
  select case when now()<c.period_end then c.included_allowance-c.included_used else 0 end
    + case when c.cycle_kind='trial' then 0 else coalesce((
      select sum(l.available_units::numeric+l.held_units) from public.spendable_purchased_credit_lots(p_brand) l
    ),0) end
  from public.ai_usage_cycles c
  join public.billing_subscriptions s on s.id=c.subscription_id and s.brand_id=c.brand_id
  where c.id=p_cycle and c.brand_id=p_brand and s.plan_version='credit-subscription-inr-v1'
    and not (s.review_required or s.renewal_charge_review_required or s.subscription_refund_review_required)
    and not exists(select from public.ai_wallet_recharges r
      where r.brand_id=p_brand and r.status='paid' and r.review_required)
    and exists (select from unnest(array['widget','whatsapp','instagram']) channel(name) where
      (c.period_start<=now() and now()<c.period_end and public.billing_channel_allowed(p_brand,channel.name))
      or (c.cycle_kind='paid' and c.period_end=s.paid_until and public.billing_grace_eligible(p_brand,channel.name))
    );
$$;

create or replace function public.record_included_usage_alerts()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  credit_plan boolean;
  highest smallint;
begin
  select s.plan_version='credit-subscription-inr-v1' into credit_plan from public.billing_subscriptions s
    where s.id=new.subscription_id and s.brand_id=new.brand_id;
  if coalesce(credit_plan,false) then
    select max(percent) into highest from unnest(array[75,90,100]::smallint[]) levels(percent)
    where old.included_used::numeric*100<new.included_allowance::numeric*percent
      and new.included_used::numeric*100>=new.included_allowance::numeric*percent;
    if highest is not null then
      insert into public.ai_wallet_usage_alerts(brand_id,cycle_id,kind,threshold_percent,created_at)
        values(new.brand_id,new.id,'credit_included_usage',highest,clock_timestamp())
        on conflict (cycle_id,threshold_percent) do nothing;
    end if;
  else
    insert into public.ai_wallet_usage_alerts (brand_id,cycle_id,kind,threshold_percent)
    select new.brand_id,new.id,'included_usage',thresholds.percent
    from (values (50),(80),(90),(95),(100)) as thresholds(percent)
    where old.included_used::numeric*100<new.included_allowance::numeric*thresholds.percent
      and new.included_used::numeric*100>=new.included_allowance::numeric*thresholds.percent
    on conflict (cycle_id,threshold_percent) do nothing;
  end if;
  return null;
end;
$$;

-- Keep the funding RPC's existing return values. Only its customer-visible
-- event needs a credit-specific kind and deduplication window.
create function public.classify_credit_funding_alert()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  balance numeric;
begin
  if not exists(select from public.billing_subscriptions
    where brand_id=new.brand_id and plan_version='credit-subscription-inr-v1') then return new; end if;
  new.created_at:=clock_timestamp();
  case new.kind
    when 'daily_spending_cap' then new.kind:='credit_daily_cap';
    when 'cycle_spending_cap' then new.kind:='credit_cycle_cap';
    when 'insufficient_credit' then
      balance:=public.credit_notification_balance(new.brand_id,new.cycle_id);
      if balance is null then return null; end if;
      new.kind:=case when balance=0 then 'credit_exhausted' else 'credit_shortfall' end;
    else null;
  end case;
  return new;
end;
$$;
create trigger classify_credit_funding_alert before insert on public.ai_wallet_usage_alerts
  for each row when (new.kind in ('daily_spending_cap','cycle_spending_cap','insufficient_credit'))
  execute function public.classify_credit_funding_alert();

create function public.record_exhausted_credit_alert()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if public.credit_notification_balance(new.brand_id,new.cycle_id)=0 then
    insert into public.ai_wallet_usage_alerts(brand_id,cycle_id,kind,created_at)
      values(new.brand_id,new.cycle_id,'credit_exhausted',clock_timestamp()) on conflict do nothing;
  end if;
  return null;
end;
$$;
create trigger record_exhausted_credit_alert after update of status on public.ai_wallet_reservations
  for each row when (new.purchased_units_reserved is not null and old.status<>'settled'
    and new.status='settled' and new.actual_tokens>0)
  execute function public.record_exhausted_credit_alert();

create function public.record_paid_credit_recharge_alert()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.ai_wallet_usage_alerts(brand_id,kind,credit_recharge_id,created_at)
    values(new.brand_id,'credit_recharge_paid',new.id,clock_timestamp()) on conflict do nothing;
  return null;
end;
$$;
create trigger record_paid_credit_recharge_alert after update of status on public.ai_wallet_recharges
  for each row when (old.status<>'paid' and new.status='paid' and new.credit_units is not null
    and new.paid_at is not null and new.provider_payment_id is not null)
  execute function public.record_paid_credit_recharge_alert();

create or replace function public.enqueue_wallet_alert_email()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if public.credit_notification_enabled(new.brand_id,new.kind,new.created_at) then
    insert into public.ai_wallet_alert_emails(alert_id,brand_id,expires_at)
      values(new.id,new.brand_id,new.created_at+interval '23 hours');
  end if;
  return null;
end;
$$;

revoke all on function public.credit_notification_enabled(text,text,timestamptz),
  public.credit_notification_balance(text,uuid),public.classify_credit_funding_alert(),
  public.record_exhausted_credit_alert(),public.record_paid_credit_recharge_alert(),
  public.read_customer_credit_notifications(text,text),public.update_customer_credit_notifications(text,text,boolean,boolean)
  from public,anon,authenticated,service_role;
grant execute on function public.read_customer_credit_notifications(text,text),
  public.update_customer_credit_notifications(text,text,boolean,boolean) to service_role;

create function public.credit_notification_is_current(alert public.ai_wallet_usage_alerts)
returns boolean language plpgsql stable set search_path = '' as $$
declare
  balance numeric;
begin
  if not public.credit_notification_enabled(alert.brand_id,alert.kind,alert.created_at) then return false; end if;

  if alert.kind='credit_recharge_paid' then
    return exists(select from public.ai_wallet_recharges
      where id=alert.credit_recharge_id and brand_id=alert.brand_id and status='paid'
        and provider_payment_id is not null and refund_reversed_at is null and not review_required);
  end if;
  balance:=public.credit_notification_balance(alert.brand_id,alert.cycle_id);
  if balance is null then return false; end if;
  case alert.kind
    when 'credit_included_usage' then
      return exists(select from public.ai_usage_cycles
        where id=alert.cycle_id and now()<period_end)
        and not exists(select from public.ai_wallet_usage_alerts newer
          where newer.cycle_id=alert.cycle_id and (newer.kind='credit_exhausted'
            or (newer.kind='credit_included_usage' and newer.threshold_percent>alert.threshold_percent)));
    when 'credit_exhausted' then return balance=0;
    when 'credit_shortfall' then
      return balance>0 and not exists(select from public.ai_wallet_usage_alerts
        where brand_id=alert.brand_id and kind='credit_recharge_paid' and created_at>alert.created_at);
    when 'credit_daily_cap' then
      return clock_timestamp()<alert.window_ends_at and exists(select from public.ai_spending_policies
        where brand_id=alert.brand_id and daily_cap_subpaise is not null);
    when 'credit_cycle_cap' then
      return exists(select from public.ai_spending_policies
        where brand_id=alert.brand_id and cycle_cap_subpaise is not null);
    else return false;
  end case;
end;
$$;
revoke all on function public.credit_notification_is_current(public.ai_wallet_usage_alerts)
  from public,anon,authenticated,service_role;

create or replace function public.prepare_wallet_alert_delivery(
  p_alert uuid,p_lease uuid,p_owner text,p_fingerprint text
)
returns text language plpgsql security definer set search_path = '' as $$
declare
  alert public.ai_wallet_usage_alerts%rowtype;
  job public.ai_wallet_alert_emails%rowtype;
  principal numeric;
  current_owner text;
  action_at timestamptz;
  credit_alert boolean;
begin
  if p_owner is null or p_fingerprint is null or p_fingerprint !~ '^[0-9a-f]{64}$' then return 'unavailable'; end if;
  select * into alert from public.ai_wallet_usage_alerts where id=p_alert;
  if not found then return 'unavailable'; end if;
  credit_alert:=starts_with(alert.kind,'credit_');
  if credit_alert then
    perform 1 from public.brands where id=alert.brand_id and is_active for no key update;
  else
    perform 1 from public.brands where id=alert.brand_id and is_active for update;
  end if;
  if not found then return 'unavailable'; end if;
  select coalesce(owner_claim.owner_user_id,subscription.owner_user_id) into current_owner
    from public.billing_subscriptions subscription
    left join public.client_workspace_owners owner_claim on owner_claim.brand_id=subscription.brand_id
    where subscription.brand_id=alert.brand_id;
  if current_owner is distinct from p_owner
    or (credit_alert and public.workspace_team_role(p_owner,alert.brand_id) is distinct from 'owner')
  then return 'unavailable'; end if;

  if alert.kind='low_prepaid' then
    select available_subpaise::numeric+reserved_subpaise into principal
      from public.ai_credit_accounts where brand_id=alert.brand_id for update;
    if not found then return 'unavailable'; end if;
  end if;
  select * into job from public.ai_wallet_alert_emails
    where alert_id=p_alert and brand_id=alert.brand_id and lease_id=p_lease and status='queued' for update;
  if not found then return 'unavailable'; end if;
  action_at:=clock_timestamp();
  if job.lease_until<=action_at or job.expires_at<=action_at
    or (job.payload_fingerprint is not null and job.payload_fingerprint<>p_fingerprint)
  then return 'unavailable'; end if;

  if credit_alert and not public.credit_notification_is_current(alert) then
    -- An already-prepared send may have reached Resend. Preserve the existing
    -- uncertainty fence rather than retrying with a changed context.
    update public.ai_wallet_alert_emails
      set status=case when job.payload_fingerprint is null then 'expired' else 'needs_review' end,
        last_error='credit_notification_obsolete',lease_id=null,lease_until=null
      where alert_id=p_alert;
    return case when job.payload_fingerprint is null then 'skipped' else 'needs_review' end;
  end if;
  if alert.kind='low_prepaid' then
    if job.balance_recovered_at is not null or principal>=100000000 then
      update public.ai_wallet_alert_emails
        set status=case when job.payload_fingerprint is null then 'expired' else 'needs_review' end,
          balance_recovered_at=coalesce(job.balance_recovered_at,action_at),
          last_error='wallet_balance_recovered',lease_id=null,lease_until=null
        where alert_id=p_alert;
      return case when job.payload_fingerprint is null then 'skipped' else 'needs_review' end;
    end if;
    if public.wallet_auto_topup_threshold_status(alert.brand_id,principal,99999999)='funding_pending' then
      update public.ai_wallet_alert_emails
        set next_attempt_at=action_at+interval '1 minute',lease_id=null,lease_until=null,
          attempt_count=greatest(0,job.attempt_count-1)
        where alert_id=p_alert;
      return 'deferred';
    end if;
  end if;

  update public.ai_wallet_alert_emails set payload_fingerprint=p_fingerprint where alert_id=p_alert;
  return 'prepared';
end;
$$;
