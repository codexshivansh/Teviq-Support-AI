const express = require("express");
const { getConversations } = require("../controllers/conversations.controller");
const { asyncHandler } = require("../middleware/asyncHandler");
const { requireWorkspacePermission, isWorkspaceTeamMode } = require("../middleware/workspacePermission.middleware");
const { getConversationHandoff, getWorkspaceConversationHandoff, setConversationHandoff, assignConversation,
  listConversationAssignees } = require('../services/conversationHandoff.service');

const router = express.Router();
const readConversation = requireWorkspacePermission("conversation.read");
const manageAssignment = requireWorkspacePermission("conversation.assign");
function requireTeamMode(_req, res, next) {
  return isWorkspaceTeamMode() ? next() : res.sendStatus(404);
}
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
  if (isWorkspaceTeamMode()) {
    const handoff = await getWorkspaceConversationHandoff({ ...req.params, actorId: req.auth.userId });
    if (!handoff) return res.status(403).json({ error: 'workspace_access_denied' });
    return res.json(handoff);
  }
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

router.get('/:brandId/assignees', requireTeamMode, manageAssignment, asyncHandler(async (req, res) => {
  const assignees = await listConversationAssignees({
    brandId: req.params.brandId, actorId: req.auth.userId
  });
  if (!Array.isArray(assignees)) return res.status(403).json({ error: 'workspace_access_denied' });
  return res.json({ assignees });
}));

router.put('/:brandId/:channel/:customerId/assignment',
  requireTeamMode, validateHandoff, manageAssignment, asyncHandler(async (req, res) => {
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
