const { inspectSubscriptionMandates } = require('./billingFinancialEvidence.service');
const { listUnresolvedMandateCheckouts } = require('./walletAutoTopupRecovery.service');
const AUTHORIZATION_WARNING_MS = 2 * 60 * 60 * 1000;
const FULL_TRIAL_MS = 72 * 60 * 60 * 1000;
const RENEWAL_WARNING_MS = 3 * 24 * 60 * 60 * 1000;
const CANCELLATION_DELAY_MS = 5 * 60 * 1000;

function findBillingIssues(rows, now = Date.now()) {
  const issues = [];
  for (const row of rows) {
    const end = Date.parse(row.trial_ends_at);
    const cancelRequested = Date.parse(row.cancel_requested_at);
    const paidUntil = Date.parse(row.paid_until);
    const base = { subscriptionId: row.id, brandId: row.brand_id, providerStatus: row.provider_status,
      trialEndsAt: row.trial_ends_at, paidUntil: row.paid_until || null, cancelRequestedAt: row.cancel_requested_at || null };
    const reviewHolds = [
      row.review_required && 'payment',
      row.renewal_charge_review_required && 'renewal_charge',
      row.subscription_refund_review_required && 'subscription_refund'
    ].filter(Boolean);
    if (reviewHolds.length) {
      issues.push({ ...base, reason: 'manual_payment_review', severity: 'critical', reviewHolds });
      continue;
    }
    if (row.cancel_requested_at && !row.cancelled_at && Number.isFinite(cancelRequested) && now - cancelRequested >= CANCELLATION_DELAY_MS) {
      issues.push({ ...base, reason: 'cancellation_unconfirmed', severity: 'critical' });
      continue;
    }
    if (row.cancelled_at) continue;
    if (Number.isFinite(paidUntil) && paidUntil <= now) {
      issues.push({ ...base, reason: 'paid_period_ended_without_verified_renewal', severity: 'critical' });
      continue;
    }
    if (row.provider_status === 'completed' && Number.isFinite(paidUntil) && paidUntil > now) {
      issues.push({ ...base, reason: 'mandate_completed_before_paid_access_end', severity: 'warning' });
      continue;
    }
    if (Number.isFinite(paidUntil) && paidUntil > now && row.provider_status === 'halted') {
      issues.push({ ...base, reason: 'renewal_mandate_halted', severity: 'warning' });
      continue;
    }
    if (Number.isFinite(paidUntil) && paidUntil > now && paidUntil - now <= RENEWAL_WARNING_MS && row.provider_status === 'pending') {
      issues.push({ ...base, reason: 'renewal_payment_pending', severity: 'warning' });
      continue;
    }
    if (Number.isFinite(end) && end <= now && (!Number.isFinite(paidUntil) || paidUntil <= now)) {
      issues.push({ ...base, reason: 'trial_ended_without_verified_paid_period', severity: 'critical' });
      continue;
    }
    const authorizationDeadline = end - FULL_TRIAL_MS;
    if (!row.access_started_at && !row.paid_until && !row.retry_required &&
        ['creating', 'created', 'pending', 'authenticated'].includes(row.provider_status) && Number.isFinite(authorizationDeadline)) {
      if (authorizationDeadline <= now) {
        issues.push({ ...base, authorizationDeadlineAt: new Date(authorizationDeadline).toISOString(), reason: 'authorization_window_missed', severity: 'critical' });
        continue;
      }
      if (authorizationDeadline - now <= AUTHORIZATION_WARNING_MS) {
        issues.push({ ...base, authorizationDeadlineAt: new Date(authorizationDeadline).toISOString(), reason: 'authorization_deadline_approaching', severity: 'warning' });
        continue;
      }
    }
  }
  return issues;
}

async function listBillingIssues(service, limit = 200) {
  const { db } = service.dependencies();
  const [rows, walletMandateClosures] = await Promise.all([
    service.result(db.rpc('billing_provider_subscription_candidates', {
      p_limit: limit + 1, p_for_issues: true
    }).select('id,brand_id,provider_status,trial_ends_at,cancel_requested_at,cancelled_at,review_required,renewal_charge_review_required,subscription_refund_review_required,paid_until,access_started_at,retry_required')),
    listUnresolvedMandateCheckouts(db)
  ]);
  const scanned = rows.slice(0, limit);
  return { scanned: scanned.length, truncated: rows.length > limit, issues: findBillingIssues(scanned),
    ...(walletMandateClosures ? { walletMandateClosures } : {}) };
}

const ACTIONS = new Set(['acknowledged', 'provider_checked', 'customer_contacted', 'escalated']);
const SUBSCRIPTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function recordBillingIssueAction(service, { subscriptionId, reason, action, operatorUserId, requirePlatformOwner }) {
  if (!SUBSCRIPTION_ID.test(subscriptionId || '') || !ACTIONS.has(action) || !operatorUserId) {
    const error = new Error('Invalid billing action');
    error.statusCode = 400;
    throw error;
  }
  const { db, gateway } = service.dependencies();
  const row = await service.result(db.from('billing_subscriptions')
    .select('id,brand_id,currency,amount_paise,provider_start_at,provider_subscription_id,provider_plan_id,provider_status,trial_ends_at,cancel_requested_at,cancelled_at,review_required,renewal_charge_review_required,subscription_refund_review_required,paid_until,access_started_at,retry_required')
    .eq('id', subscriptionId).maybeSingle());
  if (!row || !findBillingIssues([row]).some(issue => issue.reason === reason)) {
    const error = new Error('This issue is no longer in the current review queue. Refresh before recording an action.');
    error.statusCode = 409;
    throw error;
  }
  let providerEvidence = null;
  if (action === 'provider_checked') {
    if (!row.provider_subscription_id) {
      const error = new Error('No provider subscription is linked. Escalate for manual review.');
      error.statusCode = 409;
      throw error;
    }
    let financial;
    try { financial = await inspectSubscriptionMandates({ subscription: row, gateway, db, result: service.result }); }
    catch (error) {
      if (error.statusCode) throw error;
      const unavailable = new Error('Payment evidence is unavailable. Retry before recording the check.');
      unavailable.statusCode = 503;
      throw unavailable;
    }
    const currentMandate = financial.mandates[0];
    providerEvidence = {
      subscriptionId: currentMandate.subscriptionId,
      status: currentMandate.status,
      checkedAt: new Date().toISOString(),
      financial
    };
  }
  if (requirePlatformOwner) {
    const response = await db.rpc('record_billing_issue_action_as_platform_owner', {
      p_subscription: subscriptionId, p_expected_provider: row.provider_subscription_id,
      p_reason: reason, p_action: action, p_operator: operatorUserId, p_provider_evidence: providerEvidence
    });
    if (response.error?.message === 'platform_owner_required') {
      throw Object.assign(new Error('Platform Owner access is required.'), { statusCode: 403 });
    }
    if (response.error?.message === 'billing_issue_changed') {
      throw Object.assign(new Error('The billing issue changed. Refresh before recording an action.'), { statusCode: 409 });
    }
    return service.result(response);
  }
  return service.result(db.from('billing_issue_actions')
    .insert({ subscription_id: subscriptionId, reason, action, operator_user_id: operatorUserId, provider_evidence: providerEvidence })
    .select('id,subscription_id,reason,action,operator_user_id,provider_evidence,created_at').single());
}

async function listBillingIssueHistory(service, subscriptionId) {
  if (!SUBSCRIPTION_ID.test(subscriptionId || '')) {
    const error = new Error('Invalid subscription');
    error.statusCode = 400;
    throw error;
  }
  const { db } = service.dependencies();
  const [actions, renewalChargeReviews] = await Promise.all([
    service.result(db.from('billing_issue_actions')
      .select('id,reason,action,operator_user_id,provider_evidence,created_at')
      .eq('subscription_id', subscriptionId).order('created_at', { ascending: false }).limit(50)),
    service.result(db.from('billing_renewal_charge_review_events')
      .select('id,current_provider_subscription_id,observed_provider_subscription_id,replacement_id,source,reason,reported_invoice_id,reported_payment_id,recorded_at')
      .eq('subscription_id', subscriptionId).order('recorded_at', { ascending: false })
      .order('id', { ascending: false }).limit(51))
  ]);
  return { actions, renewalChargeReviews: renewalChargeReviews.slice(0, 50), renewalChargeReviewsTruncated: renewalChargeReviews.length > 50 };
}

module.exports = { findBillingIssues, listBillingIssues, recordBillingIssueAction, listBillingIssueHistory };
