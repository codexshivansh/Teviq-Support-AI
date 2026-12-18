const express = require("express");
const { getBrandSettings, listBrandsForCurrentUser, updateBrandSettings } = require("../controllers/brands.controller");
const { requireWorkspacePermission } = require("../middleware/workspacePermission.middleware");
const { asyncHandler } = require("../middleware/asyncHandler");

const router = express.Router();
const manageSettings = requireWorkspacePermission("workspace.settings");

router.get("/", asyncHandler(listBrandsForCurrentUser));
router.get("/:brandId/settings", manageSettings, asyncHandler(getBrandSettings));
router.patch("/:brandId/settings", manageSettings, asyncHandler(updateBrandSettings));

module.exports = router;
