const { randomUUID } = require("node:crypto");
const { isBillingTestDatabaseConfigured } = require("../config/env");
const vectorStore = require("./vectorStore.service");
const { deleteDocument } = require("./knowledgeFileStorage.service");

function createWorkspaceKnowledgeFileCleanup({
  claim = vectorStore.claimWorkspaceKnowledgeFileCleanup,
  finish = vectorStore.finishWorkspaceKnowledgeFileCleanup,
  remove = deleteDocument,
  report = console.error
} = {}) {
  let running = false;

  return async function drain() {
    if (running) return;
    running = true;
    try {
      for (let count = 0; count < 5; count++) {
        const lease = randomUUID();
        const item = await claim(lease);
        if (!item) break;

        let removed = true;
        try {
          await remove(item);
        } catch {
          removed = false;
        }
        const saved = await finish({ ...item, lease, removed });
        if (!saved || !removed) report("[workspace-knowledge] File cleanup will be retried.");
      }
    } catch {
      report("[workspace-knowledge] File cleanup queue unavailable.");
    } finally {
      running = false;
    }
  };
}

function startWorkspaceKnowledgeFileCleanup(env = process.env) {
  if (env.NODE_ENV !== "staging" || env.WORKSPACE_TEAM_STAGING_ENABLED !== "true"
    || env.SUPABASE_URL !== "https://eqhuiejxacgjmgrbubgw.supabase.co"
    || !isBillingTestDatabaseConfigured(env) || !env.SUPABASE_SERVICE_ROLE_KEY) return () => {};

  const drain = createWorkspaceKnowledgeFileCleanup();
  void drain();
  const timer = setInterval(() => void drain(), 60000);
  timer.unref();
  return () => clearInterval(timer);
}

module.exports = { createWorkspaceKnowledgeFileCleanup, startWorkspaceKnowledgeFileCleanup };
