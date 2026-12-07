const { createHash } = require('node:crypto');

async function recordSubscriptionWebhookReceipt(db, { rawBody, eventType, providerSubscriptionId, eventId }) {
  // Razorpay signs the body. A header can help correlate deliveries but cannot
  // identify a receipt or influence reconciliation.
  const { error } = await db.from('billing_subscription_webhook_receipts').upsert({
    body_sha256: createHash('sha256').update(rawBody).digest('hex'),
    event_type: eventType,
    provider_subscription_id: providerSubscriptionId,
    provider_event_id: typeof eventId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(eventId) ? eventId : null
  }, { onConflict: 'body_sha256', ignoreDuplicates: true });
  if (error) throw error;
}

module.exports = { recordSubscriptionWebhookReceipt };
