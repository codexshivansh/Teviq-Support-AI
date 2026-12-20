-- A worker can complete external delivery only with a provider receipt.
-- Historical records and operator resolutions retain their existing states.
create or replace function public.transition_channel_message(
  p_id bigint, p_worker_id uuid, p_action text,
  p_reply text default null, p_provider_message_id text default null,
  p_error_code text default null
) returns boolean
language plpgsql security definer set search_path = ''
as $$
begin
  update public.channel_message_inbox set
    status = case p_action when 'ready' then 'ready' when 'sending' then 'sending'
                          when 'sent' then 'sent' else 'needs_review' end,
    reply = case when p_action = 'ready' then p_reply else reply end,
    provider_message_id = coalesce(p_provider_message_id, provider_message_id),
    error_code = p_error_code,
    lease_until = now() + interval '5 minutes', updated_at = now()
  where id = p_id and worker_id = p_worker_id and lease_until > now()
    and ((p_action = 'ready' and status = 'processing' and length(p_reply) > 0)
      or (p_action = 'sending' and status = 'ready')
      or (p_action = 'sent' and status = 'sending' and p_provider_message_id ~ '[^[:space:]]')
      or (p_action = 'needs_review' and status in ('processing', 'ready', 'sending')));
  return found;
end $$;

revoke all on function public.transition_channel_message(bigint,uuid,text,text,text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.transition_channel_message(bigint,uuid,text,text,text,text)
  to service_role;
