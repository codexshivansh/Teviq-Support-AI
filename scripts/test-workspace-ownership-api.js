const assert = require('node:assert/strict');
const service = require('../services/brand.service');

const previous = {
  url: process.env.SUPABASE_URL,
  key: process.env.SUPABASE_SERVICE_ROLE_KEY,
  fetch: global.fetch
};
process.env.SUPABASE_URL = 'https://fixture.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'fixture-service-role';

(async () => {
  const requests = [];
  global.fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    if (String(url).includes('/rpc/create_client_workspace')) return new Response(JSON.stringify('client'), { status: 200 });
    if (String(url).includes('/client_workspace_owners?')) return new Response(JSON.stringify([{ brand_id: 'client' }]), { status: 200 });
    throw new Error('Unexpected request');
  };
  const payload = {
    id: 'client', brand_name: 'Client', brand_category: 'Fashion',
    support_language: 'English', is_active: true
  };
  const brand = await service.createClientWorkspace(payload, 'clerk-owner');
  assert.equal(brand.brandId, 'client');
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(JSON.parse(requests[0].options.body).p_owner_user_id, 'clerk-owner');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer fixture-service-role');
  assert.equal(await service.getClientWorkspaceForOwner('clerk-owner'), 'client');
  assert.match(requests[1].url, /owner_user_id=eq\.clerk-owner/);
  console.log('PASS workspace RPC and owner recovery use server credentials and authenticated owner ID');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  global.fetch = previous.fetch;
  if (previous.url === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = previous.url;
  if (previous.key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = previous.key;
});
