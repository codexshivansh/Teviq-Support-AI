# Credit Billing Test Report

| Check | Result |
| --- | --- |
| `npm run test:billing` | Passed the existing billing suite plus the new offer and quote route checks. Verified all five pre-tax prices, exact custom quote rounding with explicit test tax, malformed and repeated quantities, client-supplied amount and tax tampering, session and isolated database gates, and production denial. |
| `npm run test:team` | Passed existing workspace, Platform, membership notification, FAQ and owner-readiness checks. |
| `node scripts/test-platform-owner-bootstrap-postgres.js` | Passed first-owner and official workspace rehearsal, replay and concurrency tests. |
| Read-only staging SQL | Credit migration inventory and ownership provenance checks ran over verified TLS. The latter rejected the wrong official subject and identified the two known QA fixtures with unsupported transfer histories. |
| Quantity recharge verification | Local SQL and service checks passed verified capture, cross-tenant denial, separate monetary and quantity ledgers, exact full refund, partial-refund hold, duplicate payment rollback and protected price terms. Native PostgreSQL verified 12 parallel requests at each of order reservation, capture and reversal. One intent and one entry per movement committed. A controlled HTTP test verified that ownership revocation during checkout setup concealed the order. |
| Quantity-funded usage | Native PostgreSQL verified purchase-order allocation, concurrent capacity protection across chat channels, held unknown outcomes, exact settlement, replay, correction to included funding, spending caps, refund holds and preserved balances on grace expiry. The credit-plan meter rejected a standalone unfunded admission. |
| Single-plan paid cycle | Controlled first charge and renewal on the verified invoice path each allocated exactly 1,000 credits. Invoice replay added no cycle and all three entitled channels were available. |
| Credit balance and usage | Local PostgreSQL verified the exact included and purchased breakdown, pending and review-held quantities, preserved balance after grace, date-range usage, billing history and authority boundaries. Controlled HTTP reads withheld both projections after ownership transferred and rejected repeated date parameters. |
| Credit billing dashboard | 18 dashboard unit tests, the guarded test build and 12 Brave owner-billing tests passed. The single-plan mobile fixture exercised exact fractional credits, usage filtering, the server quote, simulated checkout and verified-status refresh. The simulated provider call never left the fixture. |

Hosted first charge, renewal, checkout and Groq-backed usage remain pending. The trial allowance, production migration rehearsal, real conversation-level estimates and remaining hosted acceptance are open.
