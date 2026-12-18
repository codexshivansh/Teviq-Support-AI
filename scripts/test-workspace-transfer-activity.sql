\set ON_ERROR_STOP on
begin;
insert into public.brands(id,brand_name,brand_category,support_language,is_active)
values ('transfer-feed-qa','Transfer activity QA','fashion','English',true);
insert into public.workspace_ownership_transfer_requests
  (id,brand_id,owner_user_id,recipient_user_id,created_at,expires_at,accepted_at,cancelled_at,cancelled_by)
values
  ('27b1b3a4-8571-4b97-8ab0-695e352af438','transfer-feed-qa','transfer-feed-owner','transfer-feed-recipient',
   now()-interval '3 hours',now()+interval '21 hours',now()-interval '1 hour',null,null),
  ('27b1b3a4-8571-4b97-8ab0-695e352af439','transfer-feed-qa','transfer-feed-owner','transfer-feed-recipient',
   now()-interval '2 days',now()-interval '1 day',null,now()-interval '1 hour','transfer-feed-owner'),
  ('27b1b3a4-8571-4b97-8ab0-695e352af43a','transfer-feed-qa','transfer-feed-owner','transfer-feed-recipient',
   now()-interval '2 hours',now()+interval '22 hours',null,now()-interval '1 hour','transfer-feed-recipient');
set local role service_role;
do $$
declare
  owner_events jsonb := public.list_workspace_team_activity('transfer-feed-owner');
  recipient_events jsonb := public.list_workspace_team_activity('transfer-feed-recipient');
  accepted_id text := 'transfer-ended:27b1b3a4-8571-4b97-8ab0-695e352af438';
begin
  if jsonb_array_length(owner_events) <> 6 or jsonb_array_length(recipient_events) <> 6
     or not owner_events @> '[{"kind":"ownership_transfer_requested"}]'
     or not recipient_events @> '[{"kind":"ownership_transfer_received"}]'
     or not recipient_events @> '[{"kind":"ownership_transfer_accepted"},{"kind":"ownership_transfer_cancelled"},{"kind":"ownership_transfer_expired"}]'
     or recipient_events::text like '%transfer-feed-owner%'
     or public.list_workspace_team_activity('unknown-transfer-viewer') <> '[]'::jsonb then
    raise exception 'Transfer activity visibility or event classification incorrect';
  end if;
  if public.mark_workspace_team_activity_read('unknown-transfer-viewer',accepted_id)
     or not public.mark_workspace_team_activity_read('transfer-feed-recipient',accepted_id)
     or not public.mark_workspace_team_activity_read('transfer-feed-recipient',accepted_id) then
    raise exception 'Transfer read receipt rejected or leaked';
  end if;
end;
$$;
do $$
begin
  if not public.list_workspace_team_activity('transfer-feed-recipient')
          @> '[{"id":"transfer-ended:27b1b3a4-8571-4b97-8ab0-695e352af438","read":true}]'
     or not public.list_workspace_team_activity('transfer-feed-owner')
          @> '[{"id":"transfer-ended:27b1b3a4-8571-4b97-8ab0-695e352af438","read":false}]' then
    raise exception 'Transfer read receipts are not independent';
  end if;
end;
$$;
reset role;
rollback;
