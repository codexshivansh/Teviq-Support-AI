-- Optional binding for guided Instagram authorization. Existing OAuth attempts remain valid.
alter table public.instagram_oauth_states
  add column if not exists expected_username text;
