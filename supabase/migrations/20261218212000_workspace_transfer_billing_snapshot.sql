-- Read all relevant rows in one statement snapshot. The server compares the
-- digest after provider read-back and must compare it again under acceptance locks.
create function public.workspace_transfer_billing_snapshot(p_brand text, p_actor text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'subscription', to_jsonb(s),
    'fingerprint', encode(sha256(convert_to(jsonb_build_array(
      to_jsonb(s)-'last_checked_at',
      (select jsonb_agg(to_jsonb(a) order by a.id)
        from public.billing_subscription_attempt_archive a where a.subscription_id=s.id),
      (select jsonb_agg(to_jsonb(r) order by r.id)
        from public.billing_mandate_replacements r where r.subscription_id=s.id),
      (select jsonb_agg(to_jsonb(i) order by i.quote_id)
        from public.billing_paid_upgrade_intents i where i.subscription_id=s.id),
      (select jsonb_agg(to_jsonb(q) order by q.id)
        from public.billing_paid_upgrade_quotes q where q.subscription_id=s.id),
      (select jsonb_agg(to_jsonb(p) order by p.payment_id)
        from public.billing_subscription_payments p where p.subscription_id=s.id),
      (select jsonb_agg(to_jsonb(f) order by f.provider_refund_id)
        from public.billing_subscription_refund_events f
        join public.billing_subscription_payments p on p.payment_id=f.payment_id
        where p.subscription_id=s.id),
      (select jsonb_agg(to_jsonb(u) order by u.provider_refund_id)
        from public.billing_unposted_subscription_refunds u where u.subscription_id=s.id)
    )::text, 'UTF8')), 'hex')
  )
  from public.billing_subscriptions s
  where s.brand_id=p_brand and public.workspace_team_role(p_actor,p_brand)='owner';
$$;

revoke all on function public.workspace_transfer_billing_snapshot(text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.workspace_transfer_billing_snapshot(text,text) to service_role;
