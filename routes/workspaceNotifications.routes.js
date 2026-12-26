const { Router } = require('express');
const rateLimit = require('express-rate-limit');
const { createClient } = require('@supabase/supabase-js');
const { isBillingTestDatabaseConfigured } = require('../config/env');
const { isWorkspaceTeamMode } = require('../middleware/workspacePermission.middleware');

const eventId = /^[1-9][0-9]{0,17}$/;

function createWorkspaceNotificationsRouter({ env = process.env, connect = createClient } = {}) {
  const router = Router();
  router.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (env.WORKSPACE_NOTIFICATIONS_STAGING_ENABLED !== 'true' || !isWorkspaceTeamMode(env) ||
        !isBillingTestDatabaseConfigured(env, { allowLoopback: true }) || !env.SUPABASE_SERVICE_ROLE_KEY) {
      return res.sendStatus(404);
    }
    if (req.auth?.sessionType !== 'clerk' || !req.auth.userId) return res.sendStatus(403);
    return next();
  });
  router.use(rateLimit({ windowMs: 60_000, limit: 90, standardHeaders: true, legacyHeaders: false }));

  function rpc(name, getArgs) {
    return async (req, res) => {
      const args = getArgs(req);
      if (!args) return res.sendStatus(400);
      try {
        const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
        const { data, error } = await db.rpc(name, {
          p_brand: req.params.brandId, p_actor: req.auth.userId, ...args
        });
        if (error) throw error;
        if (data === false || data === null) return res.sendStatus(403);
        if (data === true) return res.sendStatus(204);
        return res.json(data);
      } catch {
        return res.status(503).json({ message: 'Notifications are unavailable.' });
      }
    };
  }

  router.get('/:brandId', rpc('read_workspace_notification_center', req => {
    const { before } = req.query;
    return before === undefined || (typeof before === 'string' && eventId.test(before))
      ? { p_before: before ?? null } : null;
  }));
  router.put('/:brandId/read-all', rpc('set_workspace_notification_read', () => ({ p_id: null, p_read: true })));
  router.put('/:brandId/:id', rpc('set_workspace_notification_read', req => {
    if (!eventId.test(req.params.id) || typeof req.body?.read !== 'boolean') return null;
    return { p_id: req.params.id, p_read: req.body.read };
  }));
  return router;
}

module.exports = { createWorkspaceNotificationsRouter };
