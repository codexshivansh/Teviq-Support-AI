const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { Webhook } = require('standardwebhooks');
const { isIsolatedEmailStaging, ALERT_FROM, ALERT_FROM_ADDRESS, ALERT_SUBJECT, CREDIT_ALERT_SUBJECT, WALLET_ALERT_EVENT_TAG, TEST_RECIPIENT } =
  require('../services/walletAlertEmail.service');

const { MEMBER_EMAIL_SUBJECT, MEMBER_EMAIL_EVENT_TAG } = require('../services/workspaceMemberEmail.service');
const { WORKSPACE_INVITATION_SUBJECT, PLATFORM_INVITATION_SUBJECT } = require('../services/workspaceInvitationEmail.service');

const EVENT_TYPES = new Map([
  ['email.delivery_delayed', 'delayed'], ['email.delivered', 'delivered'], ['email.bounced', 'bounced'],
  ['email.complained', 'complained'], ['email.failed', 'failed'], ['email.suppressed', 'suppressed']
]);
const EVENT_ID = /^[A-Za-z0-9_-]{6,128}$/;
const EMAIL_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const EVENT_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function createBillingEmailWebhook({ env = process.env, getDb = () => createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY) } = {}) {
  const router = express.Router();
  router.post('/', express.raw({ type: 'application/json', limit: '64kb', inflate: false }), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const secret = env.BILLING_ALERT_RESEND_WEBHOOK_SECRET;
    if (!isIsolatedEmailStaging(env) || !/^whsec_[A-Za-z0-9+/]{16,}={0,2}$/.test(secret || '')) return res.sendStatus(503);

    const eventId = req.get('svix-id');
    const timestamp = req.get('svix-timestamp');
    if (!EVENT_ID.test(eventId || '') || !/^\d{10}$/.test(timestamp || '') || !Buffer.isBuffer(req.body)) return res.sendStatus(400);
    const text = req.body.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(req.body)) return res.sendStatus(400);
    let event;
    try {
      event = new Webhook(secret).verify(text, {
        'webhook-id': eventId,
        'webhook-timestamp': timestamp,
        'webhook-signature': req.get('svix-signature')
      });
    } catch {
      return res.sendStatus(400);
    }

    const type = EVENT_TYPES.get(event?.type);
    const payload = event?.data;
    if (!type || ![ALERT_FROM, ALERT_FROM_ADDRESS].includes(payload?.from) ||
        !Array.isArray(payload.to) || payload.to.length !== 1 || typeof payload.to[0] !== 'string' ||
        !TEST_RECIPIENT.test(payload.to[0])) return res.sendStatus(200);
    let recorder;
    let scope = {};
    if ([ALERT_SUBJECT, CREDIT_ALERT_SUBJECT].includes(payload.subject)) {
      const alertTag = payload.tags?.[WALLET_ALERT_EVENT_TAG];
      if (alertTag !== undefined) {
        if (typeof alertTag !== 'string' || !EMAIL_ID.test(alertTag)) return res.sendStatus(400);
        recorder = 'record_tagged_wallet_alert_delivery';
        scope = { p_alert: alertTag, p_recipient: payload.to[0] };
      } else if (payload.subject === ALERT_SUBJECT) {
        recorder = 'record_wallet_alert_delivery_event';
      }
    } else if (payload.subject === MEMBER_EMAIL_SUBJECT) {
      const eventTag = payload.tags?.[MEMBER_EMAIL_EVENT_TAG];
      if (eventTag !== undefined) {
        if (typeof eventTag !== 'string' || !EMAIL_ID.test(eventTag)) return res.sendStatus(400);
        recorder = 'record_tagged_workspace_member_email_delivery';
        scope = { p_outbox_event: eventTag, p_recipient: payload.to[0] };
      } else if (payload.to[0] === env.WORKSPACE_MEMBER_EMAIL_STAGING_TO) {
        recorder = 'record_workspace_member_email_delivery_event';
      }
    } else if ([WORKSPACE_INVITATION_SUBJECT, PLATFORM_INVITATION_SUBJECT].includes(payload.subject)) {
      recorder = 'record_invitation_email_delivery_event';
      scope = {
        p_kind: payload.subject === WORKSPACE_INVITATION_SUBJECT ? 'workspace' : 'platform',
        p_recipient: payload.to[0]
      };
    }
    if (!recorder) return res.sendStatus(200);
    if (!EMAIL_ID.test(payload.email_id || '') || typeof event.created_at !== 'string' || !EVENT_TIME.test(event.created_at) ||
        !Number.isFinite(Date.parse(event.created_at))) return res.sendStatus(400);

    try {
      const { data, error } = await getDb().rpc(recorder, {
        p_webhook_id: eventId, p_email_id: payload.email_id, p_type: type, p_occurred_at: event.created_at,
        ...scope
      });
      if (error) return res.sendStatus(503);
      if (data === 'conflict') return res.sendStatus(409);
      return res.sendStatus(['recorded', 'replayed', 'ignored'].includes(data) ? 200 : 503);
    } catch {
      return res.sendStatus(503);
    }
  });
  return router;
}

module.exports = { createBillingEmailWebhook };
