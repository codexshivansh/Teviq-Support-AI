const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const express = require('express');
const { Webhook } = require('standardwebhooks');
const { MEMBER_EMAIL_SUBJECT, MEMBER_EMAIL_EVENT_TAG } = require('../services/workspaceMemberEmail.service');
const { createBillingEmailWebhook } = require('../routes/billingEmailWebhook.routes');
const { stagingConfig, sendTestEmail, createEmailWorker, ALERT_FROM, ALERT_SUBJECT, CREDIT_ALERT_SUBJECT, WALLET_ALERT_EVENT_TAG } =
  require('../services/walletAlertEmail.service');

const env = {
  NODE_ENV: 'staging',
  BILLING_TEST_ENABLED: 'true',
  BILLING_ALERT_EMAIL_STAGING_ENABLED: 'true',
  SUPABASE_URL: 'https://eqhuiejxacgjmgrbubgw.supabase.co/',
  SUPABASE_SERVICE_ROLE_KEY: 'fixture',
  CLERK_SECRET_KEY: 'sk_test_fixture',
  BILLING_ALERT_EMAIL_STAGING_BRAND_ID: 'workspace-fixture',
  BILLING_ALERT_EMAIL_STAGING_TO: 'delivered+wallet@resend.dev',
  BILLING_ALERT_RESEND_API_KEY: 're_fixture'
};
const config = stagingConfig(env);
assert.ok(config);
for (const unsafe of [
  { NODE_ENV: 'production' }, { BILLING_TEST_ENABLED: 'false' },
  { BILLING_ALERT_EMAIL_STAGING_ENABLED: 'false' },
  { SUPABASE_URL: 'https://live.supabase.co' }, { CLERK_SECRET_KEY: 'sk_live_fixture' },
  { BILLING_ALERT_EMAIL_STAGING_BRAND_ID: 'teviq' },
  { BILLING_ALERT_EMAIL_STAGING_TO: 'actual@example.com' },
  { BILLING_ALERT_EMAIL_STAGING_TO: 'delivered@resend.dev.evil.example' }
]) assert.equal(stagingConfig({ ...env, ...unsafe }), null);

const alert = {
  alert_id: randomUUID(), brand_id: config.brand, owner_user_id: 'owner-fixture',
  kind: 'included_usage', threshold_percent: 90,
  expires_at: new Date(Date.now() + 3600000).toISOString()
};
const verifiedUser = {
  id: alert.owner_user_id, primaryEmailAddressId: 'primary',
  emailAddresses: [{ id: 'primary', emailAddress: 'owner@example.com', verification: { status: 'verified' } }]
};

function harness({ user = verifiedUser, preparation = 'prepared_tagged', notification = alert, terms = null } = {}) {
  let claimed = false;
  const calls = [];
  const worker = createEmailWorker({
    db: { async rpc(name, args) {
      calls.push({ name, args });
      if (name === 'claim_wallet_alert_email') {
        assert.equal(args.p_brand, config.brand);
        if (claimed) return { data: [] };
        claimed = true;
        return { data: [notification] };
      }
      if (name === 'read_credit_trial_notice_terms') return { data: terms };
      return { data: name === 'prepare_tagged_wallet_alert_delivery' ? preparation : true };
    } },
    clerk: { users: { getUser: async () => user } },
    config,
    send: async ({ body }) => {
      calls.push({ name: 'send', body });
      return { status: 'accepted', providerId: randomUUID() };
    },
    report: () => {}
  });
  return { worker, calls };
}

async function verifyDeliveryWebhook() {
  const webhookEnv = {
    ...env, BILLING_ALERT_EMAIL_STAGING_ENABLED: 'false',
    WORKSPACE_MEMBER_EMAIL_STAGING_TO: 'delivered+member@resend.dev',
    BILLING_ALERT_RESEND_WEBHOOK_SECRET: 'whsec_' + randomBytes(32).toString('base64')
  };
  const signer = new Webhook(webhookEnv.BILLING_ALERT_RESEND_WEBHOOK_SECRET);
  const eventId = 'msg_' + randomUUID();
  const emailId = randomUUID();
  const createdAt = new Date().toISOString();
  const event = { type: 'email.delivered', created_at: createdAt,
    data: { email_id: emailId, from: ALERT_FROM, to: [config.to], subject: ALERT_SUBJECT } };
  const calls = [];
  let databaseResult = { data: 'recorded' };
  const app = express();
  app.use('/email', createBillingEmailWebhook({ env: webhookEnv, getDb: () => ({
    async rpc(name, args) { calls.push([name, args]); return databaseResult; }
  }) }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  async function post({ payload = event, id = eventId, date = new Date(), mutate = body => body } = {}) {
    const body = JSON.stringify(payload);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/email`, {
      method: 'POST', body: mutate(body), signal: AbortSignal.timeout(5000),
      headers: { 'content-type': 'application/json', 'svix-id': id,
        'svix-timestamp': String(Math.floor(date.getTime() / 1000)), 'svix-signature': signer.sign(id, date, body) }
    });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    await response.text();
    return response.status;
  }

  try {
    assert.equal(await post(), 200);
    assert.deepEqual(calls, [['record_wallet_alert_delivery_event', {
      p_webhook_id: eventId, p_email_id: emailId, p_type: 'delivered', p_occurred_at: createdAt
    }]]);
    databaseResult = { data: 'replayed' };
    assert.equal(await post(), 200);
    databaseResult = { data: 'conflict' };
    assert.equal(await post(), 409);
    databaseResult = { error: { code: 'temporary_error' } };
    assert.equal(await post(), 503);

    const used = calls.length;
    assert.equal(await post({ mutate: body => body + '\n' }), 400);
    assert.equal(await post({ date: new Date(Date.now() - 10 * 60000) }), 400);
    assert.equal(await post({ id: 'bad.id' }), 400);
    assert.equal(await post({ payload: { ...event, data: { ...event.data, email_id: 'bad' } } }), 400);
    assert.equal(await post({ payload: { ...event, type: 'email.sent' } }), 200);
    assert.equal(await post({ payload: { ...event, data: { ...event.data, to: ['customer@example.com'] } } }), 200);
    assert.equal(calls.length, used);
    const memberEvent = { ...event, type: 'email.bounced', data: {
      ...event.data, subject: MEMBER_EMAIL_SUBJECT, to: [webhookEnv.WORKSPACE_MEMBER_EMAIL_STAGING_TO]
    } };
    databaseResult = { data: 'recorded' };
    assert.equal(await post({ payload: memberEvent }), 200);
    assert.deepEqual(calls.at(-1), ['record_workspace_member_email_delivery_event', {
      p_webhook_id: eventId, p_email_id: emailId, p_type: 'bounced', p_occurred_at: createdAt
    }]);
    assert.equal(await post({ payload: { ...memberEvent, data: { ...memberEvent.data, to: [config.to] } } }), 200);
    assert.equal(await post({ payload: memberEvent, mutate: body => body + '\n' }), 400);
    const membershipEventId = randomUUID();
    const priorRecipient = 'bounced+previous-member@resend.dev';
    const tagged = { ...memberEvent, data: { ...memberEvent.data,
      tags: { [MEMBER_EMAIL_EVENT_TAG]: membershipEventId }, to: [priorRecipient]
    } };
    databaseResult = { data: 'recorded' };
    assert.equal(await post({ payload: tagged }), 200);
    assert.deepEqual(calls.at(-1), ['record_tagged_workspace_member_email_delivery', {
      p_webhook_id: eventId, p_email_id: emailId, p_type: 'bounced', p_occurred_at: createdAt,
      p_outbox_event: membershipEventId, p_recipient: priorRecipient
    }]);
    assert.equal(await post({ payload: { ...tagged, data: { ...tagged.data, tags: { [MEMBER_EMAIL_EVENT_TAG]: 'invalid' } } } }), 400);
    databaseResult = { data: 'ignored' };
    assert.equal(await post({ payload: tagged }), 200);
    const walletTagged = { ...event, data: { ...event.data, to: ['bounced+previous-wallet@resend.dev'],
      tags: { [WALLET_ALERT_EVENT_TAG]: alert.alert_id } } };
    assert.equal(await post({ payload: walletTagged }), 200);
    assert.deepEqual(calls.at(-1), ['record_tagged_wallet_alert_delivery', {
      p_webhook_id: eventId, p_email_id: emailId, p_type: 'delivered', p_occurred_at: createdAt,
      p_alert: alert.alert_id, p_recipient: 'bounced+previous-wallet@resend.dev'
    }]);
    assert.equal(await post({ payload: { ...walletTagged, data: { ...walletTagged.data,
      tags: { [WALLET_ALERT_EVENT_TAG]: 'invalid' } } } }), 400);
    const creditTagged = { ...walletTagged, data: { ...walletTagged.data, subject: CREDIT_ALERT_SUBJECT } };
    assert.equal(await post({ payload: creditTagged }), 200);
    assert.equal(calls.at(-1)[0], 'record_tagged_wallet_alert_delivery');
    const deliveries = calls.length;
    assert.equal(await post({ payload: { ...event, data: { ...event.data, subject: CREDIT_ALERT_SUBJECT } } }), 200);
    assert.equal(calls.length, deliveries, 'new credit confirmations require the durable alert tag');
    for (const [kind, subject] of [
      ['workspace', 'Teviq Staging · Workspace invitation'],
      ['platform', 'Teviq Staging · Platform staff invitation']
    ]) {
      const invitation = { ...event, type: 'email.bounced', data: { ...event.data, subject, to: [priorRecipient] } };
      databaseResult = { data: 'recorded' };
      assert.equal(await post({ payload: invitation }), 200);
      assert.deepEqual(calls.at(-1), ['record_invitation_email_delivery_event', {
        p_webhook_id: eventId, p_email_id: emailId, p_type: 'bounced', p_occurred_at: createdAt,
        p_kind: kind, p_recipient: priorRecipient
      }]);
      assert.equal(await post({ payload: invitation, mutate: body => body + '\n' }), 400);
      assert.equal(await post({ payload: { ...invitation, data: { ...invitation.data, to: ['real@example.invalid'] } } }), 200);
    }
    webhookEnv.NODE_ENV = 'production';
    assert.equal(await post(), 503);
    assert.equal(calls.length, used + 7);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

async function verifyDeliveryEvidence() {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create table public.brands (id text primary key, is_active boolean not null default true);
      create table public.billing_subscriptions (brand_id text, owner_user_id text);
      create table public.client_workspace_owners (brand_id text, owner_user_id text);
      create table public.ai_usage_cycles (id uuid primary key, included_used bigint, included_allowance bigint,
        period_start timestamptz, period_end timestamptz, brand_id text);
      create table public.ai_credit_accounts (brand_id text, available_subpaise bigint, reserved_subpaise bigint);
    `);
    for (const name of ['20261208062215_record_wallet_usage_alerts.sql', '20261208063257_wallet_alert_email_outbox.sql',
      '20261217202834_record_wallet_alert_delivery_evidence.sql',
      '20261217215904_fence_low_prepaid_email_after_recovery.sql',
      '20261218203000_bind_wallet_alerts_to_current_owner.sql',
      '20261220040135_bind_wallet_alert_provider_receipts.sql']) {
      await db.exec(readFileSync(join(__dirname, '../supabase/migrations', name), 'utf8'));
    }
    await db.exec("insert into public.brands values ('first'), ('second')");
    const id = randomUUID();
    const emailId = randomUUID();
    await db.query("insert into public.ai_wallet_usage_alerts (id,brand_id,kind) values ($1,'first','low_prepaid')", [id]);
    const record = async (webhookId, kind, when) => (await db.query(
      'select public.record_wallet_alert_delivery_event($1,$2,$3,$4) as outcome', [webhookId, emailId, kind, when]
    )).rows[0].outcome;
    const review = async brand => (await db.query('select public.wallet_alert_delivery_review($1) as review', [brand])).rows[0].review;

    const deliveredAt = '2026-12-17T20:00:00Z';
    assert.equal(await record('msg_delivery', 'delivered', deliveredAt), 'recorded');
    assert.equal(await record('msg_delivery', 'delivered', deliveredAt), 'replayed');
    assert.equal(await record('msg_another', 'delivered', deliveredAt), 'recorded');
    assert.equal(await record('msg_another', 'failed', deliveredAt), 'conflict');
    assert.equal(await record('msg_delivery', 'failed', deliveredAt), 'conflict');
    assert.equal((await review('first')).alerts[0].delivery_status, null);
    await db.query("update public.ai_wallet_alert_emails set status='accepted',accepted_at=now(),provider_email_id=$1 where alert_id=$2", [emailId,id]);
    const accepted = (await review('first')).alerts[0];
    assert.equal(accepted.delivery_status, 'delivered');
    assert.equal(accepted.status, 'accepted');
    assert.ok(!Object.hasOwn(accepted, 'provider_email_id'));
    assert.deepEqual(await review('second'), { alerts: [], truncated: false });
    assert.equal(await record('msg_bounce', 'bounced', '2026-12-17T21:00:00Z'), 'recorded');
    assert.equal(await record('msg_delayed', 'delayed', '2026-12-17T22:00:00Z'), 'recorded');
    assert.equal((await review('first')).alerts[0].delivery_status, 'bounced');
    assert.equal(await record('msg_complaint', 'complained', '2026-12-17T20:01:00Z'), 'recorded');
    assert.equal((await review('first')).alerts[0].delivery_status, 'complained');

    const cycle = randomUUID();
    await db.exec(`insert into public.billing_subscriptions values ('first','exact-owner');
      insert into public.client_workspace_owners values ('first','exact-owner');`);
    await db.query(`insert into public.ai_usage_cycles (id,included_used,included_allowance,period_start,period_end,brand_id)
      values ($1,0,1000000,now(),now()+interval '30 days','first')`,[cycle]);
    const claim = async lease => (await db.query('select * from public.claim_wallet_alert_email($1,$2)', ['first',lease])).rows;
    const enqueue = async percent => (await db.query(`insert into public.ai_wallet_usage_alerts
      (brand_id,cycle_id,kind,threshold_percent) values ('first',$1,'included_usage',$2) returning id`,[cycle,percent])).rows[0].id;
    const selection = async alertId => (await review('first')).alerts.find(entry => entry.id === alertId);
    const taggedReceipt = async (alertId,recipient,providerId,kind)=> (await db.query(
      'select public.record_tagged_wallet_alert_delivery($1,$2,$3,$4,$5,clock_timestamp()) as outcome',
      [alertId,recipient,'msg_'+randomUUID(),providerId,kind])).rows[0].outcome;
    const prepare = async (alertId,lease,recipient=config.to)=> (await db.query(
      'select public.prepare_tagged_wallet_alert_delivery($1,$2,$3,$4,$5,$6) as outcome',
      [alertId,lease,'exact-owner','a'.repeat(64),'b'.repeat(64),recipient])).rows[0].outcome;
    const finish = async (alertId,lease,status,providerId) => (await db.query(
      'select public.finish_wallet_alert_email($1,$2,$3,$4,$5) as saved',
      [alertId,lease,status,providerId || null,providerId ? null : 'provider_uncertain'])).rows[0].saved;

    const legacy = await enqueue(50);
    const legacyLease = randomUUID();
    assert.equal((await claim(legacyLease))[0].alert_id,legacy);
    assert.equal((await db.query('select public.prepare_wallet_alert_delivery($1,$2,$3,$4) as result',
      [legacy,legacyLease,'exact-owner','b'.repeat(64)])).rows[0].result,'prepared');
    assert.equal(await prepare(legacy,legacyLease),'prepared_legacy');
    assert.equal(await taggedReceipt(legacy, config.to, randomUUID(), 'delivered'),'ignored');
    assert.equal(await finish(legacy,legacyLease,'accepted',randomUUID()),true);

    const tagged = await enqueue(80);
    const taggedLease = randomUUID();
    assert.equal((await claim(taggedLease))[0].alert_id,tagged);
    assert.equal(await prepare(tagged,taggedLease),'prepared_tagged');
    assert.equal(await prepare(tagged,taggedLease,'bounced+other@resend.dev'),'unavailable');
    const taggedProvider = randomUUID();
    assert.equal(await taggedReceipt(tagged,'bounced+other@resend.dev',taggedProvider,'delivered'),'ignored');
    assert.equal(await taggedReceipt(tagged,config.to,taggedProvider,'delayed'),'recorded');
    assert.equal(await taggedReceipt(tagged,config.to,taggedProvider,'bounced'),'recorded');
    assert.deepEqual(await claim(randomUUID()),[]);
    assert.equal((await selection(tagged)).status,'queued','Receipt recovery must wait for the current lease');
    assert.equal(await finish(tagged,taggedLease,'queued'),true);
    assert.deepEqual(await claim(randomUUID()),[]);
    const recovered = await selection(tagged);
    assert.equal(recovered.status,'accepted');
    assert.equal(recovered.delivery_status,'bounced');
    assert.equal(recovered.attempt_count,1);

    const conflict = await enqueue(95);
    const conflictLease = randomUUID();
    assert.equal((await claim(conflictLease))[0].alert_id,conflict);
    assert.equal(await prepare(conflict,conflictLease),'prepared_tagged');
    assert.equal(await taggedReceipt(conflict,config.to,randomUUID(),'delivered'),'recorded');
    assert.equal(await taggedReceipt(conflict,config.to,randomUUID(),'bounced'),'recorded');
    assert.equal(await finish(conflict,conflictLease,'queued'),true);
    assert.deepEqual(await claim(randomUUID()),[]);
    assert.equal((await selection(conflict)).status,'needs_review');
    assert.equal((await selection(conflict)).last_error,'provider_receipt_conflict');
    assert.equal((await selection(conflict)).attempt_count,1);

    const { rows } = await db.query(`select
      has_function_privilege('service_role','public.wallet_alert_delivery_review(text)','execute') as service,
      has_function_privilege('authenticated','public.wallet_alert_delivery_review(text)','execute') as tenant,
      has_function_privilege('anon','public.record_wallet_alert_delivery_event(text,uuid,text,timestamptz)','execute') as unauthenticated,
      has_table_privilege('service_role','public.ai_wallet_alert_delivery_events','update') as mutation`);
    assert.deepEqual(rows[0], { service: true, tenant: false, unauthenticated: false, mutation: false });
  } finally {
    await db.close();
  }
}

async function main() {
  const allowed = harness();
  await Promise.all([allowed.worker.drain(), allowed.worker.drain()]);
  assert.equal(allowed.calls.filter(call => call.name === 'send').length, 1);
  const sent = allowed.calls.find(call => call.name === 'send');
  assert.deepEqual(sent.body.to, [config.to]);
  assert.deepEqual(sent.body.tags, [{ name: WALLET_ALERT_EVENT_TAG, value: alert.alert_id }]);
  assert.match(sent.body.text, /90%/);
  assert.doesNotMatch(JSON.stringify(allowed.calls), /owner@example.com/);
  const preparationCall = allowed.calls.find(call => call.name === 'prepare_tagged_wallet_alert_delivery');
  assert.equal(preparationCall.args.p_recipient, config.to);
  assert.match(preparationCall.args.p_fingerprint, /^[0-9a-f]{64}$/);
  assert.match(preparationCall.args.p_legacy_fingerprint, /^[0-9a-f]{64}$/);
  assert.notEqual(preparationCall.args.p_fingerprint, preparationCall.args.p_legacy_fingerprint);
  assert.equal(allowed.calls.find(call => call.name === 'finish_wallet_alert_email').args.p_status, 'accepted');
  const legacy = harness({ preparation: 'prepared_legacy' });
  await legacy.worker.drain();
  assert.equal(legacy.calls.find(call => call.name === 'send').body.tags, undefined);

  for (const [kind,threshold,copy] of [
    ['credit_included_usage',75,/75% of your included credits/],
    ['credit_included_usage',90,/90% of your included credits/],
    ['credit_included_usage',100,/100% of your included credits/],
    ['credit_exhausted',null,/AI credits are exhausted/],
    ['credit_daily_cap',null,/daily spending limit for purchased credits/],
    ['credit_cycle_cap',null,/billing-cycle spending limit for purchased credits/],
    ['credit_shortfall',null,/needed more credits/],
    ['credit_recharge_paid',null,/recharge payment was verified and credits were added/],
    ['credit_subscription_paid',null,/subscription payment was verified/],
    ['credit_renewal_paid',null,/renewal payment was verified/],
    ['credit_subscription_payment_failed',null,/could not collect your scheduled subscription payment/],
    ['credit_subscription_cancelled',null,/AutoPay cancellation was confirmed/]
  ]) {
    const notices = harness({ notification: { ...alert, kind, threshold_percent: threshold } });
    await notices.worker.drain();
    const message = notices.calls.find(call => call.name === 'send').body;
    assert.equal(message.subject,CREDIT_ALERT_SUBJECT);
    assert.match(message.text,copy);
    assert.doesNotMatch(JSON.stringify(message),/token|owner@example\.com/i);
    assert.deepEqual(message.tags,[{name:WALLET_ALERT_EVENT_TAG,value:alert.alert_id}]);
  }
  const trial = { ...alert,kind:'credit_trial_conversion' };
  const reminder = harness({ notification: trial, terms: {
    chargeAt:'2026-12-21T18:00:00Z', amountMinor:99900, currency:'INR'
  } });
  await reminder.worker.drain();
  const termsLookup = reminder.calls.find(call => call.name === 'read_credit_trial_notice_terms');
  assert.equal(termsLookup.args.p_alert,trial.alert_id);
  assert.equal(termsLookup.args.p_lease,reminder.calls.find(call=>call.name==='prepare_tagged_wallet_alert_delivery').args.p_lease);
  assert.match(reminder.calls.find(call=>call.name==='send').body.text,/₹999\.00 is scheduled for 21 Dec 2026, 11:30 pm IST/i);
  const missingTerms = harness({ notification: trial });
  await missingTerms.worker.drain();
  assert.equal(missingTerms.calls.some(call=>call.name==='send'),false);

  for (const options of [
    { user: { ...verifiedUser, primaryEmailAddressId: 'unknown' } },
    { user: { ...verifiedUser, banned: true } },
    { notification: { ...alert, brand_id: 'another-workspace' } },
    { notification: { ...alert, expires_at: '2020-01-01T00:00:00Z' } },
    { preparation: 'unavailable' }
  ]) {
    const rejected = harness(options);
    await rejected.worker.drain();
    assert.equal(rejected.calls.some(call => call.name === 'send'), false);
    assert.equal(rejected.calls.find(call => call.name === 'finish_wallet_alert_email').args.p_status, 'needs_review');
  }

  for (const preparation of ['skipped','deferred','needs_review']) {
    const closed = harness({ preparation, notification: { ...alert, kind: 'low_prepaid', threshold_percent: null } });
    await closed.worker.drain();
    assert.equal(closed.calls.some(call => call.name === 'send' || call.name === 'finish_wallet_alert_email'),false);
  }

  const providerId = randomUUID();
  const transports = [];
  for (const result of [503, 200, 422, 429, 200]) {
    const outcome = await sendTestEmail({ key: config.key, alertId: alert.alert_id, body: sent.body,
      request: async (url, options) => {
        assert.equal(url, 'https://api.resend.com/emails');
        assert.equal(options.redirect, 'error');
        transports.push([options.headers['Idempotency-Key'], options.body]);
        return { ok: result === 200, status: result, json: async () => ({ id: providerId }) };
      }
    });
    assert.deepEqual(outcome, result === 200 ? { status: 'accepted', providerId }
      : result === 422 ? { status: 'needs_review', error: 'provider_rejected' }
        : { status: 'queued', error: 'provider_uncertain' });
  }
  assert.ok(transports.every(transport => JSON.stringify(transport) === JSON.stringify(transports[0])));
  await verifyDeliveryWebhook();
  await verifyDeliveryEvidence();
  console.log('PASS staging email allowlist, send fencing, redaction, provider idempotency and signed delivery events');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
