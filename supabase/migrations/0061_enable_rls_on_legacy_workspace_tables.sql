-- These tables are accessed through the backend service role. Protect them
-- even on installations that grant public-schema table access by default.
alter table public.brands enable row level security;
alter table public.cart_recovery_alerts_sent enable row level security;
alter table public.chat_logs enable row level security;
alter table public.conversation_states enable row level security;
alter table public.delay_alerts_sent enable row level security;
alter table public.knowledge_chunks enable row level security;
alter table public.knowledge_documents enable row level security;
alter table public.return_requests enable row level security;
alter table public.structured_knowledge enable row level security;
