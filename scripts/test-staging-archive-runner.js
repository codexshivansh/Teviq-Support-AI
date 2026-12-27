'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { runStagingArchive } = require('./run-staging-archive');

const now = new Date('2026-12-27T02:00:00Z');
const instant = now.getTime() / 1000;
const date = '2026-12-27';
const bucket = 'teviq-staging-backups';
const key = `isolated-staging/${date}.tar`;
const account = 'a'.repeat(32);
const id = 'b'.repeat(32);
const endpoint = `https://${account}.r2.cloudflarestorage.com`;
const subject = '8440f0f1-eff2-484c-b346-50f16ceb3dd6';
const sourceRevision = 'c'.repeat(40);
const storageIssuer = 'https://eqhuiejxacgjmgrbubgw.supabase.co/auth/v1';
const sourceRole = 'teviq_backup_fixture';

function fixtureJwt(claims) {
  const packed = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${packed({ alg: 'HS256', typ: 'JWT' })}.${packed(claims)}.synthetic_signature`;
}

function writer(change = {}, parent = { issuedAt: instant - 10, expiresAt: instant + 4500 }) {
  const jwt = fixtureJwt({ iss: id, sub: account, aud: new URL(endpoint).host, bucket,
    iat: instant, exp: instant + 4500, actions: ['PutObject', 'HeadObject'],
    paths: { prefixPaths: [], objectPaths: [key] }, ...change });
  return { accessKeyId: id, secretAccessKey: createHash('sha256').update(jwt).digest('hex'),
    sessionToken: Buffer.from('jwt/' + jwt).toString('base64'), parent };
}

function storageToken(change = {}) {
  return fixtureJwt({ iss: storageIssuer, aud: 'authenticated', role: 'authenticated', sub: subject,
    iat: instant, exp: instant + 4500, ...change });
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'teviq-archive-launcher-test-'));
  t.after(() => rm(home, { recursive: true }));
  const state = join(home, 'state');
  const credentials = join(home, 'credentials');
  await mkdir(state, { mode: 0o700 });
  await mkdir(credentials, { mode: 0o700 });
  const leaseFile = join(credentials, 'archive-leases.json');
  const lease = {
    r2: writer(),
    database: { issuedAt: instant, expiresAt: instant + 4500,
      url: `postgresql://${sourceRole}:synthetic@db.eqhuiejxacgjmgrbubgw.supabase.co/postgres` },
    storage: { issuedAt: instant, expiresAt: instant + 4500, subject,
      apiKey: 'sb_publishable_fixture', token: storageToken() }
  };
  const save = (value) => writeFile(leaseFile, JSON.stringify(value), { mode: 0o600 });
  await save(lease);
  const env = { PATH: process.env.PATH, NODE_ENV: 'staging', TEVIQ_STAGING_ARCHIVE_ENABLED: 'true',
    TEVIQ_ARCHIVE_DESTINATION_REVIEWED: 'true', STATE_DIRECTORY: state, CREDENTIALS_DIRECTORY: credentials,
    TEVIQ_BACKUP_SOURCE_REVISION: sourceRevision, TEVIQ_BACKUP_R2_ACCOUNT: account,
    TEVIQ_BACKUP_R2_BUCKET: bucket, TEVIQ_BACKUP_R2_JURISDICTION: 'default', TEVIQ_BACKUP_DB_ROLE: sourceRole,
    TEVIQ_BACKUP_MAX_BYTES: '16777216', DATABASE_URL: 'should-not-forward', AWS_ACCESS_KEY_ID: 'should-not-forward',
    AWS_PROFILE: 'should-not-forward', SUPABASE_SERVICE_ROLE_KEY: 'should-not-forward' };
  const result = { status: 'archived', date, key, bucket, endpoint, bytes: 10240, migrations: 297, sha256: 'd'.repeat(64) };
  return { env, lease, save, result, receipt: join(state, `${date}.json`), leaseFile };
}

test('launcher is default-off and saves a private independent receipt from one verified write', async t => {
  assert.deepEqual(await runStagingArchive({}), { status: 'disabled' });
  const { env, lease, result, receipt } = await fixture(t);
  const captures = [];
  const capture = async (settings) => {
    captures.push(settings);
    assert.equal(settings.DATABASE_URL, lease.database.url);
    assert.equal(settings.AWS_ACCESS_KEY_ID, id);
    assert.equal(settings.AWS_SESSION_TOKEN, lease.r2.sessionToken);
    assert.equal(settings.SUPABASE_SERVICE_ROLE_KEY, undefined);
    assert.equal(settings.AWS_PROFILE, undefined);
    assert.equal(settings.TEVIQ_BACKUP_SOURCE_REVISION, sourceRevision);
    assert.equal(settings.TEVIQ_BACKUP_EXISTING_RECEIPT_PATH, captures.length === 1 ? undefined : receipt);
    return captures.length === 1 ? result : { ...result, status: 'already_archived' };
  };
  const deps = { capture, now: () => now };
  assert.equal((await runStagingArchive(env, deps)).status, 'archived');
  assert.deepEqual(JSON.parse(await readFile(receipt)), { ...result, sourceRevision });
  assert.equal((await stat(receipt)).mode & 0o777, 0o600);
  const first = await readFile(receipt);
  assert.equal((await runStagingArchive(env, deps)).status, 'already_archived');
  assert.deepEqual(await readFile(receipt), first);
});

test('foreign, broad or expired credentials stop before opening the archive writer', async t => {
  const { env, lease, save, leaseFile } = await fixture(t);
  const deps = { capture: async () => assert.fail('No archive operation was expected.'), now: () => now };
  for (const change of [
    { r2: writer({ actions: ['GetObject', 'HeadObject'] }) },
    { r2: writer({ paths: { prefixPaths: ['isolated-staging/'], objectPaths: [key] } }) },
    { r2: writer({ paths: { prefixPaths: [], objectPaths: ['isolated-staging/2026-12-28.tar'] } }) },
    { r2: writer({ sub: 'f'.repeat(32) }) },
    { r2: writer({ exp: instant + 5401 }) },
    { r2: writer({}, { issuedAt: instant - 10, expiresAt: instant + 3500 }) },
    { r2: writer({}, { issuedAt: instant - 1810, expiresAt: instant + 3600 }) },
    { database: { ...lease.database, expiresAt: instant } },
    { database: { ...lease.database, url: lease.database.url.replace(sourceRole, 'postgres') } },
    { storage: { ...lease.storage, token: storageToken({ role: 'service_role' }) } },
    { storage: { ...lease.storage, token: storageToken({ sub: 'e640c401-c858-4316-8327-e449c95d0d4c' }) } },
    { storage: { ...lease.storage, apiKey: 'sb_secret_fixture' } }
  ]) {
    await save({ ...lease, ...change });
    await assert.rejects(runStagingArchive(env, deps), /current exact-key R2 writer/);
  }
  await save({ ...lease, database: { ...lease.database, expiresAt: instant + 3600 } });
  await assert.rejects(runStagingArchive(env, deps), /do not cover the reviewed runner deadline/);
  await save(lease);
  await chmod(leaseFile, 0o644);
  await assert.rejects(runStagingArchive(env, deps), /protected credential file/);
});

test('an unverified or expired upload result does not create a completion receipt', async t => {
  const { env, result, receipt } = await fixture(t);
  await assert.rejects(runStagingArchive(env, { capture: async () => ({ ...result, key: 'untrusted' }), now: () => now }),
    /could not be verified/);
  let clock = now;
  await assert.rejects(runStagingArchive(env, { capture: async () => {
    clock = new Date((instant + 4500) * 1000);
    return result;
  }, now: () => clock }), /could not be verified/);
  await assert.rejects(stat(receipt), { code: 'ENOENT' });
});
