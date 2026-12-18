create table public.workspace_invitation_email_outbox (
  invitation_id uuid primary key references public.workspace_team_invitations(id) on delete cascade,
  encrypted_code jsonb not null check (jsonb_typeof(encrypted_code) = 'object' and octet_length(encrypted_code::text) <= 1024),
  created_at timestamptz not null default clock_timestamp()
);
alter table public.workspace_invitation_email_outbox enable row level security;
revoke all on public.workspace_invitation_email_outbox from public, anon, authenticated, service_role;

create function public.queue_workspace_team_invitation_email(
  p_brand_id text, p_actor text, p_token_hash text, p_invitation_id uuid,
  p_email text, p_role text, p_test_recipient text, p_encrypted_code jsonb
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  queued_id uuid;
begin
  if p_test_recipient is null or p_test_recipient !~ '^(delivered|bounced|complained)(\+[a-z0-9-]{1,40})?@resend\.dev$'
     or jsonb_typeof(p_encrypted_code) is distinct from 'object' then
    return null;
  end if;

  if p_invitation_id is null then
    if p_email is distinct from p_test_recipient then
      return null;
    end if;
    queued_id := public.reserve_workspace_team_invitation(p_brand_id, p_actor, p_email, p_role, p_token_hash);
  else
    if not exists (
      select 1 from public.workspace_team_invitations
      where brand_id = p_brand_id and id = p_invitation_id and email = p_test_recipient
    ) then
      return null;
    end if;
    queued_id := public.replace_workspace_team_invitation(p_brand_id, p_actor, p_invitation_id, p_token_hash);
  end if;

  if queued_id is not null then
    insert into public.workspace_invitation_email_outbox(invitation_id, encrypted_code)
    values (queued_id, p_encrypted_code);
  end if;
  return queued_id;
end;
$$;
revoke all on function public.queue_workspace_team_invitation_email(text, text, text, uuid, text, text, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.queue_workspace_team_invitation_email(text, text, text, uuid, text, text, text, jsonb)
  to service_role;

create function public.clear_workspace_invitation_email_outbox()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.workspace_invitation_email_outbox where invitation_id = new.id;
  return new;
end;
$$;
revoke all on function public.clear_workspace_invitation_email_outbox()
  from public, anon, authenticated, service_role;

create trigger clear_workspace_invitation_email_outbox
after update of revoked_at, accepted_at on public.workspace_team_invitations
for each row when (
  (old.revoked_at is null and new.revoked_at is not null)
  or (old.accepted_at is null and new.accepted_at is not null)
)
execute function public.clear_workspace_invitation_email_outbox();
