-- Operator actions are an audit trail only. They never change payment evidence,
-- cancellation state, or channel access.
create table public.billing_issue_actions (
  id bigint generated always as identity primary key,
  subscription_id uuid not null references public.billing_subscriptions(id),
  reason text not null check (reason in (
    'manual_payment_review', 'cancellation_unconfirmed',
    'trial_ended_without_verified_paid_period', 'authorization_deadline_approaching'
  )),
  action text not null check (action in (
    'acknowledged', 'provider_checked', 'customer_contacted', 'escalated'
  )),
  operator_user_id text not null check (length(operator_user_id) > 0),
  created_at timestamptz not null default now()
);
create index billing_issue_actions_subscription_created_idx
  on public.billing_issue_actions(subscription_id, created_at desc);
alter table public.billing_issue_actions enable row level security;
revoke all on public.billing_issue_actions from public, anon, authenticated;
grant select, insert on public.billing_issue_actions to service_role;
grant usage, select on sequence public.billing_issue_actions_id_seq to service_role;
