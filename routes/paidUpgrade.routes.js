const router = require('express').Router({ mergeParams: true });
const checkout = require('../services/customerPaidUpgrade.service');

const messages = {
  paid_upgrade_not_found: 'This upgrade is unavailable for your workspace.',
  paid_upgrade_unavailable: 'Upgrade checkout is unavailable.',
  invalid_upgrade_quote: 'Select a plan and request a new quote.',
  invalid_upgrade_target: 'Choose a higher plan.',
  paid_upgrade_consent_mismatch: 'Review the quoted total and AutoPay terms again.',
  paid_upgrade_payment_consent_mismatch: 'Review the exact payment total before continuing.',
  paid_upgrade_already_in_progress: 'An upgrade is already in progress. Check its status before starting another.',
  paid_upgrade_quote_stale: 'This quote expired or your billing changed. Check the upgrade status and request a fresh quote.',
  paid_upgrade_payment_window_unavailable: 'A verified upgrade cannot be started at this point in the billing cycle.',
  paid_upgrade_catalog_changed: 'The plan details changed. Request a fresh quote.',
  paid_upgrade_usage_unavailable: 'The current token allowance could not be verified.',
  paid_upgrade_pricing_unavailable: 'Upgrade pricing is unavailable.'
};

function handle(action) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const owner = { brandId: req.params.brandId, userId: req.auth.userId, quoteId: req.params.quoteId };
    try {
      return res.json(await action(owner, req.body || {}));
    } catch (error) {
      const code = Object.hasOwn(messages, error.message) ? error.message : 'paid_upgrade_verification_pending';
      const status = error.statusCode || (code === 'paid_upgrade_verification_pending' ? 503 : 409);
      return res.status([400, 404, 409, 503].includes(status) ? status : 503).json({
        code, message: messages[code] || 'Verification is pending. Check your existing upgrade status before trying again.'
      });
    }
  };
}

router.get('/', handle(checkout.activeStatus));
router.post('/quote', handle((owner, body) => checkout.issueQuote(owner, body.targetPlanId)));
router.post('/:quoteId/confirm', handle(checkout.confirm));
for (const operation of ['payment', 'refresh', 'cancel']) {
  router.post('/:quoteId/' + operation, handle((owner, body) => checkout.action(owner, operation, body)));
}

module.exports = router;
