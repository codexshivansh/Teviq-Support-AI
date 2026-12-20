# Credit Billing Implementation Progress

The founder's single-plan credit specification supersedes the older tier catalog for new offers. Historical contracts and the other [Master Engineering Program](TEVIQ_MASTER_TRACKER.md) acceptance gates still have their own evidence and release restrictions. The backend implementation branch is `feature/teviq-credit-billing`, based on isolated staging. Dashboard and website implementation will start from their clean staging worktrees.

| Phase | Verified work | Open work |
| --- | --- | --- |
| 1. Audit | Mapped the existing subscription, wallet, metering, provider, team and frontend entry points. Ran the isolated read-only migration inventory. | Review each affected contract, validate reserved and unknown usage before conversion, and measure the new database paths under production-representative loads. |
| 2. Catalog | Implemented the separately gated signed-in ₹999 INR monthly offer, three channels, 1,000 monthly credits and five recharge package quotes. Custom quantity and tax calculations run on the server. | Persist the versioned offer in verified subscription and recharge records. Connect dashboard and public pricing to that catalog and guard checkout until the new fulfillment path is ready. |
| 3–7. Accounting and payments | Existing reservation, settlement, verified capture and reversal regression suites passed. | Wire the new integer credit ledger, quantity-based purchase fulfillment and renewal; then validate isolated subscription, low-balance and Auto Recharge workflows. |
| 8–13. UX, analytics and release | Baseline dashboard and website staging worktrees identified. | Implement credit terminology, journey, analytics, notifications, marketing and migration acceptance. Run visual QA and the full new-product matrix. |

The next implementation checkpoint is the additive accounting migration, with quantity-based purchases bound to an immutable quote snapshot. Validate ledger and reservation behavior against PostgreSQL before connecting customer checkout. Existing Auto Top-up remains blocked under Razorpay #22437699. Resend signed provider delivery remains an independent staging integration task.

See the [architecture](BILLING_ARCHITECTURE.md), [configuration](BILLING_CONFIGURATION.md), [migration plan](BILLING_MIGRATION_PLAN.md), [test report](BILLING_TEST_REPORT.md) and [release checklist](BILLING_RELEASE_CHECKLIST.md).
