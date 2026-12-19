const express = require("express");
const { createClient } = require("@supabase/supabase-js");
const {
  uploadKnowledgeDocument,
  listKnowledgeDocuments,
  getKnowledgeDocumentText,
  saveTextDocument,
  deleteKnowledgeDocument,
  retrieveKnowledgeForDebug,
  listPolicies,
  createPolicy,
  updatePolicy,
  deletePolicy,
  listFaqs,
  createFaq,
  updateFaq,
  deleteFaq
} = require("../controllers/knowledge.controller");
const { knowledgeUpload } = require("../knowledge/upload.service");
const { asyncHandler } = require("../middleware/asyncHandler");
const { isWorkspaceTeamMode, requireWorkspacePermission, workspaceRoleAllows } = require("../middleware/workspacePermission.middleware");

const router = express.Router();
const readKnowledge = requireWorkspacePermission("knowledge.read");
const writeKnowledge = requireWorkspacePermission("knowledge.write");

router.post(
  "/:brandId/upload",
  writeKnowledge,
  knowledgeUpload.single("document"),
  asyncHandler(uploadKnowledgeDocument)
);
router.get("/:brandId/access",
  (_req, res, next) => isWorkspaceTeamMode() ? next() : res.sendStatus(404),
  readKnowledge, asyncHandler(async (req, res) => {
    if (req.query.view !== "capabilities") return res.status(204).end();
    const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
    const { data: role, error } = await db.rpc("workspace_team_operational_role", {
      p_user_id: req.auth.userId, p_brand_id: req.params.brandId
    }).abortSignal(AbortSignal.timeout(6000));
    if (error) return res.status(503).json({ error: "workspace_access_unavailable" });
    if (!role) return res.status(403).json({ error: "workspace_access_denied" });
    return res.json({ canWrite: workspaceRoleAllows("knowledge.write", role) });
  }));
router.get("/:brandId/documents", readKnowledge, asyncHandler(listKnowledgeDocuments));
router.post("/:brandId/documents", writeKnowledge, asyncHandler(saveTextDocument));
router.get("/:brandId/documents/:documentId", readKnowledge, asyncHandler(getKnowledgeDocumentText));
router.put("/:brandId/documents/:documentId", writeKnowledge, asyncHandler(saveTextDocument));
router.delete("/:brandId/documents/:documentId", writeKnowledge, asyncHandler(deleteKnowledgeDocument));
router.get("/:brandId/policies", readKnowledge, asyncHandler(listPolicies));
router.post("/:brandId/policies", writeKnowledge, asyncHandler(createPolicy));
router.put("/:brandId/policies/:policyId", writeKnowledge, asyncHandler(updatePolicy));
router.delete("/:brandId/policies/:policyId", writeKnowledge, asyncHandler(deletePolicy));
router.get("/:brandId/faqs", readKnowledge, asyncHandler(listFaqs));
router.post("/:brandId/faqs", writeKnowledge, asyncHandler(createFaq));
router.put("/:brandId/faqs/:faqId", writeKnowledge, asyncHandler(updateFaq));
router.delete("/:brandId/faqs/:faqId", writeKnowledge, asyncHandler(deleteFaq));
router.post("/:brandId/retrieve", readKnowledge, asyncHandler(retrieveKnowledgeForDebug));

module.exports = router;
