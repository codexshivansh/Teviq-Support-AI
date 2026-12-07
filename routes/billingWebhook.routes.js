const router = require('express').Router();
const { createClient } = require('@supabase/supabase-js');
const { verifyWebhookSignature } = require('../services/billingVerification.service');
const { createBillingGateway } = require('../services/billingGateway.service');
const { recordSubscriptionWebhookReceipt } = require('../services/subscriptionWebhookReceipt.service');
router.post('/', async (req, res) => {
  if (process.env.BILLING_TEST_ENABLED !== 'true' || process.env.NODE_ENV === 'production') return res.sendStatus(503);
  if (!verifyWebhookSignature(req.rawBody, req.get('x-razorpay-signature'), process.env.RAZORPAY_WEBHOOK_SECRET)) return res.sendStatus(401);
  if (typeof req.body.event === 'string' && req.body.event.startsWith('subscription.')) {
    try {
      const service = require('../services/subscriptionBilling.service');
      const deps = service.dependencies();
      const id = req.body.payload?.subscription?.entity?.id;
      if (typeof id !== 'string' || !/^sub_[A-Za-z0-9_]{1,124}$/.test(id) ||
          !/^subscription\.[a-z_]{1,48}$/.test(req.body.event)) return res.sendStatus(400);
      async function acknowledge() {
        await recordSubscriptionWebhookReceipt(deps.db, {
          rawBody: req.rawBody,
          eventType: req.body.event,
          providerSubscriptionId: id,
          eventId: req.get('x-razorpay-event-id')
        });
        return res.sendStatus(200);
      }
      const subscription = await service.result(deps.db.from('billing_subscriptions').select('*').eq('provider_subscription_id', id).maybeSingle());
      if (!subscription) {
        const renewal = require('../services/renewalMandate.service');
        const replacement = await service.result(deps.db.from('billing_mandate_replacements').select('subscription_id')
          .eq('provider_subscription_id',id).is('activated_at',null).is('closed_at',null).maybeSingle());
        if (!replacement) {
          const historical = await service.result(deps.db.from('billing_mandate_replacements')
            .select('subscription_id').eq('old_provider_subscription_id',id)
            .not('activated_at','is',null).order('activated_at',{ascending:false}).limit(1).maybeSingle());
          const archived = historical ? null : await service.result(deps.db.from('billing_subscription_attempt_archive')
            .select('subscription_id,trial_ends_at,provider_plan_id,amount_paise').eq('provider_subscription_id',id).maybeSingle());
          const closed = historical || archived ? null : await service.result(deps.db.from('billing_mandate_replacements')
            .select('subscription_id,provider_plan_id,scheduled_start_at')
            .eq('provider_subscription_id',id).is('activated_at',null).not('closed_at','is',null).maybeSingle());
          const owner = historical || archived || closed;
          if (!owner) return res.sendStatus(503);
          const current = await service.result(deps.db.from('billing_subscriptions')
            .select('id,provider_subscription_id,provider_plan_id,amount_paise').eq('id',owner.subscription_id).single());
          // An activated replacement remains historical after later renewals.
          if (!current || current.provider_subscription_id === id) return res.sendStatus(503);
          const old = await deps.gateway.get(id);
          if (old?.id !== id) return res.sendStatus(503);
          if (archived || closed) {
            const plan = closed ? closed.provider_plan_id : archived.provider_plan_id || current.provider_plan_id;
            const start = closed ? closed.scheduled_start_at : archived.trial_ends_at;
            const terminal = closed ? ['cancelled','expired','completed'] : ['cancelled','expired'];
            if (!terminal.includes(old.status) || old.plan_id !== plan ||
                old.start_at * 1000 !== Date.parse(start)) return res.sendStatus(503);
          } else if (old.status !== 'completed') return res.sendStatus(503);
          const invoices = await deps.gateway.invoices(id);
          if (!Array.isArray(invoices.items) || invoices.complete !== true) return res.sendStatus(503);
          const rows = await service.result(deps.db.from('billing_subscription_payments').select('invoice_id')
            .eq('subscription_id',owner.subscription_id).eq('provider_subscription_id',id));
          const recorded = new Set(rows.map(row=>row.invoice_id));
          if (invoices.items.some(invoice => !recorded.has(invoice.id) &&
            service.isRecurringPaidInvoice(invoice, archived?.amount_paise ?? current.amount_paise))) {
            await service.result(deps.db.from('billing_subscriptions').update({review_required:true}).eq('id',current.id));
            return res.sendStatus(503);
          }
          return await acknowledge();
        }
        const owner = await service.result(deps.db.from('billing_subscriptions').select('brand_id,owner_user_id')
          .eq('id',replacement.subscription_id).single());
        await renewal.refresh({brandId:owner.brand_id,userId:owner.owner_user_id},deps);
        return await acknowledge();
      }
      await service.reconcile(subscription, deps);
      return await acknowledge();
    } catch { return res.sendStatus(503); }
  }
  if (req.body.event === 'refund.processed') {
    try {
      const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
      await require('../services/walletRefundReview.service')
        .markProcessedRefundForReview(req.body,db);
      return res.sendStatus(200);
    } catch { return res.sendStatus(503); }
  }
  if (!['payment.captured', 'order.paid'].includes(req.body.event)) return res.sendStatus(200);
  const providerId = req.body.payload?.payment?.entity?.order_id || req.body.payload?.order?.entity?.id;
  if (typeof providerId !== 'string') return res.sendStatus(400);
  try {
    const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
    const { data: order, error } = await db.from('billing_orders').select('*').eq('provider_order_id', providerId).maybeSingle();
    if (error) return res.sendStatus(503);
    if (!order) {
      // Wallet orders use the same signed Razorpay webhook, but their credit
      // is posted only after fetching authoritative order/payment evidence.
      const wallet = require('../services/walletRecharge.service');
      if (!wallet.enabled()) return res.sendStatus(503);
      const { data: recharge, error: walletError } = await db.from('ai_wallet_recharges')
        .select('id,brand_id,owner_user_id').eq('provider_order_id',providerId).maybeSingle();
      if (walletError || !recharge) return res.sendStatus(503); // Retry while order persistence finishes.
      const gateway = createBillingGateway({ keyId: process.env.RAZORPAY_KEY_ID,
        keySecret: process.env.RAZORPAY_KEY_SECRET });
      await wallet.refresh({brandId:recharge.brand_id,userId:recharge.owner_user_id,
        rechargeId:recharge.id},{db,gateway});
      return res.sendStatus(200);
    }
    if (order.status === 'activated') return res.sendStatus(200);
    const gateway = createBillingGateway({ keyId: process.env.RAZORPAY_KEY_ID, keySecret: process.env.RAZORPAY_KEY_SECRET });
    const result = await gateway.reconcile(order, async (snapshot, payment) => {
      const { data, error: failed } = await db.rpc('activate_billing_order', { p_order_id: snapshot.id, p_payment_id: payment.id, p_amount: payment.amount, p_currency: payment.currency });
      if (failed) throw failed;
      return data;
    });
    return res.sendStatus(result.status === 'pending' ? 503 : 200);
  } catch { return res.sendStatus(503); }
});
module.exports = router;
