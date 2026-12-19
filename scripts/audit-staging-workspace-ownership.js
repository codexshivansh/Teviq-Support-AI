const { spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { parse } = require("dotenv");
const { isBillingTestDatabaseConfigured } = require("../config/env");

function main() {
  const env = parse(readFileSync(join(__dirname, "../.env.staging")));
  if (!isBillingTestDatabaseConfigured(env) || new URL(env.SUPABASE_URL).origin !== "https://eqhuiejxacgjmgrbubgw.supabase.co") {
    throw new Error("The isolated Teviq staging project is required.");
  }
  const projectRef = new URL(env.SUPABASE_URL).hostname.split(".")[0];
  const database = new URL(env.DATABASE_URL);
  const username = decodeURIComponent(database.username);
  const isDirect = database.hostname === `db.${projectRef}.supabase.co`;
  const isPooler = database.hostname.endsWith(".pooler.supabase.com") && username.endsWith(`.${projectRef}`);
  if (!["postgres:", "postgresql:"].includes(database.protocol) || (!isDirect && !isPooler)) {
    throw new Error("The database connection must match the isolated staging project.");
  }

  const result = spawnSync("psql", ["-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1"], {
    input: readFileSync(join(__dirname, "audit-staging-workspace-ownership.sql"), "utf8"),
    env: {
      PATH: process.env.PATH,
      PGHOST: database.hostname,
      PGPORT: database.port || "5432",
      PGUSER: username,
      PGPASSWORD: decodeURIComponent(database.password),
      PGDATABASE: database.pathname.slice(1),
      PGSSLMODE: "require",
      PGCONNECT_TIMEOUT: "10"
    },
    encoding: "utf8",
    timeout: 25000
  });
  if (result.status !== 0) throw new Error("The read-only staging ownership query failed.");
  console.log(JSON.stringify(JSON.parse(result.stdout), null, 2));
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
