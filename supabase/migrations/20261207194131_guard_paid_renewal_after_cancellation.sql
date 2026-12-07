alter table public.billing_subscription_payments add column provider_paid_at timestamptz;
alter table public.billing_subscriptions add column renewal_charge_review_required boolean not null default false;

-- Pre-trial cancellation still uses the existing trial-payment guard. A new
-- paid-period charge needs positive evidence it preceded the cancellation.
create function public.guard_paid_renewal_after_cancellation()
returns trigger language plpgsql set search_path = '' as $$
declare s public.billing_subscriptions%rowtype;
begin
  select * into strict s from public.billing_subscriptions
    where id = new.subscription_id for update;
  if s.cancel_requested_at >= s.trial_ends_at and (
    new.provider_paid_at is null or
    new.provider_paid_at + interval '1 second' > s.cancel_requested_at
  ) then
    raise exception 'renewal_charge_after_cancellation_requires_review';
  end if;
  return new;
end
$$;

create trigger guard_paid_renewal_after_cancellation_before_insert
before insert on public.billing_subscription_payments
for each row execute function public.guard_paid_renewal_after_cancellation();

-- Keep one ledger writer and preserve the legacy RPC signature for rollout.
create function public.apply_verified_subscription_payment(
  p_id uuid, p_provider text, p_payment text, p_invoice text, p_amount integer,
  p_currency text, p_start timestamptz, p_end timestamptz, p_provider_paid_at timestamptz
) returns text language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  previous public.billing_subscription_payments%rowtype;
begin
  select * into strict s from public.billing_subscriptions where id = p_id for update;
  if p_provider is not null and s.provider_subscription_id is distinct from p_provider then
    raise exception 'subscription_mandate_changed';
  end if;
  if s.review_required then raise exception 'Billing review required'; end if;
  if p_amount is distinct from s.amount_paise or p_currency is distinct from s.currency
     or p_start is null or p_end is null or p_start < s.trial_ends_at or p_end <= p_start
     or coalesce(p_payment, '') = '' or coalesce(p_invoice, '') = ''
     or p_provider_paid_at <= 'epoch'::timestamptz or p_provider_paid_at > clock_timestamp() then
    raise exception 'Invalid invoice';
  end if;

  select * into previous from public.billing_subscription_payments where payment_id = p_payment;
  if found then
    if previous.subscription_id <> p_id or previous.invoice_id <> p_invoice
       or previous.provider_subscription_id is distinct from s.provider_subscription_id
       or previous.period_start <> p_start or previous.period_end <> p_end
       or previous.amount_paise <> p_amount then
      raise exception 'Payment reused or invoice evidence changed';
    end if;
    return 'already_applied';
  end if;

  begin
    insert into public.billing_subscription_payments(
      payment_id, invoice_id, subscription_id, period_start, period_end, amount_paise, provider_paid_at
    ) values (p_payment, p_invoice, p_id, p_start, p_end, p_amount, p_provider_paid_at);
  exception when raise_exception then
    if p_provider is null or sqlerrm <> 'renewal_charge_after_cancellation_requires_review' then
      raise;
    end if;
    update public.billing_subscriptions set renewal_charge_review_required = true where id = p_id;
    return 'renewal_review_required';
  end;
  update public.billing_subscriptions set paid_until = greatest(paid_until, p_end) where id = p_id;
  insert into public.ai_trial_limits(
    brand_id, enabled, access_mode, no_cap, starts_at, ends_at, max_calls_per_day, max_tokens_per_day
  ) values (s.brand_id, true, 'paid', false, p_start, p_end, s.max_calls_per_day, s.max_tokens_per_day)
  on conflict (brand_id) do update set enabled = true, access_mode = 'paid', no_cap = false,
    starts_at = least(ai_trial_limits.starts_at, excluded.starts_at),
    ends_at = greatest(ai_trial_limits.ends_at, excluded.ends_at),
    max_calls_per_day = excluded.max_calls_per_day, max_tokens_per_day = excluded.max_tokens_per_day;
  return 'paid';
end
$$;

create or replace function public.apply_subscription_payment(
  p_id uuid, p_payment text, p_invoice text, p_amount integer,
  p_currency text, p_start timestamptz, p_end timestamptz
) returns text language sql security invoker set search_path = '' as $$
  select public.apply_verified_subscription_payment(
    p_id, null, p_payment, p_invoice, p_amount, p_currency, p_start, p_end, null
  );
$$;

revoke all on function public.guard_paid_renewal_after_cancellation(),
  public.apply_verified_subscription_payment(uuid,text,text,text,integer,text,timestamptz,timestamptz,timestamptz)
  from public, anon, authenticated;
grant execute on function
  public.apply_verified_subscription_payment(uuid,text,text,text,integer,text,timestamptz,timestamptz,timestamptz)
  to service_role;
