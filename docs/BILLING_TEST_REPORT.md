# Credit Billing Test Report

| Check | Result |
| --- | --- |
| `npm run test:billing` | Passed the existing billing suite plus the new offer and quote route checks. Verified all five pre-tax prices, exact custom quote rounding with explicit test tax, malformed and repeated quantities, client-supplied amount and tax tampering, session and isolated database gates, and production denial. |
| `npm run test:team` | Passed existing workspace, Platform, membership notification, FAQ and owner-readiness checks. |
| `node scripts/test-platform-owner-bootstrap-postgres.js` | Passed first-owner and official workspace rehearsal, replay and concurrency tests. |
| Read-only staging SQL | Credit migration inventory and ownership provenance checks ran over verified TLS. The latter rejected the wrong official subject and identified the two known QA fixtures with unsupported transfer histories. |

New-plan activation, credit ledger and fractional settlement, sandbox recharge, production migration rehearsal, rendered customer UI and the complete 32-scenario acceptance matrix are pending. Existing provider and signature regressions do not establish those outcomes for the new plan.
