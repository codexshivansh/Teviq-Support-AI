const express = require("express");
const { handleChat, openWidgetSession } = require("../controllers/chat.controller");
const { requireClerkAuth } = require("../middleware/clerkAuth.middleware");
const { isWorkspaceTeamMode, requireWorkspacePermission } = require("../middleware/workspacePermission.middleware");
const { asyncHandler } = require("../middleware/asyncHandler");

const router = express.Router();
const playgroundAccess = requireWorkspacePermission("workspace.settings", {
  workspaceFrom: req => req.params.brandId ?? req.body?.brandId
});

router.post("/", asyncHandler(handleChat));
router.post("/session", asyncHandler(openWidgetSession));

function playgroundEnabled(_req, res, next) {
  res.set("Cache-Control", "private, no-store");
  if (!isWorkspaceTeamMode()) return res.sendStatus(404);
  return next();
}

function validatePlaygroundRequest(req, res, next) {
  const brandId = req.params.brandId ?? req.body?.brandId;
  if (typeof brandId !== "string" || !/^[a-z0-9-]{1,200}$/.test(brandId)) {
    return res.status(400).json({ error: "invalid_workspace_id" });
  }
  if (req.auth?.sessionType !== "clerk" || !req.auth.userId || !req.auth.sessionId) {
    return res.status(403).json({ error: "workspace_access_denied" });
  }
  return next();
}

router.get("/playground/:brandId/access", playgroundEnabled, requireClerkAuth,
  validatePlaygroundRequest, playgroundAccess, (_req, res) => res.status(204).end());

router.post("/playground", playgroundEnabled, requireClerkAuth, validatePlaygroundRequest, playgroundAccess,
  asyncHandler((req, res, next) => {
    // Use the same canonical workspace ID for authorization and conversation processing.
    req.body = { ...req.body, brand_id: req.body.brandId };
    async function checkAccess() {
      if (req.aborted || res.destroyed) return false;
      let allowed = false;
      await playgroundAccess(req, res, () => { allowed = true; });
      return allowed;
    }
    return handleChat(req, res, next, { playground: checkAccess });
  }));

module.exports = router;
