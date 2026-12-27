'use strict';

const { spawn, spawnSync } = require('node:child_process');
const {
  constants, createCipheriv, createHash, createPublicKey, publicEncrypt, randomBytes, randomUUID
} = require('node:crypto');
const { constants: fileFlags, createReadStream, createWriteStream } = require('node:fs');
const { access, mkdtemp, open, rm, stat, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { stagingConnection } = require('./test-staging-team-sql');

const format = 'teviq-staging-archive-v1';
const prefix = 'isolated-staging/';
const bucket = 'knowledge-documents';
const inventoryQuery = `
select json_build_object(
  'bucketPrivate', exists(select from storage.buckets where id='knowledge-documents' and not public),
  'unexpectedObjects', exists(select from storage.objects where bucket_id<>'knowledge-documents'),
  'migrations', (select count(*) from supabase_migrations.schema_migrations),
  'objects', (select coalesce(json_agg(json_build_object(
    'name', name, 'id', id, 'modified', updated_at, 'version', version,
    'size', metadata->>'size', 'mime', metadata->>'mimetype', 'etag', metadata->>'eTag'
  ) order by name),'[]'::json)
    from storage.objects where bucket_id='knowledge-documents')
);`;

function settings(env) {
  if (env.TEVIQ_STAGING_ARCHIVE_ENABLED !== 'true') return null;
  if (env.NODE_ENV !== 'staging' || env.TEVIQ_ARCHIVE_DESTINATION_REVIEWED !== 'true') {
    throw new Error('The isolated source and approved archive destination are required.');
  }
  const db = stagingConnection(env);
  if (!env.TEVIQ_BACKUP_SUPABASE_CA || !env.TEVIQ_BACKUP_STORAGE_API_KEY
    || !env.TEVIQ_BACKUP_STORAGE_TOKEN || !env.TEVIQ_BACKUP_PUBLIC_KEY_PEM) {
    throw new Error('Missing scoped source credentials, certificate or archive public key.');
  }
  const account = env.TEVIQ_BACKUP_R2_ACCOUNT || '';
  const targetBucket = env.TEVIQ_BACKUP_R2_BUCKET || '';
  const jurisdiction = env.TEVIQ_BACKUP_R2_JURISDICTION || 'default';
  const byteLimit = Number(env.TEVIQ_BACKUP_MAX_BYTES);
  if (!/^[a-f0-9]{32}$/.test(account) || !/^teviq-staging-backups(?:-[a-z0-9-]{1,35})?$/.test(targetBucket)
    || !['default', 'eu', 'fedramp'].includes(jurisdiction) || !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY
    || !env.AWS_SESSION_TOKEN
    || !Number.isSafeInteger(byteLimit) || byteLimit < 1024 || byteLimit > 5_000_000_000) {
    throw new Error('Missing or invalid scoped R2 destination or reviewed backup byte ceiling.');
  }
  const publicKey = createPublicKey(env.TEVIQ_BACKUP_PUBLIC_KEY_PEM);
  if (publicKey.asymmetricKeyType !== 'rsa' || publicKey.asymmetricKeyDetails.modulusLength < 3072
    || !env.TEVIQ_BACKUP_PUBLIC_KEY_PEM.startsWith('-----BEGIN PUBLIC KEY-----')) {
    throw new Error('An RSA public key of at least 3072 bits is required.');
  }

  return {
    db: { ...db, PATH: env.PATH, PGSSLMODE: 'verify-full', PGSSLROOTCERT: env.TEVIQ_BACKUP_SUPABASE_CA,
      PGOPTIONS: '-c default_transaction_read_only=on' },
    origin: new URL(env.SUPABASE_URL).origin,
    storageApiKey: env.TEVIQ_BACKUP_STORAGE_API_KEY, storageToken: env.TEVIQ_BACKUP_STORAGE_TOKEN,
    awsEnv: {
      PATH: env.PATH, AWS_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY,
      AWS_SESSION_TOKEN: env.AWS_SESSION_TOKEN,
      AWS_EC2_METADATA_DISABLED: 'true', AWS_CONFIG_FILE: '/dev/null', AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
      AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED'
    },
    endpoint: `https://${account}${jurisdiction === 'default' ? '' : '.' + jurisdiction}.r2.cloudflarestorage.com`,
    targetBucket, publicKey, byteLimit, receiptPath: env.TEVIQ_BACKUP_EXISTING_RECEIPT_PATH,
    sourceRevision: env.TEVIQ_BACKUP_SOURCE_REVISION
  };
}

function cli(command, args, options) {
  return spawnSync(command, args, { encoding: 'utf8', timeout: 45_000, maxBuffer: 16 * 1024 * 1024, ...options });
}

function inventory(config) {
  const result = cli('psql', ['-XqwAt', '-v', 'ON_ERROR_STOP=1', '-c', inventoryQuery], { env: config.db });
  if (result.status !== 0) throw new Error('Could not verify the isolated Storage inventory.');
  let inv;
  try { inv = JSON.parse(result.stdout); }
  catch { throw new Error('The isolated Storage inventory was not valid JSON.'); }
  if (inv.bucketPrivate !== true || inv.unexpectedObjects !== false || !Number.isSafeInteger(inv.migrations)
    || inv.migrations < 1 || !Array.isArray(inv.objects)) {
    throw new Error('Unreviewed Storage scope or migration inventory.');
  }
  for (const obj of inv.objects) {
    if (typeof obj.name !== 'string' || obj.name.split('/').some((part) => !part || part === '.' || part === '..')
      || !/^\d+$/.test(obj.size || '') || !Number.isSafeInteger(Number(obj.size)) || !obj.id || !obj.modified) {
      throw new Error('Storage inventory contains an unsupported entry.');
    }
  }
  return inv;
}

function authenticatedData(runId, name) {
  return Buffer.from(format + '\n' + runId + '\n' + name);
}

async function encryptStream(source, destination, key, runId, name, byteLimit) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(authenticatedData(runId, name));
  const hash = createHash('sha256');
  let bytes = 0;
  const guard = new Transform({
    transform(chunk, _encoding, done) {
      bytes += chunk.length;
      if (bytes > byteLimit) return done(new Error('Archive exceeded its reviewed byte ceiling.'));
      hash.update(chunk);
      return done(null, chunk);
    }
  });
  // Stage output contains the IV, ciphertext and tag. Plaintext never touches disk.
  await writeFile(destination, iv, { mode: 0o600, flag: 'wx' });
  await pipeline(source, guard, cipher, createWriteStream(destination, { flags: 'a' }));
  const output = await open(destination, 'a');
  try { await output.write(cipher.getAuthTag()); }
  finally { await output.close(); }
  return { bytes, sha256: hash.digest('hex') };
}

async function dumpDatabase(config, dest, key, runId, byteLimit) {
  const child = spawn('pg_dump', ['--format=custom', '--no-owner', '--no-acl', '--lock-wait-timeout=5s',
    '--schema=public', '--schema=teviq_billing_private', '--schema=supabase_migrations'], {
    env: config.db, timeout: 900_000, stdio: ['ignore', 'pipe', 'ignore']
  });
  const finished = new Promise((resolve) => {
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
  });
  try {
    const record = await encryptStream(child.stdout, dest, key, runId, 'database.enc', byteLimit);
    if (!await finished || record.bytes === 0) throw new Error('Database archive was incomplete.');
    return record;
  } catch (error) {
    child.kill();
    await finished;
    throw error;
  }
}

async function captureObject(config, obj, target, key, runId, name, request) {
  const path = obj.name.split('/').map(encodeURIComponent).join('/');
  const response = await request(`${config.origin}/storage/v1/object/authenticated/${bucket}/${path}`, {
    headers: { Authorization: 'Bearer ' + config.storageToken, apikey: config.storageApiKey },
    signal: AbortSignal.timeout(120_000), redirect: 'error'
  });
  if (!response.ok || !response.body) throw new Error('An original upload could not be read.');
  const etag = response.headers.get('etag');
  if (etag && obj.etag && etag.replaceAll("\"", '') !== obj.etag.replaceAll("\"", '')) {
    throw new Error('An original upload version changed during backup.');
  }
  const record = await encryptStream(Readable.fromWeb(response.body), target, key, runId, name, Number(obj.size));
  if (record.bytes !== Number(obj.size)) throw new Error('An original upload changed during backup.');
  return record;
}

function r2(config, command, key, args = []) {
  return cli('aws', ['--no-cli-pager', '--output', 'json', '--region', 'auto', '--endpoint-url', config.endpoint,
    's3api', command, '--bucket', config.targetBucket, '--key', key, ...args],
  { env: config.awsEnv, timeout: 180_000 });
}

function existingArchive(config, key) {
  const result = r2(config, 'head-object', key);
  if (/\(404\)|\(NotFound\)|\(NoSuchKey\)/.test(result.stderr || '')) return null;
  if (result.status !== 0) throw new Error('Could not read the approved archive destination.');
  const { ContentLength, Metadata } = JSON.parse(result.stdout);
  if (Metadata?.format !== format || !/^[a-f0-9]{64}$/.test(Metadata.sha256 || '')
    || !Number.isSafeInteger(ContentLength) || ContentLength <= 0 || ContentLength > config.byteLimit) {
    throw new Error('Existing daily archive does not match the reviewed format or limit.');
  }
  return { size: ContentLength, digest: Metadata.sha256 };
}

async function requireMatchingReceipt(path, scope, previous, sourceRevision) {
  if (!path) throw new Error('An archive already exists without an independent completion receipt.');
  if (!previous) throw new Error('The recorded archive is missing from the approved destination.');

  let receipt;
  try {
    const file = await open(path, fileFlags.O_RDONLY | fileFlags.O_NOFOLLOW | fileFlags.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 4096) {
        throw new Error('Receipt is not a protected regular file.');
      }
      const data = Buffer.alloc(4097);
      const { bytesRead } = await file.read(data, 0, data.length, 0);
      if (bytesRead !== info.size) throw new Error('Receipt size changed during read.');
      receipt = JSON.parse(data.subarray(0, bytesRead));
    } finally {
      await file.close();
    }
  } catch {
    throw new Error('Could not read a protected independent completion receipt.');
  }

  if (receipt?.status !== 'archived' || receipt.date !== scope.date || receipt.key !== scope.key ||
    receipt.bucket !== scope.bucket || receipt.endpoint !== scope.endpoint ||
    (sourceRevision && receipt.sourceRevision !== sourceRevision) ||
    receipt.bytes !== previous.size || receipt.sha256 !== previous.digest) {
    throw new Error('Existing archive does not match the independent completion receipt.');
  }
}

async function archive(env = process.env, { request = fetch } = {}) {
  const config = settings(env);
  if (!config) return { status: 'disabled' };
  await access(config.db.PGSSLROOTCERT);
  const capturedAt = new Date().toISOString();
  const date = capturedAt.slice(0, 10);
  const remoteKey = prefix + date + '.tar';
  const scope = { date, key: remoteKey, bucket: config.targetBucket, endpoint: config.endpoint };
  const previous = existingArchive(config, remoteKey);
  if (previous || config.receiptPath) {
    await requireMatchingReceipt(config.receiptPath, scope, previous, config.sourceRevision);
    return { status: 'already_archived', ...scope, bytes: previous.size, sha256: previous.digest };
  }
  const runId = randomUUID();
  const directory = await mkdtemp(join(tmpdir(), 'teviq-staging-archive-'));
  const key = randomBytes(32);

  try {
    const before = inventory(config);
    const listedBytes = before.objects.reduce((total, obj) => total + Number(obj.size), 0);
    if (listedBytes >= config.byteLimit) throw new Error('Original uploads exceed the reviewed backup byte ceiling.');
    const database = await dumpDatabase(config, join(directory, 'database.enc'), key, runId, config.byteLimit - listedBytes);
    const originals = [];
    for (const obj of before.objects) {
      const entry = 'object-' + originals.length + '.enc';
      const downloaded = await captureObject(config, obj, join(directory, entry), key, runId, entry, request);
      originals.push({ ...obj, entry, sha256: downloaded.sha256 });
    }
    const after = inventory(config);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      throw new Error('Source inventory changed during the archive. No archive was uploaded.');
    }

    const wrappedKey = publicEncrypt({ key: config.publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256' }, key).toString('base64');
    await writeFile(join(directory, 'format.json'), JSON.stringify({ format, runId, capturedAt, wrappedKey }),
      { mode: 0o600, flag: 'wx' });
    const manifest = Buffer.from(JSON.stringify({
      source: 'isolated-staging', capturedAt, migrations: before.migrations, database, bucket, originals
    }));
    await encryptStream(Readable.from([manifest]), join(directory, 'manifest.enc'), key, runId, 'manifest.enc', config.byteLimit);
    const bundle = join(directory, 'archive.tar');
    const packed = cli('tar', ['-C', directory, '-cf', bundle, 'format.json', 'manifest.enc', 'database.enc',
      ...originals.map((item) => item.entry)]);
    if (packed.status !== 0) throw new Error('Could not pack the encrypted archive.');
    const size = (await stat(bundle)).size;
    if (size <= 0 || size > config.byteLimit) throw new Error('Encrypted archive exceeds the reviewed upload ceiling.');
    const sha = createHash('sha256');
    const md5 = createHash('md5'); // R2 verifies the transport checksum. Entries use authenticated AES-GCM.
    for await (const chunk of createReadStream(bundle)) { sha.update(chunk); md5.update(chunk); }
    const digest = sha.digest('hex');
    const result = r2(config, 'put-object', remoteKey, ['--if-none-match', '*', '--storage-class', 'STANDARD',
      '--body', bundle, '--content-type', 'application/x-tar', '--content-md5', md5.digest('base64'),
      '--metadata', `format=${format},sha256=${digest}`]);
    const uploaded = existingArchive(config, remoteKey);
    if (uploaded?.size !== size || uploaded.digest !== digest) {
      if (result.status !== 0) throw new Error('Archive upload did not complete. Verify destination before retrying.');
      throw new Error('Uploaded archive readback did not match.');
    }
    return { status: 'archived', ...scope, bytes: size, uploadCount: originals.length,
      migrations: before.migrations, sha256: digest };
  } finally {
    key.fill(0);
    await rm(directory, { recursive: true, force: true });
  }
}

if (require.main === module) {
  archive().then((result) => console.log(JSON.stringify(result)), (error) => {
    console.error('Staging daily archive failed:', error.message);
    process.exitCode = 1;
  });
}

module.exports = { archive, authenticatedData, encryptStream, settings };
