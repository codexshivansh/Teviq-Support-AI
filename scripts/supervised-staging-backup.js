'use strict';

const { execFileSync } = require('node:child_process');
const { createHash, createPublicKey } = require('node:crypto');
const { lstat, mkdir, writeFile } = require('node:fs/promises');
const { join, isAbsolute } = require('node:path');
const { createInterface } = require('node:readline/promises');
const { archive, uploadPrepared, downloadArchive, readPrivateFile } = require('./staging-daily-archive');
const { verifyArchive } = require('./verify-staging-daily-archive');
const { stagingConnection } = require('./test-staging-team-sql');

const project = 'eqhuiejxacgjmgrbubgw';
const origin = `https://${project}.supabase.co`;
const bucket = 'teviq-staging-backups';
const maxBytes = 16 * 1024 * 1024;

function keychain(service) {
  return JSON.parse(execFileSync('/usr/bin/python3',
    [join(__dirname, 'save-staging-backup-source.py'), '--read-keychain', service],
    { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 65536, timeout: 30000 }));
}

function validateLifetime(issued, expires, now, day) {
  if (!Number.isSafeInteger(issued) || !Number.isSafeInteger(expires) ||
    issued > now || expires <= now || expires - issued > 5400 ||
    new Date(expires * 1000).toISOString().slice(0, 10) !== day) {
    throw new Error('Scoped access must end today within 90 minutes.');
  }
}

function jwtClaims(jwt) {
  return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
}

function archiveEnvironment(stage, config, readSecret, now = Math.floor(Date.now() / 1000)) {
  const date = new Date(now * 1000).toISOString().slice(0, 10);
  if (date !== config.date || !/^[a-f0-9]{32}$/.test(config.r2Account)
    || config.r2Bucket !== bucket || config.sourceOrigin !== origin
    || new URL(config.productionOrigin).origin !== config.productionOrigin
    || config.productionOrigin === origin || !isAbsolute(config.caPath)) throw new Error('Unreviewed run scope.');
  if (stage !== 'prepare' && (!isAbsolute(config.awsBinDirectory) || config.awsBinDirectory.includes(':'))) {
    throw new Error('Use the reviewed AWS CLI installation path.');
  }
  const basePath = '/opt/homebrew/opt/postgresql@17/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin';
  const env = {
    PATH: stage === 'prepare' ? basePath : `${config.awsBinDirectory}:${basePath}`,
    NODE_ENV: 'staging', TEVIQ_STAGING_ARCHIVE_ENABLED: 'true',
    TEVIQ_ARCHIVE_DESTINATION_REVIEWED: 'true', TEVIQ_BACKUP_R2_ACCOUNT: config.r2Account,
    TEVIQ_BACKUP_R2_BUCKET: bucket, TEVIQ_BACKUP_MAX_BYTES: String(maxBytes)
  };

  if (stage === 'prepare') {
    const source = readSecret(`teviq-staging-backup-source-${date}`);
    validateLifetime(source.issuedAt, source.databaseExpiresAt, now, date);
    const claims = jwtClaims(source.storageBearer);
    validateLifetime(claims.iat, claims.exp, now, date);
    validateLifetime(source.issuedAt, source.storageExpiresAt, now, date);
    if (!/^sb_publishable_[A-Za-z0-9_-]+$/.test(config.storagePublishableKey)
      || claims.sub !== config.storageSubject || claims.role !== 'authenticated'
      || claims.iss !== `${origin}/auth/v1`) throw new Error('Unexpected Storage identity.');
    const key = createPublicKey(config.recoveryPublicKey);
    if (createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex') !== config.recoveryFingerprint) {
      throw new Error('Recovery public key does not match the reviewed fingerprint.');
    }
    Object.assign(env, {
      DATABASE_URL: source.databaseUrl, SUPABASE_URL: origin, ISOLATED_TEST_SUPABASE_URL: origin,
      PRODUCTION_SUPABASE_URL: config.productionOrigin, TEVIQ_BACKUP_SUPABASE_CA: config.caPath,
      TEVIQ_BACKUP_STORAGE_API_KEY: config.storagePublishableKey,
      TEVIQ_BACKUP_STORAGE_TOKEN: source.storageBearer, TEVIQ_BACKUP_PUBLIC_KEY_PEM: config.recoveryPublicKey,
      TEVIQ_BACKUP_DEADLINE_MS: String(1000 * Math.min(source.databaseExpiresAt, source.storageExpiresAt, claims.exp))
    });
    const db = stagingConnection(env);
    const role = `teviq_backup_${date.replaceAll('-', '')}`;
    if (!db.PGPASSWORD || db.PGDATABASE !== 'postgres' || (db.PGUSER !== role && db.PGUSER !== `${role}.${project}`)) {
      throw new Error('Unexpected backup database identity.');
    }
    return env;
  }

  const role = stage === 'upload' ? 'writer' : 'reader';
  const lease = readSecret(`teviq-staging-r2-lease-${role}-${date}`);
  const session = Buffer.from(lease.sessionToken, 'base64').toString('utf8');
  const claims = jwtClaims(session.slice(4));
  validateLifetime(claims.iat, claims.exp, now, date);
  const actions = role === 'writer' ? ['PutObject', 'HeadObject'] : ['GetObject', 'HeadObject'];
  const key = `isolated-staging/${date}.tar`;
  if (!session.startsWith('jwt/') || claims.iss !== lease.accessKeyId || claims.sub !== config.r2Account
    || !/^[a-f0-9]{32}$/i.test(lease.accessKeyId) || claims.aud !== `${config.r2Account}.r2.cloudflarestorage.com`
    || claims.bucket !== bucket || 'scope' in claims
    || JSON.stringify(claims.actions) !== JSON.stringify(actions)
    || JSON.stringify(claims.paths?.objectPaths) !== JSON.stringify([key])
    || JSON.stringify(claims.paths?.prefixPaths) !== '[]'
    || createHash('sha256').update(session.slice(4)).digest('hex') !== lease.secretAccessKey) {
    throw new Error('R2 lease claims do not match the approved operation.');
  }
  return { ...env, AWS_ACCESS_KEY_ID: lease.accessKeyId, AWS_SECRET_ACCESS_KEY: lease.secretAccessKey,
    AWS_SESSION_TOKEN: lease.sessionToken, TEVIQ_BACKUP_DEADLINE_MS: String(1000 * claims.exp) };
}

async function confirm(message, expected) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (await terminal.question(message) !== expected) throw new Error('Operator did not confirm.');
  } finally {
    terminal.close();
  }
}

async function main() {
  const [stage, configPath, directory, privateKey, restoreDirectory] = process.argv.slice(2);
  if (!['prepare', 'verify', 'upload', 'download', 'restore'].includes(stage)
    || !configPath || !isAbsolute(directory) || !process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Use a supervised terminal and a private run directory.');
  }
  const config = JSON.parse(await readPrivateFile(configPath, 32768));
  if (stage === 'prepare') await mkdir(directory, { mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error('Unsafe run directory.');
  const readback = ['download', 'restore'].includes(stage);
  const receipt = stage === 'prepare' ? null : JSON.parse(await readPrivateFile(
    join(directory, readback ? 'uploaded.json' : 'prepared.json'), 4096));
  if (receipt && (!Number.isSafeInteger(receipt.bytes) || receipt.bytes < 1 || receipt.bytes > maxBytes
    || !/^[a-f0-9]{64}$/.test(receipt.sha256) || receipt.date !== config.date
    || receipt.bucket !== bucket || receipt.key !== `isolated-staging/${config.date}.tar`)) {
    throw new Error('Invalid local receipt.');
  }
  if (receipt) console.log(JSON.stringify({ bytes: receipt.bytes, sha256: receipt.sha256 }));
  const target = `${bucket}/isolated-staging/${config.date}.tar`;
  if (stage === 'verify' || stage === 'restore') {
    if (!privateKey || !isAbsolute(privateKey) ||
      (stage === 'restore' ? !restoreDirectory || !isAbsolute(restoreDirectory) : restoreDirectory)) {
      throw new Error('Supply an absolute recovery key path and, for restore, a new private output directory.');
    }
    await confirm(`Type ${stage.toUpperCase()} to ${stage} ${target} offline: `, stage.toUpperCase());
    const result = await verifyArchive({
      archive: join(directory, stage === 'verify' ? 'archive.tar' : 'downloaded.tar'),
      privateKey, sha256: receipt.sha256, bytes: receipt.bytes, date: config.date, restoreDirectory
    });
    console.log(JSON.stringify(result));
    return;
  }
  if (stage === 'upload') {
    await confirm(`Type UPLOAD followed by a space and the SHA-256 from the offline verification for ${target}: `,
      `UPLOAD ${receipt.sha256}`);
  } else {
    await confirm(`Type ${stage.toUpperCase()} to start ${stage} for ${target}: `, stage.toUpperCase());
  }
  const env = archiveEnvironment(stage, config, keychain);
  if (stage === 'upload') await writeFile(join(directory, 'upload-attempted'), '', { mode: 0o600, flag: 'wx' });
  const result = stage === 'prepare' ? await archive(env, { prepareDirectory: directory })
    : stage === 'upload' ? await uploadPrepared(env, directory, receipt) : await downloadArchive(env, directory, receipt);
  if (stage === 'upload') await writeFile(join(directory, 'uploaded.json'), JSON.stringify(result),
    { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify(result));
}

if (require.main === module) {
  main().catch(() => {
    console.error('Supervised backup step stopped. Review the local receipt and revoke any issued access before retrying.');
    process.exitCode = 1;
  });
}

module.exports = { archiveEnvironment, keychain };
