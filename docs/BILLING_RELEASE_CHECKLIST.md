# Credit Billing Release Checklist

**Production status: NO-GO.** The offer preview, trial checkout and quantity order use separate staging controls. The dedicated monthly Razorpay Test Mode plan has verified read-back, and the compatible backend, schema and frontend are on isolated staging. The new hosted checkout and recharge flags remain off pending an eligible verified QA business and sandbox acceptance. Full acceptance and founder authorization are required before a release.

- Confirm added credit price, trial allowance, paid credit validity, refund and rollover rules, and affected customer terms. Approve any new production mandate activation separately.
- Prove idempotent payment-bound renewal and recharge, integer credit accounting and tenant isolation. Verify ambiguous provider results, refund and dispute races, old mandate handling, spending caps and unfunded AI prevention in isolated staging.
- Verify the paid-only safety profile against the exact hosted sandbox workspace and approve the commercial paid admission policy before exposing the offer. The default 30-credit daily cap permits at most 960 of the 1,000 credits in a monthly cycle. The scoped 36-credit test profile is designed to allow the full allocation in a 28-day cycle while keeping the existing trial, request, tenant and provider funding safeguards.
- Verify supported payment methods and sandbox cases. Keep Auto Recharge unavailable until supported provider operations, notice, capture and revocation are independently verified.
- Verify the signed-in dashboard and public pricing, customer-facing terminology, estimates, notifications and receipts. Include desktop and mobile visual QA and keyboard accessibility.
- Verify real settled conversation attribution on Website, WhatsApp and Instagram. Prove that a retried Website request carries the original operation key and cannot reserve twice. Verify that support erasure removes the chat association while retaining ledger totals.
- Complete contract inventory, authorized migration rehearsal, recovery verification, review and the [existing release process](RELEASE_PROCESS.md). Record the independent release approval and founder authorization.
