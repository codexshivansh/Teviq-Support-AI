import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { stagingConnection } from './test-staging-team-sql.js';
import { readStagingPlan } from './check-staging-migration-plan.js';

const migration = /^supabase\/migrations\/(\d{14})_[a-z0-9_]+\.sql$/;
const acceptanceFiles = new Set([
  'scripts/check-staging-credit-migration.sql',
  'scripts/staging-resend-simulator.js',
  'scripts/staging-team-migration-checkpoint.mjs',
  'scripts/staging-team-preview.mjs'
]);

export function forwardMigrationsInDiff(diff) {
  if (!diff) return [];
  const entries = diff.split('\0');
  assert.equal(entries.pop(), '', 'Expected a NUL-delimited Git diff.');
  assert.equal(entries.length % 2, 0, 'Expected one path per Git diff status.');
  const versions = [];
  for (let i = 0; i < entries.length; i += 2) {
    const [status, path] = [entries[i], entries[i + 1]];
    assert.match(status, /^[AMD]$/, 'Unexpected status in the pinned Render diff.');
    if (path.startsWith('docs/') || acceptanceFiles.has(path) ||
        /^scripts\/test-[a-z0-9-]+\.(?:js|mjs|py|sql)$/.test(path)) continue;
    const added = status === 'A' && migration.exec(path);
    assert.ok(added, `Pinned Render revision differs from the checkout at ${path}.`);
    versions.push(added[1]);
  }
  return versions.sort();
}

export function verifiedMigrationCheckpoint(report, versions) {
  assert.deepEqual(report.pending, [], 'Isolated Supabase still has pending migrations.');
  assert.ok(versions.every(version => version <= report.currentVersion && !report.versionOnly.includes(version)),
    'Each added migration requires recorded SQL on isolated Supabase.');
  return { version: report.currentVersion, recorded: report.recorded };
}

export function readMigrationCheckpoint(versions, caFile) {
  if (!versions.length && !caFile) return null;
  assert.ok(caFile, 'Set TEVIQ_QA_STAGING_CA_FILE to verify the independent Supabase rollout.');
  const connection = { ...stagingConnection(), PGSSLMODE: 'verify-full', PGSSLROOTCERT: resolve(caFile) };
  // The planner verifies the recorded statements against the complete forward
  // history and rejects untracked or missing migrations before returning.
  return verifiedMigrationCheckpoint(readStagingPlan(connection).report, versions);
}
