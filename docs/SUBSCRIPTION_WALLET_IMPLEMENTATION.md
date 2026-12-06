# Subscription and wallet implementation tracker

Source of truth: the two v1 architecture documents on the user's Desktop and subsequent approved decisions. Existing first-charge schedule remains 78 hours. Staging only. Production feature flags remain off.

- [x] Phase 1 foundation implemented and locally verified, with staging schema/deployment checks. See `PHASE_1_USAGE_FOUNDATION_REPORT.md`. Hosted funded flow and provider-evidence automation remain activation gates; do not enable funded billing yet.
- [ ] Phase 2: trial eligibility, checkout, cancellation, payments, plan transitions, 48-hour grace and entitlements.
- [ ] Phase 3: funded wallet recharge, fixed-precision pricing, invoices, refunds and disputes.
- [ ] Phase 4: spending caps, separate opt-in auto top-up, notifications, pause and recovery.
- [ ] Phase 5: customer billing and usage UI.
- [ ] Phase 6: admin monitoring and financial review.
- [ ] Phase 7: security, reconciliation, idempotency, tenant isolation and operational hardening.
- [ ] Phase 8: full acceptance matrix, concurrent and hosted staging tests, regression sweep.

## Current verified state

- Migrations 0064–0070 were applied to isolated staging Supabase. Migration 0068 adds service-only, evidence-recorded reconciliation for unknown Groq outcomes. Migration 0069 prioritizes included tokens released by other reservations before settling a prepaid reservation. Migration 0070 prohibits overlapping cycles for one tenant.
- Flagged billing reconciliation can record idempotent trial and paid usage cycles. AI_WALLET_FOUNDATION_ENABLED defaults to false.
- Legacy daily usage is counted when a cycle is first recorded; excess is preserved as historical overage without charging wallet credit.
- Existing daily metering regression test passed before wallet activation.
- Funded SQL reservation now shares one transaction with the existing daily safety check. Groq uses this path only when AI_FUNDED_USAGE_ENABLED, AI_WALLET_FOUNDATION_ENABLED, and AI_TRIAL_METERING_ENABLED are true and a fixed-point rate is configured. Unknown outcomes retain reservations; operator reconciliation requires an evidence reference and is audited. A disposable real PostgreSQL test proved 20 concurrent reservations cannot overspend one tenant across three channels, and caught an included-token release priority bug. A mocked provider-flow test verifies reserve-before-call, actual settlement, unknown outcome hold and no provider call after a rejected reservation. A staging-only worker now scans stale persisted reservations and a protected internal endpoint lists them. It never releases funds automatically. Lifecycle gates, hosted Groq calls and an authoritative provider-evidence workflow remain pending.
- A request settled before another concurrent request releases its included reservation can still spend prepaid credit while included tokens later become available. This is consistent with reservation-time funding; retrospective reallocation/refund policy needs explicit design before customer activation.

## Unknown AI usage review

When funded usage is enabled outside production, reservations still in `reserved` or `unknown` after five minutes are logged by the worker. The protected `GET /internal/ai-usage-issues` endpoint lists up to 100 oldest rows. An operator must compare the request with authoritative Groq logs and billing evidence, then record actual token counts and an evidence reference using the service-only `reconcile_unknown_funded_usage` RPC. A missing response or a timeout is not proof of zero usage. The worker does not release or charge credit, and there is no automated provider evidence lookup yet.
- Customer and admin wallet flows are not deployed.
- Phase 2 timing correction: migration 0071 separates exactly 72 hours of AI trial access from the unchanged 78-hour scheduled first debit. The API now exposes `trialAccessEndsAt` and `firstChargeAt` separately. Staging migration and lifecycle tests pass; dashboard source is updated locally but has pre-existing uncommitted changes and is not deployed.
- Phase 2 grace foundation: migration 0072 permits a 48-hour prepaid-only grace solely after a previously verified paid cycle and a post-due provider status check showing pending/halted renewal. First trial conversion, cancellation, review cases and the legacy unfunded AI path stay closed. It uses the existing daily limit, never allocates included tokens during grace, and still needs customer spending caps and hosted validation before activation.
- Phase 2 renewal backfill guard: migration 0073 excludes already wallet-funded AI events from a newly verified paid cycle's legacy usage backfill. A local grace-to-renewal regression proves the new included allowance is untouched by prepaid-funded grace usage; the migration is applied in isolated staging.
- Phase 4 spending-cap foundation: migration 0074 adds optional daily and billing-cycle additional-usage caps with a validated business timezone. The account lock serializes cap changes and reservations across Website, WhatsApp and Instagram; active reservations count against the cap, and settlement refunds restore headroom. Included tokens are exempt. A real PostgreSQL 20-request contention test and grace/renewal regressions pass. It is applied in isolated staging and remains dormant behind funded-usage flags.
- Phase 4 customer cap API: migration 0075 records every policy change with the authenticated owner ID. A brand-scoped GET/PUT endpoint exposes optional caps and timezone only to the subscription owner; input is validated before the service-only RPC. Staging migration and owner-isolation route test pass. Customer UI, auto top-up cap and complete billing lifecycle remain pending.
- Phase 3 manual recharge foundation: migration 0076 stores a durable one-open-order intent and credits net prepaid value exactly once only after server-fetched captured Razorpay payment and order evidence match the stored tenant, receipt, currency and total. It is applied in staging; SQL and service tests cover minimum ₹100, tax split, replay, cross-tenant rejection and duplicate payment rollback. Signed payment/order webhooks route wallet orders through the same provider reconciliation, and the customer can refresh status. The API is gated by `WALLET_RECHARGE_TEST_ENABLED`, `BILLING_TEST_ENABLED`, test credentials, non-production runtime and explicit `WALLET_RECHARGE_TAX_BPS`; it is off by default. Tax treatment, invoices, order-timeout recovery, later refunds/chargebacks, customer UI and hosted checkout validation remain pending. Do not enable until these gates are reviewed.
- Migration 0077 adds an operator-review marker for a wallet recharge. Every status refresh checks provider order and captured-payment evidence even after a local paid record; duplicate captures, later refunds, missing capture or changed payment identity are marked for review without a second credit. This is staging-only and does not yet automate a compensating refund.
- Phase 5 wallet summary: authenticated subscription owners can request current usable included allowance, exact decimal-string prepaid balance and reserved credit, spending policy, 50 recent ledger entries and 20 recharge records. Trial/grace/inactive mode is derived from actual billing channel eligibility, and grace hides expired included tokens. Backend owner-isolation tests pass. A local dashboard panel displays the summary and lets the owner edit optional additional spending caps; the dashboard build and existing nine tests pass. The dashboard repository has pre-existing uncommitted changes, so this panel is not yet deployed.

## Open external dependencies

- Razorpay payment-method support for plan changes and separate auto top-up mandate.
- Production Groq cost and proposed ₹199/M rate, GST calculation, invoice treatment.
- Verified-business identity method, retention deletion scope and dispute suspension policy.
