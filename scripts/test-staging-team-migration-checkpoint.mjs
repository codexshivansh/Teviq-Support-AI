import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  forwardMigrationsInDiff, readMigrationCheckpoint, verifiedMigrationCheckpoint
} from './staging-team-migration-checkpoint.mjs';

const version = '20261221050007';
const migration = `supabase/migrations/${version}_credit_reservations.sql`;
const diff = (...entries) => [...entries.flat(), ''].join('\0');

test('only supporting files and added forward migrations may differ from the deployed service', () => {
  assert.deepEqual(forwardMigrationsInDiff(diff(
    ['M', 'docs/TEVIQ_MASTER_TRACKER.md'], ['M', 'scripts/staging-resend-simulator.js'],
    ['M', 'scripts/test-platform-team.js'], ['A', migration]
  )), [version]);
  assert.deepEqual(forwardMigrationsInDiff(''), []);
  for (const [status, file] of [
    ['M', migration], ['D', migration], ['A', 'supabase/migrations/0100_old.sql'],
    ['M', 'server.js'], ['M', 'routes/platformTeam.routes.js'], ['A', 'scripts/billing-worker.js'],
    ['M', 'package-lock.json'], ['A', 'supabase/functions/example/index.ts']
  ]) {
    assert.throws(() => forwardMigrationsInDiff(diff([status, file])), /Pinned Render revision differs/);
  }
  assert.throws(() => forwardMigrationsInDiff('M\0'), /one path per/);
});

test('a forward schema difference requires exact deployed history via a trusted staging connection', () => {
  const applied = { currentVersion: version, recorded: 217, versionOnly: [], pending: [] };
  assert.deepEqual(verifiedMigrationCheckpoint(applied, [version]), { version, recorded: 217 });
  assert.throws(() => verifiedMigrationCheckpoint({ ...applied, pending: ['pending.sql'] }, [version]), /pending/);
  assert.throws(() => verifiedMigrationCheckpoint({ ...applied, versionOnly: [version] }, [version]), /recorded SQL/);
  assert.throws(() => verifiedMigrationCheckpoint(applied, ['20261222000000']), /recorded SQL/);
  assert.throws(() => readMigrationCheckpoint([version]), /TEVIQ_QA_STAGING_CA_FILE/);
  assert.equal(readMigrationCheckpoint([]), null);
});
