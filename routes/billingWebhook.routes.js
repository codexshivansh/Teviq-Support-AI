const router = require('express').Router();
const { createClient } = require('@supabase/supabase-js');
const { verifyWebhookSignature } = require('../services/billingVerification.service');
const { createBillingGateway } = require('../services/billingGateway.service');
const { plans } = require('../services/billingCatalog.service');
const { inspectCurrentMandate } = require('../services/billingFinancialEvidence.service');
const { recordSubscriptionWebhookReceipt } = require('../services/subscriptionWebhookReceipt.service');
const paidUpgradeWebhook = require('../services/paidUpgradeWebhook.service');
const upgradeFinancialReview = require('../services/paidUpgradeFinancialReview.service');
const upgradeMandateHistory = require('../services/paidUpgradeMandateHistory.service');
const paidUpgradeMandate = require('../services/paidUpgradeMandate.service');
const walletAutoTopup = require('../services/walletAutoTopupCapture.service');
const walletAutoTopupFinancialReview = require('../services/walletAutoTopupFinancialReview.service');
const walletMandate = require('../services/walletAutoTopupRegistration.service');
const { regionalSubscriptionLegacyResponse } = require('../services/regionalSubscriptionWebhookEvidence.service');

async function reconcileUpgradeMandateHistory(id, eventType, { db, gateway }, result) {
  const mandates = await upgradeMandateHistory.listMandates({ db, result, providerId: id });
  if (mandates.length === 0) return false;
  const mandate = mandates[0];
  if (mandates.length !== 1) throw new Error('paid_upgrade_history_not_ready');
  if (mandate.kind === upgradeMandateHistory.PENDING_CANDIDATE) {
    if (eventType !== 'subscription.authenticated') throw new Error('paid_upgrade_history_not_ready');
    const { authorization } = await paidUpgradeMandate.verifyProviderAuthorization({
      subscriptionId: mandate.subscription_id, quoteId: mandate.quote_id, providerId: id
    }, { db, gateway });
    if (authorization?.provider_subscription_id !== id) throw new Error('paid_upgrade_authorization_pending');
    return true;
  }
  const [current, remote, ledger] = await Promise.all([
    result(db.from('billing_subscriptions').select('id,provider_subscription_id,currency')
      .eq('id', mandate.subscription_id).single()),
    gateway.get(id),
    result(db.from('billing_subscription_payments')
      .select('invoice_id,payment_id,provider_subscription_id,amount_paise,period_start,period_end')
      .eq('subscription_id', mandate.subscription_id).eq('provider_subscription_id', id).limit(101))
  ]);
  if (!current || current.provider_subscription_id === id || current.currency !== mandate.currency) {
    throw new Error('paid_upgrade_history_subscription_changed');
  }
  upgradeMandateHistory.verifyIdentity(remote, mandate);
  const financial = await inspectCurrentMandate({
    subscription: { provider_subscription_id: id, amount_paise: mandate.amount_paise, currency: mandate.currency },
    gateway, ledger, upgradeMandate: true
  });
  const review = upgradeMandateHistory.reviewState({ remote, mandate, financial, ledger });
  const changes = {};
  if (review.charge) changes.renewal_charge_review_required = true;
  if (review.refund) changes.subscription_refund_review_required = true;
  if (Object.keys(changes).length) {
    await result(db.from('billing_subscriptions').update(changes).eq('id', mandate.subscription_id));
  }
  return true;
}

router.post('/', async (req, res) => {
  if (process.env.BILLING_TEST_ENABLED !== 'true' || process.env.NODE_ENV === 'production') return res.sendStatus(503);
  if (!verifyWebhookSignature(req.rawBody, req.get('x-razorpay-signature'), process.env.RAZORPAY_WEBHOOK_SECRET)) return res.sendStatus(401);
  if (req.body?.event === 'token.cancelled') {
    const token = req.body.payload?.token?.entity;
    if (!token || token.recurring_details?.status !== 'cancelled') return res.sendStatus(400);
    if (token.method !== 'upi') return res.sendStatus(200);
    try {
      const state = await walletMandate.reconcileCancelledToken(token.id);
      return res.sendStatus(state === 'pending' ? 503 : 200);
    } catch (error) {
      return res.sendStatus(error.statusCode === 400 ? 400 : 503);
    }
  }
  if (paidUpgradeWebhook.LINK_EVENTS.has(req.body?.event)) {
    try {
      return res.sendStatus(await paidUpgradeWebhook.reconcile({
        event: req.body, rawBody: req.rawBody, eventId: req.get('x-razorpay-event-id')
      }));
    } catch { return res.sendStatus(503); }
  }
  if (typeof req.body.event === 'string' && req.body.event.startsWith('subscription.')) {
    try {
      const service = require('../services/subscriptionBilling.service');
      const deps = service.dependencies();
      const id = req.body.payload?.subscription?.entity?.id;
      if (typeof id !== 'string' || !/^sub_[A-Za-z0-9_]{1,124}$/.test(id) ||
          !/^subscription\.[a-z_]{1,48}$/.test(req.body.event)) return res.sendStatus(400);
      const regionalResponse = await regionalSubscriptionLegacyResponse(req.body, req.rawBody, deps.db);
      if (regionalResponse !== null) return res.sendStatus(regionalResponse);
      async function acknowledge() {
        await recordSubscriptionWebhookReceipt(deps.db, {
          rawBody: req.rawBody,
          eventType: req.body.event,
          providerSubscriptionId: id,
          eventId: req.get('x-razorpay-event-id'),
          payment: req.body.payload?.payment?.entity
        });
        return res.sendStatus(200);
      }
      const subscription = await service.result(deps.db.from('billing_subscriptions').select('*').eq('provider_subscription_id', id).maybeSingle());
      if (!subscription) {
        if (await reconcileUpgradeMandateHistory(id, req.body.event, deps, service.result)) return await acknowledge();
        const renewal = require('../services/renewalMandate.service');
        const replacement = await service.result(deps.db.from('billing_mandate_replacements').select('id,subscription_id')
          .eq('provider_subscription_id',id).is('activated_at',null).is('closed_at',null).maybeSingle());
        if (!replacement) {
          const historical = await service.result(deps.db.from('billing_mandate_replacements')
            .select('subscription_id,plan_version,provider_plan_id,previous_cancelled_at,previous_provider_plan_id,previous_provider_start_at,previous_amount_paise').eq('old_provider_subscription_id',id)
            .not('activated_at','is',null).order('activated_at',{ascending:false}).limit(1).maybeSingle());
          const archived = historical ? null : await service.result(deps.db.from('billing_subscription_attempt_archive')
            .select('subscription_id,trial_ends_at,provider_plan_id,amount_paise').eq('provider_subscription_id',id).maybeSingle());
          const closed = historical || archived ? null : await service.result(deps.db.from('billing_mandate_replacements')
            .select('id,subscription_id,plan_version,provider_plan_id,scheduled_start_at,reactivation_checkout_expires_at,reactivation_plan,downgrade_plan')
            .eq('provider_subscription_id',id).is('activated_at',null).not('closed_at','is',null).maybeSingle());
          const owner = historical || archived || closed;
          if (!owner) return res.sendStatus(503);
          const current = await service.result(deps.db.from('billing_subscriptions')
            .select('id,provider_subscription_id,provider_plan_id,amount_paise,currency,trial_ends_at').eq('id',owner.subscription_id).single());
          // An activated replacement remains historical after later renewals.
          if (!current || current.provider_subscription_id === id) return res.sendStatus(503);
          const priorReplacement = historical
            ? await service.result(deps.db.from('billing_mandate_replacements')
              .select('scheduled_start_at').eq('provider_subscription_id',id)
              .eq('subscription_id',owner.subscription_id).not('activated_at','is',null).maybeSingle())
            : null;
          const plan = historical?.previous_provider_plan_id || owner.provider_plan_id || current.provider_plan_id;
          const start = historical?.previous_provider_start_at || owner.scheduled_start_at || owner.trial_ends_at ||
            priorReplacement?.scheduled_start_at || current.trial_ends_at;
          const cancelledPredecessor = Boolean(historical?.previous_cancelled_at);
          const terminal = historical ? [cancelledPredecessor ? 'cancelled' : 'completed']
            : closed ? ['cancelled','expired','completed'] : ['cancelled','expired'];
          const old = await deps.gateway.get(id);
          if (old?.id !== id || !terminal.includes(old.status) || old.plan_id !== plan || old.quantity !== 1)
            return res.sendStatus(503);
          if (closed?.reactivation_checkout_expires_at) {
            if (!renewal.matchesReactivation(old,closed) ||
                (closed.scheduled_start_at === null ? old.start_at !== null : old.start_at * 1000 !== Date.parse(start)))
              return res.sendStatus(503);
          } else if (closed?.downgrade_plan ? !renewal.matchesScheduledReplacement(old,closed) :
            old.start_at * 1000 !== Date.parse(start)) return res.sendStatus(503);
          const ledger = await service.result(deps.db.from('billing_subscription_payments')
            .select('invoice_id,payment_id,provider_subscription_id,amount_paise,period_start,period_end')
            .eq('subscription_id',owner.subscription_id).eq('provider_subscription_id',id).limit(101));
          const financial = await inspectCurrentMandate({
            subscription: {...current,provider_subscription_id:id,
              amount_paise:historical?.previous_amount_paise ?? archived?.amount_paise ??
               closed?.downgrade_plan?.amount_paise ?? closed?.reactivation_plan?.amount_paise ??
               plans.find(plan=>plan.id===owner.plan_version)?.amount_paise ?? current.amount_paise},
            gateway:deps.gateway,ledger
          });
          const matchedRefunds = financial.paidInvoices.filter(invoice =>
            invoice.ledgerStatus==='matches' && invoice.refundedPaise>0);
          const isPartialRefund = invoice => service.isPartialSubscriptionRefund(
            invoice.paymentStatus, invoice.amountPaise, invoice.refundedPaise);
          if (matchedRefunds.some(isPartialRefund)) {
            await service.result(deps.db.from('billing_subscriptions')
              .update({subscription_refund_review_required:true}).eq('id',current.id));
          }
          const ledgerChanged = financial.missingProviderInvoiceIds.length > 0 ||
            financial.nonPaidLedgerInvoiceIds.length > 0 || matchedRefunds.some(invoice=>!isPartialRefund(invoice)) ||
            financial.paidInvoices.some(invoice=>invoice.ledgerStatus==='mismatch');
          const unexpectedCharge = financial.paidInvoices.some(invoice=>invoice.ledgerStatus==='not_recorded');
          if(ledgerChanged || unexpectedCharge){
            const review = cancelledPredecessor && !ledgerChanged
              ? {renewal_charge_review_required:true} : {review_required:true};
            await service.result(deps.db.from('billing_subscriptions').update(review).eq('id',current.id));
            return res.sendStatus(503);
          }
          return await acknowledge();
        }
        const observed = await renewal.refreshProviderReplacement({
          subscriptionId: replacement.subscription_id, replacementId: replacement.id
        }, deps);
        if (!observed) return res.sendStatus(503);
        return await acknowledge();
      }
      await service.reconcile(subscription, deps);
      return await acknowledge();
    } catch { return res.sendStatus(503); }
  }
  if (upgradeFinancialReview.DISPUTE_EVENTS.has(req.body?.event)) {
    try {
      if (await upgradeFinancialReview.recordDispute(req.body)) return res.sendStatus(200);
      if (await walletAutoTopupFinancialReview.reconcile(req.body)) return res.sendStatus(200);
      const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
      await require('../services/walletRefundReview.service').markDisputeForReview(req.body, db);
      return res.sendStatus(200);
    } catch { return res.sendStatus(503); }
  }
  if (req.body.event === 'refund.processed') {
    try {
      if (await upgradeFinancialReview.recordRefund(req.body)) return res.sendStatus(200);
      if (await walletAutoTopupFinancialReview.reconcile(req.body)) return res.sendStatus(200);
      const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
      const subscriptionHandled = await require('../services/subscriptionRefundReview.service')
        .recordProcessedRefund(req.body,db);
      if (!subscriptionHandled) await require('../services/walletRefundReview.service')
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
      if (await paidUpgradeWebhook.matchesVerifiedOrder(db, req.body, providerId)) return res.sendStatus(200);
      if (walletMandate.managementEnabled(process.env.WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND)) {
        const eventPayment = req.body.payload?.payment?.entity;
        const eventOrderId = req.body.payload?.order?.entity?.id;
        if (!/^order_[A-Za-z0-9]+$/.test(providerId) || (eventOrderId && eventOrderId !== providerId) ||
          (eventPayment && !/^pay_[A-Za-z0-9]+$/.test(eventPayment.id || '')) ||
          (req.body.event === 'payment.captured' && !eventPayment)) return res.sendStatus(400);
        const gateway = createBillingGateway({ keyId: process.env.RAZORPAY_KEY_ID, keySecret: process.env.RAZORPAY_KEY_SECRET });
        const state = await walletMandate.reconcileStandardCapture(providerId, eventPayment?.id, {
          db, gateway, deferLateRevocation: true
        });
        if (state !== 'unmatched') {
          const acknowledged = ['authorized', 'closed', 'disabled', 'registration_refunded', 'late_recovery_scheduled'];
          return res.sendStatus(acknowledged.includes(state) ? 200 : 503);
        }
      }
      if (walletAutoTopup.enabled()) {
        const payment = req.body.payload?.payment?.entity;
        const eventOrderId = req.body.payload?.order?.entity?.id;
        if ((eventOrderId && eventOrderId !== providerId) ||
            (req.body.event === 'payment.captured' && typeof payment?.id !== 'string')) return res.sendStatus(400);
        const gateway = createBillingGateway({ keyId: process.env.RAZORPAY_KEY_ID,
          keySecret: process.env.RAZORPAY_KEY_SECRET });
        const state = await walletAutoTopup.reconcile(providerId, payment?.id, { db, gateway });
        // A dispatched debit owns a durable recovery job, including when
        // Razorpay's reads have not caught up with a signed event yet.
        if (state !== 'unmatched') return res.sendStatus(200);
      }
      // Wallet orders use the same signed Razorpay webhook, but their credit
      // is posted only after fetching authoritative order/payment evidence.
      const wallet = require('../services/walletRecharge.service');
      if (!wallet.enabled()) return res.sendStatus(503);
      const { data: recharge, error: walletError } = await db.from('ai_wallet_recharges')
        .select('id,brand_id,owner_user_id').eq('provider_order_id',providerId).maybeSingle();
      if (walletError || !recharge) return res.sendStatus(503); // Retry while order persistence finishes.
      if (!wallet.enabledForBrand(recharge.brand_id)) return res.sendStatus(200);
      const eventPayment = req.body.payload?.payment?.entity;
      const eventOrder = req.body.payload?.order?.entity?.id;
      if ((eventOrder && eventOrder !== providerId) ||
          (req.body.event === 'payment.captured' && !/^pay_[A-Za-z0-9]+$/.test(eventPayment?.id || ''))) {
        return res.sendStatus(400);
      }
      const gateway = createBillingGateway({ keyId: process.env.RAZORPAY_KEY_ID,
        keySecret: process.env.RAZORPAY_KEY_SECRET });
      const state = await wallet.refresh({brandId:recharge.brand_id,userId:recharge.owner_user_id,
        rechargeId:recharge.id,expectedPaymentId:eventPayment?.id},{db,gateway});
      return res.sendStatus(['paid','refunded'].includes(state.status) ? 200 : 503);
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
