# Subscription and wallet implementation tracker

Source of truth: the two v1 architecture documents on the user's Desktop and subsequent approved decisions. Existing first-charge schedule remains 78 hours. Staging only. Production feature flags remain off.

- [ ] Phase 1: monthly cycles, immutable credit ledger, atomic split reservations, Groq wiring, interrupted-call reconciliation, concurrency and tenant tests. Migration 0064 is a dormant starting point, not proof of phase completion.
- [ ] Phase 2: trial eligibility, checkout, cancellation, payments, plan transitions, 48-hour grace and entitlements.
- [ ] Phase 3: funded wallet recharge, fixed-precision pricing, invoices, refunds and disputes.
- [ ] Phase 4: spending caps, separate opt-in auto top-up, notifications, pause and recovery.
- [ ] Phase 5: customer billing and usage UI.
- [ ] Phase 6: admin monitoring and financial review.
- [ ] Phase 7: security, reconciliation, idempotency, tenant isolation and operational hardening.
- [ ] Phase 8: full acceptance matrix, concurrent and hosted staging tests, regression sweep.

## Current verified state

- Migration 0064 was applied to isolated staging Supabase and pushed to staging branch.
- Existing daily metering regression test passed before wallet activation.
- New wallet reservation and settlement have not been exercised end to end.
- Customer and admin wallet flows are not deployed.

## Open external dependencies

- Razorpay payment-method support for plan changes and separate auto top-up mandate.
- Production Groq cost and proposed ₹199/M rate, GST calculation, invoice treatment.
- Verified-business identity method, retention deletion scope and dispute suspension policy.
