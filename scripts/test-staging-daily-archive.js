'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { constants, createDecipheriv, createHash, generateKeyPairSync, privateDecrypt } = require('node:crypto');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { archive, authenticatedData, settings } = require('./staging-daily-archive');

const fixtureOrigin = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
const dump = 'synthetic database archive bytes';
const original = 'synthetic original upload bytes';

function decode(bytes, key, runId, name) {
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decipher.setAAD(authenticatedData(runId, name));
  decipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString();
}

(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teviq-archive-test-'));
  try {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
    const pem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
    const testArchive = join(dir, 'remote.tar');
    const testInfo = join(dir, 'remote.json');
    const inventory = { bucketPrivate: true, unexpectedObjects: false, migrations: 292, objects: [{
      name: 'fixture-workspace/original space.txt', id: 'fixture-source-id', modified: '2026-12-26T00:00:00Z',
      version: 'fixture-version', size: String(Buffer.byteLength(original)), mime: 'text/plain', etag: '"fixture"'
    }] };
    const fake = (name, source) => writeFile(join(dir, name), '#!' + process.execPath + '\n' + source, { mode: 0o700 });
    await fake('psql', `
      const fs = require('node:fs');
      const assert = require('node:assert/strict');
      assert.equal(process.env.PGSSLMODE, 'verify-full');
      assert.match(process.env.PGOPTIONS, /default_transaction_read_only=on/);
      process.stdout.write(JSON.stringify(${JSON.stringify(inventory)}));
    `);
    await fake('pg_dump', `
      const assert = require('node:assert/strict');
      for (const schema of ['public','teviq_billing_private','supabase_migrations'])
        assert(process.argv.includes('--schema=' + schema));
      assert.equal(process.env.PGSSLMODE, 'verify-full');
      process.stdout.write(${JSON.stringify(dump)});
    `);
    await fake('aws', `
      const fs = require('node:fs');
      const assert = require('node:assert/strict');
      const path = ${JSON.stringify(testArchive)}, info = ${JSON.stringify(testInfo)};
      assert(process.argv.includes('https://' + 'a'.repeat(32) + '.r2.cloudflarestorage.com'));
      assert(process.argv.includes('teviq-staging-backups-fixture'));
      const arg = name => process.argv[process.argv.indexOf(name) + 1];
      assert.match(arg('--key'), /^isolated-staging\\/\\d{4}-\\d{2}-\\d{2}\\.tar$/);
      assert.equal(process.env.PGPASSWORD, undefined);
      if (process.argv.includes('head-object')) {
        if (!fs.existsSync(info)) {
          console.error('HeadObject failed (404)');
          process.exit(1);
        }
        process.stdout.write(fs.readFileSync(info));
      } else {
        assert(process.argv.includes('put-object'));
        assert.equal(arg('--if-none-match'), '*');
        assert.equal(arg('--storage-class'), 'STANDARD');
        assert(!fs.existsSync(path));
        fs.copyFileSync(arg('--body'), path);
        const bytes = fs.readFileSync(path);
        assert.equal(arg('--content-md5'), require('crypto').createHash('md5').update(bytes).digest('base64'));
        const metadata = Object.fromEntries(arg('--metadata').split(',').map(item => item.split('=')));
        fs.writeFileSync(info, JSON.stringify({ ContentLength: bytes.length, Metadata: metadata }));
      }
    `);
    const ca = join(dir, 'test-ca.crt');
    await writeFile(ca, 'fake certificate for subprocess fixture', { mode: 0o600 });
    const env = {
      PATH: dir + ':' + process.env.PATH, NODE_ENV: 'staging',
      TEVIQ_STAGING_ARCHIVE_ENABLED: 'true', TEVIQ_ARCHIVE_DESTINATION_REVIEWED: 'true',
      SUPABASE_URL: fixtureOrigin, ISOLATED_TEST_SUPABASE_URL: fixtureOrigin,
      PRODUCTION_SUPABASE_URL: 'https://production.example.test',
      DATABASE_URL: 'postgresql://postgres:synthetic@db.eqhuiejxacgjmgrbubgw.supabase.co/postgres',
      TEVIQ_BACKUP_SUPABASE_CA: ca, TEVIQ_BACKUP_STORAGE_API_KEY: 'fixture-api-key',
      TEVIQ_BACKUP_STORAGE_TOKEN: 'fixture-read-only-token', TEVIQ_BACKUP_PUBLIC_KEY_PEM: pem,
      TEVIQ_BACKUP_R2_ACCOUNT: 'a'.repeat(32), TEVIQ_BACKUP_R2_BUCKET: 'teviq-staging-backups-fixture',
      TEVIQ_BACKUP_MAX_BYTES: '100000', AWS_ACCESS_KEY_ID: 'fixture-key', AWS_SECRET_ACCESS_KEY: 'fixture-secret'
    };

    assert.deepEqual(await archive({}), { status: 'disabled' });
    assert.throws(() => settings({ ...env, NODE_ENV: 'production' }), /isolated source/);
    assert.throws(() => settings({ ...env, TEVIQ_ARCHIVE_DESTINATION_REVIEWED: 'false' }), /approved archive destination/);
    assert.throws(() => settings({ ...env, DATABASE_URL: 'postgresql://postgres:x@production.example.test/postgres' }), /isolated staging project/);
    assert.throws(() => settings({ ...env, TEVIQ_BACKUP_R2_BUCKET: 'teviq-production-backups' }), /scoped R2 destination/);
    assert.throws(() => settings({ ...env, TEVIQ_BACKUP_MAX_BYTES: '0' }), /reviewed backup byte ceiling/);

    let gets = 0;
    const request = async (url, options) => {
      gets += 1;
      assert.equal(url, fixtureOrigin + '/storage/v1/object/authenticated/knowledge-documents/fixture-workspace/original%20space.txt');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, 'Bearer fixture-read-only-token');
      assert.equal(options.headers.apikey, 'fixture-api-key');
      return new Response(original, { headers: { etag: '"fixture"' } });
    };
    const result = await archive(env, { request });
    assert.equal(result.status, 'archived');
    assert.equal(result.uploadCount, 1);
    assert.equal(result.migrations, 292);
    assert.equal((await archive(env, { request })).status, 'already_archived');
    assert.equal(gets, 1);

    const packed = await readFile(testArchive);
    assert(!packed.includes(dump));
    assert(!packed.includes(original));
    assert(!packed.includes(inventory.objects[0].name));
    assert.equal(createHash('sha256').update(packed).digest('hex'), result.sha256);
    const tar = (name) => {
      const result = spawnSync('tar', ['-xOf', testArchive, name]);
      assert.equal(result.status, 0);
      return result.stdout;
    };
    const header = JSON.parse(tar('format.json'));
    const key = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      Buffer.from(header.wrappedKey, 'base64'));
    assert.equal(decode(tar('database.enc'), key, header.runId, 'database.enc'), dump);
    const received = JSON.parse(decode(tar('manifest.enc'), key, header.runId, 'manifest.enc'));
    assert.equal(received.originals[0].name, inventory.objects[0].name);
    assert.equal(received.originals[0].sha256, createHash('sha256').update(original).digest('hex'));
    const originalBytes = tar('object-0.enc');
    assert.equal(decode(originalBytes, key, header.runId, 'object-0.enc'), original);
    assert.throws(() => decode(originalBytes, key, header.runId, 'database.enc'));
    originalBytes[14] ^= 1;
    assert.throws(() => decode(originalBytes, key, header.runId, 'object-0.enc'));

    await rm(testArchive);
    await rm(testInfo);
    await assert.rejects(() => archive(env, { request: async () => new Response(original, {
      headers: { etag: '"changed"' }
    }) }), /upload version changed/);
    await assert.rejects(() => readFile(testArchive), (error) => error.code === 'ENOENT');
    await assert.rejects(() => archive({ ...env, TEVIQ_BACKUP_MAX_BYTES: '1024' }, { request }),
      /Encrypted archive exceeds/);
    await assert.rejects(() => readFile(testArchive), (error) => error.code === 'ENOENT');
    console.log('Staging backup fixture passed: disabled defaults, scoped source, atomic encrypted upload, tamper and version fences.');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
