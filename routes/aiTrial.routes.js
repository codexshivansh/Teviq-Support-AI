const express = require('express');
const { isWorkspaceTeamMode, requireWorkspacePermission } = require('../middleware/workspacePermission.middleware');
const { requireBrandAccess } = require('../middleware/brandAccess.middleware');
const { asyncHandler } = require('../middleware/asyncHandler');
const { getUserPublicMetadata } = require('../services/clerkMetadata.service');
const { getAiUsageSummary, getSharedAiUsageSummary, saveTrialLimit, meteringEnabled } = require('../services/aiUsage.service');

const { customerAiUsage, formatCustomerCredits } = require('../services/customerCreditPresentation');

const router = express.Router();

router.get('/:brandId', requireWorkspacePermission('analytics.read'), asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (req.auth?.sessionType === 'demo') return res.status(403).json({ error: 'brand_access_denied' });
  if (!meteringEnabled()) return res.json({ meteringEnabled: false });
  const { brandId } = req.params;
  const teamMode = isWorkspaceTeamMode();
  const usage = teamMode
    ? await getSharedAiUsageSummary(brandId, req.auth.userId)
    : await getAiUsageSummary(brandId);
  if (usage === null) return res.status(403).json({ error: 'workspace_access_denied' });
  if (teamMode) return res.json(customerAiUsage(usage));
  if (res.locals.isTeviqAdmin) return res.json(usage);
  return res.json(customerAiUsage({
    day: usage.day,
    creditsConsumed: formatCustomerCredits(usage.settledTokens),
    trial: usage.trial
  }));
}));

router.put('/:brandId', (req, res, next) => {
  if (isWorkspaceTeamMode()) {
    res.set('Cache-Control', 'private, no-store');
    return res.status(403).json({ error: 'admin_required' });
  }
  return requireBrandAccess(req, res, next);
}, asyncHandler(async (req, res) => {
  if (req.auth?.sessionType === 'demo') return res.status(403).json({ error: 'admin_required' });
  const metadata = await getUserPublicMetadata(req.auth.userId);
  if (metadata.role !== 'teviq_admin') return res.status(403).json({ error: 'admin_required' });
  if (!meteringEnabled()) return res.status(503).json({ error: 'metering_not_enabled' });

  const { parseAccessSettings } = require('../services/aiAccessSettings.service');
  let values;
  try { values = parseAccessSettings(req.params.brandId, req.body || {}); }
  catch { return res.status(400).json({ error: 'invalid_trial_limits' }); }
  const trial = await saveTrialLimit(req.params.brandId, values);
  return res.json({ trial });
}));

module.exports = router;
