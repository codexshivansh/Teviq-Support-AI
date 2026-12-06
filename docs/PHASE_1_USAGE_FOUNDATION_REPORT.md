# Phase 1 — Usage foundation report

Date: 7 December 2026. Scope: staging only. This reports the foundation implementation and its tested boundaries; it does not authorize customer wallet charging or production activation.

## Database changes

Migrations `0064`–`0070` are present in the staging branch and applied to isolated staging Supabase. Staging inspection found the five new tables and five central RPCs. There are currently zero staging usage cycles and no active verified staging subscription, so no funded hosted request has been run.

- `0064`: subscription usage cycles, prepaid accounts, append-only-permission credit ledger, wallet reservations and atomic reserve/settle/credit RPCs.
- `0065`: verified trial/paid cycle recording, idempotent payment source, allowance lookup and conservative legacy usage backfill.
- `0066`: one transaction for the existing daily safety reservation and new wallet reservation.
- `0067`: trial requests cannot spend prepaid credit.
- `0068`: audited manual reconciliation of unknown provider outcomes, restricted to service role.
- `0069`: on settlement, included tokens released by other concurrent requests are consumed before held prepaid credit where still available.
- `0070`: PostgreSQL exclusion constraint rejects overlapping usage cycles for one tenant without rewriting existing rows.

All new financial tables have RLS enabled; client roles cannot mutate them. Existing usage rows were preserved. Historical usage can be counted into a newly recorded cycle but is never retroactively charged to prepaid credit.

## Backend changes

`services/aiUsage.service.js` reserves a conservative request maximum before Groq and settles verified prompt/completion usage afterward. `services/ai.service.js` retains unknown reservations on failed or timed-out provider calls. `services/subscriptionBilling.service.js` records cycles only from verified trial access or captured paid invoices, behind `AI_WALLET_FOUNDATION_ENABLED`. `services/aiUsageReconciliation.service.js` scans stale persisted reservations without releasing money. `GET /internal/ai-usage-issues` exposes the bounded review list only behind the internal secret and staging funded flags. Both foundation and funded usage flags default off; funded usage additionally requires existing daily metering and an explicit fixed-point rate.

Modified backend files across Phase 1: `services/aiUsage.service.js`, `services/ai.service.js`, `services/subscriptionBilling.service.js`, `services/aiUsageReconciliation.service.js`, `routes/internal.routes.js`, `server.js`, `.env.example`, migrations `0064`–`0070`, focused tests under `scripts/test-wallet-*`, `scripts/test-funded-*`, `scripts/test-ai-usage-reconciliation-monitor.js`, and this report/tracker. The two architecture documents remain separate source-of-truth artifacts.

## Verification

Passed: wallet split/ledger/RLS tests; cycle idempotency and legacy preservation; funded/daily atomicity; 20 simultaneous real PostgreSQL reservations across Website, WhatsApp and Instagram; tenant separation; settlement release; Groq reserve-before-call and timeout hold; stale reservation monitoring; legacy daily metering; subscription lifecycle and route regressions. Staging backend health reports the deployed `b7a470f` revision. Unauthenticated hosted review endpoint returns `401`.

## Remaining risks and dependencies

- No verified active subscription/cycle exists in staging. Hosted funded Groq end-to-end validation remains for the full acceptance phase; fake gateway funding was deliberately not entered into the persistent financial ledger.
- Groq's documented Chat Completions API provides usage in the response but no confirmed per-request retrieval API for a lost response. Unknown calls remain held for authoritative log/bill review. The monitor does not automatically settle them.
- A prepaid reservation settled before another concurrent call releases included tokens may consume credit while included tokens later become free. Funding is determined at reservation time; a retrospective correction policy is not yet approved.
- Subscription grace, plan changes, payment-funded recharge, customer caps, price and tax validation, and customer/admin UI are later-phase dependencies. The new funded path must remain disabled until these gates and hosted acceptance tests pass.
- The new cycle-overlap constraint fails closed if later lifecycle inputs try to allocate a conflicting period. Plan-transition tests must verify legitimate adjacent periods and any approved early paid activation against it.

## Production gate

Do not enable `AI_WALLET_FOUNDATION_ENABLED` or `AI_FUNDED_USAGE_ENABLED` in production. Keep the old daily token limit. No live payments were initiated for this work.
