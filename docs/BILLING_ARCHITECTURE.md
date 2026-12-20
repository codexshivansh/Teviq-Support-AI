# Credit Billing Architecture

Use the existing Razorpay subscription and webhook reconciliation, PostgreSQL workspace locks, Clerk billing-owner authorization, Groq usage reconciliation and channel delivery gates. `services/creditBillingCatalog.service.js` owns the new offer projection. The existing tiers remain readable for history, staging regression and existing contracts.

## Units and funding

- One metered provider token equals one thousandth of a credit. A 1,000-credit paid cycle allocates 1,000,000 accounting units. The existing usage-cycle boundary and eligible payment identity remain authoritative for allocation.
- Store purchase prices and taxes independently in integer paise. A custom quote rounds money to the nearest paise, with ties rounded up. A purchased quantity must be fulfilled exactly from its immutable quote snapshot. Converting rounded money back to units would change the number of credits delivered for some custom purchases.
- Manual recharge reuses the existing Razorpay order identity, webhook verification, provider read-back and recovery. In migration `20261220173500`, a quantity order writes its purchased-unit movement and verified payment status in the same transaction. A full verified refund reverses that purchase's exact quantity with the operator recorded. The legacy wallet deposit and reversal stay in the monetary ledger. Exact quantity deductions and availability remain gated until they can account for usage, holds and disputes by purchase lot.
- The existing wallet ledger records subpaise, and existing reservations can hold both included units and wallet funds. Keep those historical records. The new quantity-based balances need append-only entries tied to verified payments, grants, expirations and usage. Persist manual, automatic and trial funding separately, with reservations attributed to their source. Use one transaction for movement and aggregate balance changes.
- Keep verified renewal, 48-hour grace, temporary daily safety limits and existing payment review safeguards. In grace, included units expire, existing prepaid value may fund authorized AI, and manual recharge remains eligible. Suspending automatic debit or AI must leave inbox and permitted manual reply access intact.
- The staging policy should spend eligible expiring trial or promotional credits first when applicable, then included credits, then purchased credits. Bind the priority to deterministic ordering and current eligibility. Confirm production rollover, expiry and refund policy before enabling the new balances.

## Usage and experience

The new credit-funded operation needs a stable workspace, conversation, channel and operation identity, reused across retries. Reserve the maximum allowed cost before sending a Groq request. Settle verified customer-response usage once and release the unused hold. Preserve unknown provider outcomes for reconciliation. Keep manual messages, knowledge ingestion, embeddings and internal jobs outside the customer charge path unless explicitly approved. Base usage analytics on settled events and count distinct conversations in the chosen period.

Customer billing and pricing use credits and ranges for estimated conversations. The estimate uses recent eligible workspace history where there is enough evidence, with a 5–10 credits per conversation fallback. Payment details, model costs and provider-level usage remain restricted. `TEVIQ_MASTER_TRACKER.md` retains the earlier staging and finance evidence.
