create index ai_wallet_reservations_stale_review_idx
  on public.ai_wallet_reservations(created_at, id)
  where status in ('reserved', 'unknown');
