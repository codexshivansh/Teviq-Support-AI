-- Distinguish a previously paid subscription without a verified renewal
-- from a trial that never produced its first captured recurring invoice.
alter table public.billing_issue_actions
  drop constraint billing_issue_actions_reason_check;
alter table public.billing_issue_actions
  add constraint billing_issue_actions_reason_check check (reason in (
    'manual_payment_review', 'cancellation_unconfirmed',
    'trial_ended_without_verified_paid_period',
    'paid_period_ended_without_verified_renewal',
    'authorization_deadline_approaching'
  ));
