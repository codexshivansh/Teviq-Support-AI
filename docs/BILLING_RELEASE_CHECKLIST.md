# Credit Billing Release Checklist

**Production status: NO-GO.** The offer preview and quantity order are confined to separate staging controls. The quantity order flag remains off while trial terms, provider mapping and hosted sandbox verification are pending. Balance views have local evidence. Full acceptance and founder authorization are required before a release.

- Confirm added credit price, trial allowance, paid credit validity, refund and rollover rules, and affected customer terms. Approve any new production mandate activation separately.
- Prove idempotent payment-bound renewal and recharge, integer credit accounting and tenant isolation. Verify ambiguous provider results, refund and dispute races, old mandate handling, spending caps and unfunded AI prevention in isolated staging.
- Verify supported payment methods and sandbox cases. Keep Auto Recharge unavailable until supported provider operations, notice, capture and revocation are independently verified.
- Verify the signed-in dashboard and public pricing, customer-facing terminology, estimates, notifications and receipts. Include desktop and mobile visual QA and keyboard accessibility.
- Complete contract inventory, authorized migration rehearsal, recovery verification, review and the [existing release process](RELEASE_PROCESS.md). Record the independent release approval and founder authorization.
