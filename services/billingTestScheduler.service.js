const { randomUUID } = require('node:crypto');
const billing = require('./subscriptionBilling.service');

const methods = {
  '/reconcile-billing': 'POST',
  '/reconcile-wallet': 'POST',
  '/billing-issues': 'GET'
};
const counts = values => values.every(value => Number.isSafeInteger(value) && value >= 0);

function enabled(env) {
  const secret = env.BILLING_TEST_INTERNAL_CRON_SECRET || '';
  return env.NODE_ENV === 'staging' && env.BILLING_TEST_ENABLED === 'true' && env.AI_TRIAL_METERING_ENABLED === 'true' &&
    env.SUPABASE_URL === 'https://eqhuiejxacgjmgrbubgw.supabase.co' && /^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID || '') &&
    Boolean(env.SUPABASE_SERVICE_ROLE_KEY && env.RAZORPAY_KEY_SECRET) &&
    /^[a-f0-9]{64}$/.test(secret) && secret !== env.INTERNAL_CRON_SECRET;
}

function summarize(route, data, httpStatus) {
  if (route === '/reconcile-billing' && counts([data?.checked, data?.pending])) {
    return { status: 'completed', httpStatus, checked: data.checked, pending: data.pending };
  }
  if (route === '/reconcile-wallet') {
    if (data?.status === 'disabled') return { status: 'disabled', httpStatus };
    const reports = [data?.debits, data?.lateMandates, data?.verifiedMandates, data?.manualRecharges, data?.aiUsage]
      .filter(report => report != null);
    const keys = ['recovered','pending','errors'];
    if (data?.status === 'completed' && reports.length > 0 && reports.every(report => counts(keys.map(key => report[key])))) {
      const totals = Object.fromEntries(keys.map(key => [key, reports.reduce((sum, report) => sum + report[key], 0)]));
      return { status: 'completed', httpStatus, ...totals };
    }
  }
  if (route === '/billing-issues' && counts([data?.scanned]) && typeof data.truncated === 'boolean' &&
      Array.isArray(data.issues) && data.issues.every(issue => ['warning','critical'].includes(issue?.severity))) {
    const critical = data.issues.filter(issue => issue.severity === 'critical').length;
    return { status: 'completed', httpStatus, scanned: data.scanned, truncated: data.truncated,
      critical, warnings: data.issues.length - critical };
  }
  return { status: 'invalid_response', httpStatus };
}

function createWorker({ db, port, secret, fetchImpl = fetch, report = console.error }) {
  let running = false;
  return async function drain() {
    if (running) return;
    running = true;
    try {
      const lease = randomUUID();
      const jobs = await billing.result(db.rpc('claim_billing_test_scheduled_job', { p_lease: lease }));
      const job = jobs?.[0];
      if (!job) return;
      if (!Object.hasOwn(methods, job.route)) throw new Error('invalid scheduled billing route');
      let result;
      try {
        const response = await fetchImpl(`http://127.0.0.1:${port}/internal${job.route}`, {
          method: methods[job.route], redirect: 'error', signal: AbortSignal.timeout(150000),
          headers: { authorization: `Bearer ${secret}` }
        });
        result = response.ok ? summarize(job.route, await response.json(), response.status)
          : { status: 'failed', httpStatus: response.status };
      } catch {
        result = { status: 'failed' };
      }
      const finished = await billing.result(db.rpc('finish_billing_test_scheduled_job', {
        p_request: job.request_id, p_lease: lease, p_result: result
      }));
      if (!finished || !['completed','disabled'].includes(result.status) || result.errors || result.pending ||
          result.critical || result.warnings || result.truncated) {
        report('[billingScheduler] Scheduled staging reconciliation needs review', { route: job.route, ...result });
      }
    } catch {
      report('[billingScheduler] Could not reconcile the staging schedule');
    } finally {
      running = false;
    }
  };
}

function startBillingTestScheduler(port) {
  if (!enabled(process.env)) return () => {};
  const { db } = billing.dependencies();
  const drain = createWorker({ db, port, secret: process.env.BILLING_TEST_INTERNAL_CRON_SECRET });
  const timer = setInterval(() => void drain(), 30_000);
  timer.unref?.();
  void drain();
  return () => clearInterval(timer);
}

module.exports = { startBillingTestScheduler, createWorker, enabled };
