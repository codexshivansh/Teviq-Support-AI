const assert = require('node:assert/strict');
const express = require('express');
(async () => {
 const app = express();
 app.use(express.json({verify: (req,res,body) => {req.rawBody = body;}}));
 app.use((req, res, next) => {
  if (req.get('X-Test-Session') === 'legacy-owner') {
   req.auth = { userId: 'user_fixture', sessionType: 'clerk', role: 'teviq_admin' };
  }
  next();
 });
 let currentRole = 'owner';
 let orderReads = 0;
 app.post('/rest/v1/rpc/workspace_team_role', (req, res) => {
  assert.deepEqual(req.body, { p_user_id: 'user_fixture', p_brand_id: 'fixture' });
  res.json(currentRole);
 });
 app.get('/rest/v1/billing_orders', (req, res) => {
  orderReads++;
  assert.equal(req.query.id, 'eq.fixture-order');
  assert.equal(req.query.brand_id, 'eq.fixture');
  assert.equal(req.query.owner_user_id, 'eq.user_fixture');
  res.json([{ status: 'activated' }]);
 });
 app.use('/billing', require('../routes/billing.routes'));
 app.use('/webhook', require('../routes/billingWebhook.routes'));
 const server = app.listen(0, '127.0.0.1');
 await new Promise(resolve => server.once('listening', resolve));
 const url = `http://127.0.0.1:${server.address().port}`;
 try {
  process.env.BILLING_TEST_ENABLED = 'false';
  assert.equal((await fetch(url+'/billing/plans')).status,503);
  process.env.BILLING_TEST_ENABLED = 'true'; process.env.NODE_ENV='production';
  assert.equal((await fetch(url+'/billing/plans')).status,503);
  process.env.NODE_ENV='test';
  assert.equal((await fetch(url+'/billing/plans')).status,403);
  assert.equal((await fetch(url+'/webhook',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).status,401);
  process.env.WORKSPACE_TEAM_STAGING_ENABLED = 'true';
  delete process.env.ISOLATED_TEST_SUPABASE_URL;
  const headers = { 'X-Test-Session': 'legacy-owner' };
  for (const path of ['/orders', '/orders/fixture/reconcile']) {
   const response = await fetch(url + '/billing/fixture' + path, { method: 'POST', headers });
   assert.equal(response.status, 503);
   assert.equal((await response.json()).error, 'workspace_access_unavailable');
   assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  process.env.SUPABASE_URL = url;
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'fixture-service-key';
  const reconcile = () => fetch(url + '/billing/fixture/orders/fixture-order/reconcile', { method: 'POST', headers });
  const ownerResponse = await reconcile();
  assert.equal(ownerResponse.status, 200);
  assert.deepEqual(await ownerResponse.json(), { status: 'already_activated' });

  currentRole = 'admin';
  assert.equal((await reconcile()).status, 403);
  currentRole = null;
  assert.equal((await reconcile()).status, 403);
  assert.equal(orderReads, 1);
  console.log('PASS disabled/production/unauthenticated gates unsigned webhook rejection and isolated team owner gate');
 } finally {server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));}
})().catch(e=>{console.error(e);process.exitCode=1;});
