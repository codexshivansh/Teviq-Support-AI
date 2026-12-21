# Trial and autopay test release

## Scope and actual status
Local implementation, not a live billing release. Existing production customers keep their existing agreements. When subscription test mode is enabled on a non-production backend, `/api/create-order` rejects new one-time orders with 410; old `/api/verify-payment` requests remain available for already-created orders. Internal Teviq workspace cannot subscribe.

## 21 November full-trial revision
The owner selected at least 72 usable hours after provider-confirmed authorization. Apply migrations 0051 and 0052 after 0050 before deploying this revised test backend. New attempts schedule the first charge 78 hours after setup, on day four, and expire the authorization window at six hours. SQL and service gates reject a new trial grant when less than 72 hours remain. Reconciliation requests cancellation of a late mandate. The test dashboard offers a new authorization only after provider status is `cancelled` or `expired`, a plan-sized recurring paid invoice is absent, and the customer gives fresh consent. Migration 0052 archives the old provider ID and increments an attempt number; recovery distinguishes attempts. An ambiguous provider-create timeout must not trigger another create request. This revision passed local billing tests and focused PostgreSQL 17 migration assertions. A real test-mode mandate, delayed authorization, replacement, provider notifications and fourth-day charge are still unverified. The older 72-hour-from-creation observations below describe the prior test flow, not the revised contract.

On 21 November, a fresh Razorpay test subscription accepted the hour-78 start and hour-6 authorization expiry, and an immediate cancellation read back as `cancelled`. No customer authorized that test object. This proves only provider acceptance of the creation parameters and cancellation endpoint; delayed mandate and paid-cycle behavior remain unverified.

## Account prerequisites
Use a separate test database/backend. Apply migrations 0038 through 0060 after the existing migrations, in order. Migration 0042 must be present before deploying the backend that uses `create_client_workspace`; it atomically binds each new client workspace to one owner and prevents an unbilled self-service workspace from inheriting legacy manual access. Migration 0043 blocks AI trial activation until autopay authorization is confirmed. Migration 0044 stores workspace setup progress and must precede the setup-progress API. Migration 0045 blocks a paid-period grant after pre-deadline trial cancellation and flags the reverse cancellation/payment race for operator review; deploy it before the backend reconciliation change. Migration 0046 stores a restricted operator action log for billing issues; it does not resolve payment evidence or grant access. Migration 0047 records the actual time trial AI access opens after provider authorization; it does not move the fixed first-charge date. Migration 0048 records a limited Razorpay read-back for a provider-check action; older action rows remain unchanged. Migration 0049 permits a distinct audited renewal-failure reason. Migration 0050 requires a recent saved, non-fallback AI reply from the same workspace before marking its AI test step complete; this does not prove the live widget is installed. Configure BILLING_TEST_ENABLED=true and AI_TRIAL_METERING_ENABLED=true, with non-production NODE_ENV. Set RAZORPAY_KEY_ID (rzp_test only), RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET securely. Never put secret values in frontend variables.

For the hosted backend, set `SUPABASE_URL` and `ISOLATED_TEST_SUPABASE_URL` to the same isolated project URL. Set `PRODUCTION_SUPABASE_URL` to the separate live project URL so startup and preflight can reject a production target. Set `ENABLE_DEMO_LOGIN=false`, use a Clerk test secret, and allow only the intended browser origins in `ALLOWED_ORIGINS`. Run the preflight with the isolated configuration after deploying the test backend. It checks the backend health response and dashboard origin, required database columns and provider plan definitions.

Create monthly, quantity-one test plans and set RAZORPAY_TEST_PLAN_IDS as a JSON mapping:
- starter-test-v1 -> corresponding provider plan ID (INR 999)
- standard-test-v1 -> corresponding provider plan ID (INR 2499)
- growth-test-v1 -> corresponding provider plan ID (INR 3199)
The backend verifies provider plan amount/currency/frequency before checkout. On 18 November, the three test-mode plans were created in the test merchant account and their IDs saved only in the local ignored `.env`; the isolated test deployment still needs its own configuration. Prices and daily caps remain test fixtures, not approved live commercial terms. Test mandate has 12 monthly cycles, disclosed in checkout. Decide live mandate length, tax treatment and final caps before enabling a live implementation.

Frontend test build: use `npm run build:billing-test` in both website and dashboard; ordinary production builds hard-disable billing UI. Set VITE_BILLING_TEST_ENABLED=true on both, explicit isolated HTTPS VITE_API_BASE_URL on both, isolated HTTPS VITE_DASHBOARD_URL and VITE_TEST_SITE_URL on the website, and a `pk_test_` VITE_CLERK_PUBLISHABLE_KEY on the dashboard. The website build requires all three origins to be distinct and rejects the known production site, dashboard and backend origins. Set dashboard `VITE_TEST_SITE_URL` to the same isolated test website HTTPS origin, `VITE_TEST_DASHBOARD_URL` to its own isolated HTTPS origin, and `VITE_WIDGET_URL` to exactly `${VITE_TEST_SITE_URL}/widget-v1.4.0.js`; the isolated website must actually serve that asset. The dashboard test build requires three distinct origins and rejects missing or production widget/dashboard origins. Both test UIs hide checkout-specific actions if their bundle is served from a different origin than the declared test site/dashboard. These frontend checks do not replace backend test-key and entitlement gates. The test builds reject missing URLs, production backend/dashboard URLs and a live Clerk publishable key. The local dashboard `.env` uses `VITE_API_URL`, which the app does not read; do not use it in place of `VITE_API_BASE_URL`. The /billing route follows authenticated onboarding. Customer authorizes through Razorpay; no payment credentials are stored by Teviq.

## Hosted pilot configuration

Use the same three isolated origins consistently across the services. Enter secret values through the hosting provider's environment settings.

| Destination | Configuration |
| --- | --- |
| Backend | Set `NODE_ENV=staging`, `BILLING_TEST_ENABLED=true`, `AI_TRIAL_METERING_ENABLED=true`, and `ENABLE_DEMO_LOGIN=false`. Set the three `ISOLATED_TEST_*_URL` service origins for backend, dashboard, and site. Include the test dashboard and site origins in `ALLOWED_ORIGINS`. |
| Database | Initialize or upgrade the isolated Supabase schema as described below. Set its value in `SUPABASE_URL` and `ISOLATED_TEST_SUPABASE_URL`, the live project's URL in `PRODUCTION_SUPABASE_URL`, and the isolated project's service role key in `SUPABASE_SERVICE_ROLE_KEY`. |
| Clerk | Configure the backend with the test instance's `CLERK_SECRET_KEY` and the dashboard with its corresponding `VITE_CLERK_PUBLISHABLE_KEY`. |
| Razorpay | Set the test `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and verified `RAZORPAY_TEST_PLAN_IDS`. Point the test-mode webhook at the isolated backend's `/api/billing-webhook` and configure its signing secret as `RAZORPAY_WEBHOOK_SECRET`. |
| Website | Use `npm run build:billing-test` and set `VITE_BILLING_TEST_ENABLED=true`, `VITE_API_BASE_URL`, `VITE_DASHBOARD_URL`, and `VITE_TEST_SITE_URL`. |
| Dashboard | Use `npm run build:billing-test` and set `VITE_BILLING_TEST_ENABLED=true`, `VITE_ENABLE_DEMO_LOGIN=false`, `VITE_API_BASE_URL`, `VITE_TEST_DASHBOARD_URL`, `VITE_TEST_SITE_URL`, and `VITE_WIDGET_URL` ending in `/widget-v1.4.0.js` at the test site origin. |
| Monitoring | Use the same isolated backend origin in `BILLING_TEST_BASE_URL`. Set `BILLING_TEST_INTERNAL_CRON_SECRET` to the same newly generated 32-byte lowercase hex secret on the staging backend and scheduler. Keep it distinct from `INTERNAL_CRON_SECRET`. |

For a fresh isolated database, enable the `vector` extension with the database administrator role. Apply `supabase/brands.schema.sql`, then `supabase/knowledge_vectors.schema.sql`, then all forward SQL files in `supabase/migrations` in filename order. Skip files containing `_rollback_`. Run each file with stop-on-error enabled. On the existing Teviq staging project, use the migration preflight below before applying verified forward migrations. The fresh sequence passed on disposable local PostgreSQL 17 with Supabase roles and pgvector. Verify hosted migration execution separately.

After deployment, run the preflight against these settings. Then use two distinct test workspaces to verify ownership, setup, entitlement and billing events. Record real authorization, cancellation, invoice and renewal evidence before using the checklist to approve the pilot.

### Existing staging migration preflight

From the backend checkout, run `node scripts/check-staging-migration-plan.js --cli-dry-run`. The command reads the isolated project identified by `.env.staging`. It requires `psql`, the installed Supabase CLI and the Git history containing checkpoint `386c4b5`. It maps the ten recorded aliases to their exact repository SQL and compares recorded SQL with the forward files. For the 28 known version-only entries and the older unrecorded baseline, it verifies that the repository files still match the immutable checkout checkpoint. Those entries carry different evidence from a statement comparison. Review the live schema and its acceptance tests when evaluating those earlier migrations.

The command builds a private temporary migration directory for Supabase CLI `db push --dry-run` with the verified staging versions. It checks that the CLI proposes exactly the forward files listed by the repository preflight. An unknown recorded version, a modified checkpoint file, an unrecorded historical file, or changed recorded SQL stops the preflight. Treat those results as migration history mismatches to investigate before applying any new SQL. [Supabase CLI database push](https://supabase.com/docs/reference/cli/supabase-db-push)

Use the resulting ordered list for the reviewed isolated migration transaction. For every applied file, verify the committed version and rerun the read-only preflight, then run the affected acceptance fixtures against the committed schema. Run `node scripts/test-staging-migration-plan.js --live` to verify the plan and Supabase CLI with the current staging files and a temporary forward probe. The probe exercises the CLI plan without adding a repository file or a remote history entry.

## Timing
Each new test attempt schedules the first recurring debit 78 hours after setup and sets mandate authorization expiry at hour six. AI access opens only after provider-confirmed authorization, and only if at least 72 hours remain before the debit. A late mandate must first reach a provider-confirmed terminal state; the customer then gives fresh consent and authorizes a new attempt. Do not reschedule the old UPI AutoPay/eMandate subscription in place. An 18 November merchant test probe rejected an update while the subscription was still `created`; the 21 November test object accepted the new 78-hour scheduling parameters but was never authorized. Provider processing and actual debit timing still require a full test-mode journey.

Migration 0053 lets operators audit an authorization window missed before the first debit. The issue monitor calculates the deadline from the 72-hour usable trial, warns in the final two hours, and treats a missed window as critical. It does not authorize a new mandate itself. Migration 0054 also marks a completed provider mandate with still-valid paid access for early operator renewal planning; a replacement and fresh consent remain separate work.

Migration 0057 adds operator warnings for a halted recurring mandate, and for a pending renewal when verified paid access ends within three days. These signals require provider investigation; neither one grants or extends access.

## Events and recovery
Configure signed subscription events at /api/billing-webhook. The receiver refetches the provider subscription and paid invoices; webhook data alone never grants paid access. Include subscription authentication, activation, charged, pending, halted, cancelled and completed events. Provider customer_notify is enabled; actual notification delivery and pre-debit notice must be verified in the merchant account.

Store BILLING_TEST_RECONCILIATION_ENABLED=true and BILLING_TEST_BASE_URL in the GitHub `billing-staging` environment. Store BILLING_TEST_INTERNAL_CRON_SECRET as an environment secret, and restrict the environment deployment branch to `staging`. Dispatch the staging version with `gh workflow run billing-test-reconcile.yml --ref staging`. Its job verifies the exact staging URL, enabled flag and separate credential before sending requests. Keep the repository-level scheduler toggle unset so the default-branch workflow stays disabled. The scheduler credential permits test subscription and wallet reconciliation, plus an issue scan with severity as its only per-issue field. `POST /internal/reconcile-wallet` shares the existing recovery worker's database claims and joins any in-flight run on the same instance. It returns aggregate counts for completed recovery, pending evidence and errors. A disabled wallet recovery step is reported explicitly. The wallet step fails on recovery errors and exposes no provider, order or customer identifiers. GitHub runs scheduled workflows from the default branch. Use a separately approved isolated clock for periodic verification. The staging workflow accepts manual dispatch only. A nonzero pending reconciliation count fails the job and reports only aggregate counts. The separate issue scan also fails on warnings, critical issues or truncation, so an approaching authorization deadline cannot leave a green monitor. This is still a GitHub job signal, not a verified person-facing notification. Uncertain subscription creation is recovered using the unique local ID in provider notes; it is never blindly recreated. Recovery scans at most 1000 subscriptions; larger accounts need a cursor-based operator recovery tool before scale. Customer status stays pending on unresolved errors.

The isolated test dashboard has a Billing review page for authenticated Teviq admins. It shows the same classified exceptions as the internal monitor but uses a Clerk role check instead of exposing the cron secret to the browser. A client or demo session receives 403. The queue shows a warning when its 200-subscription scan is truncated. A paid period that ends without a verified renewal is a distinct critical issue, with its last paid-until timestamp; migration 0049 enables its audit reason. A plan-sized paid invoice with missing dates, a mismatched captured payment, or an incomplete 100-invoice provider page sets `review_required`, so the operator queue exposes the issue instead of silently losing it. An operator can record acknowledgement, customer contact or escalation in an append-only action log after completing that action. “Check provider and record” now fetches the matching subscription from the Razorpay test account and stores only its ID, status and check time; an unavailable or mismatched read-back is not logged as a successful check. These entries never mark an issue resolved, change payment evidence or grant access. Compare provider records, payment history and customer communication before any separate financial resolution.

Migration 0058 stamps every verified recurring payment with its originating Razorpay mandate. Owner-scoped history looks up invoices under each recorded mandate, preserving historical invoice links after a future replacement. This does not create or authorize the replacement mandate.

Migrations 0059–0060 add a same-plan renewal mandate intent after a provider-completed 12-cycle mandate. The new subscription is scheduled for the verified paid-until timestamp, needs fresh customer authorization and never restarts trial. Its provider create is recovered by a unique replacement note after a timeout; the database atomically switches current mandate only after authenticated status and unchanged old paid-period evidence. Cancellation of an open replacement is recorded and reconciled alongside the old mandate. The test dashboard shows the next charge and authorization deadline. A signed webhook for an open replacement now resolves its owner and invokes provider read-back before activation; an unsigned callback is rejected. After activation, an old-mandate callback is acknowledged after the provider confirms the recorded terminal state, plan, quantity and start time. Prior renewal invoices must match the ledger and provider payment evidence. A new recurring charge on a cancelled predecessor reaches operator review while the current paid entitlement remains available. Fresh mandate setup stays on hold while the predecessor has an open recurring invoice or unresolved partial payment. This local workflow has synthetic and SQL tests, but no real test-mode customer mandate, replacement authorization, invoice or scheduled cron evidence.

If the customer reopens an already-created renewal checkout before its authorization deadline, the server returns that original mandate and does not create another one. After the deadline it rejects checkout and directs the customer to refresh status. A cancellation read-back must still match the expected provider ID, plan, quantity and scheduled charge date before its intent is closed. These checks pass locally; a fresh mandate cannot be created after the 72-hour authorization boundary.

## Hosted QA plan change

1. Open the Git staging Billing page as the Teviq Billing QA owner. Confirm **Test mode**, the current plan, paid-through date, wallet allowance, usage and reservations. The estimate is available separately from checkout.
2. Select **Standard**, choose **Get exact quote for Standard**, and record the quote ID from the staging ledger, total in paise, tax, token increment and renewal time. The QA fixture uses zero tax. Requote if the authorization window expires.
3. Review the monthly AutoPay amount and consent, then use the Razorpay **Test Mode** checkout. Record the replacement authorization and verify the original mandate is paused while the upgrade is open. Closing the checkout early must leave a recoverable status.
4. Separately confirm the prorated payment and open the single Razorpay Test payment link. Verify the capture against the quote and compare the wallet and entitlement before and after refreshing. The original paid period, prepaid balance and pending reservations must be preserved. A repeated callback must apply the increment only once.
5. With stage paid upgrades enabled, run preflight against the same Razorpay Test Mode account as the checkout. It checks the signed staging endpoint subscriptions for payment-link, refund and dispute events. After a new sandbox checkout, inspect `billing_paid_upgrade_webhook_receipts` for `payment_link.paid` and its provider event ID. A captured payment reconciled by a provider read alone does not prove webhook delivery.
6. Check the old mandate's verified retirement and the replacement's first recurring invoice at the original renewal anchor. Record the exact provider, webhook and ledger evidence in the implementation tracker. Keep customer rollout gated until the applicable payment methods, tax, cancellation and recovery scenarios pass.

Migration 0055 enforces a recorded full 72-hour trial at the database payment boundary. A plan-sized paid invoice that arrives without such a trial sets manual review instead of silently granting paid AI access; the customer charge then needs operator investigation.

Migration 0056 requires each new verified recurring invoice to start exactly where the last paid period (or trial) ended. Reconciliation sorts provider invoices oldest-first. A gap or overlap enters manual review instead of silently extending access. A rejected payment RPC is surfaced in the operator queue; confirm the merchant account's real invoice period fields in hosted test mode before release.

## Staging website pricing to dashboard consent

Run the website billing acceptance with the website and dashboard worktrees linked to their respective Vercel projects. Use origin-scoped Preview OIDC credentials. Export the website token under a distinct name and clear the inherited token before starting the dashboard environment.

```sh
export TEVIQ_QA_DASHBOARD_CHECKOUT="/path/to/dashboard"
npx vercel --cwd "/path/to/teviq.in" env run -e preview --git-branch staging -- sh -c '
  export TEVIQ_QA_SITE_OIDC_TOKEN="$VERCEL_OIDC_TOKEN"
  unset VERCEL_OIDC_TOKEN
  npx vercel --cwd "$TEVIQ_QA_DASHBOARD_CHECKOUT" env run -e preview --git-branch staging -- node "$1"
' sh "$PWD/scripts/test-staging-site-billing.mjs"
```

Run from the backend checkout. The browser checks the isolated catalog, blocks checkout when it cannot confirm the catalog, follows the Standard link and completes onboarding for an isolated Clerk Development identity. Acceptance ends at the consent screen. In the dashboard, controlled HTTP 503 responses for workspace billing status and plans keep consent out of view. Using each retry against staging restores the matching price and selected plan. The test verifies no payment objects, blocked live integrations and scoped cleanup. The website and dashboard Preview tokens stay scoped to their respective origins. [Vercel Preview environment scope](https://vercel.com/docs/environment-variables#preview-environment-variables)

## Scheduled first trial debit acceptance

1. In the isolated Razorpay Test Mode account, confirm a supported subscription test instrument that remains authorized through the scheduled date. The documented test card token lasts three days. A test authorization during the first six hours reaches the token lifetime by the 78-hour billing anchor. [Razorpay Test Subscriptions](https://razorpay.com/docs/payments/subscriptions/test/)
2. Record the exact QA workspace, consent, provider subscription and start date, plus the provider-confirmed authorization time. Verify 72 usable hours and the original start date before the first recurring debit.
3. After the scheduled provider run, read the invoice and captured payment for that mandate. Verify the agreed plan amount and currency, the exact billing start and end, and an invoice `paid_at` at or after the scheduled start. A simulated debit can cover webhook handling. The scheduled-debit check also needs evidence of the actual provider run. [Fetch subscription invoices](https://razorpay.com/docs/api/payments/subscriptions/fetch-invoices/)
4. Match the signed charge receipt, exactly one posted payment and one funded usage cycle for that invoice. Rerun reconciliation and verify the recorded payment and cycle remain singular. A captured recurring invoice with early, missing or future provider payment time goes through the existing billing review queue. The original trial history stays available for reconciliation.

Run `node scripts/check-staging-first-trial-charge.js --authorized <mandate-id>` before the boundary and use `--captured` when the first invoice settles. The checker accepts only the current mandate in the dedicated proration QA workspace. It reads Razorpay Test Mode and isolated staging, and verifies the original trial and the exact paid invoice, ledger entry, funded cycle and signed charge receipt. Use `--expired sub_UDEw0GHbtBvyO4` to verify the original unapproved attempt. A matching capture and webhook can also result from a dashboard simulation. Record the provider's scheduled execution evidence independently before marking this acceptance complete.

## Scheduled Standard-to-Starter acceptance

Run these checks from the backend checkout with the isolated `.env.staging`. The checker reads the exact QA fixture, the authenticated staging dashboard APIs and Razorpay Test Mode. It revokes its temporary Clerk Development session after the read.

1. Run `node scripts/check-staging-scheduled-downgrade.js --preflight`. It verifies the original captured Standard invoice, the five-seat entitlement, the three-million-token paid cycle, and the absence of an open replacement. The checkout availability field reflects the current hosted flag.
2. In the signed-in [staging Render environment](https://dashboard.render.com/web/srv-dca78gu8bjmc7395jsd0/env), temporarily enable the scheduled downgrade checkout for the staging acceptance window. Sign in to the [staging Billing dashboard](https://teviq-support-ai-dashboard-git-staging-teviq-ai.vercel.app/billing) as the dedicated workspace owner, confirm the shown date and authorize Starter in Razorpay Test Mode.
3. Let the staging scheduler or signed provider notification reconcile the exact replacement. Run `node scripts/check-staging-scheduled-downgrade.js --authorized` before the paid-through date. It verifies Razorpay authorization, the original paid entitlement and exactly one replacement notice. Record the scheduler or webhook receipt independently when testing that delivery path. Restore the temporary checkout flag once the authorization check passes.
4. Once Razorpay captures the exact invoice for the first Starter cycle at or after the original paid-through date, run `node scripts/check-staging-scheduled-downgrade.js --effective`. It verifies one new paid invoice, its exact signed charge receipt, the matching one-million-token paid cycle, the three-seat limit, and removal of the pending checkout. An authorization charge or an early simulated capture cannot pass this step.

## Cancellation and refunds
Trial cancellation requests immediate provider cancellation and retains the trial's original end. Paid cancellation stops further billing while retaining paid access. A local request alone is not shown as confirmed. Cancellation intent persists across provider outages and is retried. Any captured recurring invoice found after a pre-trial-end cancellation request, including one without `paid_at`, flags review and blocks subscribed-channel use. A paid plan-sized invoice without service-period dates also flags review; a small authorization invoice without those dates remains separate from paid access. Migration 0045 also serializes the cancellation/payment race at the database boundary. A refunded subscription payment likewise requires review. Automatic refunds are deliberately not issued; support must resolve provider-confirmed money movements. Pending cancellation at the deadline requires attention and cannot be promised charge-free without provider confirmation.

### Review a held plan upgrade

Open **Billing review queue → Plan upgrade review** with a staging Teviq admin. Locate the quote and open **View payment evidence**. Compare the exact quoted total, original renewal date, payment and link IDs with Razorpay Test Mode. Check individual processed refunds against the provider's observed total, and compare the latest dispute observation with the current provider status and amount. An unreported deduction differs from an observed zero. Refresh evidence after the provider reports a change. Escalate discrepancies before any remedy is recorded. This view reads verified evidence and leaves the hold, plan, renewal and wallet state intact.

### Reconcile a credited Auto Top-up refund in staging

As a Teviq billing administrator, open **Billing review queue** and find the recharge in **Auto Top-up refund review** using its Razorpay order receipt or its reservation ID. Confirm the workspace, order, payment and gross amount against the Razorpay Test Mode account. Choose **Verify full refund and reverse wallet credit** after Razorpay has processed the full refund. The action recovers missing refund records from Razorpay and posts one audited reversal of the original prepaid principal. Reload the record and compare the original credit, reversal and provider refund amounts. A linked dispute or insufficient credit keeps the review open.

## Required provider acceptance before launch
Verify real test-mode authorization, at least 72 usable hours after authorization, late-attempt cancellation and fresh authorization, authorization fee disclosure, notification delivery, cancellation before first debit, cancellation during provider outage, cancellation/debit race, first captured recurring invoice, renewal, failed debit, refund, out-of-order webhook and browser-close recovery. Verify provider invoice billing_start/billing_end fields; missing fields fail closed. For a captured recurring payment, open its provider-hosted invoice link as the owning client and verify the document, tax details and download behavior. Check that another workspace cannot see the link and that a provider outage leaves the verified history visible without a link. Test real account login/onboarding and workspace setup against isolated services. Queue a reply, expire or remove its channel entitlement, then recover the saved reply and verify the worker moves it to review without a provider send. Repeat while the entitlement database check is unavailable. The synthetic billing tests did not use production credentials; the separate read-only production backup described below did.

## Backup and recovery evidence
On 20 November a read-only `pg_dump` of the configured Teviq database's `public` schema was streamed through AES-256-GCM using `scripts/create-encrypted-public-backup.js`. The ignored local `.backups` directory contains ciphertext and a manifest; the key is a separate mode-0600 file under `~/Library/Application Support/Teviq Recovery/keys`. Local ciphertext hash and authentication tag passed. The archive was restored with `pg_restore --exit-on-error` into an isolated local PostgreSQL 17 database, after preparing its `public` schema and `vector` extension; 27 public tables and selected app record counts were verified. The temporary database was removed. No plaintext dump file was written by this run. Ciphertext and manifest were copied to a private folder in the connected Teviq Google Drive; readback confirmed sizes and owner-only access, and both downloaded files matched local SHA-256 hashes. The key remains local and separate. The backup excludes Supabase auth/storage objects and original grants/roles (`--no-owner --no-acl`). Before launch, escrow the key separately and rehearse hosted recovery of app records and permissions. Do not upload the key next to the ciphertext.

On 21 November the isolated native Supabase stack started on localhost after an earlier download timeout. The same encrypted archive was authenticated and restored with `pg_restore --schema-only`, leaving all customer rows out. The local stack then applied migrations 0039–0060 after its 0038-equivalent restored schema. REST checks confirmed anonymous billing and workspace-creation denial, service-role access, atomic synthetic workspace creation and denial of unpaid AI channel access. This stack is local and contains only synthetic workspace data; it does not satisfy the separate HTTPS hosted-test preflight or prove real provider behavior.

## Local checks
npm run test:billing covers signature validation, captured payment matching, role gates, migration replay through 0050 in the relevant focused tests, channel entitlement, 72-hour dates, authorization-before-access, cancellation persistence/retry, payment idempotency, workspace ownership, owner-scoped payment history and internal billing issue classification. The current full backend billing suite and nine dashboard unit tests pass locally; after migration 0050, a fresh dashboard production Vite build passed. On 20 November, the current dashboard and website source were copied to clean temporary folders without secrets; fresh `npm ci` dependencies there allowed both billing-test and ordinary production Vite builds to pass. Using the original Documents-folder `node_modules` link had stalled even with a temporary output folder, so the successful builds depend on the fresh temporary install. Browser UI was exercised earlier with a clearly labelled mocked gateway fixture: consent required, trial status/date shown, confirm cancellation, cancelled state with access expiry retained. This is not evidence of a real Razorpay mandate.

## Rollout conditions
Run `npm run preflight:self-service-test` with the isolated test backend's environment before any hosted checkout test. It checks test-only billing flags, Razorpay and Clerk test key types, distinct declared test/production Supabase origins, the known Teviq production Supabase origin, HTTPS test frontend/backend origins, allowed origins and all provider plan mappings. After those configuration gates pass, it reads required isolated database tables/columns through Supabase and fetches mapped Razorpay test plans to compare monthly interval, amount and currency. It prints check names only, never secret values. This is not proof of RPC permissions, webhook signatures, a real mandate or a customer journey; those need the separate acceptance tests above. The current local environment fails nine configuration checks because isolated hosted test settings are not configured. Live-key support remains intentionally disabled. Do not change that until provider acceptance above passes, refund/support policy and plan limits are finalized, and the entire source/knowledge copy is published together. No production migration, push or deployment was performed for this work.

### Payment evidence during operator review

The admin **Check payments and provider** action reads every recorded current, earlier-attempt and replacement mandate, each complete invoice list and each paid invoice's payment directly from Razorpay. Provider identity, plan, quantity and scheduled start must match recorded history. An unresolved replacement creation must be recovered before a successful inspection can be recorded.

The activity disclosure groups evidence by mandate: invoice/payment IDs, amount, provider-reported refund amount, currency, payment status and local-ledger comparison. It highlights invoices missing from provider history and local paid invoices no longer marked paid by the provider. Customer contact/card details are excluded. Duplicate invoice/payment evidence across mandates fails the check.

The scan is bounded to 20 mandates, 100 total invoices and 100 local payment records. Missing, conflicting, unavailable, incomplete or oversized history creates no successful check entry. Older status-only and current-mandate-only audit entries remain readable with their original scope. The scan covers recorded mandates; it does not establish that the provider account has no unrelated/unrecorded charges. This inspection does not initiate refunds, prove bank settlement, clear review flags or restore access. Evidence-backed financial resolution remains a release gate. Provider field reference: https://razorpay.com/docs/api/payments/fetch-with-id/

### Periodic reconciliation on isolated staging

The wallet reconciliation report lists AI usage recovery and manual recharges independently from automatic debits and late mandates. In isolated staging, the AI worker settles stored Groq success receipts that match the original funded request and token ceiling. A receipt becomes eligible five minutes after it is queued. The next wallet reconciliation can process up to ten receipts. Each retry uses a separate database transaction. Exhausted retries, overruns and missing evidence stay in the protected AI usage review queue. The manual step uses the staging recharge flag and the configured QA workspace. It checks at most the one bound open order. A verified capture can be credited even when the checkout callback and webhook have not arrived. Unbound intents remain with the operator queue. Each scheduled report contains counts only.

On the isolated backend checkout, run `node scripts/install-staging-billing-scheduler.js install <deployed-staging-revision>` with `psql` available. The installer verifies the isolated Supabase and Render targets and the deployed revision. It schedules hourly subscription reconciliation, wallet recovery and redacted issue scans one minute apart. Supabase Cron records work and sends a credential-free request to the public staging health route. The running Render service uses its existing scoped scheduler secret on loopback after it obtains a database lease. A lost worker can be replaced after the lease expires. The status command (`node scripts/install-staging-billing-scheduler.js status`) shows scheduled jobs, wake HTTP status, claimed and finished timestamps and aggregate results. A successful wake only establishes delivery to Render. Check the finished result, pending work, recovery errors and issue counts. Pause the three named `teviq-billing-test-*` jobs in the isolated project’s Cron dashboard if investigation requires a quiet window.

## Razorpay Test settlement reconciliation

From the backend checkout, preview a closed reporting day using the verified isolated staging configuration and Razorpay Test Mode credentials.

```sh
node scripts/reconcile-staging-razorpay-settlements.js 2026-12-17
node scripts/reconcile-staging-razorpay-settlements.js 2026-12-17 --record
```

The first command previews the day without a database write. Use the second command to record the complete response. Each day is keyed to a fingerprint of the Test Mode key ID so views collected under different keys stay separate. A replay retains the existing revision. Late additions and confirmed transitions from pending or held can create a new revision when the previously observed financial facts agree. A changed, missing, or cross-day duplicate confirmed entry opens review. The importer retains the source evidence and withholds matched amounts for the affected report. The command returns exit code 2 for report or row review and exit code 1 for invalid input or unavailable evidence.

The matcher requires an exact local payment or refund ID, original currency and gross amount. A refund must also reference the verified capture. When both order IDs are present, they must agree. Reconciliation preserves credits, debits, reported fees and fee tax separately. Unallocated, pending and ambiguous rows remain separate from verified matches. An incomplete, unstable or over-limit provider collection does not produce an import. The command prints currency totals and counts, with transaction identifiers, notes and bank references omitted.

For 17 December 2026, Razorpay Test Mode returned a complete empty collection. Preview returned no revision. Recording and replay each returned revision 1 with zero rows. This verifies the connector and durable replay using the real Test Mode endpoint. Nonempty attribution in staging uses controlled evidence. Bank receipt and account settlements require separately verified provider and bank evidence. [Razorpay reconciliation fields](https://razorpay.com/docs/api/settlements/fetch-recon/) · [Razorpay Test and Live behavior](https://razorpay.com/blog/how-to-accept-payments-online/)

For a posted regional recharge in the configured isolated workspace, use `--regional-quote UUID` with an already recorded reporting day. The lookup requires the exact original Test Mode key, signed and posted capture, order, gross amount and currency. It shows the original net, tax and gross separately from the provider credit, fee and fee tax. A missing, unsettled, adjusted, cross-day duplicate or conflicting entry cannot match. The lookup makes no Razorpay request and writes no records. It returns exit code 2 when the saved evidence cannot support a match. Actual bank receipt still requires the archived transfer and bank check below.

## Archived Razorpay transfers and bank statement reconciliation

An authorized finance operator runs this check locally against an approved private archive. Use the Razorpay Settlements export or the individual settlement record to obtain the provider transfer ID, status, destination account alias, transfer reference, original currency, net amount and dates. Use the bank statement to obtain booked credits and debits with the exact transfer reference and a stable, opaque bank entry reference. Preserve both original documents. Source documents may include several transfers or entries. Keep bank account numbers, customer details and credentials out of the manifest. The payment/refund reconciliation report remains the source for payment-level fees and taxes. Use the net amount recorded on the provider transfer for the bank comparison. [Razorpay settlement fields](https://razorpay.com/docs/api/settlements/fetch-with-id) · [Razorpay bank statement reconciliation](https://razorpay.com/blog/how-to-track-your-razorpay-settlement-and-raise-a-support-ticket/)

Use the original source filenames as the opaque `documentRef` values. Store the sources under a controlled local archive directory. Use the archive's approved file aliases if the original filenames contain spaces or private identifiers. Compute SHA-256 for each unchanged source file and include its digest. The manifest's reviewer reference identifies the authorized review in the finance archive. The operator verifies each extracted value against its source before running the comparator.

The manifest takes one reviewed snapshot for a cutoff date. Include every relevant transfer for each merchant and bank destination in scope and every covered statement for that bank period. Use stable aliases for the same merchant, account and bank entry across successive snapshots. Cover the booked dates continuously from the provider processing date through the cutoff, or from creation if the processing date is unavailable. An exact matching credit can comprise several bank entries under the same transfer reference. Credits with distinct reference numbers require the provider's transfer mapping and stay open until those references can be reconciled. Test Mode exports stay in synthetic review.

This abbreviated example uses fictional entries and placeholder source digests. Replace the samples with references and true digests from the approved archive for operator review.

```json
{
  "schemaVersion": 1,
  "mode": "synthetic",
  "asOf": "2026-11-16",
  "reviewerRef": "qa-review-1",
  "transfers": [
    {
      "merchantRef": "qa-merchant",
      "settlementId": "setl_Sample",
      "bankRef": "qa-bank",
      "utr": "SampleTransfer123",
      "currency": "INR",
      "netMinor": "98750",
      "status": "processed",
      "createdOn": "2026-11-13",
      "processedOn": "2026-11-14",
      "documentRef": "qa-provider-report.json",
      "documentSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    }
  ],
  "statements": [
    {
      "bankRef": "qa-bank",
      "from": "2026-11-01",
      "through": "2026-11-16",
      "documentRef": "qa-bank-report.csv",
      "documentSha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "entries": [
        {
          "entryRef": "qa-bank-line-1",
          "utr": "SampleTransfer123",
          "direction": "credit",
          "currency": "INR",
          "amountMinor": "98750",
          "postedOn": "2026-11-15"
        }
      ]
    }
  ]
}
```

Set `mode` to `archived_operator_review` for approved provider and bank evidence. On a trusted machine, store both the input and output in the controlled finance archive.

```sh
umask 077
node scripts/reconcile-razorpay-bank-evidence.js --archive-dir "$TEVIQ_FINANCE_SOURCE_DIR" \
  < "$TEVIQ_FINANCE_REVIEW_DIR/settlement-manifest.json" \
  > "$TEVIQ_FINANCE_REVIEW_DIR/settlement-reconciliation.json"
```

Exit status 0 means the supplied snapshot reconciled. Status 2 produces a report with open items. Status 1 denotes invalid input or failed archive verification. Reported amounts use the original currency and exact minor units. The report includes the manifest and source digests, coverage and opaque item references. The original transfer reference stays in the approved archive. A duplicate bank line across overlapping exports is counted once; conflicting facts fail the import. Amount differences, duplicate transfer references, wrong bank or currency, missing credits, bank debits and incomplete periods require review. Archive the report and manifest together with the reviewer approval. Re-run a full affected snapshot when a later debit, new statement or corrected provider source arrives. Reports are point-in-time evidence. The local command has no provider or bank network calls, no platform role mutations, and no connection to wallet or accounting posting.
