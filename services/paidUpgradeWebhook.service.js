const { createHash } = require('node:crypto');
const billing = require('./subscriptionBilling.service');
const upgrade = require('./paidUpgradeMandate.service');

const LINK_EVENTS = new Set([
  'payment_link.paid', 'payment_link.partially_paid', 'payment_link.cancelled', 'payment_link.expired'
]);
const PAYMENT_EVENTS = new Set(['payment_link.paid', 'payment_link.partially_paid']);
const LINK_ID = /^plink_[A-Za-z0-9]{1,100}$/;
const ORDER_ID = /^order_[A-Za-z0-9]{1,100}$/;
const CHECKOUT_REFERENCE = /^tu_([a-f0-9]{8})([a-f0-9]{4})([a-f0-9]{4})([a-f0-9]{4})([a-f0-9]{12})$/;
const RECEIPTS = 'billing_paid_upgrade_webhook_receipts';

function quoteFromReference(reference) {
  return typeof reference === 'string' && CHECKOUT_REFERENCE.test(reference)
    ? reference.replace(CHECKOUT_REFERENCE, '$1-$2-$3-$4-$5') : null;
}

async function findIntent(db, linkId, reference) {
  const intents = () => db.from('billing_paid_upgrade_intents').select('quote_id,subscription_id,proration_claimed_at');
  const bound = await billing.result(intents().eq('proration_link_id', linkId).maybeSingle());
  if (bound) return bound;
  // Creation may have succeeded at Razorpay before the local binding was
  // stored. The reference selects a claimed quote, then provider read-back
  // verifies the link, original owner and exact terms before binding it.
  const quoteId = quoteFromReference(reference);
  if (!quoteId) return null;
  return billing.result(intents().eq('quote_id', quoteId).maybeSingle());
}

// Called only from the raw-body signature-verified billing webhook.
async function reconcile({ event, rawBody, eventId }) {
  if (!upgrade.enabled()) return 200;
  const link = event.payload?.payment_link?.entity;
  if (typeof link?.id !== 'string' || !LINK_ID.test(link.id)) return 400;
  const deps = billing.dependencies();
  const { db } = deps;
  const digest = createHash('sha256').update(rawBody).digest('hex');
  const receipt = await billing.result(db.from(RECEIPTS).select('body_sha256').eq('body_sha256', digest).maybeSingle());
  if (receipt) return 200;

  const intent = await findIntent(db, link.id, link.reference_id);
  if (!intent?.proration_claimed_at) return 200;
  const subscription = await billing.result(db.from('billing_subscriptions')
    .select('brand_id,owner_user_id').eq('id', intent.subscription_id).single());
  const result = await upgrade.reconcileProrationEvent({
    brandId: subscription.brand_id, userId: subscription.owner_user_id, quoteId: intent.quote_id
  }, { linkId: link.id, isPaymentEvent: PAYMENT_EVENTS.has(event.event) }, deps);
  await billing.result(db.rpc('record_paid_upgrade_webhook_receipt', {
    p_quote: intent.quote_id, p_subscription: intent.subscription_id, p_link: link.id, p_event: event.event,
    p_digest: digest, p_result: result,
    p_event_id: typeof eventId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(eventId) ? eventId : null
  }));
  return 200;
}

async function matchesVerifiedOrder(db, event, orderId) {
  if (!upgrade.enabled() || typeof orderId !== 'string' || !ORDER_ID.test(orderId)) return false;
  const intent = await billing.result(db.from('billing_paid_upgrade_intents').select('proration_payment_id')
    .eq('proration_order_id', orderId).eq('proration_outcome', 'captured').maybeSingle());
  if (!intent) return false;
  const payment = event.payload?.payment?.entity;
  if (payment) return payment.order_id === orderId && payment.id === intent.proration_payment_id;
  return event.event === 'order.paid' && event.payload?.order?.entity?.id === orderId;
}

module.exports = { LINK_EVENTS, reconcile, matchesVerifiedOrder, quoteFromReference };
