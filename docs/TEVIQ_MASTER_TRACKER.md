# Teviq Master Engineering Program tracker

The [adopted program](TEVIQ_MASTER_ENGINEERING_PROGRAM.txt) is the complete Pages text export adopted on 8 December 2026 IST. Its SHA-256 is `9f36a07eeba1cd80482d0368c4c7a7f2ce36d2f4c95fdd4662b74a6440ecf96a`. Previously approved Subscription & Billing and Token Wallet architecture decisions continue to govern Goal 1 alongside it.

| Gate | State | Authoritative evidence and next step |
| --- | --- | --- |
| 1. Subscription, Billing & Wallet | Active | [Implementation and acceptance tracker](SUBSCRIPTION_WALLET_IMPLEMENTATION.md). Most recent verified staging migration: downgrade renewal grace `20261213203140`, including a rolled-back service-role acceptance fixture. Latest verified hosted revisions: Render `b491a78` (wallet flags first deployed by `dep-dchbem61egvs73do3t70`) and Vercel dashboard `9dd36b3` (preview `dpl_2Jwh1ymMfYxfnVwiaD4EegtGbQ7S`). Authenticated expired-trial access denial verified after staging widget secret setup. Provider-originated sandbox pending/cancelled receipts, no false paid/grace access and closed unpaid test invoice verified. Staging wallet foundation, funded meter, approved INR rate and sandbox reactivation settings were saved and redeployed. Hosted successful checkout and funded usage require the specific Teviq Billing QA workspace with a used trial. Scheduled downgrade checkout remains disabled before provider acceptance. Email provider delivery remains disabled pending isolated configuration and acceptance. Continue with plan changes, payment/usage lifecycle acceptance and durable notification delivery. |
| 2. Unified Team & Access Management | Queued | [Goal 2 tracker](TEAM_ACCESS_IMPLEMENTATION.md). Start after Goal 1 passes mandatory staging acceptance. |
| 3. Global Commerce & International Billing | Queued | [Goal 3 tracker](GLOBAL_COMMERCE_IMPLEMENTATION.md). Start after Goal 2 passes mandatory staging acceptance. |
| Cross-goal release | Pending | Verify website, dashboard, backend, database, provider records and AI knowledge together. Prepare coordinated release and recovery with explicit founder approval before production activation. |

## Shared acceptance and release gates

- Keep staging isolated. Match the provider account/mode, deployment, tenant, migration and feature flags to each evidence record. Treat sandbox captures, local fixtures and signed provider-originated hosted events as separate evidence.
- Maintain backward-compatible migrations, least privilege, scoped audit trails, reconciliation and recovery procedures. Verify data and ownership backfill from authoritative records. Capture disputed or ambiguous cases for review.
- Verify authorized staff billing and unauthorized agent denial, upgrade and downgrade seat effects, expiration with active members, grace wallet use, concurrent AI usage, currency isolation/caps, chargeback recovery, region migration, VPN/travel, India retention and regressions, and pricing/seats answers from the product AI.
- At each goal handoff, document website, dashboard, pricing, FAQs, help, AI Brain and policy changes with versions and retrieval checks. Identify the official Teviq workspace through authoritative ownership or configuration before writing staging knowledge. Track legal review for material policy changes.
- Record changed files, commits, migration/deployment state, unit and integration tests, concurrency, security, recovery, real sandbox and authenticated hosted browser evidence. Keep the goal open while a mandatory gate lacks evidence.
- Batch external dependencies in the [Founder Action Tracker](TEVIQ_FOUNDER_ACTIONS.md). Keep production activation a distinct approval after the final staging and recovery review.
