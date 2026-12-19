const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');

const calls = [];
let currentRole = 'admin';
function substitute(path, exports) {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

substitute('../controllers/chat.controller', {
  handleChat(req, res) {
    calls.push({ brand: req.body.brand_id, userId: req.auth?.userId });
    res.json({ reply: 'fixture' });
  }
});
substitute('@supabase/supabase-js', {
  createClient: () => ({
    async rpc(name, args) {
      assert.equal(name, 'workspace_team_operational_role');
      assert.equal(args.p_user_id, 'user_test');
      return { data: args.p_brand_id === 'qa-workspace' ? currentRole : null };
    }
  })
});

async function main() {
  process.env.NODE_ENV = 'test';
  process.env.WORKSPACE_TEAM_STAGING_ENABLED = 'true';
  process.env.SUPABASE_URL = 'http://127.0.0.1';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'fixture-key';
  const authPath = require.resolve('../middleware/clerkAuth.middleware');
  substitute(authPath, {
    requireClerkAuth(req, res, next) {
      if (!req.get('Authorization')) return res.sendStatus(401);
      req.auth = { sessionType: 'clerk', userId: 'user_test' };
      next();
    }
  });

  const app = express();
  app.use(express.json());
  app.use(require('../routes/chat.routes'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  function post(path, body, authenticated = false) {
    return fetch(base + path, {
      method: 'POST', headers: {
        'Content-Type': 'application/json',
        ...(authenticated ? { Authorization: 'Bearer fixture' } : {})
      }, body: JSON.stringify(body)
    });
  }

  try {
    const payload = { brandId: 'qa-workspace', brand_id: 'other-workspace', message: 'test' };
    assert.equal((await post('/playground', payload)).status, 401);
    assert.equal((await post('/playground', { ...payload, brandId: 'QA-workspace' }, true)).status, 400);
    const allowed = await post('/playground', payload, true);
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(calls, [{ brand: 'qa-workspace', userId: 'user_test' }]);

    assert.equal((await post('/playground', { ...payload, brandId: 'other-workspace' }, true)).status, 403);
    for (const role of ['manager', 'agent', 'viewer', null]) {
      currentRole = role;
      assert.equal((await post('/playground', payload, true)).status, 403);
    }
    assert.equal(calls.length, 1);
    currentRole = 'owner';
    assert.equal((await post('/playground', payload, true)).status, 200);
    process.env.WORKSPACE_TEAM_STAGING_ENABLED = 'false';
    assert.equal((await post('/playground', payload, true)).status, 404);
    assert.equal((await post('/', payload)).status, 200);
    assert.deepEqual(calls.at(-1), { brand: 'other-workspace', userId: undefined });
    console.log('PASS authenticated Playground roles, exact workspace binding, immediate revocation and public widget compatibility');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
