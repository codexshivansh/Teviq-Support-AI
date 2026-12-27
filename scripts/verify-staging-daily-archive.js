'use strict';

const { spawn, execFileSync } = require('node:child_process');
const { constants: fsConstants, createWriteStream } = require('node:fs');
const { open, mkdtemp, mkdir, rm, writeFile } = require('node:fs/promises');
const { constants, createDecipheriv, createHash, privateDecrypt } = require('node:crypto');
const { tmpdir } = require('node:os');
const { isAbsolute, join } = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { parseArgs } = require('node:util');
const { authenticatedData } = require('./staging-daily-archive');

const retentionMs = 30 * 24 * 60 * 60 * 1000;
const format = 'teviq-staging-archive-v1';
const hashPattern = /^[a-f0-9]{64}$/;
const mandatory = ['format.json', 'manifest.enc', 'database.enc'];
const basename = /^(?:format\.json|manifest\.enc|database\.enc|object-(?:0|[1-9]\d*)\.enc)$/;

async function pinArchive(source, target, size, sha256) {
  const file = await open(source, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== size) throw new Error('Archive size or file type does not match.');
    let count = 0;
    const digest = createHash('sha256');
    const check = new Transform({
      transform(chunk, _encoding, done) {
        count += chunk.length;
        if (count > size) return done(new Error('Archive size changed.'));
        digest.update(chunk);
        return done(null, chunk);
      }
    });
    await pipeline(file.createReadStream({ autoClose: false }), check, createWriteStream(target, {
      mode: 0o600, flags: 'wx'
    }));
    if (count !== size || digest.digest('hex') !== sha256) throw new Error('Archive size or SHA-256 does not match.');
  } finally {
    await file.close();
  }
}

function listArchive(file) {
  function lines(flags) {
    return execFileSync('tar', [flags, file], { encoding: 'utf8', timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024, env: { PATH: process.env.PATH, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'] }).replace(/\n$/, '').split('\n');
  }
  const names = lines('-tf');
  const types = lines('-tvf');
  if (names.length !== types.length || new Set(names).size !== names.length
    || !mandatory.every(name => names.includes(name))
    || names.some((name, i) => !basename.test(name) || !types[i].startsWith('-') || !types[i].endsWith(' ' + name))) {
    throw new Error('Archive has missing, duplicate, unsafe or non-regular entries.');
  }
  return names;
}

async function consumeEntry(file, name, consume) {
  const child = spawn('tar', ['-xOf', file, '--', name], { timeout: 120_000,
    env: { PATH: process.env.PATH, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'] });
  const finished = new Promise(resolve => {
    child.once('error', () => resolve(false));
    child.once('close', code => resolve(code === 0));
  });
  try {
    const result = await consume(child.stdout);
    if (!await finished) throw new Error('Could not read an archive entry.');
    return result;
  } catch (error) {
    child.kill();
    await finished;
    throw error;
  }
}

function parseObject(chunks, label) {
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // Never put plaintext metadata or parse fragments into logs.
  }
  throw new Error('Invalid archive ' + label + '.');
}

async function readHeader(stream) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > 4096) throw new Error('Archive header is too large.');
    chunks.push(chunk);
  }
  return parseObject(chunks, 'header');
}

async function decryptEntry(file, name, key, runId, limit, capture = false) {
  return consumeEntry(file, name, async stream => {
    const hash = createHash('sha256');
    const chunks = [];
    let bytes = 0;
    let tail = Buffer.alloc(0);
    let decipher;
    function measure(chunk) {
      bytes += chunk.length;
      if (bytes > limit) throw new Error('Archive entry exceeded its expected size.');
      hash.update(chunk);
      if (capture) chunks.push(chunk);
    }
    try {
      for await (const chunk of stream) {
        const block = Buffer.concat([tail, chunk]);
        const start = decipher ? 0 : 12;
        if (block.length < start + 16) {
          tail = block;
          continue;
        }
        if (!decipher) {
          decipher = createDecipheriv('aes-256-gcm', key, block.subarray(0, 12));
          decipher.setAAD(authenticatedData(runId, name));
        }
        measure(decipher.update(block.subarray(start, -16)));
        tail = block.subarray(-16);
      }
      if (!decipher || tail.length !== 16) throw new Error('Incomplete encrypted archive entry.');
      decipher.setAuthTag(tail);
      let final;
      try { final = decipher.final(); }
      catch { throw new Error('Could not authenticate encrypted archive entry.'); }
      measure(final);
      const result = { bytes, sha256: hash.digest('hex') };
      if (capture === 'bytes') result.value = Buffer.concat(chunks);
      else if (capture) result.value = parseObject(chunks, 'manifest');
      return result;
    } finally {
      for (const chunk of chunks) chunk.fill(0);
    }
  });
}

function validateDate(value, date, now) {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== value
    || value.slice(0, 10) !== date || timestamp > now || now - timestamp >= retentionMs) {
    throw new Error('Archive date does not match or is outside the 30-day window.');
  }
}

function expectedEntries(manifest, header, names, bytes, date, now) {
  validateDate(manifest.capturedAt, date, now);
  if (manifest.capturedAt !== header.capturedAt || manifest.source !== 'isolated-staging'
    || manifest.bucket !== 'knowledge-documents' || !Number.isSafeInteger(manifest.migrations)
    || manifest.migrations < 1 || !Array.isArray(manifest.originals)
    || names.length !== mandatory.length + manifest.originals.length) throw new Error('Archive manifest scope does not match.');

  const objectNames = new Set();
  const entries = [{ name: 'database.enc', bytes: manifest.database?.bytes, hash: manifest.database?.sha256 }];
  for (const [index, original] of manifest.originals.entries()) {
    if (!original || original.entry !== 'object-' + index + '.enc' || typeof original.name !== 'string'
      || original.name.split('/').some(part => !part || part === '.' || part === '..')
      || objectNames.has(original.name) || typeof original.size !== 'string' || !/^\d+$/.test(original.size)) {
      throw new Error('Archive original metadata does not match.');
    }
    objectNames.add(original.name);
    entries.push({ name: original.entry, bytes: Number(original.size), hash: original.sha256 });
  }
  const nameSet = new Set(names);
  if (entries[0].bytes < 1 || entries.some(entry => !nameSet.has(entry.name) || !hashPattern.test(entry.hash || '')
    || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || entry.bytes > bytes)) {
    throw new Error('Archive entry evidence does not match.');
  }
  return entries;
}

async function verifyArchive({ archive, privateKey, sha256, bytes, date, restoreDirectory }, now = Date.now()) {
  const day = Date.parse(date);
  if (!archive || !privateKey || !hashPattern.test(sha256 || '') || !Number.isSafeInteger(bytes) || bytes < 1
    || bytes > 5_000_000_000 || !/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !Number.isFinite(day)
    || new Date(day).toISOString().slice(0, 10) !== date) {
    throw new Error('Provide an archive, private key path, independent SHA-256, byte size and UTC date.');
  }
  const directory = await mkdtemp(join(tmpdir(), 'teviq-offline-verify-'));
  const file = join(directory, 'pinned.tar');
  let key;
  const plain = [];
  let restoreCreated = false;
  let restoreComplete = false;
  try {
    if (restoreDirectory && (!isAbsolute(restoreDirectory) || bytes > 16 * 1024 * 1024)) {
      throw new Error('A supervised restore needs an absolute disposable path and an archive at most 16 MiB.');
    }
    await pinArchive(archive, file, bytes, sha256);
    const names = listArchive(file);
    const header = await consumeEntry(file, 'format.json', readHeader);
    validateDate(header.capturedAt, date, now);
    if (header.format !== format || !/^[a-f0-9-]{36}$/.test(header.runId || '')
      || !/^[A-Za-z0-9+/]{1,2048}={0,2}$/.test(header.wrappedKey || '')) throw new Error('Unsupported archive envelope.');

    const keyFile = await open(privateKey, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    try {
      const info = await keyFile.stat();
      if (!info.isFile() || (info.mode & 0o077) || info.size < 1 || info.size > 16 * 1024) {
        throw new Error('The offline private key must be a restricted regular PEM file.');
      }
      const pem = await keyFile.readFile();
      try {
        key = privateDecrypt({ key: pem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
          Buffer.from(header.wrappedKey, 'base64'));
      } finally {
        pem.fill(0);
      }
    } finally {
      await keyFile.close();
    }
    if (key.length !== 32) throw new Error('Invalid archive data key.');
    const { value: manifest } = await decryptEntry(file, 'manifest.enc', key, header.runId, 32 * 1024 * 1024, true);
    const entries = expectedEntries(manifest, header, names, bytes, date, now);
    for (const entry of entries) {
      const actual = await decryptEntry(file, entry.name, key, header.runId, entry.bytes,
        restoreDirectory ? 'bytes' : false);
      if (restoreDirectory) plain.push(actual.value);
      if (actual.bytes !== entry.bytes || actual.sha256 !== entry.hash) throw new Error('An authenticated entry did not match its manifest.');
    }
    if (restoreDirectory) {
      await mkdir(restoreDirectory, { mode: 0o700 });
      restoreCreated = true;
      for (const [index, contents] of plain.entries()) {
        await writeFile(join(restoreDirectory, index === 0 ? 'database.dump' : `original-${index - 1}`),
          contents, { mode: 0o600, flag: 'wx' });
      }
      await writeFile(join(restoreDirectory, 'inventory.json'), JSON.stringify({
        migrations: manifest.migrations, originals: manifest.originals
      }), { mode: 0o600, flag: 'wx' });
      restoreComplete = true;
    }
    return { status: 'verified', date, bytes, sha256, migrations: manifest.migrations, uploadCount: manifest.originals.length };
  } finally {
    for (const contents of plain) contents.fill(0);
    if (restoreCreated && !restoreComplete) await rm(restoreDirectory, { recursive: true, force: true });
    key?.fill(0);
    await rm(directory, { recursive: true, force: true });
  }
}

if (require.main === module) {
  (async () => {
    const { values } = parseArgs({ options: {
      archive: { type: 'string' }, 'private-key': { type: 'string' }, sha256: { type: 'string' },
      bytes: { type: 'string' }, date: { type: 'string' }, 'restore-directory': { type: 'string' }
    } });
    console.log(JSON.stringify(await verifyArchive({
      ...values, privateKey: values['private-key'], bytes: /^\d+$/.test(values.bytes || '') ? Number(values.bytes) : NaN,
      restoreDirectory: values['restore-directory']
    })));
  })().catch(error => {
    console.error('Offline staging archive verification failed:', error.message);
    process.exitCode = 1;
  });
}

module.exports = { verifyArchive };
