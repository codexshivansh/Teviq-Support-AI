create table public.billing_subscription_webhook_receipts (
  body_sha256 text primary key check (body_sha256 ~ '^[0-9a-f]{64}$'),
  event_type text not null check (event_type ~ '^subscription[.][a-z_]{1,48}$'),
  provider_subscription_id text not null check (provider_subscription_id ~ '^sub_[A-Za-z0-9_]{1,124}$'),
  provider_event_id text check (provider_event_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  reconciled_at timestamptz not null default clock_timestamp()
);

create index billing_subscription_webhook_receipts_subscription_time_idx
  on public.billing_subscription_webhook_receipts (provider_subscription_id, reconciled_at desc);

alter table public.billing_subscription_webhook_receipts enable row level security;
revoke all on table public.billing_subscription_webhook_receipts from public, anon, authenticated, service_role;
grant select, insert on table public.billing_subscription_webhook_receipts to service_role;
