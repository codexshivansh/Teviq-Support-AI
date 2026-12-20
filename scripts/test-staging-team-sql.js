const { spawn } = require("node:child_process");
const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { parse } = require("dotenv");
const { isBillingTestDatabaseConfigured } = require("../config/env");

function stagingConnection() {
  const env = parse(readFileSync(join(__dirname, "../.env.staging")));
  const project = "eqhuiejxacgjmgrbubgw";
  if (!isBillingTestDatabaseConfigured(env) || new URL(env.SUPABASE_URL).origin !== `https://${project}.supabase.co`) {
    throw new Error("The isolated Teviq staging project is required.");
  }
  const db = new URL(env.DATABASE_URL);
  const user = decodeURIComponent(db.username);
  const direct = db.hostname === `db.${project}.supabase.co`;
  const pooler = db.hostname.endsWith(".pooler.supabase.com") && user.endsWith(`.${project}`);
  if (!["postgres:", "postgresql:"].includes(db.protocol) || (!direct && !pooler)) {
    throw new Error("The database connection must match the isolated staging project.");
  }
  return {
    PATH: process.env.PATH,
    PGHOST: db.hostname,
    PGPORT: db.port || "5432",
    PGDATABASE: db.pathname.slice(1),
    PGUSER: user,
    PGPASSWORD: decodeURIComponent(db.password),
    PGSSLMODE: "require",
    PGCONNECT_TIMEOUT: "10"
  };
}

function rollbackFixture(name) {
  const sql = readFileSync(join(__dirname, name), "utf8");
  const transaction = /^(?:begin|rollback)[ \t]*;[ \t]*$/gim;
  const boundaries = sql.match(transaction);
  if (boundaries && (boundaries.length !== 2 || !/^begin/i.test(boundaries[0]) || !/^rollback/i.test(boundaries[1]))) {
    throw new Error(`Unexpected transaction boundaries in ${name}.`);
  }
  if (/^\s*(?:commit|end\s+transaction|prepare\s+transaction)\b[^\n]*;/im.test(sql) ||
      /^\s*\\(?!set ON_ERROR_STOP on\s*$)/im.test(sql)) {
    throw new Error(`Expected a rollback-only fixture in ${name}.`);
  }
  return `\\echo Running ${name}
begin;
set local lock_timeout = '5s';
set local statement_timeout = '15s';
${sql.replace(transaction, "")}
rollback;
\\echo Passed ${name}`;
}

function main() {
  const env = stagingConnection();
  const fixtures = readdirSync(__dirname)
    .filter(name => /^test-(?:platform|workspace)-[a-z0-9-]+\.sql$/.test(name))
    .sort();
  if (!fixtures.length) throw new Error("No Team SQL fixtures found.");
  const input = fixtures.map(rollbackFixture).join("\n") + "\n";
  const psql = spawn("psql", ["-X", "-w", "-q", "-v", "ON_ERROR_STOP=1"], {
    env, stdio: ["pipe", "inherit", "pipe"], timeout: 180000
  });
  let errors = "";
  psql.stderr.setEncoding("utf8").on("data", chunk => { errors += chunk; });
  psql.stdin.on("error", error => { if (error.code !== "EPIPE") console.error(error.code); });
  psql.on("error", error => {
    console.error(`Could not run psql (${error.code}).`);
    process.exitCode = 1;
  });
  psql.on("close", (code, signal) => {
    if (errors) console.error(env.PGPASSWORD ? errors.replaceAll(env.PGPASSWORD, "[redacted]").trimEnd() : errors.trimEnd());
    if (code === 0) console.log(`Passed ${fixtures.length} isolated Team SQL fixtures.`);
    else {
      console.error(`Staging Team SQL run stopped (${signal || code}).`);
      process.exitCode = 1;
    }
  });
  psql.stdin.end(input);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { stagingConnection };
