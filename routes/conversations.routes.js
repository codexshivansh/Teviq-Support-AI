const express = require("express");
const { getConversations } = require("../controllers/conversations.controller");
const { asyncHandler } = require("../middleware/asyncHandler");
const { requireWorkspacePermission, isWorkspaceTeamMode } = require("../middleware/workspacePermission.middleware");
const { getConversationHandoff, setConversationHandoff, assignConversation } = require('../services/conversationHandoff.service');

const router = express.Router();
const readConversation = requireWorkspacePermission("conversation.read");
const changeHandoff = requireWorkspacePermission("conversation.handoff");

router.get("/:brandId", requireWorkspacePermission("conversation.list"), asyncHandler(getConversations));

function validateHandoff(req, res, next) {
  if (req.auth?.sessionType !== 'clerk' || !req.auth?.userId) return res.status(401).json({ error: 'real_session_required' });
  if (!['widget','whatsapp','instagram'].includes(req.params.channel) || !req.params.customerId || req.params.customerId.length > 200) {
    return res.status(400).json({ error: 'invalid_conversation' });
  }
  next();
}
router.get('/:brandId/:channel/:customerId/handoff', validateHandoff, readConversation, asyncHandler(async (req, res) => {
  res.json(await getConversationHandoff(req.params));
}));
router.put('/:brandId/:channel/:customerId/handoff', validateHandoff, changeHandoff, asyncHandler(async (req, res) => {
  if (typeof req.body?.paused !== 'boolean') return res.status(400).json({ error: 'invalid_handoff' });
  const verifyTeamAccess = isWorkspaceTeamMode();
  const updated = await setConversationHandoff({
    ...req.params, actorId: req.auth.userId, paused: req.body.paused
  }, { verifyTeamAccess });
  if (verifyTeamAccess) {
    if (!updated) return res.status(403).json({ error: 'workspace_access_denied' });
    return res.json(updated);
  }
  res.json(await getConversationHandoff(req.params));
}));

router.put('/:brandId/:channel/:customerId/assignment',
  (_req, res, next) => isWorkspaceTeamMode() ? next() : res.sendStatus(404),
  validateHandoff, requireWorkspacePermission("conversation.assign"), asyncHandler(async (req, res) => {
    const assigneeId = req.body?.assigneeId;
    if (assigneeId !== null && (typeof assigneeId !== 'string' || !assigneeId.trim() || assigneeId.length > 200)) {
      return res.status(400).json({ error: 'invalid_assignee' });
    }
    const assigned = await assignConversation({ ...req.params, actorId: req.auth.userId, assigneeId });
    if (!assigned) return res.status(403).json({ error: 'assignment_unavailable' });
    return res.status(204).end();
  })
);

module.exports = router;
