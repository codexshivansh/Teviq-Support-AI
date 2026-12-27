'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { constants } = require('node:fs');
const { lstat, link, open, unlink } = require('node:fs/promises');
const { isAbsolute, join } = require('node:path');
const { archive } = require('./staging-daily-archive');

const bucket = 'teviq-staging-backups';
const sourceProject = 'eqhuiejxacgjmgrbubgw';
const leaseDurationSeconds = 90 * 60;
const supervisedRuntimeMs = (60 * 60 + 15) * 1000;

function activeLease({ issuedAt, expiresAt } = {}, currentSecond) {
  return Number.isSafeInteger(issuedAt) && Number.isSafeInteger(expiresAt) &&
    issuedAt <= currentSecond && currentSecond < expiresAt && expiresAt - issuedAt <= leaseDurationSeconds;
}

function inspectJwt(jwt) {
  const parts = jwt.split('.');
  if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) throw new Error('Invalid lease encoding.');
  return parts.slice(0, 2).map(part => JSON.parse(Buffer.from(part, 'base64url')));
}

function leaseExpiry(lease, account, key, role, now) {
  const invalid = () => new Error('The run requires a current exact-key R2 writer and bounded isolated source leases.');
  if (typeof lease?.r2?.sessionToken !== 'string' || typeof lease?.database?.url !== 'string' ||
    typeof lease?.storage?.apiKey !== 'string' || typeof lease?.storage?.token !== 'string') throw invalid();
  const currentSecond = Math.floor(now.getTime() / 1000);
  let jwt;
  let header;
  let claims;
  let storageClaims;
  let databaseUser;
  let publicStorageKey;
  try {
    const envelope = Buffer.from(lease.r2.sessionToken, 'base64');
    if (envelope.toString('base64') !== lease.r2.sessionToken || envelope.subarray(0, 4).toString() !== 'jwt/') throw invalid();
    jwt = envelope.subarray(4).toString();
    [header, claims] = inspectJwt(jwt);
    [, storageClaims] = inspectJwt(lease.storage.token);
    const database = new URL(lease.database.url);
    databaseUser = decodeURIComponent(database.username);
    if (database.hostname.endsWith('.pooler.supabase.com')) databaseUser = databaseUser.replace(`.${sourceProject}`, '');
    publicStorageKey = /^sb_publishable_[A-Za-z0-9_-]+$/.test(lease.storage.apiKey);
    if (!publicStorageKey) {
      const [, keyClaims] = inspectJwt(lease.storage.apiKey);
      publicStorageKey = keyClaims?.role === 'anon' && keyClaims?.ref === sourceProject;
    }
  } catch {
    throw invalid();
  }

  const { iat, exp, paths, actions } = claims || {};
  if (header?.alg !== 'HS256' || header?.typ !== 'JWT' || claims?.sub !== account ||
    claims?.aud !== `${account}.r2.cloudflarestorage.com` || claims?.bucket !== bucket ||
    !/^[a-f0-9]{32}$/i.test(claims?.iss || '') || claims?.iss !== lease.r2.accessKeyId ||
    createHash('sha256').update(jwt).digest('hex') !== lease.r2.secretAccessKey || 'scope' in claims ||
    !Array.isArray(actions) || actions.length !== 2 || !actions.includes('PutObject') || !actions.includes('HeadObject') ||
    !Array.isArray(paths?.prefixPaths) || paths.prefixPaths.length !== 0 ||
    !Array.isArray(paths?.objectPaths) || paths.objectPaths.length !== 1 || paths.objectPaths[0] !== key || Object.keys(paths).length !== 2 ||
    !activeLease({ issuedAt: iat, expiresAt: exp }, currentSecond) ||
    !activeLease(lease.r2.parent, currentSecond) || iat < lease.r2.parent.issuedAt || exp > lease.r2.parent.expiresAt ||
    !activeLease(lease.database, currentSecond) || databaseUser !== role || !publicStorageKey ||
    !activeLease(lease.storage, currentSecond) || storageClaims?.role !== 'authenticated' ||
    storageClaims?.aud !== 'authenticated' || storageClaims?.iss !== `https://${sourceProject}.supabase.co/auth/v1` ||
    !/^[a-f0-9-]{36}$/i.test(storageClaims?.sub || '') || storageClaims.sub !== lease.storage.subject ||
    !activeLease({ issuedAt: storageClaims.iat, expiresAt: storageClaims.exp }, currentSecond) ||
    storageClaims.iat < lease.storage.issuedAt || storageClaims.exp > lease.storage.expiresAt) throw invalid();

  const expiry = new Date(Math.min(exp, lease.database.expiresAt, storageClaims.exp) * 1000);
  if (new Date(exp * 1000).toISOString().slice(0, 10) !== now.toISOString().slice(0, 10)) throw invalid();
  // Provider validation and the issuer's effective-permission checks are still required.
  return expiry;
}

async function loadCredential(directory) {
  const descriptor = await open(join(directory, 'archive-leases.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await descriptor.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size <= 0 || info.size > 32_768) {
      throw new Error('The approved issuer did not provide a protected credential file.');
    }
    const data = Buffer.alloc(32_769);
    const { bytesRead } = await descriptor.read(data, 0, data.length, 0);
    if (bytesRead !== info.size) throw new Error('The credential file changed during read.');
    return JSON.parse(data.subarray(0, bytesRead));
  } finally {
    await descriptor.close();
  }
}

async function publishReceipt(directory, destination, receipt) {
  const temporary = join(directory, `.receipt-${randomUUID()}`);
  const descriptor = await open(temporary, 'wx', 0o600);
  try {
    try {
      await descriptor.writeFile(JSON.stringify(receipt) + '\n');
      await descriptor.sync();
    } finally {
      await descriptor.close();
    }
    await link(temporary, destination);
    const state = await open(directory, 'r');
    try { await state.sync(); } finally { await state.close(); }
  } finally {
    await unlink(temporary);
  }
}

async function runStagingArchive(env, { capture = archive, now = () => new Date() } = {}) {
  if (env.TEVIQ_STAGING_ARCHIVE_ENABLED !== 'true') return { status: 'disabled' };
  const directory = env.STATE_DIRECTORY || '';
  const credentials = env.CREDENTIALS_DIRECTORY || '';
  const sourceRevision = env.TEVIQ_BACKUP_SOURCE_REVISION || '';
  const account = env.TEVIQ_BACKUP_R2_ACCOUNT || '';
  const role = env.TEVIQ_BACKUP_DB_ROLE || '';
  const byteLimit = Number(env.TEVIQ_BACKUP_MAX_BYTES);
  if (env.NODE_ENV !== 'staging' || env.TEVIQ_ARCHIVE_DESTINATION_REVIEWED !== 'true' ||
    !isAbsolute(directory) || !isAbsolute(credentials) || !/^[a-f0-9]{40}$/.test(sourceRevision) ||
    !/^[a-f0-9]{32}$/.test(account) || !/^[a-z][a-z0-9_]{0,62}$/.test(role) ||
    /^(?:postgres|authenticator|anon|authenticated|service_role|supabase_|pg_)/.test(role) ||
    !Number.isSafeInteger(byteLimit) || byteLimit < 1024 || byteLimit > 5_000_000_000 ||
    env.TEVIQ_BACKUP_R2_BUCKET !== bucket ||
    env.TEVIQ_BACKUP_R2_JURISDICTION !== 'default') throw new Error('The reviewed isolated staging runner is required.');
  const state = await lstat(directory);
  if (!state.isDirectory() || (state.mode & 0o077) !== 0 || state.uid !== process.getuid()) {
    throw new Error('Archive receipts require a private runner-owned state directory.');
  }

  const started = now();
  const date = started.toISOString().slice(0, 10);
  const key = `isolated-staging/${date}.tar`;
  const path = join(directory, `${date}.json`);
  const previous = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  const leases = await loadCredential(credentials);
  const expiry = leaseExpiry(leases, account, key, role, started);
  // The protected service terminates the full process group after one hour,
  // with a fifteen-second shutdown limit. Every lease must cover that bound.
  if (expiry - now() < supervisedRuntimeMs) throw new Error('The leases do not cover the reviewed runner deadline.');
  const result = await capture({
    PATH: env.PATH, NODE_ENV: 'staging', TEVIQ_STAGING_ARCHIVE_ENABLED: 'true', TEVIQ_ARCHIVE_DESTINATION_REVIEWED: 'true',
    SUPABASE_URL: env.SUPABASE_URL, ISOLATED_TEST_SUPABASE_URL: env.ISOLATED_TEST_SUPABASE_URL,
    PRODUCTION_SUPABASE_URL: env.PRODUCTION_SUPABASE_URL, DATABASE_URL: leases.database.url,
    TEVIQ_BACKUP_SUPABASE_CA: env.TEVIQ_BACKUP_SUPABASE_CA, TEVIQ_BACKUP_PUBLIC_KEY_PEM: env.TEVIQ_BACKUP_PUBLIC_KEY_PEM,
    TEVIQ_BACKUP_STORAGE_API_KEY: leases.storage.apiKey, TEVIQ_BACKUP_STORAGE_TOKEN: leases.storage.token,
    TEVIQ_BACKUP_R2_ACCOUNT: account, TEVIQ_BACKUP_R2_BUCKET: bucket, TEVIQ_BACKUP_R2_JURISDICTION: 'default',
    TEVIQ_BACKUP_MAX_BYTES: env.TEVIQ_BACKUP_MAX_BYTES, TEVIQ_BACKUP_SOURCE_REVISION: sourceRevision,
    TEVIQ_BACKUP_EXISTING_RECEIPT_PATH: previous ? path : undefined,
    AWS_ACCESS_KEY_ID: leases.r2.accessKeyId, AWS_SECRET_ACCESS_KEY: leases.r2.secretAccessKey,
    AWS_SESSION_TOKEN: leases.r2.sessionToken
  });

  const finished = now();
  const endpoint = `https://${account}.r2.cloudflarestorage.com`;
  const expectedStatus = previous ? 'already_archived' : 'archived';
  if (finished >= expiry || result?.status !== expectedStatus || result.date !== date || result.key !== key ||
    result.bucket !== bucket || result.endpoint !== endpoint || !Number.isSafeInteger(result.bytes) ||
    result.bytes <= 0 || result.bytes > byteLimit || !/^[a-f0-9]{64}$/.test(result.sha256 || '')) {
    throw new Error('Archive completion could not be verified for the authorized run.');
  }
  if (!previous) {
    if (!Number.isSafeInteger(result.migrations) || result.migrations <= 0) throw new Error('Missing archive migration evidence.');
    await publishReceipt(directory, path, { status: 'archived', date, key, bucket, endpoint, sourceRevision,
      bytes: result.bytes, sha256: result.sha256, migrations: result.migrations });
  }
  return { status: result.status, date, bytes: result.bytes, sha256: result.sha256 };
}

if (require.main === module) {
  runStagingArchive(process.env).then(result => console.log(JSON.stringify(result)), () => {
    console.error('Isolated staging backup needs operator review.');
    process.exitCode = 1;
  });
}

module.exports = { runStagingArchive };
