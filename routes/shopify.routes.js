const express = require("express");
const {
  connect,
  disconnect,
  getStatus,
  syncBrand,
  getProducts
} = require("../controllers/shopify.controller");
const { asyncHandler } = require("../middleware/asyncHandler");
const { requireWorkspacePermission } = require("../middleware/workspacePermission.middleware");

const router = express.Router();

router.get("/:brandId/status", requireWorkspacePermission("channels.status"), asyncHandler(getStatus));
router.post("/:brandId/connect", requireWorkspacePermission("channels.manage"), asyncHandler(connect));
router.delete("/:brandId/connection", requireWorkspacePermission("channels.manage"), asyncHandler(disconnect));
router.post("/:brandId/sync", requireWorkspacePermission("workspace.settings"), asyncHandler(syncBrand));
router.get("/:brandId/products", requireWorkspacePermission("channels.status"), asyncHandler(getProducts));

module.exports = router;
