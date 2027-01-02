const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { PGlite } = require('@electric-sql/pglite');
const express = require('express');
const { encryptValue } = require('../services/shopifyCredentials.service');
const router = require('../routes/instagram.routes');

const secret = ' synthetic-instagram-app-secret ';
const connections = new Map([['fixture-account-a', 'workspace-a'], ['fixture-account-b', 'workspace-b']]);
const timestamp = 1792160000000;

function callback(...accounts) {
  return JSON.stringify({ object: 'instagram', entry: accounts.map(id => ({
    id,
    messaging: [{ sender: { id: 'fixture-customer' }, recipient: { id }, timestamp,
      message: { mid: 'fixture-message', text: '  नमस्ते  ' } }]
  })) }, null, 2);
}

function sign(body) {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

test('Instagram verifies the callback before accessing the account-scoped durable inbox', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create table brands(id text primary key);
    insert into brands values ('workspace-a'), ('workspace-b');
    create table instagram_webhook_events(message_id text primary key);
  `);
  await db.exec(readFileSync(join(__dirname, '../supabase/migrations/0028_add_channel_message_inbox.sql'), 'utf8'));
  const loadMessages = async () => (await db.query(`
    select account_id, brand_id, message_id, customer_id, message, status
    from channel_message_inbox order by account_id
  `)).rows;

  const env = {
    SUPABASE_URL: 'https://fixture.invalid', SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-role',
    SHOPIFY_CREDENTIALS_SECRET: 'synthetic-encryption-key', INSTAGRAM_APP_SECRET: undefined,
    INSTAGRAM_WEBHOOK_VERIFY_TOKEN: undefined, INSTAGRAM_SEEN_WEBHOOK_FORMAT: undefined
  };
  const savedEnv = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  function setEnv(values) {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  setEnv(env);
  t.after(() => setEnv(savedEnv));

  const request = global.fetch;
  const lookups = [];
  let writeCount = 0;
  let storeUnavailable = false;
  let encryptedToken = encryptValue('synthetic-provider-token');
  t.mock.method(global, 'fetch', async (url, options) => {
    const target = new URL(url);
    assert.equal(target.origin, env.SUPABASE_URL);
    assert.equal(options.headers.apikey, env.SUPABASE_SERVICE_ROLE_KEY);
    if (target.pathname === '/rest/v1/instagram_connections') {
      assert.equal(target.searchParams.get('status'), 'eq.active');
      const account = target.searchParams.get('instagram_user_id').slice(3);
      lookups.push(account);
      const brand = connections.get(account);
      return Response.json(brand ? [{ brand_id: brand, instagram_user_id: account,
        access_token_encrypted: encryptedToken, status: 'active' }] : []);
    }

    assert.equal(target.pathname, '/rest/v1/channel_message_inbox');
    assert.equal(target.searchParams.get('on_conflict'), 'channel,account_id,message_id');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Prefer, 'resolution=ignore-duplicates,return=minimal');
    writeCount += 1;
    if (storeUnavailable) return new Response(null, { status: 503 });
    await db.query(`
      insert into channel_message_inbox(channel, account_id, message_id, brand_id, customer_id, message, event_at)
      select channel, account_id, message_id, brand_id, customer_id, message, event_at
      from jsonb_to_recordset($1) as event(channel text, account_id text, message_id text, brand_id text,
        customer_id text, message text, event_at timestamptz)
      on conflict (channel, account_id, message_id) do nothing
    `, [options.body]);
    return new Response(null, { status: 201 });
  });

  const app = express();
  app.use(express.json({ limit: '1mb', verify: (req, _res, bytes) => { req.rawBody = Buffer.from(bytes); } }));
  app.use('/api/instagram', router);
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const url = `http://127.0.0.1:${server.address().port}/api/instagram/webhook`;

  async function post(payload, signature) {
    const headers = { 'Content-Type': 'application/json' };
    if (signature !== undefined) headers['X-Hub-Signature-256'] = signature;
    const response = await request(url, { method: 'POST', headers, body: payload });
    await response.text();
    return response.status;
  }

  const body = callback(...connections.keys());
  assert.equal(await post(body, sign(body)), 503);
  process.env.INSTAGRAM_APP_SECRET = '   ';
  assert.equal(await post(body, sign(body)), 503);
  process.env.INSTAGRAM_APP_SECRET = secret;
  assert.equal(await post(body), 401);
  assert.equal(await post(body, 'sha256=invalid'), 401);
  assert.equal(await post(JSON.stringify(JSON.parse(body)), sign(body)), 401);
  assert.deepEqual(lookups, []);
  assert.equal(writeCount, 0);
  assert.deepEqual(await loadMessages(), []);

  const unrelated = callback('unconnected-account');
  assert.equal(await post(unrelated, sign(unrelated)), 503);
  assert.deepEqual(lookups, ['unconnected-account']);
  assert.equal(writeCount, 0);

  storeUnavailable = true;
  assert.equal(await post(body, sign(body)), 503);
  assert.deepEqual(await loadMessages(), []);
  storeUnavailable = false;
  assert.equal(await post(body, sign(body)), 200);
  await db.exec("update channel_message_inbox set status = 'sent' where brand_id = 'workspace-a'");
  assert.equal(await post(body, sign(body)), 200);
  assert.equal(writeCount, 3);
  assert.deepEqual(await loadMessages(), [...connections].map(([account, brand], index) => ({
    account_id: account, brand_id: brand, message_id: 'fixture-message', customer_id: 'fixture-customer',
    message: 'नमस्ते', status: index === 0 ? 'sent' : 'pending'
  })));

  const expectedToken = ' fixture-verify-token ';
  const challenge = `${url}?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(expectedToken)}&hub.challenge=123`;
  assert.equal((await request(challenge)).status, 503);
  process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN = '   ';
  assert.equal((await request(challenge)).status, 503);
  process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN = expectedToken;
  assert.equal((await request(challenge.replace('fixture-verify-token', 'wrong'))).status, 403);
  const handshake = await request(challenge);
  assert.equal(handshake.status, 200);
  assert.equal(await handshake.text(), '123');

  // Same durable intake, with the isolated Unified app's parent secret.
  const unifiedEnv = {
    NODE_ENV: 'staging', INSTAGRAM_LOGIN_MODE: 'unified',
    INSTAGRAM_UNIFIED_META_APP_ID: '1504217235250633',
    INSTAGRAM_UNIFIED_META_APP_SECRET: 'unified-synthetic-secret',
    INSTAGRAM_UNIFIED_CONFIG_ID: '12345',
    INSTAGRAM_UNIFIED_BRAND_ID: 'teviq-billing-qa-7c1dd417ec11',
    ISOLATED_TEST_SUPABASE_URL: env.SUPABASE_URL,
    PRODUCTION_SUPABASE_URL: 'https://apiqffvbwumuwgiutexr.supabase.co'
  };
  const savedUnifiedEnv = Object.fromEntries(Object.keys(unifiedEnv).map(key => [key, process.env[key]]));
  t.after(() => setEnv(savedUnifiedEnv));
  setEnv(unifiedEnv);
  const unified = require('../integrations/instagram/instagramUnified.service');
  const unifiedConfig = unified.getUnifiedConfig();
  connections.set(unifiedConfig.accountId, unifiedConfig.brandId);
  await db.query('insert into brands values ($1)', [unifiedConfig.brandId]);
  encryptedToken = unified.encodeUnifiedCredential({ accessToken: 'synthetic-system-token',
    clientBusinessId: '123', instagramUserId: unifiedConfig.accountId }, unifiedConfig);
  const unifiedBody = callback(unifiedConfig.accountId);
  const writesBeforeUnified = writeCount;
  assert.equal(await post(unifiedBody, sign(unifiedBody)), 401);
  assert.equal(writeCount, writesBeforeUnified);
  const signature = `sha256=${createHmac('sha256', unifiedConfig.appSecret).update(unifiedBody).digest('hex')}`;
  assert.equal(await post(unifiedBody, signature), 200);
  assert.equal(await post(unifiedBody, signature), 200);
  assert.equal((await loadMessages()).filter(row => row.brand_id === unifiedConfig.brandId).length, 1);
  process.env.NODE_ENV = 'production';
  assert.equal(await post(unifiedBody, signature), 503);

});
