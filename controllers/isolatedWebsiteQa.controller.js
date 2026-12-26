const { rateLimit } = require('express-rate-limit');
const { processMessage } = require('../brain/supportBrain');
const { requireClerkAuth } = require('../middleware/clerkAuth.middleware');
const { configuration, authenticateRelay, websiteQaRpc, createSiteOperation } = require('../services/regionalWebsiteQa.service');

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const isoDay = /^\d{4}-\d{2}-\d{2}$/;
const dayValue = value => typeof value === 'string' && isoDay.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value) ? Date.parse(value) : null;

function createIsolatedWebsiteQaRouter({ env = process.env, handleMessage = processMessage, connect = websiteQaRpc,
  authenticate = requireClerkAuth } = {}) {
  const router = require('express').Router();
  const defineScope = (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    const config = configuration(env);
    if (!config) return res.sendStatus(404);
    req.websiteQaConfig = config;
    return next();
  };
  const limit = rateLimit({ windowMs: 60000, limit: 6, keyGenerator: req => req.websiteQaConfig.brandId,
    standardHeaders: true, legacyHeaders: false });
  const attachProof = (req, res, next) => {
    const proof = authenticateRelay({ raw: req.rawBody, body: req.body,
      signature: req.get('x-teviq-website-signature'), config: req.websiteQaConfig });
    if (!proof) return res.sendStatus(403);
    req.websiteQaProof = proof;
    return next();
  };

  router.post('/reply', defineScope, attachProof, limit, async (req, res) => {
    try {
      const proof = req.websiteQaProof;
      const lane = createSiteOperation(proof, connect(req.websiteQaConfig));
      const claim = await lane.bind();
      if (claim?.state === 'conflict' || claim?.state === 'erased') return res.sendStatus(409);
      if (!['started', 'recover_only'].includes(claim?.state) || !uuid.test(claim.id ?? '')) return res.sendStatus(403);
      const operationId = claim.id;
      if (claim.state === 'started') {
        const result = await handleMessage({ brandId: proof.brandId, message: proof.message, customerId: lane.customerId,
          channel: 'widget', replyOperationId: operationId, regionalWebsiteQa: lane });
        if (result?.source !== 'groq' || !lane.proof || result.reply !== lane.proof.reply) return res.sendStatus(503);
        const published = await lane.call('publish_isolated_website_qa_reply', operationId, {
          p_dispatch: lane.proof.dispatchId, p_reply: lane.proof.reply
        });
        if (!['published', 'already_published'].includes(published)) return res.sendStatus(503);
      }
      const cached = await lane.call('read_isolated_website_qa_reply', operationId);
      const until = Date.parse(cached?.deliverBefore);
      if (cached?.state !== 'completed' || cached.status !== 200 || !Number.isFinite(until) || Date.now() >= until ||
          typeof cached.body?.reply !== 'string' || cached.body.source !== 'groq') return res.sendStatus(409);
      return res.json({ reply: cached.body.reply, source: 'groq', requestId: proof.requestId });
    } catch {
      return res.sendStatus(503);
    }
  });

  router.get('/usage/:brandId', defineScope, authenticate, async (req, res) => {
    if (req.params.brandId !== req.websiteQaConfig.brandId || req.auth?.sessionType !== 'clerk' || !req.auth.userId) {
      return res.sendStatus(403);
    }
    const from = dayValue(req.query.from);
    const to = dayValue(req.query.to);
    if (from === null || to === null || to < from || to - from > 92 * 86400000) return res.sendStatus(400);
    try {
      const result = await connect(req.websiteQaConfig)('read_isolated_website_qa_usage', {
        p_brand: req.params.brandId, p_actor: req.auth.userId, p_from: req.query.from, p_to: req.query.to
      });
      if (result === null) return res.sendStatus(403);
      const { from, to, consumedCredits, matchedCredits, aiConversations, aiReplies, averageCredits, sampleStatus } = result;
      const credits = value => typeof value === 'string' && /^\d+(\.\d{1,3})?$/.test(value);
      if (from !== req.query.from || to !== req.query.to || !credits(consumedCredits) || !credits(matchedCredits) ||
          !Number.isSafeInteger(aiConversations) || aiConversations < 0 ||
          !Number.isSafeInteger(aiReplies) || aiReplies < aiConversations ||
          (sampleStatus !== 'measured' ? sampleStatus !== 'insufficient' || averageCredits !== null : !credits(averageCredits))) {
        return res.sendStatus(503);
      }
      return res.json({ from, to, consumedCredits, matchedCredits, aiConversations, aiReplies, averageCredits, sampleStatus });
    } catch {
      return res.sendStatus(503);
    }
  });
  return router;
}

module.exports = { createIsolatedWebsiteQaRouter };
