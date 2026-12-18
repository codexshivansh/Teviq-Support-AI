const { createClient } = require("@supabase/supabase-js");
const { isBillingTestDatabaseConfigured } = require("../config/env");
const { isWorkspaceTeamMode } = require("../middleware/workspacePermission.middleware");

function workspaceChannelStore() {
  if (!isBillingTestDatabaseConfigured(process.env, { allowLoopback: true }) ||
      !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw Object.assign(new Error("Workspace ownership could not be verified."), {
      code: "workspace_access_unavailable", statusCode: 503
    });
  }
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
}

async function assertCanConnectWorkspaceChannel(brandId, actorId) {
  if (!isWorkspaceTeamMode()) return;

  const db = workspaceChannelStore();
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

async function disconnectWorkspaceTeamChannel(brandId, actorId, channel) {
  const { data, error } = await workspaceChannelStore().rpc("disconnect_workspace_team_channel", {
    p_brand_id: brandId, p_actor: actorId, p_channel: channel
  });
  if (error) throw Object.assign(new Error("Channel disconnect could not be verified."), {
    code: "workspace_access_unavailable", statusCode: 503
  });
  return data === true;
}

async function connectWorkspaceTeamChannel(brandId, actorId, channel, connection) {
  const { data, error } = await workspaceChannelStore().rpc("connect_workspace_team_channel", {
    p_brand_id: brandId, p_actor: actorId, p_channel: channel, p_connection: connection
  });
  if (error) {
    const conflict = error.code === "PT409" || error.code === "23505";
    throw Object.assign(new Error(conflict
      ? "This workspace or provider account already has a conflicting connection."
      : "The workspace connection could not be saved."), {
      code: error.code === "PT409" ? error.message : conflict ? "channel_connection_conflict" : "workspace_access_unavailable",
      statusCode: conflict ? 409 : 503
    });
  }
  if (!data) {
    throw Object.assign(new Error("Only the current workspace owner can connect a channel."), {
      code: "workspace_access_denied", statusCode: 403
    });
  }
  return data;
}

module.exports = { assertCanConnectWorkspaceChannel, disconnectWorkspaceTeamChannel, connectWorkspaceTeamChannel };
