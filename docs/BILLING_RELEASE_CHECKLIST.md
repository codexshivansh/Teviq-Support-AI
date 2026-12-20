# Credit Billing Release Checklist

**Production status: NO-GO.** The offer preview, trial checkout and quantity order use separate staging controls. The dedicated monthly Razorpay Test Mode plan has verified read-back. The new hosted checkout and recharge flags remain off while the database rollout and sandbox verification are pending. Full acceptance and founder authorization are required before a release.

- Confirm added credit price, trial allowance, paid credit validity, refund and rollover rules, and affected customer terms. Approve any new production mandate activation separately.
- Prove idempotent payment-bound renewal and recharge, integer credit accounting and tenant isolation. Verify ambiguous provider results, refund and dispute races, old mandate handling, spending caps and unfunded AI prevention in isolated staging.
- Resolve the paid credit offer's daily safety ceiling before exposing the offer commercially. The current 30,000-unit daily cap can permit at most 960 of the promised 1,000 credits in a monthly cycle, even across 32 India Standard Time usage dates. Preserve the approved temporary control. Record the approved paid admission policy and verify an entire allowance, including transition to purchased credits, while retaining request, tenant and provider funding safeguards.
- Verify supported payment methods and sandbox cases. Keep Auto Recharge unavailable until supported provider operations, notice, capture and revocation are independently verified.
- Verify the signed-in dashboard and public pricing, customer-facing terminology, estimates, notifications and receipts. Include desktop and mobile visual QA and keyboard accessibility.
- Verify real settled conversation attribution on Website, WhatsApp and Instagram. Prove that a retried Website request carries the original operation key and cannot reserve twice. Verify that support erasure removes the chat association while retaining ledger totals.
- Complete contract inventory, authorized migration rehearsal, recovery verification, review and the [existing release process](RELEASE_PROCESS.md). Record the independent release approval and founder authorization.
