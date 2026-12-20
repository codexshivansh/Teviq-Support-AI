const { createHash } = require('node:crypto');

async function recordSubscriptionWebhookReceipt(db, { rawBody, eventType, providerSubscriptionId, eventId, payment }) {
  // Razorpay signs the body. A header can help correlate deliveries but cannot
  // identify a receipt or influence reconciliation.
  const receipt = {
    body_sha256: createHash('sha256').update(rawBody).digest('hex'),
    event_type: eventType,
    provider_subscription_id: providerSubscriptionId,
    provider_event_id: typeof eventId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(eventId) ? eventId : null
  };
  if (eventType === 'subscription.charged' && payment?.entity === 'payment' && payment.status === 'captured' &&
      typeof payment.id === 'string' && /^pay_[A-Za-z0-9]{1,124}$/.test(payment.id) &&
      typeof payment.invoice_id === 'string' && /^inv_[A-Za-z0-9]{1,124}$/.test(payment.invoice_id)) {
    receipt.provider_payment_id = payment.id;
    receipt.provider_invoice_id = payment.invoice_id;
  }
  const { error } = await db.from('billing_subscription_webhook_receipts')
    .upsert(receipt, { onConflict: 'body_sha256', ignoreDuplicates: true });
  if (error) throw error;
}

module.exports = { recordSubscriptionWebhookReceipt };
