-- One tenant must never have two simultaneously eligible token allowances.
-- Existing cycles are preserved; this migration fails rather than rewriting
-- data if an overlap is found.
create extension if not exists btree_gist;
alter table public.ai_usage_cycles
 add constraint ai_usage_cycles_no_overlap
 exclude using gist (
   brand_id with =,
   tstzrange(period_start,period_end,'[)') with &&
 );
