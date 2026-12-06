alter table public.ai_wallet_recharges
 add column review_required boolean not null default false,
 add column review_reason text;
create index ai_wallet_recharges_review_idx on public.ai_wallet_recharges(created_at)
 where review_required;
