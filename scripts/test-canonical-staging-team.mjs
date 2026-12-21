import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { previewHost, stagingBackend } from './staging-team-preview.mjs';
import { forwardMigrationsInDiff, readMigrationCheckpoint } from './staging-team-migration-checkpoint.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const projectId = 'prj_u45HMzejXq4IzIqDykaV7dLUQewm';
const dashboard = process.env.TEVIQ_QA_DASHBOARD_CHECKOUT;
const token = process.env.VERCEL_OIDC_TOKEN;
const shaPattern = /^[a-f0-9]{40}$/;
const deploymentId = /^dpl_[a-zA-Z0-9]+$/;
const immutableHost = /^teviq-support-ai-dashboard-[a-z0-9]+-teviq-ai\.vercel\.app$/;

const scenarios = new Map([
  ['platform:restrictions', ['platform-permissions']],
  ['platform:support-activity', ['platform-permissions', '--activity']],
  ['platform:subscription-ledger', ['platform-permissions', '--finance']],
  ['platform:wallet-refund-delegation', ['platform-permissions', '--wallet-refund-delegation']],
  ['platform:wallet-ledger', ['platform-permissions', '--wallet-ledger']],
  ['platform:funded-usage', ['platform-permissions', '--funded-usage']],
  ['platform:scope-expiry', ['platform-permissions', '--scope-expiry']],
  ['platform:assistant', ['platform-permissions', '--assistant']],
  ['platform:owner-transfer', ['platform-permissions', '--transfer-audit', '--billing-review-revocation']],
  ['platform:authority-separation', ['platform-permissions', '--authority-separation']],
  ['platform:staff-removal', ['platform-permissions', '--staff-removal']],
  ['platform:staff-invitation', ['platform-permissions', '--staff-invitation']],
  ['platform:invitation-delegation', ['platform-permissions', '--invitation-delegation']],
  ['platform:retry-dispatch', ['platform-permissions', '--retry-dispatch']],
  ['customer:assistant', ['customer-assistant-settings']],
  ['customer:invitation-history', ['customer-assistant-settings', '--invitation-history']],
  ['customer:invitation-permissions', ['customer-assistant-settings', '--invitation-permissions']],
  ['customer:knowledge-roles', ['customer-assistant-settings', '--knowledge-access']],
  ['customer:structured-knowledge', ['customer-assistant-settings', '--structured-knowledge']],
  ['customer:knowledge-documents', ['customer-assistant-settings', '--knowledge-documents']],
  ['customer:owner-access', ['customer-assistant-settings', '--owner-panel-revocation']],
  ['customer:inbox-revocation', ['customer-assistant-settings', '--conversation-revocation']],
  ['customer:analytics-revocation', ['customer-assistant-settings', '--analytics-revocation']],
  ['customer:delivery-review', ['customer-assistant-settings', '--delivery-review']],
  ['customer:billing-owner', ['customer-assistant-settings', '--billing-owner-revocation']],
  ['customer:billing-retention-owner', ['customer-assistant-settings', '--billing-retention-owner']],
  ['customer:playground', ['customer-assistant-settings', '--playground-revocation']],
  ['customer:member-removal', ['customer-assistant-settings', '--member-removal']],
  ['customer:downgrade-seats', ['customer-assistant-settings', '--downgrade-seats']],
  ['customer:transfer-nominee', ['customer-assistant-settings', '--transfer-nominee']]
]);

function revision(directory) {
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000
  }).trim();
  assert.match(sha, shaPattern);
  return sha;
}

function backendCheckpoint() {
  const current = revision(repo);
  const deployed = process.env.TEVIQ_QA_EXPECTED_RENDER_REVISION || current;
  assert.match(deployed, shaPattern);
  if (deployed === current) return { deployed, migrations: [] };

  const options = { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 };
  execFileSync('git', ['merge-base', '--is-ancestor', deployed, current], options);
  const changes = execFileSync('git', ['diff', '--name-status', '--no-renames', '-z', deployed, current], options);
  const migrations = forwardMigrationsInDiff(changes);
  if (migrations.length) {
    assert.equal(execFileSync('git', ['status', '--porcelain', '--untracked-files=no', '--', 'supabase/migrations'], options),
      '', 'Commit the migration files before verifying the isolated database checkpoint.');
  }
  return { deployed, migrations };
}

function readDeployment() {
  const result = execFileSync('npm', [
    'exec', '--offline', '--package=vercel@69.6.0', '--', 'vercel', 'api',
    '/v13/deployments/' + previewHost + '?withGitRepoInfo=true', '--scope', 'teviq-ai', '--raw'
  ], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30000, maxBuffer: 1048576 });
  const { id, projectId: project, target, readyState, alias, url, gitSource } = JSON.parse(result);
  assert.ok(project === projectId && (target === null || target === 'preview') && readyState === 'READY' &&
    deploymentId.test(id) && immutableHost.test(url) && alias?.includes(previewHost) &&
    gitSource?.type === 'github' && gitSource.ref === 'staging' && shaPattern.test(gitSource.sha),
  'Vercel must return the ready, Git-backed Teviq staging Preview for the canonical alias.');
  return { id, url, sha: gitSource.sha };
}

async function entryModule(host) {
  const response = await fetch('https://' + host, {
    headers: { 'x-vercel-trusted-oidc-idp-token': token },
    redirect: 'error', signal: AbortSignal.timeout(12000)
  });
  assert.ok(response.ok && response.headers.get('content-type')?.includes('text/html'),
    'Preview must serve the dashboard document using the staging OIDC token.');
  const html = await response.text();
  const asset = html.match(/<script\b[^>]*\bsrc="(\/assets\/index-[A-Za-z0-9_-]+\.js)"/)?.[1];
  assert.ok(asset, 'The protected Preview did not serve an entry module.');
  return asset;
}

async function verifyCheckpoint(expected, pinned) {
  const preview = readDeployment();
  assert.equal(preview.sha, expected.dashboard,
    `The canonical Preview serves ${preview.sha.slice(0, 12)}. Expected dashboard ${expected.dashboard.slice(0, 12)}.`);
  if (pinned) assert.equal(preview.id, pinned.id, 'The canonical Preview deployment changed during acceptance.');
  const [aliasAsset, buildAsset, backend] = await Promise.all([
    entryModule(previewHost),
    entryModule(preview.url),
    fetch(stagingBackend + '/health', { redirect: 'error', signal: AbortSignal.timeout(12000) })
  ]);
  assert.equal(aliasAsset, buildAsset, 'The canonical hostname did not serve the pinned deployment asset.');
  if (pinned) assert.equal(aliasAsset, pinned.asset, 'The served dashboard asset changed.');
  assert.ok(backend.ok, 'Render did not return healthy staging runtime evidence.');
  const health = await backend.json();
  assert.ok(health.ok && health.service === 'teviq-support-ai-backend' && health.environment === 'staging',
    'The hosted browser scenarios require the isolated Render staging backend.');
  const servedRevision = typeof health.revision === 'string' && shaPattern.test(health.revision)
    ? health.revision.slice(0, 12) : 'an unknown revision';
  assert.equal(health.revision, expected.backend,
    `Render serves ${servedRevision}. Expected backend ${expected.backend.slice(0, 12)}.`);
  return { id: preview.id, asset: aliasAsset };
}

async function runScenario(name, asset) {
  const [harness, ...args] = scenarios.get(name);
  const flags = harness === 'platform-permissions' ? ['--hosted', '--browser'] : [];
  const entry = resolve(repo, 'scripts/test-staging-' + harness + '.mjs');
  const child = spawn(process.execPath, [entry, ...flags, ...args], {
    cwd: repo, env: { ...process.env, TEVIQ_QA_EXPECTED_PREVIEW_ASSET: asset }, stdio: 'inherit'
  });
  await new Promise((resolveRun, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolveRun();
      else reject(new Error(`Hosted scenario ${name} exited with ${signal ?? code}.`));
    });
  });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--list') {
    for (const name of scenarios.keys()) console.log(name);
    return;
  }
  assert.ok(dashboard && token, 'Use a dashboard checkout and its staging Preview OIDC environment.');
  const checkOnly = args.length === 1 && args[0] === '--check-only';
  assert.ok(checkOnly || (args.every(name => scenarios.has(name)) && new Set(args).size === args.length),
    'Use --check-only, --list or one or more distinct scenario names.');
  const { deployed, migrations } = backendCheckpoint();
  const expected = { dashboard: revision(dashboard), backend: deployed };
  const verifyMigrations = () => readMigrationCheckpoint(migrations, process.env.TEVIQ_QA_STAGING_CA_FILE);
  const database = verifyMigrations();
  const pinned = await verifyCheckpoint(expected);
  console.log(JSON.stringify({ ...expected, deployment: pinned.id, asset: pinned.asset, database }));
  if (checkOnly) return;
  const selected = args.length ? args : [...scenarios.keys()];
  for (const name of selected) {
    console.log('Running ' + name);
    await runScenario(name, pinned.asset);
    await verifyCheckpoint(expected, pinned);
    console.log('Passed ' + name + ' on ' + pinned.id);
  }
  assert.deepEqual(verifyMigrations(), database, 'Isolated Supabase migration history changed during acceptance.');
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Canonical Preview acceptance failed.');
  process.exitCode = 1;
});
