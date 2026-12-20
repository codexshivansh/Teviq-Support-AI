const { spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { parseArgs } = require("node:util");
const { stagingConnection } = require("./test-staging-team-sql");

function main() {
  const { values } = parseArgs({ options: { "ca-file": { type: "string" } } });
  const approvedOwner = process.env.TEVIQ_APPROVED_STAGING_OWNER ?? "";
  if (!values["ca-file"] || (approvedOwner && !/^user_[a-zA-Z0-9]+$/.test(approvedOwner))) {
    throw new Error("Supply --ca-file and, to verify official provenance, set TEVIQ_APPROVED_STAGING_OWNER from the private approval record.");
  }

  const result = spawnSync("psql", ["-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1"], {
    input: readFileSync(join(__dirname, "audit-staging-workspace-ownership.sql"), "utf8"),
    env: {
      ...stagingConnection(),
      PGSSLMODE: "verify-full",
      PGSSLROOTCERT: resolve(values["ca-file"]),
      TEVIQ_APPROVED_STAGING_OWNER: approvedOwner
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
