# Goal 3 · Global Commerce & International Billing

Queued behind all Goal 2 staging acceptance. The [program, section 5](TEVIQ_MASTER_ENGINEERING_PROGRAM.txt) and [Final Commercial Amendment](TEVIQ_FINAL_COMMERCIAL_AMENDMENT.txt) are authoritative. The amendment governs conflicts in commercial pricing and channel entitlements.

| Acceptance area | Required evidence | State |
| --- | --- | --- |
| Catalog and region | Versioned fixed monthly INR ₹999/₹1,999/₹2,999 and USD $29/$59/$89. Preserve existing contracts until approved migration. Verify 1M/3M/6M monthly tokens, 100K/300K/600K trial tokens, 72-hour trials, 3/5/10 total seats and approved feature access. Verified billing country, correction, VPN/travel handling, protected relocation and historical records. | Pending |
| Flexible channels | Test all three single-channel and all three two-channel combinations, plus all channels on Growth. Verify atomic connection reservations, excess and unauthorized denial, cross-workspace isolation, Goal 2 roles, pending/disconnected states, selection and switching, data preservation, upgrade/downgrade and approved migration. | Pending |
| Provider and lifecycle | Account-specific evidence for USD checkout, capture, mandates, trial and scheduled first charge, recurring and grace recovery, refunds and disputes. Verify both payment and UI states with authoritative provider records. | Pending |
| Wallet | $2.19 per million tokens; $5 minimum and $5/$10 quick manual recharge; opt-in Auto Top-up defaults of $5 / $1 threshold / $20 cycle cap. Verify currency isolation, reservation concurrency, refunds and separate balances. | Pending |
| Settlement, tax and invoices | Original amounts and currencies, provider fees/FX, actual settlement, legal invoices/credit notes, applicability review and unresolved jurisdiction gates. | Pending |
| Onboarding and content | Regional website display, verified checkout region, localization/timezone, Meta fee disclosures, privacy and approved policy drafts, official Teviq knowledge and FAQ verification. | Pending |
| Admin and regressions | Financial permissions, regional and original-currency analytics, documented reporting FX, realized settlement, India billing/team regressions and cross-goal staging E2E. | Pending |


### Commercial acceptance evidence

Record local, hosted staging and real provider verification independently for every applicable row. Exercise revised checkout and renewal pricing, verified activation, cancellation/reactivation, proration, scheduled downgrade, first debit and 48-hour grace using immutable catalog versions. Reconcile taxes and invoices with signed provider evidence and original currency. Verify responsive pricing and onboarding in light and dark modes, and compare website, dashboard, policies, FAQs and the official Teviq AI Brain against the same catalog version. Run Goal 1, Goal 2 and cross-goal security and finance regressions. The approval queue covers migration and switching rules, jurisdiction and tax review, and coordinated activation.

### Architecture decisions

- Version plans and historical contracts in one authoritative catalog, including region, currency, effective dates, tokens, trial allowances, channel slots, seats, feature permissions, wallet rates, recharge limits, caps, taxes and provider configuration. Keep Goal 1 records tied to their actual original prices and currency.
- Treat Goal 2 role authority and plan channel capacity as independent checks. Goal 3 will authorize the requested workspace and action, then atomically reserve a channel slot in the database before connection, counting pending and active selections consistently. Approved switching/downgrade rules govern when selected slots are released. Preserve historical channel data.
- Keep INR and USD fixed rather than FX-repricing subscriptions. Other currencies remain inactive. Calculate taxes after legal and provider review and verify actual account capability for international recurring payments.
- Maintain the existing 78-hour first-debit rule and at least 72 hours of trial access under the approved authorization window. Preserve existing wallet rates and safeguards. Auto Top-up provider acceptance stays deferred under ticket #22437699.
