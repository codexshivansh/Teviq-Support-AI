const { createCipheriv, randomBytes } = require("node:crypto");
const { isBillingTestDatabaseConfigured } = require("../config/env");

const stagingRecipient = /^(delivered|bounced|complained)(\+[a-z0-9-]{1,40})?@resend\.dev$/;

function workspaceInvitationEmailConfig(env) {
  const brand = env.WORKSPACE_INVITATION_EMAIL_STAGING_BRAND;
  const recipient = env.WORKSPACE_INVITATION_EMAIL_STAGING_TO;
  const encodedKey = env.WORKSPACE_INVITATION_EMAIL_ENCRYPTION_KEY || "";
  if (env.NODE_ENV !== "staging" || env.WORKSPACE_INVITATION_EMAIL_STAGING_ENABLED !== "true" ||
      env.WORKSPACE_TEAM_STAGING_ENABLED !== "true" || env.BILLING_TEST_ENABLED !== "true" ||
      !isBillingTestDatabaseConfigured(env) || !brand || brand === "teviq" || !stagingRecipient.test(recipient || "") ||
      !/^[A-Za-z0-9+/]{43}=$/.test(encodedKey)) return null;

  const key = Buffer.from(encodedKey, "base64");
  if (key.length !== 32 || key.toString("base64") !== encodedKey) return null;
  return { brand, recipient, key };
}

function encryptInvitationCode(code, tokenHash, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(tokenHash, "hex"));
  const encrypted = Buffer.concat([cipher.update(code, "utf8"), cipher.final()]);
  return {
    version: 1,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: encrypted.toString("base64")
  };
}

module.exports = { workspaceInvitationEmailConfig, encryptInvitationCode };
