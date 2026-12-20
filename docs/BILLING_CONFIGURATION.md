# Credit Billing Configuration

The feature branch defines version `credit-subscription-inr-v1` at ₹999 monthly with Website, WhatsApp and Instagram and 1,000 credits. The three-day free trial retains its existing eligibility controls. A final trial credit allowance remains a founder decision. The current first-debit anchor remains 78 hours after setup.

Sandbox recharge price `credit-recharge-inr-test-v1` starts at ₹199 per 1,000 credits. The provisional whole-credit range is 500 through 10,000. Suggested quantities are 500, 1,000, 2,000, 5,000 and 10,000. The 1,000-credit option is the default recommendation. Quote tax uses `WALLET_RECHARGE_TAX_BPS` and requires explicit staging configuration, including an explicit `0` where applicable.

The signed-in `/api/billing/credit-offer` and `/api/billing/credit-offer/recharge-quote?credits=505` routes are read-only. They require `BILLING_TEST_ENABLED=true`, `NODE_ENV=staging`, `CREDIT_BILLING_OFFER_TEST_ENABLED=true` and the existing isolated Supabase binding. The feature flag is off by default. Confirm catalog quote version and amounts server-side again at any future order creation. Future price changes require new version identifiers and historical price snapshots.

Auto Recharge defaults for the future isolated validation are 1,000 credits and a 50-credit threshold. A configured cycle cap and explicit mandate consent are mandatory. Use supported Razorpay capabilities for the specific merchant and payment method, with provider-backed registration, notification, debit and revocation evidence. Keep dispatch disabled while ticket #22437699 remains unresolved. [Razorpay Recurring Payments](https://razorpay.com/docs/payments/recurring-payments/overview)
