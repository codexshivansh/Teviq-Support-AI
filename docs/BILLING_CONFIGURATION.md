# Credit Billing Configuration

The feature branch defines version `credit-subscription-inr-v1` at ₹999 monthly with Website, WhatsApp and Instagram and 1,000 credits. The three-day free trial retains its existing eligibility controls. A final trial credit allowance remains a founder decision. The current first-debit anchor remains 78 hours after setup.

The default daily AI safety limit is 30 credits. For the scoped paid-cycle acceptance test, `CREDIT_PAID_DAILY_SAFETY_TEST_ENABLED=true` records a 36-credit daily limit at the start of a new checkout for the exact configured isolated QA workspace. Trial access keeps its 30-credit daily limit. The paid limit applies only after verified paid activation. Turning the flag off stops recording the test policy on new checkouts. Existing snapshots and other safeguards still apply. The daily calls limit, global AI budget and customer-configured paid-credit spending caps continue to apply. Keep the offer gated pending hosted acceptance and commercial approval.

Sandbox recharge price `credit-recharge-inr-test-v1` starts at ₹199 per 1,000 credits. The provisional whole-credit range is 500 through 10,000. Suggested quantities are 500, 1,000, 2,000, 5,000 and 10,000. The 1,000-credit option is the default recommendation. Quote tax uses `WALLET_RECHARGE_TAX_BPS` and requires explicit staging configuration, including an explicit `0` where applicable.

The signed-in `/api/billing/credit-offer` and `/api/billing/credit-offer/recharge-quote?credits=505` routes are read-only. They require `BILLING_TEST_ENABLED=true`, `NODE_ENV=staging`, `CREDIT_BILLING_OFFER_TEST_ENABLED=true` and the existing isolated Supabase binding. The offer flag is off by default. Future price changes require new version identifiers and historical price snapshots.

The dedicated offer checkout is exposed through the signed-in owner catalog at `GET /api/subscriptions/:brandId/plans`. Apply the staged schema and deploy the API before the matching dashboard. The initial switch stays off until a verified QA business is linked and a test allowance is explicitly selected.

- Set `CREDIT_SUBSCRIPTION_TEST_ENABLED=true` and `CREDIT_SUBSCRIPTION_TEST_BRAND` to the exact isolated QA workspace. Team authorization, trial metering, wallet foundation and funded usage must be enabled on the same staging service.
- Set `CREDIT_SUBSCRIPTION_TEST_TRIAL_CREDITS` to a whole value between 1 and 1,000 for the isolated test. The amount is mandatory and has no default. Existing attempts retain the value they consented to. Fixture values do not establish a commercial allowance.
- Preserve the legacy entries in `RAZORPAY_TEST_PLAN_IDS` and add `"credit-subscription-inr-v1":"plan_UEQy224nYJ22Pp"`. Read-only check from the backend with `node scripts/staging-credit-subscription-plan.js`. The verified plan has the exact dedicated name, INR amount and monthly interval. The operator script has a separate, guarded `--create` path for Test Mode plan metadata if a fresh merchant needs the dedicated plan. Reconcile any ambiguous creation with read-only inventory before further provider action.

For the staging website, set `VITE_CREDIT_PRICING_TEST_ENABLED=true` in the guarded billing-test preview. `GET /api/checkout-plans?offer=credit-subscription-inr-v1` publishes only general price and offer terms while credit checkout is configured for the isolated cohort. Existing consumers of `GET /api/checkout-plans` continue to get the established catalog. The website link carries the requested plan through sign-in and onboarding. Billing waits for the owner-scoped catalog and keeps checkout closed if the workspace is outside the cohort.

The separate `POST /api/wallet/:brandId/credit-recharges` route re-quotes the submitted credit quantity on the server, compares the version, tax and total from customer confirmation, and reserves an order for the current billing owner. It requires Team mode, a verified paid or eligible grace period on the new plan, the existing scoped Razorpay Test Mode wallet configuration and `CREDIT_BILLING_MANUAL_RECHARGE_TEST_ENABLED=true`. Keep the latter off until credit consumption, financial holds and signed provider acceptance are ready. Disabling order creation does not invalidate existing payment obligations or change its verification and recovery paths.

Signed-in workspace owners on the new plan can read `GET /api/wallet/:brandId/credit-balance` and `GET /api/wallet/:brandId/credit-usage?from=YYYY-MM-DD&to=YYYY-MM-DD` in Team mode with the same staged offer flag. Responses are private and include exact decimal strings. Usage dates follow India Standard Time. The dashboard uses a matched conversation sample or the fallback range.

`GET /api/wallet/:brandId/credit-spending` uses the same owner, Team and staging gates. Apply migration `20261220210000` before deploying the matching backend and dashboard. The read is private and requires no additional provider credential or flag. The dashboard shows the exact period in IST.

The credit Billing page reads and saves limits using `GET` and `PUT /api/subscriptions/:brandId/spending-caps`. The existing audited policy applies future purchased-credit reservations under the account lock, including during eligible grace. Blank caps use `null` for unlimited spending. Zero blocks purchased-credit usage. The owner chooses the daily reset timezone. The billing-cycle cap is independent of any automatic recharge cap.

After applying migration `20261220220000`, the staged offer exposes `GET /api/wallet/:brandId/credit-history` and `GET /api/wallet/:brandId/credit-history/invoices/:invoiceId` to the current owner. History uses the wallet read gate and needs no provider call. The invoice request uses the existing subscription Test Mode credentials to fetch the exact posted invoice. The manual credit purchase uses the order-based checkout and shows payment, subtotal, tax and refund evidence in Billing. This read path creates no documents, orders or mandates. [Razorpay invoice lookup](https://razorpay.com/docs/api/payments/invoices/fetch-with-id/), [Razorpay orders](https://razorpay.com/docs/payments/orders)

Credit notifications use `GET` and `PUT /api/wallet/:brandId/credit-notifications` with the same stage and owner gates. Usage and recharge email preferences default to enabled for the credit plan. Staging delivery still requires the separately approved single-workspace Resend simulator configuration and the existing email flag. Deploy a worker and receipt handler that recognize the new tagged subject before enabling new event generation with migration `20261220223000`. The new Dashboard section reads preference and alert activity only. Actual provider delivery evidence stays in the protected billing review.

Migration `20261220230000` adds subscription lifecycle events to the same payment preference and outbox. The reconciler can queue one trial reminder during the final 24 hours before the verified first-charge schedule. A failure on the current mandate requires a completed Razorpay read with one matching issued, fully unpaid recurring invoice at the expected date. The active-coverage and payment safeguards remain authoritative. Apply the migrations with the matching worker and reconciler before enabling the hosted credit offer. [Razorpay subscription states](https://razorpay.com/docs/payments/subscriptions/states), [Razorpay subscription invoices](https://razorpay.com/docs/payments/subscriptions/workflow)

The payment-method panel uses `GET /api/wallet/:brandId/credit-payment-method` with the existing credit read gates and subscription Test Mode credentials. It loads on demand or when payment needs attention. `POST /api/wallet/:brandId/credit-payment-method/card-checkout` additionally requires the exact configured credit checkout workspace and an eligible card mandate verified for the current billing owner. It prepares the hosted card update for that mandate. Merchant method display uses Razorpay's recurring capability response. Checkout shows the options available for that checkout. [Razorpay recurring methods](https://razorpay.com/docs/payments/subscriptions/supported-banks-apps#methods-api), [Razorpay card update and payment recovery](https://razorpay.com/docs/payments/subscriptions/payment-retries)

### Verified business for a staging credit trial

Use a new isolated workspace created under the name **Teviq Billing QA** by the approved staging QA owner. Record its exact workspace ID and Clerk owner subject. Before binding it, obtain the private approval record for that workspace and owner, and use the same canonical UUID for every approved workspace belonging to the same verified business. Keep verification source documents in the private archive. The binding audit stores the opaque approval reference and the actors.

Run the operator command from `backend` with the approved Platform Owner's Clerk Development identity and the isolated Supabase root certificate. The default run rehearses and rolls back the exact transaction.

```sh
node scripts/bind-staging-verified-business.js \
  --workspace 'QA_WORKSPACE_ID' \
  --workspace-owner-user-id 'QA_OWNER_CLERK_SUBJECT' \
  --business-id 'CANONICAL_VERIFIED_BUSINESS_UUID' \
  --approval-ref 'OPAQUE_APPROVED_RECORD_ID' \
  --operator-user-id 'PLATFORM_OWNER_CLERK_SUBJECT' \
  --operator-primary-email 'VERIFIED_PLATFORM_OWNER_EMAIL' \
  --ca-file '/path/to/isolated-supabase-root-certificate.crt'
```

After the rehearsal succeeds and the approval matches all inputs, rerun with `--apply` and confirm the owner-scoped trial eligibility. The binding records the current Platform Owner and workspace owner, requires the operator's Clerk MFA enrollment and leaves prior trial consumption intact. Workspaces with historical billing, or an unreviewed existing link, require a separate review. Trial allowance, checkout consent and Test Mode authorization remain separate steps.

### Usage attribution and request replay

Set `CREDIT_USAGE_ATTRIBUTION_TEST_ENABLED=true` only after applying migration `20261220200000` and deploying the updated staged backend. The flag is off by default and requires the existing credit offer, trial metering and funded usage gates. The older reservation entry point remains callable during deployment. Disabling attribution stops recording new operation links while preserving funding, existing links and reconciliation.

The Website request-replay candidate requires migration `20261220203000` and the matching backend and website asset. Set `WIDGET_CHAT_REPLAY_CLEANUP_TEST_ENABLED=true` on the isolated backend and verify the existing authenticated wallet scheduler reports `expiredWidgetOperations`. When the read-only offer and usage attribution gates are enabled, set `WIDGET_CHAT_REPLAY_TEST_ENABLED=true` and verify an eligible signed session before testing v1.4.1. Publish the v1.4.1 install URL in the guarded dashboard only after the funded replay passes on a verified QA workspace. The preview builds both install snippets with the isolated API origin. If replay admission is disabled, use v1.4.0 for new staging installs and let cleanup drain existing replay records.

Run `node scripts/check-staging-widget-replay.js --ca-file <isolated-ca> --revision <full-render-staging-sha> --brand <verified-billing-qa-workspace>` from `backend` for the TLS-pinned database and signed-session preflight. Add `--run --request-id <fresh-v4-uuid>` for one funded Website request after checking the workspace has included credits and zero spendable prepaid credits. The verifier checks two exact replays, rejection of changed content on the same request ID, and a single transcript, reservation and matching Groq receipt. If the operation is interrupted, run `--inspect --request-id <same-uuid>` with the same scope to read its state before attempting any new request.

Auto Recharge defaults for the future isolated validation are 1,000 credits and a 50-credit threshold. A configured cycle cap and explicit mandate consent are mandatory. Use supported Razorpay capabilities for the specific merchant and payment method, with provider-backed registration, notification, debit and revocation evidence. Keep dispatch disabled while ticket #22437699 remains unresolved. [Razorpay Recurring Payments](https://razorpay.com/docs/payments/recurring-payments/overview)
