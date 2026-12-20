const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { bootstrapTransaction } = require('./provision-staging-platform-owner');

const psqlOptions = ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1'];

function localCommand(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 20000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

function query(input, env) {
  const result = spawnSync('psql', psqlOptions, { input, env, encoding: 'utf8', timeout: 20000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function attempt(env) {
  return new Promise((resolve, reject) => {
    const child = spawn('psql', psqlOptions, { env, stdio: ['pipe', 'pipe', 'pipe'], timeout: 20000 });
    let output = '';
    let error = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { error += chunk; });
    child.stdin.on('error', reject);
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) resolve(output.trim());
      else reject(new Error(`Local psql stopped (${signal || code}): ${error}`));
    });
    child.stdin.end(bootstrapTransaction(true));
  });
}

async function main() {
  // Keep the socket path short for Unix-domain socket limits on macOS.
  const directory = mkdtempSync('/tmp/tq-owner-');
  const data = join(directory, 'data');
  const env = { PATH: process.env.PATH, PGHOST: directory, PGPORT: '5432', PGDATABASE: 'postgres',
    PGUSER: 'teviq_rehearsal_owner' };
  let running = false;
  try {
    localCommand('initdb', ['-D', data, '-A', 'trust', '-U', env.PGUSER, '--no-locale']);
    localCommand('pg_ctl', ['-D', data, '-l', join(directory, 'postgres.log'), '-o',
      `-k ${directory} -c listen_addresses=''`, '-w', 'start']);
    running = true;
    const source = readFileSync(join(__dirname, '../supabase/migrations/20261218162622_team_access_foundation.sql'), 'utf8');
    const start = source.indexOf('create table public.platform_team_members');
    const end = source.indexOf('create table public.platform_team_workspace_scopes');
    assert.ok(start >= 0 && end > start, 'Expected the committed Platform membership foundation.');
    query('create role anon; create role authenticated; create role service_role;\n' + source.slice(start, end), env);
    const first = { ...env, TEVIQ_BOOTSTRAP_OWNER: 'user_RehearsalFirst',
      TEVIQ_BOOTSTRAP_VERIFIER: 'fixture-operator', TEVIQ_BOOTSTRAP_APPROVAL: 'G2-01/rehearsal-first' };
    const second = { ...first, TEVIQ_BOOTSTRAP_OWNER: 'user_RehearsalSecond',
      TEVIQ_BOOTSTRAP_APPROVAL: 'G2-01/rehearsal-second' };
    assert.equal(query(bootstrapTransaction(false), first), 'inserted');
    assert.equal(query('select count(*) from public.platform_team_members', env), '0');

    query(`insert into public.platform_team_members
      values ('user_OldStaff','support_staff','removed','fixture','earlier-record',clock_timestamp())`, env);
    assert.equal(query(bootstrapTransaction(false), first), 'platform-membership-exists');
    assert.equal(query("select count(*) from public.platform_team_members where status = 'removed'", env), '1');
    query('truncate public.platform_team_members', env);

    const attempts = await Promise.allSettled([attempt(first), attempt(second)]);
    const results = attempts.map(result => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
    assert.deepEqual([...results].sort(), ['inserted', 'platform-membership-exists']);
    const approved = results[0] === 'inserted' ? first : second;
    assert.equal(query(bootstrapTransaction(true), approved), 'already-provisioned');
    assert.equal(query(bootstrapTransaction(true), { ...approved, TEVIQ_BOOTSTRAP_APPROVAL: 'other-record' }),
      'platform-membership-exists');
    assert.equal(query(`select count(*) from public.platform_team_members
      where role = 'platform_owner' and status = 'active'`, env), '1');
    assert.equal(query(`select count(*) from (values ('anon'), ('authenticated'), ('service_role')) roles(name)
      where has_table_privilege(roles.name, 'public.platform_team_members', 'INSERT')`, env), '0');
    console.log('PASS PostgreSQL first-owner rollback, prior membership guard, concurrent claims, exact retry and role restrictions.');
  } finally {
    if (running) localCommand('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
    rmSync(directory, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
