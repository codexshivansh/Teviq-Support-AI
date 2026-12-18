const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { requireWorkspacePermission, isWorkspaceTeamMode } = require('../middleware/workspacePermission.middleware');
const { asyncHandler } = require('../middleware/asyncHandler');

const router = express.Router();
const FIELDS = {
  playground: 'playground_confirmed_at',
  install: 'widget_installed_at',
  live: 'live_message_confirmed_at'
};

function db() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('Workspace setup storage is unavailable.');
  }
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
}

function format(row) {
  return {
    playground: Boolean(row?.playground_confirmed_at),
    install: Boolean(row?.widget_installed_at),
    live: Boolean(row?.live_message_confirmed_at)
  };
}

router.use('/:brandId', requireWorkspacePermission('subscription.entitlements'), (req, res, next) => {
  if (req.auth?.sessionType === 'demo') return res.status(403).json({ error: 'clerk_session_required' });
  next();
});

router.get('/:brandId', asyncHandler(async (req, res) => {
  const { data, error } = await db().from('workspace_setup_progress')
    .select('playground_confirmed_at,widget_installed_at,live_message_confirmed_at')
    .eq('brand_id', req.params.brandId).maybeSingle();
  if (error) throw error;
  res.json({ flags: format(data) });
}));

router.put('/:brandId/:flag', asyncHandler(async (req, res) => {
  const field = FIELDS[req.params.flag];
  if (!field) return res.status(400).json({ error: 'invalid_setup_flag' });
  const teamMode = isWorkspaceTeamMode();
  const args = { p_brand_id: req.params.brandId, p_flag: req.params.flag };
  if (teamMode) args.p_actor = req.auth.userId;
  const { data, error } = await db().rpc(
    teamMode ? 'confirm_workspace_team_setup' : 'confirm_workspace_setup', args
  );
  if (error?.message?.includes('Installation is not confirmed')) {
    return res.status(409).json({ error: 'installation_not_confirmed' });
  }
  if (error?.message?.includes('No recent successful AI reply')) {
    return res.status(409).json({ error: 'ai_reply_not_verified' });
  }
  if (error) throw error;
  if (teamMode && !data) return res.status(403).json({ error: 'workspace_access_denied' });
  res.json({ flags: format(data) });
}));

module.exports = router;
