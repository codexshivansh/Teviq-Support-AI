const express = require("express");
const { getAnalytics } = require("../controllers/analytics.controller");
const { asyncHandler } = require("../middleware/asyncHandler");
const { requireWorkspacePermission } = require("../middleware/workspacePermission.middleware");

const router = express.Router();

router.get("/:brandId", requireWorkspacePermission("analytics.read"), asyncHandler(getAnalytics));

module.exports = router;
