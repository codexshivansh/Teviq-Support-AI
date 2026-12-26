const { Router } = require('express');
const { createClient } = require('@supabase/supabase-js');
const rateLimit = require('express-rate-limit');
const { requirePlatformTeam, requirePlatformInvitee, requireRecentPlatformOwner,
  requireRecentPlatformMfa } = require('../middleware/platformTeam.middleware');

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const subject = /^user_[a-zA-Z0-9]{1,195}$/;
const text = (value, max) => typeof value === 'string' && value.trim().length >= 3 && value.length <= max;
const integer = value => Number.isSafeInteger(value) && value > 0;
const attempt = value => typeof value === 'string' && uuid.test(value);

function createQaTrialDelegationRouter({ env = process.env, connect = createClient, loadSession } = {}) {
  const router = Router();
  const staging = { env, connect, loadSession };
  router.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (env.NODE_ENV !== 'staging' || env.QA_TRIAL_DELEGATION_STAGING_ENABLED !== 'true'
        || env.SUPABASE_URL !== 'https://eqhuiejxacgjmgrbubgw.supabase.co'
        || env.ISOLATED_TEST_DASHBOARD_URL !== 'https://teviq-support-ai-dashboard-git-staging-teviq-ai.vercel.app'
        || !env.CLERK_SECRET_KEY?.startsWith('sk_test_')) return res.sendStatus(404);
    if (req.auth?.sessionType !== 'clerk' || !req.auth.userId) return res.sendStatus(403);
    return next();
  });
  router.use(rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false,
    keyGenerator: req => req.auth.userId }));

  function rpc(name, build, output) {
    return async (req, res) => {
      const args = build(req);
      if (args === null) return res.sendStatus(400);
      try {
        const { data, error } = await connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY).rpc(name, args);
        if (error) return res.sendStatus(503);
        if (data === null || data === false) return res.sendStatus(403);
        return output(res, data);
      } catch {
        return res.sendStatus(503);
      }
    };
  }

  router.post('/grants', requirePlatformTeam(staging), requireRecentPlatformOwner,
    rpc('issue_qa_trial_delegation', req => {
      const { delegateId, reviewReference } = req.body ?? {};
      if (typeof delegateId !== 'string' || !subject.test(delegateId) || !text(reviewReference, 200)) return null;
      return { p_grantor: req.auth.userId, p_delegate: delegateId, p_reference: reviewReference.trim() };
    }, (res, id) => res.status(201).json({ delegationId: id })));

  router.delete('/grants/:id', requirePlatformTeam(staging), requireRecentPlatformOwner,
    rpc('revoke_qa_trial_delegation', req => attempt(req.params.id)
      ? { p_grantor: req.auth.userId, p_scope: req.params.id } : null,
    res => res.sendStatus(204)));

  router.post('/:id/actions', requirePlatformInvitee(staging), requireRecentPlatformMfa,
    rpc('apply_qa_trial_delegation', req => {
      const { action, reason, trialId, expiresAt, tokenCap, costCapMicrorupees, expectedTokenCap,
        expectedCostCapMicrorupees } = req.body ?? {};
      if (!attempt(req.params.id) || !['read','grant_pilot','adjust_caps'].includes(action)) return null;
      if (action !== 'read' && !text(reason, 240)) return null;
      if (action === 'grant_pilot' && (!attempt(trialId) || typeof expiresAt !== 'string' ||
          !/^\d{4}-\d{2}-\d{2}T/.test(expiresAt) || !Number.isFinite(Date.parse(expiresAt)))) return null;
      if (action === 'adjust_caps' && ![tokenCap,costCapMicrorupees,expectedTokenCap,expectedCostCapMicrorupees].every(integer)) return null;
      return {
        p_delegate: req.auth.userId, p_scope: req.params.id, p_action: action, p_reason: action === 'read' ? null : reason.trim(),
        p_trial: action === 'grant_pilot' ? trialId : null, p_expires_at: action === 'grant_pilot' ? expiresAt : null,
        p_tokens: action === 'adjust_caps' ? tokenCap : null, p_cost: action === 'adjust_caps' ? costCapMicrorupees : null,
        p_expected_tokens: action === 'adjust_caps' ? expectedTokenCap : null,
        p_expected_cost: action === 'adjust_caps' ? expectedCostCapMicrorupees : null
      };
    }, (res, data) => res.status(['ok','granted','already_granted','updated'].includes(data.status) ? 200 : 409).json(data)));
  return router;
}

module.exports = { createQaTrialDelegationRouter };
