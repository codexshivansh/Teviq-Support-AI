const express = require("express");
const { handleChat } = require("../controllers/chat.controller");
const { requireClerkAuth } = require("../middleware/clerkAuth.middleware");
const { isWorkspaceTeamMode, requireWorkspacePermission } = require("../middleware/workspacePermission.middleware");
const { asyncHandler } = require("../middleware/asyncHandler");

const router = express.Router();

router.post("/", asyncHandler(handleChat));

router.post("/playground", (req, res, next) => {
  if (!isWorkspaceTeamMode()) return res.sendStatus(404);
  next();
}, requireClerkAuth, (req, res, next) => {
  // Authorize the same canonical ID that the chat controller processes.
  const brandId = req.body?.brandId;
  if (typeof brandId !== "string" || !/^[a-z0-9-]+$/.test(brandId)) {
    return res.status(400).json({ error: "invalid_workspace_id" });
  }
  req.body = { ...req.body, brand_id: brandId };
  next();
}, requireWorkspacePermission("workspace.settings", {
  workspaceFrom: req => req.body.brandId
}), asyncHandler(handleChat));

module.exports = router;
