'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { constants, createDecipheriv, createHash, generateKeyPairSync, privateDecrypt } = require('node:crypto');
const { mkdtemp, readFile, rm, symlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { archive, authenticatedData, settings, uploadPrepared, downloadArchive } = require('./staging-daily-archive');
const { verifyArchive } = require('./verify-staging-daily-archive');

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
    const completionReceipt = join(dir, 'independent-receipt.json');
    const putResponse = join(dir, 'put-response');
    const privateKeyPath = join(dir, 'offline-private.pem');
    await writeFile(privateKeyPath, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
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
      const modePath = ${JSON.stringify(putResponse)};
      assert(process.argv.includes('https://' + 'a'.repeat(32) + '.r2.cloudflarestorage.com'));
      assert(process.argv.includes('teviq-staging-backups-fixture'));
      const arg = name => process.argv[process.argv.indexOf(name) + 1];
      assert.match(arg('--key'), /^isolated-staging\\/\\d{4}-\\d{2}-\\d{2}\\.tar$/);
      assert.equal(process.env.PGPASSWORD, undefined);
      assert.equal(process.env.AWS_SESSION_TOKEN, 'fixture-exact-key-session');
      if (process.argv.includes('head-object')) {
        if (!fs.existsSync(info)) {
          console.error('HeadObject failed (404)');
          process.exit(1);
        }
        process.stdout.write(fs.readFileSync(info));
      } else if (process.argv.includes('get-object')) {
        fs.copyFileSync(path, process.argv.at(-1));
      } else {
        assert(process.argv.includes('put-object'));
        assert.equal(arg('--if-none-match'), '*');
        assert.equal(arg('--storage-class'), 'STANDARD');
        assert(!fs.existsSync(path));
        const mode = fs.existsSync(modePath) ? fs.readFileSync(modePath, 'utf8') : null;
        if (mode === 'absent') process.exit(1);
        fs.copyFileSync(arg('--body'), path);
        const bytes = fs.readFileSync(path);
        assert.equal(arg('--content-md5'), require('crypto').createHash('md5').update(bytes).digest('base64'));
        const metadata = Object.fromEntries(arg('--metadata').split(',').map(item => item.split('=')));
        if (mode === 'mismatch') metadata.sha256 = 'b'.repeat(64);
        fs.writeFileSync(info, JSON.stringify({ ContentLength: bytes.length, Metadata: metadata, Key: arg('--key') }));
        if (mode) process.exit(1);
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
      TEVIQ_BACKUP_MAX_BYTES: '100000', AWS_ACCESS_KEY_ID: 'fixture-key', AWS_SECRET_ACCESS_KEY: 'fixture-secret',
      AWS_SESSION_TOKEN: 'fixture-exact-key-session'
    };

    assert.deepEqual(await archive({}), { status: 'disabled' });
    assert.throws(() => settings({ ...env, NODE_ENV: 'production' }), /isolated source/);
    assert.throws(() => settings({ ...env, TEVIQ_ARCHIVE_DESTINATION_REVIEWED: 'false' }), /approved archive destination/);
    assert.throws(() => settings({ ...env, DATABASE_URL: 'postgresql://postgres:x@production.example.test/postgres' }), /isolated staging project/);
    assert.throws(() => settings({ ...env, TEVIQ_BACKUP_R2_BUCKET: 'teviq-production-backups' }), /scoped R2 destination/);
    assert.throws(() => settings({ ...env, AWS_SESSION_TOKEN: '' }), /scoped R2 destination/);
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
    await assert.rejects(archive(env, { request }), /without an independent completion receipt/);
    const withReceipt = { ...env, TEVIQ_BACKUP_EXISTING_RECEIPT_PATH: completionReceipt };
    for (const change of [
      { sha256: '0'.repeat(64) }, { bytes: result.bytes + 1 }, { date: '2026-01-01' },
      { bucket: 'different-staging-bucket' }, { endpoint: 'https://different-account.example' },
      { key: 'isolated-staging/2000-01-01.tar' }, { status: 'already_archived' }
    ]) {
      await writeFile(completionReceipt, JSON.stringify({ ...result, ...change }), { mode: 0o600 });
      await assert.rejects(archive(withReceipt, { request }), /does not match the independent completion receipt/);
    }
    await writeFile(completionReceipt, JSON.stringify(result), { mode: 0o600 });
    const receiptLink = join(dir, 'receipt-link.json');
    await symlink(completionReceipt, receiptLink);
    await assert.rejects(archive({ ...env, TEVIQ_BACKUP_EXISTING_RECEIPT_PATH: receiptLink }, { request }),
      /Could not read a protected independent completion receipt/);
    const publicReceipt = join(dir, 'public-receipt.json');
    await writeFile(publicReceipt, JSON.stringify(result), { mode: 0o644 });
    await assert.rejects(archive({ ...env, TEVIQ_BACKUP_EXISTING_RECEIPT_PATH: publicReceipt }, { request }),
      /Could not read a protected independent completion receipt/);
    assert.deepEqual(await archive(withReceipt, { request }), {
      status: 'already_archived', date: result.date, key: result.key, bucket: result.bucket,
      endpoint: result.endpoint, bytes: result.bytes, sha256: result.sha256
    });
    assert.equal(gets, 1);
    const keyOnUpload = JSON.parse(await readFile(testInfo, 'utf8')).Key;
    const { rules } = require('../docs/INDIA_STAGING_R2_LIFECYCLE.json');
    assert.equal(rules.length, 1);
    assert.equal(rules[0].enabled, true);
    assert.equal(keyOnUpload, rules[0].conditions.prefix + result.date + '.tar');
    assert.deepEqual(rules[0].deleteObjectsTransition.condition, { type: 'Age', maxAge: 30 * 86400 });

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

    const evidence = { archive: testArchive, privateKey: privateKeyPath, sha256: result.sha256,
      bytes: result.bytes, date: result.date };
    const resultVerified = await verifyArchive(evidence);
    assert.deepEqual(resultVerified, { status: 'verified', date: result.date, bytes: result.bytes,
      sha256: result.sha256, migrations: 292, uploadCount: 1 });
    const noKeys = { ...evidence, privateKey: '/missing-offline-private-key' };
    await assert.rejects(verifyArchive({ ...noKeys, sha256: '0'.repeat(64) }), /SHA-256 does not match/);
    await assert.rejects(verifyArchive({ ...noKeys, bytes: result.bytes - 1 }), /size or file type/);
    await assert.rejects(verifyArchive({ ...noKeys, date: '2000-01-01' }), /date does not match/);
    const captured = Date.parse(header.capturedAt);
    const limit = 30 * 24 * 60 * 60 * 1000;
    await assert.rejects(verifyArchive(noKeys, captured - 1), /outside the 30-day window/);
    await assert.rejects(verifyArchive(noKeys, captured + limit), /outside the 30-day window/);
    assert.equal((await verifyArchive(evidence, captured + limit - 1)).status, 'verified');

    const alternate = join(dir, 'modified.tar');
    async function alteredEvidence(entries) {
      const result = spawnSync('tar', ['-cf', alternate, '-C', dir, ...entries], { encoding: 'utf8' });
      assert.equal(result.status, 0);
      const bytes = await readFile(alternate);
      return { ...evidence, archive: alternate, bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex') };
    }
    await writeFile(join(dir, 'format.json'), tar('format.json'));
    await writeFile(join(dir, 'manifest.enc'), tar('manifest.enc'));
    await writeFile(join(dir, 'database.enc'), tar('database.enc'));
    await symlink('database.enc', join(dir, 'object-0.enc'));
    await assert.rejects(verifyArchive(await alteredEvidence(['format.json', 'manifest.enc', 'database.enc', 'object-0.enc'])),
      /non-regular/);
    await rm(join(dir, 'object-0.enc'));
    await writeFile(join(dir, 'object-0.enc'), originalBytes);
    const entries = ['format.json', 'manifest.enc', 'database.enc', 'object-0.enc'];
    await assert.rejects(verifyArchive(await alteredEvidence([...entries, 'database.enc'])), /duplicate/);
    await assert.rejects(verifyArchive(await alteredEvidence(entries.slice(0, -1))), /manifest scope/);
    await assert.rejects(verifyArchive(await alteredEvidence(entries)), /authenticate/);
    await writeFile(join(dir, 'extra.txt'), 'unlisted member');
    await assert.rejects(verifyArchive(await alteredEvidence([...entries, 'extra.txt'])), /unsafe/);

    await rm(testArchive);
    await rm(testInfo);
    await assert.rejects(archive(withReceipt, { request }), /recorded archive is missing/);
    await writeFile(putResponse, 'stored');
    const recovered = await archive(env, { request });
    const stored = await readFile(testArchive);
    assert.equal(recovered.status, 'archived');
    assert.equal(recovered.sha256, createHash('sha256').update(stored).digest('hex'));
    assert.equal(recovered.bytes, stored.length);
    await rm(testArchive);
    await rm(testInfo);

    await writeFile(putResponse, 'absent');
    await assert.rejects(() => archive(env, { request }), /upload did not complete/);
    await assert.rejects(() => readFile(testArchive), (error) => error.code === 'ENOENT');
    await writeFile(putResponse, 'mismatch');
    await assert.rejects(() => archive(env, { request }), /upload did not complete/);
    await rm(putResponse);
    await rm(testArchive);
    await rm(testInfo);

    await assert.rejects(() => archive(env, { request: async () => new Response(original, {
      headers: { etag: '"changed"' }
    }) }), /upload version changed/);
    await assert.rejects(() => readFile(testArchive), (error) => error.code === 'ENOENT');
    await assert.rejects(() => archive({ ...env, TEVIQ_BACKUP_MAX_BYTES: '1024' }, { request }),
      /Encrypted archive exceeds/);
    await assert.rejects(() => readFile(testArchive), (error) => error.code === 'ENOENT');
    const staged = await mkdtemp(join(dir, 'supervised-'));
    const prepared = await archive({ ...env, AWS_ACCESS_KEY_ID: '', AWS_SECRET_ACCESS_KEY: '', AWS_SESSION_TOKEN: '' },
      { prepareDirectory: staged, request });
    assert.equal(prepared.status, 'prepared_locally');
    await assert.rejects(() => readFile(testArchive), { code: 'ENOENT' });
    await assert.rejects(uploadPrepared(env, staged, { ...prepared, sha256: '0'.repeat(64) }), /changed since review/);
    const approvedUpload = await uploadPrepared(env, staged, prepared);
    assert.equal(approvedUpload.status, 'archived');
    const restoreDir = await mkdtemp(join(dir, 'restore-'));
    const restored = await downloadArchive(env, restoreDir, approvedUpload);
    assert.equal(restored.status, 'downloaded_verified');
    const extracted = join(restoreDir, 'authenticated');
    assert.equal((await verifyArchive({ ...approvedUpload, archive: restored.archive, privateKey: privateKeyPath,
      restoreDirectory: extracted })).status,
      'verified');
    assert.equal(await readFile(join(extracted, 'database.dump'), 'utf8'), dump);
    assert.equal(await readFile(join(extracted, 'original-0'), 'utf8'), original);
    await assert.rejects(uploadPrepared(env, staged, prepared), /already exists/);
    console.log('Staging archive verified for scoped capture, immutable upload recovery, retention, and offline integrity.');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
