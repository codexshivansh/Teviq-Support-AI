'use strict';
const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync } = require('node:crypto');
const { archiveEnvironment } = require('./supervised-staging-backup');

const now = Date.parse('2026-12-27T18:30:00Z') / 1000;
const date = '2026-12-27';
const origin = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
const bucket = 'teviq-staging-backups';
const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
const config = {
  date, r2Account: 'a'.repeat(32), r2Bucket: bucket, sourceOrigin: origin,
  productionOrigin: 'https://fixture-production.supabase.co', caPath: '/fixture/ca.pem',
  storageSubject: 'fixture-id', storagePublishableKey: 'sb_publishable_fixture',
  awsBinDirectory: '/fixture/vendor-aws-cli', recoveryPublicKey: publicKey.export({ type: 'spki', format: 'pem' }),
  recoveryFingerprint: createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex'),
};
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const makeJwt = claims => `${part({ alg: 'HS256' })}.${part(claims)}.fixture`;
const source = {
  databaseUrl: 'postgresql://teviq_backup_20261227:synthetic@db.eqhuiejxacgjmgrbubgw.supabase.co/postgres',
  storageBearer: makeJwt({ sub: 'fixture-id', role: 'authenticated', iss: origin + '/auth/v1', iat: now, exp: now + 600 }),
  issuedAt: now, databaseExpiresAt: now + 600, storageExpiresAt: now + 600
};
function child(role, overrides = {}) {
  const id = 'b'.repeat(32);
  const jwt = makeJwt({
    iss: id, sub: 'a'.repeat(32), aud: 'a'.repeat(32) + '.r2.cloudflarestorage.com', bucket,
    actions: [role === 'writer' ? 'PutObject' : 'GetObject', 'HeadObject'],
    paths: { objectPaths: [`isolated-staging/${date}.tar`], prefixPaths: [] }, iat: now, exp: now + 600,
    ...overrides
  });
  return { accessKeyId: id, secretAccessKey: createHash('sha256').update(jwt).digest('hex'),
    sessionToken: Buffer.from('jwt/' + jwt).toString('base64') };
}
function load(stage, record, service, reviewed = config, time = now) {
  return archiveEnvironment(stage, reviewed, name => {
    assert.equal(name, `teviq-staging-backup-${service}-${date}`.replace('backup-lease-', 'r2-lease-'));
    return record;
  }, time);
}
const prepare = load('prepare', source, 'source');
assert.equal(prepare.DATABASE_URL, source.databaseUrl);
assert.equal(prepare.AWS_SECRET_ACCESS_KEY, undefined);
const upload = load('upload', child('writer'), 'lease-writer');
const download = load('download', child('reader'), 'lease-reader');
for (const env of [upload, download]) {
  assert.equal(env.DATABASE_URL, undefined);
  assert.equal(env.TEVIQ_BACKUP_STORAGE_TOKEN, undefined);
}
assert.throws(() => load('upload', child('reader'), 'lease-writer'), /claims/);
assert.throws(() => load('upload', child('writer', { paths: { prefixPaths: ['isolated-staging/'] } }), 'lease-writer'), /claims/);
assert.throws(() => load('upload', child('writer'), 'lease-writer', config, now + 601), /90 minutes/);
assert.throws(() => load('prepare', { ...source, databaseUrl: source.databaseUrl.replace('teviq_backup_20261227', 'postgres') },
  'source'), /database identity/);
assert.throws(() => load('prepare', source, 'source', { ...config, storageSubject: 'other-fixture' }), /identity/);
console.log('Synthetic Keychain entry routing, scope and expiry checks passed.');
