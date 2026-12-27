const { creditOfferEnabled, isScopedInrMandateTarget } = require('./creditBillingCatalog.service');

function isRegionalMandateProvisioningTarget(brandId, env = process.env) {
  return typeof brandId === 'string' && brandId.length > 0 && brandId !== 'teviq' && creditOfferEnabled(env) &&
    (env.BILLING_TEST_ENABLED === 'true' || isScopedInrMandateTarget(brandId, env)) &&
    env.REGIONAL_MANDATE_PROVISIONING_TEST_ENABLED === 'true' &&
    env.REGIONAL_MANDATE_PROVISIONING_TEST_BRAND === brandId;
}

function validAuthorizationPayment(payment, review) {
  const created = payment?.created_at;
  return payment?.entity === 'payment' && payment.id === review.authorizationPaymentId &&
    payment.order_id === review.authorizationOrderId && payment.customer_id === review.providerCustomerId &&
    payment.currency === review.currency && payment.amount === review.authorizationMinor &&
    Number.isSafeInteger(created) && created * 1000 >= Date.parse(review.setupAt) &&
    created * 1000 <= Date.parse(review.authorizedAt) &&
    ((payment.status === 'captured' && payment.captured === true && payment.amount_refunded === 0) ||
      (payment.status === 'refunded' && payment.amount_refunded === payment.amount));
}

async function provisionRegionalMandate({ brandId, operatorId, reviewId }, { db, gateway, env = process.env }) {
  if (!isRegionalMandateProvisioningTarget(brandId, env) ||
      !/^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID || '') || gateway?.keyId !== env.RAZORPAY_KEY_ID) {
    throw new Error('regional_mandate_provisioning_unavailable');
  }
  const scope = { p_brand: brandId, p_operator: operatorId, p_review: reviewId };
  const lookup = await db.rpc('read_reviewed_regional_mandate_setup', scope);
  if (!lookup.error && ['operator_unavailable','review_unavailable'].includes(lookup.data?.status)) return lookup.data.status;
  const review = lookup.data?.review;
  if (lookup.error || lookup.data?.status !== 'ready' || review?.reviewId !== reviewId ||
      !/^sub_[A-Za-z0-9]{1,120}$/.test(review.providerSubscriptionId || '') ||
      !/^pay_[A-Za-z0-9]{1,120}$/.test(review.authorizationPaymentId || '')) {
    throw new Error('regional_mandate_review_unavailable');
  }

  if (env.BILLING_TEST_ENABLED !== 'true' && (review.firstDebitHoursFromSetup !== 72 || review.currency !== 'INR' ||
      review.commercialVersion !== 'credit-subscription-inr-v2' || !review.setupRequestId)) return 'review_unavailable';

  const [remote, payment] = await Promise.all([
    gateway.get(review.providerSubscriptionId), gateway.payment(review.authorizationPaymentId)
  ]);
  if (remote?.entity !== 'subscription' || remote.id !== review.providerSubscriptionId ||
      remote.plan_id !== review.providerPlanId || remote.customer_id !== review.providerCustomerId ||
      remote.notes?.teviq_workspace_id !== brandId || remote.quantity !== 1 ||
      remote.status !== 'authenticated' || remote.paid_count !== 0 || remote.has_scheduled_changes === true ||
      !Number.isSafeInteger(remote.created_at) || remote.created_at * 1000 !== Date.parse(review.setupAt) ||
      !Number.isSafeInteger(remote.start_at) || remote.start_at * 1000 !== Date.parse(review.firstDebitAt) ||
      (review.firstDebitHoursFromSetup === 72 &&
        (remote.notes?.teviq_mandate_setup_request_id !== review.setupRequestId ||
          remote.expire_by !== Date.parse(review.setupAt) / 1000 + 6 * 3600)) ||
      !validAuthorizationPayment(payment, review)) return 'provider_evidence_mismatch';

  const { data, error } = await db.rpc('provision_reviewed_regional_paid_mandate', { ...scope, p_verified_review: review });
  if (error?.code === 'PT409' && error.message === 'regional_trial_window_elapsed') return 'regional_trial_window_elapsed';
  if (error || !['provisioned','already_provisioned','operator_unavailable','review_unavailable','review_mismatch','mandate_conflict'].includes(data)) {
    throw new Error('regional_mandate_provisioning_unconfirmed');
  }
  return data;
}

module.exports = { isRegionalMandateProvisioningTarget, provisionRegionalMandate };
