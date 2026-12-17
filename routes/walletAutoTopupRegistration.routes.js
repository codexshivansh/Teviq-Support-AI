const router = require('express').Router();
const rateLimit = require('express-rate-limit');
const { requireBrandAccess } = require('../middleware/brandAccess.middleware');
const service = require('../services/walletAutoTopupRegistration.service');

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const TERMINAL_DB_ERRORS = new Map([
  ['P0002', [404, 'wallet_mandate_not_found']],
  ['wallet_auto_topup_consent_already_open', [409, 'wallet_mandate_consent_already_open']],
  ['wallet_auto_topup_consent_conflict', [409, 'wallet_mandate_consent_conflict']],
  ['wallet_auto_topup_disabled', [409, 'wallet_mandate_disabled']]
]);

function respondError(res, error) {
  if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
  const [status, code] = TERMINAL_DB_ERRORS.get(error.code) || TERMINAL_DB_ERRORS.get(error.message) ||
    [503, 'wallet_mandate_verification_unavailable'];
  return res.status(status).json({ error: code });
}

router.use('/:brandId', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!req.auth?.userId || req.auth.sessionType === 'demo') return res.sendStatus(403);
  if (!service.managementEnabled(req.params.brandId)) return res.sendStatus(503);
  next();
});
router.use(rateLimit({ windowMs: 60000, limit: 20, standardHeaders: true, legacyHeaders: false }));
router.use('/:brandId', requireBrandAccess);

router.get('/:brandId/quote', async (req, res) => {
  if (!service.enabled(req.params.brandId)) return res.status(503).json({ error: 'wallet_mandate_unavailable' });
  const amount = req.query.netPaise;
  if (typeof amount !== 'string' || !/^\d+$/.test(amount) || !Number.isSafeInteger(Number(amount)) || Number(amount) < 10000) {
    return res.sendStatus(400);
  }
  try {
    const { db } = service.dependencies(req.params.brandId);
    await service.ownerSubscription(db, { brandId: req.params.brandId, userId: req.auth.userId });
    return res.json({ quote: service.quote(Number(amount)) });
  } catch (error) {
    return respondError(res, error);
  }
});

router.get('/:brandId/current', async (req, res) => {
  try {
    return res.json(await service.current({ brandId: req.params.brandId, userId: req.auth.userId }));
  } catch (error) {
    return respondError(res, error);
  }
});

router.post('/:brandId/registrations', async (req, res) => {
  try {
    return res.json(await service.create({ ...req.body, brandId: req.params.brandId, userId: req.auth.userId }));
  } catch (error) {
    return respondError(res, error);
  }
});

router.post('/:brandId/registrations/:consentId/refresh', async (req, res) => {
  if (!UUID.test(req.params.consentId)) return res.sendStatus(400);
  try {
    return res.json(await service.refresh({
      consentId: req.params.consentId, brandId: req.params.brandId, userId: req.auth.userId
    }));
  } catch (error) {
    return respondError(res, error);
  }
});

router.post('/:brandId/registrations/:consentId/checkout', async (req, res) => {
  if (!UUID.test(req.params.consentId)) return res.sendStatus(400);
  try {
    return res.json(await service.openStandardCheckout({
      consentId: req.params.consentId, brandId: req.params.brandId, userId: req.auth.userId
    }));
  } catch (error) {
    return respondError(res, error);
  }
});

router.post('/:brandId/registrations/:consentId/disable', async (req, res) => {
  if (!UUID.test(req.params.consentId)) return res.sendStatus(400);
  try {
    return res.json(await service.disable({
      consentId: req.params.consentId, brandId: req.params.brandId, userId: req.auth.userId
    }));
  } catch (error) {
    return respondError(res, error);
  }
});

module.exports = router;
