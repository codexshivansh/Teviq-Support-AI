-- A customer-initiated cancellation ends an active trial immediately.
-- The mandate cancellation is reconciled separately with Razorpay.
create function public.end_active_trial_on_cancel()
returns trigger language plpgsql security definer set search_path=public as $$
begin
  if old.cancel_requested_at is null and new.cancel_requested_at is not null
     and old.access_started_at is not null and old.paid_until is null then
    update public.ai_trial_limits set enabled=false, ends_at=least(ends_at,now())
      where brand_id=new.brand_id and access_mode='trial';
  end if;
  return new;
end $$;
create trigger end_active_trial_on_cancel_after_update
after update of cancel_requested_at on public.billing_subscriptions
for each row execute function public.end_active_trial_on_cancel();
revoke all on function public.end_active_trial_on_cancel() from public,anon,authenticated;
