const { createClient } = require("@supabase/supabase-js");
const { isBillingTestDatabaseConfigured } = require("../config/env");
const { isWorkspaceTeamMode } = require("../middleware/workspacePermission.middleware");

async function assertCanConnectWorkspaceChannel(brandId, actorId) {
  if (!isWorkspaceTeamMode()) return;

  if (!isBillingTestDatabaseConfigured(process.env, { allowLoopback: true }) ||
      !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw Object.assign(new Error("Workspace ownership could not be verified."), {
      code: "workspace_access_unavailable", statusCode: 503
    });
  }

  const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  const { data, error } = await db.rpc("workspace_team_role", {
    p_brand_id: brandId, p_user_id: actorId
  });
  if (error) {
    throw Object.assign(new Error("Workspace ownership could not be verified."), {
      code: "workspace_access_unavailable", statusCode: 503
    });
  }

  if (data !== "owner") {
    throw Object.assign(new Error("Only the current workspace owner can connect a channel."), {
      code: "workspace_access_denied", statusCode: 403
    });
  }
}

module.exports = { assertCanConnectWorkspaceChannel };
