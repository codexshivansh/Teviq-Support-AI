const express = require("express");
const { getAnalytics } = require("../controllers/analytics.controller");
const { asyncHandler } = require("../middleware/asyncHandler");
const { requireWorkspacePermission } = require("../middleware/workspacePermission.middleware");
const wallet = require("../services/walletRead.service");

const router = express.Router();
const requireAnalyticsRead = requireWorkspacePermission("analytics.read");

router.get("/:brandId", requireAnalyticsRead, asyncHandler(getAnalytics));
router.get("/:brandId/credit-usage", (req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  if (!wallet.creditReadEnabled()) return res.sendStatus(404);
  next();
}, requireAnalyticsRead, async (req, res) => {
  try {
    const usage = await wallet.sharedCreditUsage({
      brandId: req.params.brandId, userId: req.auth.userId, from: req.query.from, to: req.query.to
    });
    return res.json({ usage });
  } catch (error) {
    if (error.message === "workspace_access_denied") return res.status(403).json({ error: "workspace_access_denied" });
    if (error.message === "subscription_not_found") return res.sendStatus(404);
    if (error.message === "invalid_date_range") return res.status(400).json({ message: "Choose a valid range of up to 93 days." });
    return res.status(503).json({ message: "Credit usage is unavailable. Try a shorter range." });
  }
});

module.exports = router;
