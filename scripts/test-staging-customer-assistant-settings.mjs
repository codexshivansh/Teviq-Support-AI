import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertExpectedPreviewAsset, previewOrigin, stagingBackend } from './staging-team-preview.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const localAssets = process.argv.includes('--local-assets');
const invitationHistory = process.argv.includes('--invitation-history');
const invitationPermissions = process.argv.includes('--invitation-permissions');
const structuredKnowledge = process.argv.includes('--structured-knowledge');
const knowledgeDocuments = process.argv.includes('--knowledge-documents');
const knowledgeAccess = process.argv.includes('--knowledge-access');
const ownerPanel = process.argv.includes('--owner-panel-revocation');
const conversationRevocation = process.argv.includes('--conversation-revocation');
const analyticsRevocation = process.argv.includes('--analytics-revocation');
const deliveryReview = process.argv.includes('--delivery-review');
const billingOwnerRevocation = process.argv.includes('--billing-owner-revocation');
const billingRetentionOwner = process.argv.includes('--billing-retention-owner');
const playgroundRevocation = process.argv.includes('--playground-revocation');
const memberRemoval = process.argv.includes('--member-removal');
const downgradeSeats = process.argv.includes('--downgrade-seats');
const transferNominee = process.argv.includes('--transfer-nominee');
assert.ok([invitationHistory, invitationPermissions, structuredKnowledge, knowledgeDocuments, knowledgeAccess, ownerPanel, conversationRevocation, analyticsRevocation, deliveryReview, billingOwnerRevocation, billingRetentionOwner, playgroundRevocation, memberRemoval, downgradeSeats, transferNominee].filter(Boolean).length <= 1,
  'Choose a single Customer Team scenario.');
assert.ok(process.argv.slice(2).every(arg =>
  ['--local-assets', '--invitation-history', '--invitation-permissions', '--structured-knowledge', '--knowledge-documents', '--knowledge-access', '--owner-panel-revocation', '--conversation-revocation', '--analytics-revocation', '--delivery-review', '--billing-owner-revocation', '--billing-retention-owner', '--playground-revocation', '--member-removal', '--downgrade-seats', '--transfer-nominee'].includes(arg)),
  'Use the guarded local assets flag and the desired Customer Team scenario.');
const dashboard = process.env.TEVIQ_QA_DASHBOARD_CHECKOUT;
const token = process.env.VERCEL_OIDC_TOKEN;
assert.ok(dashboard && token, 'Use a dashboard checkout and its Preview OIDC token.');
const fromRepo = createRequire(repo + '/package.json');
const { createClient } = fromRepo('@supabase/supabase-js');
const { chromium } = createRequire(dashboard + '/package.json')('playwright');
const env = fromRepo('dotenv').parse(readFileSync(repo + '/.env.staging'));
const ref = 'eqhuiejxacgjmgrbubgw';
assert.ok(fromRepo('./config/env').isBillingTestDatabaseConfigured(env));
assert.equal(new URL(env.ISOLATED_TEST_SUPABASE_URL).origin, 'https://' + ref + '.supabase.co');
const db = new URL(env.DATABASE_URL);
assert.ok(db.hostname === 'db.' + ref + '.supabase.co' ||
  (db.hostname.endsWith('.pooler.supabase.com') && decodeURIComponent(db.username).endsWith('.' + ref)));
assert.match(env.CLERK_SECRET_KEY, /^sk_test_/);
const origin = previewOrigin;
const backend = stagingBackend;
const health = await (await fetch(backend + '/health')).json();
assert.equal(health.environment, 'staging');
assert.equal(health.service, 'teviq-support-ai-backend');
assert.equal(health.ok, true);
if (localAssets) {
  const html = readFileSync(resolve(dashboard, 'dist/index.html'), 'utf8');
  assert.match(html, /\/assets\/[^"']+\.js/, 'Build the guarded dashboard before using local assets.');
}
const clerk = await fetch('https://api.clerk.com/v1/instance', {
  headers: { Authorization: 'Bearer ' + env.CLERK_SECRET_KEY }
});
assert.equal(clerk.status, 200);
const instance = await clerk.json();
assert.equal(instance.id, 'ins_3FpCZAHvYPBc3Gjm4EY0qltvale');
assert.equal(instance.environment_type, 'development');

function sql(statement) {
  const result = spawnSync('psql', ['-X', '-w', '-Atq', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose'], {
    input: "begin; set local statement_timeout='12s';\n" + statement + '\ncommit;',
    env: { ...process.env, PGHOST: db.hostname, PGPORT: db.port || '5432',
      PGUSER: decodeURIComponent(db.username), PGPASSWORD: decodeURIComponent(db.password), PGDATABASE: db.pathname.slice(1),
      PGSSLMODE:'require', PGCONNECT_TIMEOUT:'10' },
    encoding:'utf8', timeout:24000
  });
  if (result.status !== 0) {
    const state = /ERROR:\s+([0-9A-Z]{5}):/.exec(result.stderr || '')?.[1];
    const constraint = /(?:constraint|CONSTRAINT NAME:)\s+"?([a-z][a-z0-9_]+)\b/.exec(result.stderr || '')?.[1];
    const diagnosis = [state, constraint].filter(Boolean).join(' ');
    throw Error('Isolated customer assistant fixture failed' + (diagnosis ? ' (' + diagnosis + ').' : '.'));
  }
  return result.stdout.trim();
}

const tag = randomUUID();
const brand = 'qa-customer-assistant-hosted-' + tag;
const billingActor = brand + '-billing';
const subscription = randomUUID();
const replacement = randomUUID();
const downgradeCycle = randomUUID();
const downgradeWorkspace = 'QA Downgrade ' + tag.slice(0, 8);
const downgradeBoundary = new Date(Math.floor(Date.now() / 3600000) * 3600000 - 86400000).toISOString();
const browser = await chromium.launch({ executablePath: process.env.TEVIQ_QA_BROWSER_PATH });
const accounts = [];
let owner;
let admin;
let seeded = false;

async function configurePreview(page) {
  await page.route(origin + '/**', route => route.continue({
    headers: { ...route.request().headers(), 'x-vercel-trusted-oidc-idp-token': token }
  }));
  if (localAssets) await page.route(origin + '/**', async route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (request.method() !== 'GET') return route.fallback();
    if (request.isNavigationRequest() && ['/','/settings','/knowledge','/conversations','/analytics','/billing','/playground','/sign-in','/login','/team/invitation','/team/activity'].includes(pathname))
      return route.fulfill({ path: resolve(dashboard,'dist/index.html'), contentType: 'text/html' });
    if (/^\/assets\/[A-Za-z0-9_.-]+\.(js|css|woff2)$/.test(pathname))
      return route.fulfill({ path: resolve(dashboard,'dist' + pathname) });
    return route.fallback();
  });
}

async function enroll(email) {
  const page = await (await browser.newContext({ viewport: { width: 320, height: 740 } })).newPage();
  page.setDefaultTimeout(15000);
  const account = { page, email };
  accounts.push(account);
  await configurePreview(page);
  await page.goto(origin);
  await assertExpectedPreviewAsset(page, localAssets);
  await page.waitForFunction(() => window.Clerk?.loaded && window.Clerk?.client);
  try {
    await page.evaluate(async identifier => {
      const c = window.Clerk;
      const signIn = await c.client.signIn.create({ identifier });
      const factor = signIn.supportedFirstFactors.find(item => item.strategy === 'email_code');
      await signIn.prepareFirstFactor({ strategy: 'email_code', emailAddressId: factor.emailAddressId });
      const result = await signIn.attemptFirstFactor({ strategy: 'email_code', code: '424242' });
      if (result.status !== 'complete') throw Error('Unexpected QA account second-factor setup');
      await c.setActive({ session: result.createdSessionId });
    }, email);
  } catch (error) {
    if (!error.message.includes('Execution context was destroyed')) throw error;
  }
  await page.waitForFunction(() => window.Clerk?.user?.id);
  const identity = await page.evaluate(() => ({
    id:window.Clerk.user.id, sid:window.Clerk.session.id,
    email:window.Clerk.user.primaryEmailAddress.emailAddress
  }));
  Object.assign(account, identity);
  assert.match(identity.id,/^user_[A-Za-z0-9]+$/);
  assert.match(identity.sid,/^sess_[A-Za-z0-9]+$/);
  assert.equal(identity.email,email);
  return account;
}

async function api(account, path, method = 'GET', body, basePath = '/api/workspace-team') {
  const jwt = await account.page.evaluate(() => window.Clerk.session.getToken());
  return fetch(backend + basePath + path, {
    method, headers:{ Authorization:'Bearer '+jwt, Origin:origin, 'Content-Type':'application/json' },
    body:body === undefined ? undefined : JSON.stringify(body)
  });
}
const path = '/' + brand + '/assistant-settings';
const storage = knowledgeDocuments || knowledgeAccess ? createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
  global: { fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(12000) }) }
}).storage : null;
let documentBucket;

async function verifyPlaygroundRevocation() {
  const accessPath = '/playground/' + brand + '/access';
  const access = account => api(account, accessPath, 'GET', undefined, '/api/chat');
  // An empty message exercises the route guards without starting paid AI generation.
  const submit = account => api(account, '/playground', 'POST', { brandId: brand, message: '' }, '/api/chat');
  const signedOut = await fetch(backend + '/api/chat' + accessPath);
  assert.equal(signedOut.status, 401);
  assert.equal(signedOut.headers.get('cache-control'), 'private, no-store');
  const authorized = await access(admin);
  assert.equal(authorized.status, 204);
  assert.equal(authorized.headers.get('cache-control'), 'private, no-store');
  const empty = await submit(admin);
  assert.equal(empty.status, 400);
  assert.deepEqual((await empty.json()).warnings, ['missing_message']);
  assert.equal((await api(admin, '/playground/qa-unassigned-' + tag + '/access',
    'GET', undefined, '/api/chat')).status, 403);

  const { page } = admin;
  await page.evaluate(id => localStorage.setItem('teviq:selectedBrandId', id), brand);
  await page.goto(origin + '/playground');
  const draft = page.getByPlaceholder('Ask about orders, returns, shipping, products...');
  await draft.fill('Synthetic unsent Playground draft');
  assert.equal(await page.getByRole('button', { name: 'Send to Support Brain' }).isEnabled(), true);

  const heldDirectory = Promise.withResolvers();
  await page.route(backend + '/api/workspace-team', async route => {
    await heldDirectory.promise;
    await route.abort().catch(() => {});
  });
  try {
    const suspended = await api(owner, '/' + brand + '/members/' + admin.id + '/status',
      'PATCH', { status: 'suspended' });
    assert.equal(suspended.status, 204);
    const browserCheck = page.waitForResponse(response => response.url() === backend + '/api/chat' + accessPath);
    await page.evaluate(() => {
      let value = 'hidden';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
      document.dispatchEvent(new Event('visibilitychange'));
      value = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.equal((await browserCheck).status(), 403);
    await page.getByRole('alert').getByText('You do not have access to this workspace’s AI Playground.', { exact: true }).waitFor();
    assert.equal(await draft.count(), 0);
    assert.equal(await page.evaluate(() => window.Clerk.session.id), admin.sid);
    assert.equal((await access(admin)).status, 403);
    const denied = await submit(admin);
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get('cache-control'), 'private, no-store');
    const body = await denied.json();
    assert.equal(body.sessionToken, undefined);
    assert.equal(body.reply, undefined);
    assert.equal((await access(owner)).status, 204);
  } finally {
    heldDirectory.resolve();
  }
  const assets = localAssets ? 'guarded local assets' : 'canonical Preview assets';
  console.log('PASS hosted Playground authorization, workspace scope, same-session suspension and draft removal with ' + assets + '.');
}

async function listDocumentFiles() {
  const { data, error } = await documentBucket.list(brand, { limit: 100 });
  assert.ok(!error, 'Could not verify the synthetic storage prefix.');
  return data.map(row => row.name);
}

async function verifyConversationRevocation() {
  const memberPath = '/' + brand + '/members/' + admin.id;
  const conversationApi = (account, suffix, method = 'GET', body) =>
    api(account, '/' + brand + suffix, method, body, '/api/conversations');
  const targetHandoff = '/widget/qa-first/handoff';
  const paused = await conversationApi(owner, targetHandoff, 'PUT', { paused: true });
  assert.equal(paused.status, 200);
  const ownerView = await conversationApi(owner, targetHandoff);
  assert.equal(ownerView.status, 200);
  assert.match(ownerView.headers.get('cache-control'), /no-store/);
  const handoff = await ownerView.json();
  assert.equal(handoff.paused, true);
  assert.equal(handoff.owner_id, owner.id);
  assert.equal((await conversationApi(admin, targetHandoff)).status, 403);
  assert.equal((await conversationApi(owner, '/whatsapp/qa-first/handoff')).status, 403);
  const { page } = admin;
  await page.setViewportSize({ width: 1440, height: 920 });
  await page.addInitScript(() => {
    let hidden = false;
    Object.defineProperty(document, 'hidden', { get: () => hidden });
    window.setTestInboxVisibility = value => {
      hidden = value;
      document.dispatchEvent(new Event('visibilitychange'));
    };
  });
  await page.goto(origin + '/conversations');
  const first = page.getByLabel('Conversation with qa-first', { exact: true });
  const second = page.getByRole('button', { name: /qa-second/ });
  await page.getByRole('button', { name: /qa-first/ }).click();
  await first.getByText(/First synthetic transcript/).waitFor();
  await page.evaluate(() => window.setTestInboxVisibility(true));
  await first.waitFor({ state: 'detached' });
  assert.equal(await page.getByText(/First synthetic transcript/).count(), 0);

  const unassign = await conversationApi(owner, '/widget/qa-first/assignment', 'PUT', { assigneeId: null });
  assert.equal(unassign.status, 204);
  const remaining = await conversationApi(admin, '?scope=mine');
  assert.equal(remaining.status, 200);
  assert.deepEqual((await remaining.json()).conversations.map(row => row.customerId), ['qa-second']);
  await page.evaluate(() => window.setTestInboxVisibility(false));
  await second.waitFor();
  await page.getByText('Select a conversation', { exact: true }).waitFor();
  assert.equal(await first.count(), 0);
  await second.click();
  await page.getByLabel('Conversation with qa-second', { exact: true })
    .getByText(/Second synthetic transcript/).waitFor();

  const suspended = await api(owner, memberPath + '/status', 'PATCH', { status: 'suspended' });
  assert.equal(suspended.status, 204);
  assert.equal(await page.evaluate(() => window.Clerk.session.id), admin.sid);
  assert.equal((await conversationApi(admin, '?scope=mine')).status, 403);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.getByRole('alert').getByText('Workspace conversation access is unavailable.', { exact: true }).waitFor();
  assert.equal(await page.getByText(/Second synthetic transcript/).count(), 0);
  const assets = localAssets ? 'guarded local assets' : 'canonical Preview assets';
  console.log('PASS staging Website inbox concealment, assignment revocation, clean selection and same-session suspension with ' + assets + '.');
}

async function verifyBillingOwnerRevocation() {
  const billing = (account, suffix, method = 'GET', body) =>
    api(account, '/' + brand + suffix, method, body, '/api/subscriptions');
  const wallet = account => api(account, '/' + brand + '/summary', 'GET', undefined, '/api/wallet');
  const today = new Date().toISOString().slice(0, 10);
  const analytics = account => api(account, '/' + brand + '/analytics?from=' + today + '&to=' + today,
    'GET', undefined, '/api/wallet');
  const first = await billing(owner, '/owner-access');
  assert.equal(first.status, 204);
  assert.match(first.headers.get('cache-control'), /no-store/);
  assert.equal((await billing(admin, '/owner-access')).status, 403);
  const initialBalance = (await (await wallet(owner)).json()).wallet.balance;
  assert.deepEqual(initialBalance, { availableSubpaise: '125000000', reservedSubpaise: '0' });

  const { page } = owner;
  const walletUrl = backend + '/api/wallet/' + brand;
  const stubRecharge = {
    id: 'controlled-recharge', orderId: 'order_controlled', netPaise: 10000, taxPaise: 1800,
    totalPaise: 11800, taxBps: 1800, currency: 'INR'
  };
  const checkoutReads = [];
  const providerCalls = [];
  await page.addInitScript(() => {
    window.checkoutActivity = { opened: 0, closed: 0 };
    window.Razorpay = class {
      constructor(options) { window.qaCheckoutOptions = options; }
      open() { window.checkoutActivity.opened++; }
      close() {
        window.checkoutActivity.closed++;
        window.qaCheckoutOptions.modal.ondismiss();
      }
    };
  });
  await page.route(url => /(^|\.)razorpay\.com$/.test(url.hostname), route => {
    providerCalls.push(route.request().method());
    return route.abort();
  });
  await page.route(walletUrl + '/summary', async route => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const data = await response.json();
    return route.fulfill({ response, json: { wallet: { ...data.wallet, manualRechargeAvailable: true } } });
  });
  await page.route(url => url.href.startsWith(walletUrl + '/quote?') ||
    url.href === walletUrl + '/recharges' || url.href.startsWith(walletUrl + '/recharges/'), route => {
    const path = new URL(route.request().url());
    const method = route.request().method();
    const headers = { 'access-control-allow-origin': origin };
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: {
      ...headers, 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'authorization, content-type'
    } });
    if (method === 'GET' && path.pathname.endsWith('/quote')) return route.fulfill({ headers, json: { quote: stubRecharge } });
    if (method === 'POST' && path.pathname.endsWith('/recharges')) {
      checkoutReads.push('create');
      return route.fulfill({ headers, json: { recharge: stubRecharge, keyId: 'rzp_test_controlled' } });
    }
    checkoutReads.push('unexpected');
    return route.abort();
  });
  await page.evaluate(id => localStorage.setItem('teviq:selectedBrandId', id), brand);
  await page.goto(origin + '/billing');
  const balanceOn = browserPage => browserPage.getByText('Available prepaid credit', { exact: true })
    .locator('..').getByText('₹125.000000', { exact: true });
  const balance = balanceOn(page);
  await balance.waitFor();
  await page.getByRole('button', { name: 'Get total', exact: true }).click();
  await page.getByRole('button', { name: 'Continue to Razorpay test checkout', exact: true }).click();
  await page.waitForFunction(() => window.checkoutActivity?.opened === 1);
  const heldDirectory = Promise.withResolvers();
  await page.route(backend + '/api/workspace-team', async route => {
    await heldDirectory.promise;
    await route.abort().catch(() => {});
  });

  try {
    sql(`do $$ begin
      update public.client_workspace_owners set owner_user_id='${admin.id}'
      where brand_id='${brand}' and owner_user_id='${owner.id}' and provisioned_by_user_id='${brand}-provisioner';
      if not found then raise exception 'Synthetic owner claim did not change'; end if;
    end $$;`);
    const denied = page.waitForResponse(response => response.url() ===
      backend + '/api/subscriptions/' + brand + '/owner-access');
    await page.evaluate(() => {
      let value = 'hidden';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
      document.dispatchEvent(new Event('visibilitychange'));
      value = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.equal((await denied).status(), 403);
    await page.getByRole('button', { name: 'Check billing access again', exact: true }).waitFor();
    assert.equal(await balance.count(), 0);
    assert.equal(await page.evaluate(() => window.Clerk.session.id), owner.sid);
    await page.evaluate(() => window.qaCheckoutOptions.handler());
    assert.deepEqual(await page.evaluate(() => window.checkoutActivity), { opened: 1, closed: 1 });

    for (const suffix of ['', '/payments', '/spending-caps', '/renewal', '/renewal/recovery',
      '/plan-change-quote?targetPlanId=standard-test-v1']) {
      assert.equal((await billing(owner, suffix)).status, 403);
    }
    assert.equal((await wallet(owner)).status, 403);
    assert.equal((await analytics(owner)).status, 403);
    assert.equal((await billing(owner, '/spending-caps', 'PUT', {
      dailyCapSubpaise: 1000000, cycleCapSubpaise: null, businessTimezone: 'Asia/Kolkata'
    })).status, 403);

    assert.equal((await billing(admin, '/owner-access')).status, 204);
    const newPaymentHistory = await billing(admin, '/payments');
    assert.equal(newPaymentHistory.status, 200);
    assert.equal(newPaymentHistory.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await newPaymentHistory.json(), { payments: [] });
    const newWallet = await wallet(admin);
    assert.equal(newWallet.status, 200);
    assert.equal(newWallet.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual((await newWallet.json()).wallet.balance, initialBalance);
    const newStatus = await billing(admin, '');
    assert.equal(newStatus.status, 200);
    assert.equal(newStatus.headers.get('cache-control'), 'private, no-store');
    assert.equal((await newStatus.json()).subscription.id, subscription);
    const newRenewal = await billing(admin, '/renewal');
    assert.equal(newRenewal.status, 200);
    assert.equal(newRenewal.headers.get('cache-control'), 'private, no-store');
    assert.equal((await newRenewal.json()).renewal, null);
    const newAnalytics = await analytics(admin);
    assert.equal(newAnalytics.status, 200);
    assert.equal(newAnalytics.headers.get('cache-control'), 'private, no-store');
    assert.equal((await newAnalytics.json()).analytics.totalTokens, '0');
    await admin.page.evaluate(id => localStorage.setItem('teviq:selectedBrandId', id), brand);
    await admin.page.goto(origin + '/billing');
    await balanceOn(admin.page).waitFor();
    assert.equal(await admin.page.evaluate(() => window.Clerk.session.id), admin.sid);
    assert.equal((await billing(admin, '/spending-caps')).status, 200);
    sql(`do $$ begin
      if exists (select 1 from public.ai_spending_policy_audit where brand_id='${brand}') then
        raise exception 'The former owner wrote spending caps';
      end if;
    end $$;`);
    await admin.page.getByLabel('Daily additional spending cap in rupees', { exact: true }).fill('0');
    await admin.page.getByLabel('Billing-cycle additional spending cap in rupees', { exact: true }).fill('1.234567');
    const capWrite = admin.page.waitForResponse(response => response.request().method() === 'PUT' && response.url() ===
      backend + '/api/subscriptions/' + brand + '/spending-caps');
    await admin.page.getByRole('button', { name: 'Save limits', exact: true }).press('Enter');
    const capResponse = await capWrite;
    assert.equal(capResponse.status(), 200);
    assert.equal(capResponse.headers()['cache-control'], 'private, no-store');
    await admin.page.getByRole('status').filter({ hasText: 'Spending limits saved.' }).waitFor();
    const caps = (await (await billing(admin, '/spending-caps')).json()).spendingCaps;
    assert.deepEqual(checkoutReads, ['create']);
    assert.deepEqual(providerCalls, []);
    assert.equal(String(caps.daily_cap_subpaise), '0');
    assert.equal(String(caps.cycle_cap_subpaise), '1234567');
    sql(`do $$ begin
      if exists (select 1 from public.ai_wallet_recharges where brand_id='${brand}') then
        raise exception 'The controlled checkout created a real recharge';
      end if;
      if not exists (select 1 from public.billing_subscriptions where id='${subscription}' and owner_user_id='${billingActor}')
        or (select count(*) from public.ai_credit_ledger where brand_id='${brand}' and amount_subpaise=125000000) <> 1
        or (select count(*) from public.ai_spending_policy_audit where brand_id='${brand}') <> 1
        or not exists (select 1 from public.ai_spending_policy_audit where brand_id='${brand}' and actor_user_id='${admin.id}'
          and old_daily_cap_subpaise is null and old_cycle_cap_subpaise is null
          and new_daily_cap_subpaise=0 and new_cycle_cap_subpaise=1234567)
      then raise exception 'Billing attribution, wallet ledger or spending cap audit did not match'; end if;
    end $$;`);
  } finally {
    heldDirectory.resolve();
  }
  console.log('PASS hosted owner billing concealment, controlled wallet checkout close, successor spending caps and audit, exact wallet continuity and original payer attribution.');
}

async function verifyBillingRetentionOwner() {
  const billing = (account, suffix = '', workspace = brand) =>
    api(account, '/' + workspace + suffix, 'GET', undefined, '/api/subscriptions');
  const initial = await billing(owner, '/retention');
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get('cache-control'), 'private, no-store');
  const preview = await initial.json();
  assert.equal(preview.retention.status, 'retained');
  assert.equal(Date.parse(preview.retention.retainUntil) - Date.parse(preview.retention.accessEndedAt),
    90 * 24 * 60 * 60 * 1000);
  assert.equal((await billing(admin, '/retention')).status, 403);
  assert.equal((await billing(owner, '/retention', brand + '-foreign')).status, 403);

  const open = async ({ page }) => {
    await page.evaluate(id => localStorage.setItem('teviq:selectedBrandId', id), brand);
    await page.goto(origin + '/billing');
    const retention = page.getByRole('region', { name: 'Workspace data retention', exact: true });
    await retention.getByText(/90-day retention window through/).waitFor();
    await page.getByRole('heading', { name: 'Autopay completed', exact: true }).waitFor();
    await page.getByText('Trial access has ended.', { exact: true }).waitFor();
    assert.equal(await page.getByText(/^(First monthly charge|Original first charge date) ·/).count(), 0);
    return retention;
  };
  const before = await open(owner);
  const displayed = await before.getByRole('status').textContent();
  sql(`do $$ begin
    update public.client_workspace_owners set owner_user_id='${admin.id}'
    where brand_id='${brand}' and owner_user_id='${owner.id}' and provisioned_by_user_id='${brand}-provisioner';
    if not found then raise exception 'Exact staging ownership claim did not change'; end if;
  end $$;`);
  const oldRead = await billing(owner, '/retention');
  assert.equal(oldRead.status, 403);
  assert.equal(oldRead.headers.get('cache-control'), 'private, no-store');
  await owner.page.evaluate(() => {
    let value = 'hidden';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
    document.dispatchEvent(new Event('visibilitychange'));
    value = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await before.waitFor({ state: 'detached' });
  assert.equal(await owner.page.evaluate(() => window.Clerk.session.id), owner.sid);

  const newRead = await billing(admin, '/retention');
  assert.equal(newRead.status, 200);
  assert.deepEqual(await newRead.json(), preview);
  const after = await open(admin);
  assert.equal(await after.getByRole('status').textContent(), displayed);
  assert.equal(await admin.page.evaluate(() => window.Clerk.session.id), admin.sid);
  sql(`do $$ begin
    if not exists (select from public.billing_subscriptions where id='${subscription}'
      and brand_id='${brand}' and owner_user_id='${billingActor}' and paid_until is null)
    or exists (select from public.billing_subscription_payments where subscription_id='${subscription}')
    then raise exception 'Reading retention changed the original payer or payment history'; end if;
  end $$;`);
  console.log('PASS hosted retention dates follow the current workspace owner and disappear from the former owner session.');
}

async function verifyDeliveryReview() {
  const inbox = (account, suffix = '', method = 'GET', body) =>
    api(account, '/' + brand + suffix, method, body, '/api/channel-inbox');
  const initial = await inbox(admin);
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get('cache-control'), 'private, no-store');
  const { items } = await initial.json();
  assert.equal(items.length, 2);
  const whatsapp = items.find(item => item.channel === 'whatsapp');
  const instagram = items.find(item => item.channel === 'instagram');
  assert.match(whatsapp.id, /^[1-9][0-9]{0,18}$/);
  assert.match(instagram.id, /^[1-9][0-9]{0,18}$/);
  assert.notEqual(whatsapp.id, instagram.id);

  const attempt = randomUUID();
  const note = 'QA reviewed the exact provider outcome.';
  const resolveReview = (event, account = admin) => inbox(account, '/' + event.id + '/review', 'POST', {
    action: 'resolve', reason: note
  });
  sql(`do $$ begin
    if public.claim_workspace_delivery_review_reply(
      '${brand}','whatsapp','qa-wa-review','${admin.id}','${attempt}',repeat('a',64),${whatsapp.id},'${brand}'
    )->>'status' is distinct from 'claimed'
    then raise exception 'Could not reserve the synthetic reviewed reply'; end if;
  end $$;`);
  const waiting = await resolveReview(whatsapp);
  assert.equal(waiting.status, 409);
  assert.equal((await waiting.json()).error, 'reply_dispatching');
  sql(`do $$ begin
    if not public.finish_workspace_manual_reply('${brand}','${attempt}','${admin.id}',null,null)
    then raise exception 'Could not close the synthetic dispatch observation'; end if;
  end $$;`);

  const { page } = admin;
  let providerRequests = 0;
  const preventProviderSend = route => {
    providerRequests++;
    return route.abort();
  };
  await page.route(backend + '/api/whatsapp/send', preventProviderSend);
  await page.route(backend + '/api/instagram/*/send', preventProviderSend);
  await page.evaluate(id => localStorage.setItem('teviq:selectedBrandId', id), brand);
  await page.goto(origin + '/conversations');
  await page.locator('summary').getByText(/^Delivery review/).click();
  await page.getByText(whatsapp.message, { exact: true }).locator('..')
    .getByRole('button', { name: 'Review', exact: true }).click();
  await page.getByRole('textbox', { name: 'Review note', exact: true }).fill(note);
  page.once('dialog', dialog => dialog.accept());
  const handled = page.waitForResponse(response => response.url() === backend + '/api/channel-inbox/' + brand + '/' + whatsapp.id + '/review'
    && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Mark handled', exact: true }).click();
  assert.equal((await handled).status(), 200);
  await page.getByText(whatsapp.message, { exact: true }).waitFor({ state: 'detached' });
  assert.equal((await resolveReview(whatsapp)).status, 409);
  await page.getByText(instagram.message, { exact: true }).locator('..')
    .getByRole('button', { name: 'Review', exact: true }).click();
  await page.getByRole('textbox', { name: 'Manual reply', exact: true }).fill('Unsent private review draft.');

  assert.equal((await api(owner, '/' + brand + '/members/' + admin.id + '/role', 'PATCH', { role: 'viewer' })).status, 204);
  assert.equal(await page.evaluate(() => window.Clerk.session.id), admin.sid);
  assert.equal((await inbox(admin)).status, 403);
  assert.equal((await resolveReview(instagram)).status, 403);
  await page.getByRole('textbox', { name: 'Manual reply', exact: true }).waitFor({ state: 'detached', timeout: 42000 });
  assert.equal(await page.getByText(instagram.message, { exact: true }).count(), 0);
  assert.equal(providerRequests, 0);
  sql(`do $$ begin
    if (select count(*) from public.channel_message_reviews where event_id=${whatsapp.id}
          and actor_id='${admin.id}' and action='resolve') <> 1
       or exists (select 1 from public.channel_message_reviews where event_id=${instagram.id})
    then raise exception 'Unexpected hosted review attribution or replay'; end if;
  end $$;`);
  console.log('PASS hosted delivery review scope, exact event IDs, pending resolution guard, actor attribution and same-session revocation.');
}

async function verifyAnalyticsRevocation() {
  const activityPath = '/' + brand + '/activity-analytics';
  const metrics = () => api(admin, '/' + brand + '?days=30', 'GET', undefined, '/api/analytics');
  const sharedUsage = () => api(admin, '/' + brand, 'GET', undefined, '/api/ai-trial');
  const access = await api(admin, activityPath + '?view=access');
  assert.equal(access.status, 204);
  assert.equal(access.headers.get('cache-control'), 'private, no-store');
  const initialUsage = await sharedUsage();
  assert.equal(initialUsage.status, 200);
  const initial = await initialUsage.json();
  assert.equal(initial.tokens, 4132);
  assert.ok(!Object.hasOwn(initial, 'estimatedUsd'));
  assert.deepEqual((await (await api(admin, activityPath)).json()).contributors, [
    { actorId: owner.id, replies: 0, assignments: 0, handoffs: 1 }
  ]);

  const { page } = admin;
  await page.evaluate(id => localStorage.setItem('teviq:selectedBrandId', id), brand);
  await page.goto(origin + '/analytics');
  await page.getByText('4.132', { exact: true }).waitFor();
  assert.equal(await page.getByText(/Estimated Groq cost/).count(), 0);
  const contributor = page.getByRole('rowheader', { name: owner.id, exact: true });
  await page.getByRole('button', { name: 'View team activity', exact: true }).click();
  await contributor.waitFor();

  sql(`
    update public.billing_subscriptions set plan_version='standard-test-v1'
      where brand_id='${brand}' and id='${subscription}';
    insert into public.ai_usage_events (id,brand_id,usage_day,channel,model,status,reserved_tokens)
      values(gen_random_uuid(),'${brand}',(now() at time zone 'Asia/Kolkata')::date,'instagram','fixture','unknown',1286);
  `);
  assert.equal((await api(admin, activityPath + '?view=access')).status, 403);
  assert.equal((await api(admin, activityPath)).status, 403);
  assert.equal((await metrics()).status, 200);
  const updated = await sharedUsage();
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).tokens, 5418);

  await page.getByRole('alert').getByText(/authorized Growth teams/).waitFor({ timeout: 43000 });
  assert.equal(await contributor.count(), 0);
  await page.getByText('5.418', { exact: true }).waitFor();
  await page.getByText('Total conversations', { exact: true }).waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Support performance', exact: true }).count(), 1);
  assert.equal(await page.evaluate(() => window.Clerk.session.id), admin.sid);
  console.log('PASS hosted Growth report revocation after a synthetic downgrade, continued Analytics and shared daily usage refresh in the same Clerk session.');
}

async function verifyKnowledgeAccess() {
  const knowledge = (account, suffix, method = 'GET', body) =>
    api(account, '/' + brand + suffix, method, body, '/api/knowledge');
  const memberPath = '/' + brand + '/members/' + admin.id;
  const capabilityPath = '/access?view=capabilities';
  const originalText = 'Published synthetic document for role acceptance.';
  async function verifyCapability(actor, canWrite) {
    const response = await knowledge(actor, capabilityPath);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await response.json(), { canWrite });
  }
  await verifyCapability(owner, true);
  await verifyCapability(admin, true);
  assert.equal((await knowledge(admin, '/access')).status, 204);

  const uploaded = await knowledge(owner, '/documents', 'POST', {
    title: 'Synthetic role document', content: originalText
  });
  assert.equal(uploaded.status, 201);
  const { document } = await uploaded.json();
  documentBucket = storage.from(document.extraction.storage.bucket);
  const documentPath = '/documents/' + document.documentId;
  const faqResponse = await knowledge(owner, '/faqs', 'POST', {
    question: 'Synthetic role FAQ?', answer: 'Published synthetic FAQ answer.'
  });
  assert.equal(faqResponse.status, 201);
  const { faq } = await faqResponse.json();
  const policyResponse = await knowledge(owner, '/policies', 'POST', {
    policyType: 'shipping', title: 'Synthetic role policy', content: 'Published synthetic shipping policy.'
  });
  assert.equal(policyResponse.status, 201);
  const { policy } = await policyResponse.json();
  const faqPath = '/faqs/' + faq.id;
  const policyPath = '/policies/' + policy.id;
  const override = (allowed) => api(owner, memberPath + '/permissions/knowledge.read', 'PUT', { allowed });
  const setRole = role => api(owner, memberPath + '/role', 'PATCH', { role });
  const readPaths = ['/documents', documentPath, '/faqs', '/policies'];
  const assertReads = async expected => {
    const results = await Promise.all(readPaths.map(path => knowledge(admin, path)));
    assert.deepEqual(results.map(result => result.status), readPaths.map(() => expected));
  };
  const assertWritesDenied = async () => {
    const resources = [
      ['/documents', documentPath, { title: 'Rejected edit', content: 'This text must never be published.' }],
      ['/faqs', faqPath, { question: 'Rejected FAQ?', answer: 'This answer must never be published.', expectedUpdatedAt: faq.updatedAt }],
      ['/policies', policyPath, { policyType: 'shipping', title: 'Rejected policy', content: 'This policy must never be published.', expectedUpdatedAt: policy.updatedAt }]
    ];
    const requests = resources.flatMap(([list, item, body]) => [
      [list, 'POST', body], [item, 'PUT', body],
      [body.expectedUpdatedAt ? item + '?' + new URLSearchParams({ expectedUpdatedAt: body.expectedUpdatedAt }) : item, 'DELETE']
    ]);
    const results = await Promise.all(requests.map(([path, method, body]) => knowledge(admin, path, method, body)));
    assert.deepEqual(results.map(result => result.status), requests.map(() => 403));
  };

  const { page } = admin;
  await page.evaluate(id => localStorage.setItem('teviq:selectedBrandId', id), brand);
  await page.goto(origin + '/knowledge');
  await page.getByRole('button', { name: 'View / Edit', exact: true }).click();
  const editor = page.locator('textarea');
  await editor.fill('A stale unpublished admin draft.');
  assert.equal((await override(true)).status, 204);
  assert.equal((await setRole('manager')).status, 204);
  await verifyCapability(admin, false);

  const save = page.getByRole('button', { name: 'Save and update AI', exact: true });
  const deniedSave = page.waitForResponse(response => response.url() === backend + '/api/knowledge/' + brand + documentPath
    && response.request().method() === 'PUT');
  await save.click();
  assert.equal((await deniedSave).status(), 403);
  await page.getByText('Knowledge access changed. Check access again.', { exact: true }).waitFor();
  assert.equal(await editor.count(), 0);
  await page.getByRole('button', { name: 'Check access again' }).click();
  await page.getByRole('button', { name: 'View document', exact: true }).click();
  assert.equal(await editor.inputValue(), originalText);
  assert.equal(await editor.isEditable(), false);
  assert.equal(await save.count(), 0);
  await assertReads(200);
  await assertWritesDenied();

  assert.equal((await setRole('viewer')).status, 204);
  await verifyCapability(admin, false);
  await assertReads(200);
  await assertWritesDenied();
  assert.equal((await override(null)).status, 204);
  assert.equal((await knowledge(admin, capabilityPath)).status, 403);
  await assertReads(403);
  await assertWritesDenied();

  assert.equal((await setRole('agent')).status, 204);
  assert.equal((await override(true)).status, 403);
  assert.equal((await knowledge(admin, capabilityPath)).status, 403);
  await assertReads(403);
  await assertWritesDenied();
  assert.equal((await setRole('admin')).status, 204);
  await verifyCapability(admin, true);
  assert.equal((await api(owner, memberPath + '/status', 'PATCH', { status: 'suspended' })).status, 204);
  assert.equal(await page.evaluate(() => window.Clerk.session.id), admin.sid);
  assert.equal((await knowledge(admin, capabilityPath)).status, 403);
  await assertReads(403);
  await assertWritesDenied();

  assert.equal((await (await knowledge(owner, documentPath)).json()).content, originalText);
  const faqs = (await (await knowledge(owner, '/faqs')).json()).faqs;
  assert.deepEqual(faqs.map(item => [item.id, item.answer]), [[faq.id, faq.answer]]);
  const policies = (await (await knowledge(owner, '/policies')).json()).policies;
  assert.deepEqual(policies.map(item => [item.id, item.content]), [[policy.id, policy.content]]);
  console.log('PASS hosted Knowledge capabilities, stale editor denial, delegated Manager and Viewer reads, all write denials, Agent and suspension in the same Clerk session.');
}

async function verifyKnowledgeDocuments() {
  const knowledge = (account, suffix, method = 'GET', body) =>
    api(account, '/' + brand + suffix, method, body, '/api/knowledge');
  const jwt = await admin.page.evaluate(() => window.Clerk.session.getToken());
  const form = new FormData();
  form.set('document', new Blob(['Original document for isolated Knowledge publication QA.'], { type: 'text/plain' }),
    'staging-document-qa.txt');
  const uploaded = await fetch(backend + '/api/knowledge/' + brand + '/upload', {
    method: 'POST', headers: { Authorization: 'Bearer ' + jwt, Origin: origin }, body: form,
    signal: AbortSignal.timeout(30000)
  });
  assert.equal(uploaded.status, 201);
  const { document: original } = await uploaded.json();
  assert.match(original.documentId, /^doc_[0-9]+_[a-f0-9]{12}$/);
  assert.match(original.extraction.storage.bucket, /^[a-z0-9][a-z0-9._-]{1,62}$/i);
  documentBucket = storage.from(original.extraction.storage.bucket);
  assert.ok((await listDocumentFiles()).includes(original.storedFileName));

  const originalPath = '/documents/' + original.documentId;
  await admin.page.evaluate(id => localStorage.setItem('teviq:selectedBrandId', id), brand);
  await admin.page.goto(origin + '/knowledge');
  await admin.page.getByRole('button', { name: 'View / Edit', exact: true }).click();
  const text = admin.page.locator('textarea');
  await text.fill('A stale unpublished browser document.');
  const replaced = await knowledge(owner, originalPath, 'PUT', {
    title: 'Published replacement', content: 'Replacement document for isolated Knowledge QA.'
  });
  assert.equal(replaced.status, 200);
  const { document: current } = await replaced.json();
  assert.match(current.documentId, /^doc_[0-9]+_[a-f0-9]{12}$/);
  await admin.page.getByRole('button', { name: 'Save and update AI', exact: true }).click();
  await admin.page.getByText('This document changed while you were editing. Reopen it before saving.',
    { exact: true }).waitFor();
  assert.equal((await knowledge(owner, originalPath)).status, 404);
  const currentPath = '/documents/' + current.documentId;
  assert.equal((await (await knowledge(owner, currentPath)).json()).content,
    'Replacement document for isolated Knowledge QA.');

  sql(`do $$ begin
    if (select count(*) from public.knowledge_documents where brand_id='${brand}') <> 1
      or not exists (select 1 from public.knowledge_chunks where brand_id='${brand}' and document_id='${current.documentId}')
      or exists (select 1 from public.knowledge_chunks where brand_id='${brand}' and document_id='${original.documentId}')
      or (select count(*) from public.workspace_knowledge_file_queue
        where brand_id='${brand}' and kind='upload' and due_at>now()) <> 1
    then raise exception 'Document revision, index or abandoned upload reservation was inconsistent'; end if;
  end $$;`);
  assert.equal((await api(owner, '/' + brand + '/members/' + admin.id + '/status', 'PATCH', { status: 'suspended' })).status, 204);
  assert.equal(await admin.page.evaluate(() => window.Clerk.session.id), admin.sid);
  assert.equal((await knowledge(admin, currentPath, 'DELETE')).status, 403);
  assert.equal((await knowledge(owner, currentPath, 'DELETE')).status, 200);
  assert.equal((await knowledge(owner, currentPath)).status, 404);
  sql(`do $$ begin
    if exists (select 1 from public.knowledge_documents where brand_id='${brand}')
      or exists (select 1 from public.knowledge_chunks where brand_id='${brand}')
    then raise exception 'Deleted document remained retrievable'; end if;
  end $$;
  update public.workspace_knowledge_file_queue set due_at=clock_timestamp()-interval '1 second'
  where brand_id='${brand}' and kind='upload';`);

  console.log('PASS hosted upload, atomic replacement, stale browser save, suspension and index deletion.');
  const deadline = Date.now() + 85000;
  let files = await listDocumentFiles();
  while (files.length && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 2500));
    files = await listDocumentFiles();
  }
  assert.deepEqual(files, [], 'The hosted cleanup worker did not remove the synthetic originals before its observation deadline.');
  sql(`do $$ begin
    if (select count(*) from public.workspace_knowledge_file_queue
      where brand_id='${brand}' and kind='delete' and due_at>now()) <> 1
    then raise exception 'The abandoned upload follow-up sweep was not scheduled'; end if;
  end $$;`);
  console.log('PASS staging private storage cleanup of deleted, retired and abandoned document originals.');
}


async function verifyInvitationHistory() {
  const invitations = '/' + brand + '/invitations';
  const history = '/' + brand + '/invitation-history';
  assert.equal((await api(admin, history)).status, 403);
  async function issue(email, role) {
    const response = await api(owner, invitations, 'POST', { email, role });
    assert.equal(response.status, 201);
    return response.json();
  }

  const original = await issue(admin.email, 'viewer');
  const rotated = await api(owner, invitations + '/' + original.invitationId + '/resend', 'POST');
  assert.equal(rotated.status, 201);
  const replacement = await rotated.json();
  assert.equal((await api(admin, '/invitations/accept', 'POST', { token: original.token })).status, 403);
  assert.equal((await api(admin, '/invitations/accept', 'POST', { token: replacement.token })).status, 200);
  assert.equal((await api(admin, history)).status, 403);
  const revoked = await issue('synthetic-revoked@example.com', 'agent');
  assert.equal((await api(owner, invitations + '/' + revoked.invitationId, 'DELETE')).status, 204);
  assert.equal((await api(owner, invitations + '/' + revoked.invitationId, 'DELETE')).status, 204);

  const response = await api(owner, history);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  const { entries, next } = await response.json();
  assert.equal(entries.length, 50);
  assert.equal(next, entries.at(-1).id);
  assert.deepEqual(entries.slice(0, 3).map(entry =>
    [entry.id, entry.state, entry.replacedById, entry.acceptedBy, entry.revokedBy]), [
    [revoked.invitationId, 'revoked', null, null, owner.id],
    [replacement.invitationId, 'accepted', null, admin.id, null],
    [original.invitationId, 'replaced', replacement.invitationId, null, owner.id]
  ]);
  assert.ok(entries.slice(3).every(entry => entry.state === 'expired'));
  assert.ok(entries.every(entry => !Object.keys(entry).some(key => /email|hash|token|cipher/i.test(key))));
  const older = await api(owner, history + '?before=' + next);
  assert.equal(older.status, 200);
  const olderPage = await older.json();
  assert.equal(olderPage.entries.length, 5);
  assert.equal(olderPage.next, null);
  assert.ok(olderPage.entries.every(entry => !entries.some(previous => previous.id === entry.id)));

  await owner.page.evaluate(id => localStorage.setItem('teviq:selectedBrandId', id), brand);
  await owner.page.goto(origin + '/settings');
  const section = owner.page.getByRole('region', { name: 'Invitation history', exact: true });
  const toggle = section.getByRole('button', { name: 'Invitation history', exact: true });
  await toggle.press('Enter');
  await section.getByText('Viewer invitation · Accepted', { exact: true }).waitFor();
  await section.getByText('Viewer invitation · Replaced', { exact: true }).waitFor();
  await section.getByText('Support agent invitation · Revoked', { exact: true }).waitFor();
  await section.getByText('Replacement invitation ID ' + replacement.invitationId, { exact: true }).waitFor();
  const more = section.getByRole('button', { name: 'Load older invitations', exact: true });
  await more.press('Enter');
  const firstOlder = section.getByRole('listitem').filter({ hasText: olderPage.entries[0].id });
  await firstOlder.waitFor();
  assert.equal(await firstOlder.evaluate(node => document.activeElement === node), true);
  assert.equal(await section.getByRole('listitem').count(), 55);
  assert.ok(!(await section.innerText()).includes(admin.email));
  const close = section.getByRole('button', { name: 'Hide invitation history', exact: true });
  await close.press('Enter');
  await firstOlder.waitFor({ state: 'detached' });
  await toggle.press('Enter');
  assert.equal(await close.getAttribute('aria-expanded'), 'true');
  await section.getByText('Viewer invitation · Accepted', { exact: true }).waitFor();
  assert.equal(await section.getByRole('listitem').count(), 50);
  console.log('PASS hosted invitation lifecycle, owner-only history, keyboard pagination and fresh history on reopening.');
}

async function verifyInvitationPermissions() {
  const workspace = '/' + brand;
  const invitations = workspace + '/invitations';
  const expected = { 'knowledge.read': true, 'analytics.read': false };
  const { page } = owner;
  const inviteePage = admin.page;
  const refreshSettings = async plan => {
    await page.goto(origin + '/settings');
    await page.getByText(plan + ' plan', { exact: true }).waitFor();
  };
  const pending = async (email = admin.email, permissions = expected) => {
    const response = await api(owner, invitations);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const { invitations: rows } = await response.json();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].email, email);
    assert.deepEqual(rows[0].readOverrides, permissions);
    return rows[0].id;
  };
  const setPlan = standard => sql(`update public.billing_subscriptions set
    plan_version='${standard ? 'standard-test-v1' : 'starter-test-v1'}',
    amount_paise=${standard ? 249900 : 99900}, features='${standard ? '["widget","whatsapp"]' : '["widget"]'}'
    where id='${subscription}' and brand_id='${brand}';`);
  const readCode = async () => {
    const field = page.getByLabel('Invitation code for the recipient', { exact: false });
    await field.waitFor();
    const code = await field.inputValue();
    assert.ok(/^[A-Za-z0-9_-]{43}$/.test(code), 'The manual invitation should have a valid code.');
    return code;
  };

  await page.evaluate(id => localStorage.setItem('teviq:selectedBrandId', id), brand);
  await refreshSettings('Standard');
  const create = page.getByRole('button', { name: 'Create invitation', exact: true });
  const form = page.locator('form').filter({ has: create });
  const overrides = form.getByRole('group', { name: 'Read access overrides', exact: true });
  const email = form.getByLabel('Email address', { exact: true });
  const role = form.getByRole('combobox', { name: /^Role\b/ });
  await email.fill(admin.email);
  await role.selectOption('viewer');
  const knowledge = overrides.getByRole('combobox', { name: /^Knowledge\b/ });
  const analytics = overrides.getByRole('combobox', { name: /^Analytics\b/ });
  await knowledge.selectOption('true');
  await analytics.selectOption('false');
  await create.press('Enter');
  await page.getByText('Invitation created.', { exact: true }).waitFor();
  await page.getByText('Knowledge read access allowed', { exact: true }).waitFor();
  await page.getByText('Analytics read access denied', { exact: true }).waitFor();
  assert.equal(await knowledge.inputValue(), '');
  assert.equal(await analytics.inputValue(), '');
  const firstId = await pending();
  const firstCode = await readCode();
  assert.equal((await api(admin, invitations)).status, 403);

  const replace = page.getByRole('button', { name: 'Replace code', exact: true });
  await replace.press('Enter');
  await page.getByText('New invitation code created.', { exact: true }).waitFor();
  const secondCode = await readCode();
  assert.ok(secondCode !== firstCode, 'Replacing the invitation must rotate its code.');
  const secondId = await pending();
  assert.notEqual(secondId, firstId);
  assert.equal((await api(admin, '/invitations/accept', 'POST', { token: firstCode })).status, 403);
  assert.equal((await api(owner, '/invitations/accept', 'POST', { token: secondCode })).status, 403);

  setPlan(false);
  await refreshSettings('Starter');
  assert.equal(await overrides.count(), 0);
  await page.getByText('Your current plan uses role defaults. Revoke this invitation and create a new one for this email.',
    { exact: true }).waitFor();
  assert.equal(await replace.isDisabled(), true);
  await inviteePage.goto(origin + '/team/invitation');
  const codeField = inviteePage.getByLabel('Invitation code', { exact: true });
  const accept = inviteePage.getByRole('button', { name: 'Accept invitation', exact: true });
  await codeField.fill(secondCode);
  await accept.press('Enter');
  await inviteePage.getByText('The workspace plan changed and this invitation includes custom permissions. Ask the owner for a new invitation.',
    { exact: true }).waitFor();
  assert.equal(await pending(), secondId);
  const roster = async () => {
    const response = await api(owner, workspace + '/members');
    assert.equal(response.status, 200);
    return (await response.json()).members;
  };
  assert.ok(!(await roster()).some(member => member.userId === admin.id));

  setPlan(true);
  await accept.press('Enter');
  const joined = inviteePage.getByRole('heading', { name: 'Workspace joined', exact: true });
  await joined.waitFor();
  assert.ok(await joined.evaluate(node => node === document.activeElement));
  const member = (await roster()).find(row => row.userId === admin.id);
  assert.deepEqual({ role: member?.role, status: member?.status, overrides: member?.permissionOverrides },
    { role: 'viewer', status: 'active', overrides: expected });
  assert.equal((await api(admin, workspace + '/access', 'GET', undefined, '/api/knowledge')).status, 204);
  assert.equal((await api(admin, workspace, 'GET', undefined, '/api/analytics')).status, 403);
  assert.equal((await api(admin, '/invitations/accept', 'POST', { token: secondCode })).status, 403);
  assert.equal(await inviteePage.evaluate(() => window.Clerk.session.id), admin.sid);
  const memberAudit = await api(owner, workspace + '/member-audit');
  assert.equal(memberAudit.status, 200);
  const changes = (await memberAudit.json()).events.filter(event =>
    event.actor_user_id === owner.id && event.member_user_id === admin.id && event.permission);
  assert.equal(changes.length, 2);
  assert.deepEqual(Object.fromEntries(changes.map(event => [event.permission, event.new_permission_allowed])), expected);
  const recoveryEmail = 'invitation-recovery-' + tag + '@example.com';
  await refreshSettings('Standard');
  await email.fill(recoveryEmail);
  await role.selectOption('viewer');
  await knowledge.selectOption('true');
  await create.press('Enter');
  await page.getByText('Knowledge read access allowed', { exact: true }).waitFor();
  const incompatibleId = await pending(recoveryEmail, { 'knowledge.read': true });
  setPlan(false);
  await refreshSettings('Starter');
  const revoke = page.getByRole('button', { name: 'Revoke', exact: true });
  await revoke.press('Enter');
  await page.getByText('No pending invitations.', { exact: true }).waitFor();
  await email.fill(recoveryEmail);
  await role.selectOption('viewer');
  await create.press('Enter');
  await page.getByText('Invitation created.', { exact: true }).waitFor();
  await page.getByText(recoveryEmail, { exact: true }).waitFor();
  assert.notEqual(await pending(recoveryEmail, {}), incompatibleId);
  assert.equal(await overrides.count(), 0);
  await revoke.press('Enter');
  await page.getByText('No pending invitations.', { exact: true }).waitFor();
  console.log('PASS signed-in invitation permissions, code rotation, synthetic plan-change guard, scoped access, audit and Starter revoke/reissue.');
}

function seedDowngradeSeats() {
  sql(`
    insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values ('${brand}','${downgradeWorkspace}','fashion','English',true);
    insert into public.client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id)
    values ('${owner.id}','${brand}','${brand}-provisioner');
    insert into public.workspace_team_members(brand_id,user_id,role,status,created_at)
    values ('${brand}','${admin.id}','manager','active',now());
    insert into public.workspace_team_members(brand_id,user_id,role,status,created_at)
    select '${brand}','${brand}-staff-'||n,'agent','active',now()-n*interval '1 day'
      from generate_series(1,3) n;
    insert into public.billing_subscriptions (id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,
      amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,trial_started_at,trial_ends_at,access_started_at)
    values ('${subscription}','${brand}','${brand}-billing','growth-test-v1','fixture-growth','${brand}-growth',319900,
      'INR','["widget","whatsapp","instagram"]',30,30000,'test',now()-interval '32 days',now()-interval '29 days',now()-interval '32 days');
    insert into public.billing_subscription_payments(payment_id,invoice_id,subscription_id,period_start,period_end,
      amount_paise,provider_subscription_id,provider_paid_at)
    values ('${brand}-growth-payment','${brand}-growth-invoice','${subscription}',
      now()-interval '29 days',now()+interval '1 day',319900,'${brand}-growth',now()-interval '29 days');
    update public.billing_subscriptions set paid_until=now()+interval '1 day' where id='${subscription}';
    insert into public.ai_usage_cycles(id,brand_id,subscription_id,period_start,period_end,cycle_kind,included_allowance,source_payment_id)
    select gen_random_uuid(),'${brand}',subscription_id,period_start,period_end,'paid',6000000,payment_id
      from public.billing_subscription_payments where payment_id='${brand}-growth-payment' and subscription_id='${subscription}';
    insert into public.billing_mandate_replacements (id,subscription_id,old_provider_subscription_id,provider_plan_id,
      plan_version,scheduled_start_at,consent_version,downgrade_plan,downgrade_owner_user_id,downgrade_predecessor_payment_id,
      provider_subscription_id,previous_plan_version,previous_provider_plan_id,previous_provider_start_at,previous_amount_paise)
    values ('${replacement}','${subscription}','${brand}-growth','fixture-starter','starter-test-v1',now()+interval '1 day',
      'test','{"id":"starter-test-v1"}','${owner.id}','${brand}-growth-payment','${brand}-starter',
      'growth-test-v1','fixture-growth',now()-interval '30 days',319900);`);
}

async function verifyDowngradeSeats() {
  const rosterPath = '/' + brand + '/members';
  const choicesPath = '/' + brand + '/downgrades/' + replacement + '/retention';
  const keep = brand + '-staff-1';
  const oldest = brand + '-staff-3';
  const getRoster = async () => {
    const response = await api(owner, rosterPath);
    assert.equal(response.status, 200);
    return response.json();
  };
  const getSuspensions = async () => {
    const response = await api(admin, '/activity');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    return (await response.json()).activity.filter(event =>
      event.workspaceName === downgradeWorkspace && event.kind === 'seat_limit_changed');
  };
  const readInbox = account => api(account, '/' + brand, 'GET', undefined, '/api/conversations');

  assert.equal((await readInbox(admin)).status, 200);
  assert.equal((await api(admin, choicesPath, 'PUT', { memberIds: [admin.id] })).status, 403);
  const invite = await api(owner, '/' + brand + '/invitations', 'POST', {
    email: 'downgrade-' + tag + '@example.com', role: 'agent', delivery: 'manual'
  });
  assert.equal(invite.status, 201, invite.ok ? undefined : (await invite.json()).error);
  const { invitationId } = await invite.json();
  assert.match(invitationId, /^[a-f0-9-]{36}$/);
  const sessionId = await admin.page.evaluate(() => window.Clerk.session.id);
  const { page } = owner;
  await page.evaluate(id => localStorage.setItem('teviq:selectedBrandId', id), brand);
  await page.goto(origin + '/settings');
  const panel = page.locator('form').filter({ has: page.getByRole('heading', { name: 'Scheduled downgrade', exact: true }) });
  await panel.getByRole('checkbox', { name: keep + ' · Support agent', exact: true }).check();
  await panel.getByRole('button', { name: 'Save retention choices', exact: true }).click();
  await page.getByText('Retention choices saved.', { exact: true }).waitFor();
  const pending = await getRoster();
  assert.deepEqual(pending.scheduledDowngrade.retainedUserIds, [keep]);
  assert.equal(pending.members.filter(member => member.status === 'active').length, 4);

  // Advance the synthetic billing clock and attach payment evidence in a separate transaction.
  sql(`
    update public.billing_subscription_payments set period_end='${downgradeBoundary}'
      where subscription_id='${subscription}' and payment_id='${brand}-growth-payment';
    update public.ai_usage_cycles set period_end='${downgradeBoundary}'
      where subscription_id='${subscription}' and source_payment_id='${brand}-growth-payment';
    update public.billing_mandate_replacements set scheduled_start_at='${downgradeBoundary}' where id='${replacement}';
    update public.billing_subscriptions set plan_version='starter-test-v1',amount_paise=99900,features='["widget"]',
      paid_until='${downgradeBoundary}',provider_subscription_id='${brand}-starter' where id='${subscription}';
    insert into public.ai_usage_cycles(id,brand_id,subscription_id,period_start,period_end,cycle_kind,included_allowance)
    values ('${downgradeCycle}','${brand}','${subscription}','${downgradeBoundary}',
      '${downgradeBoundary}'::timestamptz+interval '30 days','paid',1000000);`);
  assert.equal((await getRoster()).members.filter(member => member.status === 'active').length, 4);
  assert.deepEqual(await getSuspensions(), []);
  sql(`
    insert into public.billing_subscription_payments(payment_id,invoice_id,subscription_id,period_start,period_end,
      amount_paise,provider_subscription_id,provider_paid_at)
    values ('${brand}-starter-payment','${brand}-starter-invoice','${subscription}','${downgradeBoundary}',
      '${downgradeBoundary}'::timestamptz+interval '30 days',99900,'${brand}-starter','${downgradeBoundary}');
    update public.billing_subscriptions set paid_until='${downgradeBoundary}'::timestamptz+interval '30 days'
      where id='${subscription}';
    update public.ai_usage_cycles set source_payment_id='${brand}-starter-payment' where id='${downgradeCycle}';
    update public.ai_usage_cycles set source_payment_id='${brand}-starter-payment' where id='${downgradeCycle}';
    do $$ begin
      if not exists(select 1 from public.workspace_team_invitations where id='${invitationId}' and brand_id='${brand}'
          and revoked_at is not null and accepted_at is null) then
        raise exception 'The pending invitation was not released at the verified seat boundary';
      end if;
    end $$;`);
  const effective = await getRoster();
  assert.equal(effective.scheduledDowngrade, null);
  assert.deepEqual(effective.members.filter(member => member.status === 'active').map(member => member.userId).sort(),
    [keep, oldest].sort());
  assert.equal(effective.members.find(member => member.userId === admin.id)?.status, 'suspended');
  assert.equal((await readInbox(admin)).status, 403);
  assert.equal((await readInbox(owner)).status, 200);
  assert.equal(await admin.page.evaluate(() => window.Clerk.session.id), sessionId);
  const notices = await getSuspensions();
  assert.equal(notices.length, 1);
  const [notice] = notices;
  assert.equal(notice.status, 'suspended');
  const receipt = '/activity/' + encodeURIComponent(notice.id) + '/read';
  assert.equal((await api(owner, receipt, 'PUT')).status, 404);
  await admin.page.goto(origin + '/team/activity');
  const row = admin.page.getByRole('listitem').filter({ hasText: downgradeWorkspace })
    .filter({ hasText: 'Your membership was suspended after the workspace plan changed.' });
  const mark = row.getByRole('button', { name: 'Mark as read', exact: true });
  const response = admin.page.waitForResponse(result => result.request().method() === 'PUT' && result.url().endsWith(receipt));
  await mark.press('Enter');
  assert.equal((await response).status(), 204);
  await admin.page.reload();
  await row.waitFor();
  assert.equal(await mark.count(), 0);
  assert.equal((await getSuspensions())[0]?.read, true);
  console.log('PASS signed-in downgrade retention, verified seat boundary, pending invitation release, same-session denial and private receipt.');
}

async function verifyTransferNominee() {
  const scopedBrand = 'qa-transfer-hosted';
  const otherNominee = 'qa-transfer-browser-' + tag;
  const transferPath = '/' + scopedBrand + '/ownership-transfers';
  const fixture = JSON.parse(sql(`select json_build_object('owner', claim.owner_user_id, 'active', brand.is_active)
    from public.brands brand join public.client_workspace_owners claim on claim.brand_id=brand.id where brand.id='${scopedBrand}';`));
  assert.equal(fixture.active, true);
  assert.match(fixture.owner, /^user_[A-Za-z0-9]+$/);
  const clerkOwner = await fetch('https://api.clerk.com/v1/users/' + fixture.owner, {
    headers: { Authorization: 'Bearer ' + env.CLERK_SECRET_KEY }, signal: AbortSignal.timeout(10000)
  });
  assert.equal(clerkOwner.status, 200);
  const clerkProfile = await clerkOwner.json();
  const verified = clerkProfile.email_addresses.find(email => email.id === clerkProfile.primary_email_address_id);
  assert.equal(verified?.verification?.status, 'verified');
  assert.match(verified.email_address, /^[a-z0-9.]+\+clerk_test@example\.com$/);
  owner = await enroll(verified.email_address);
  assert.equal(owner.id, fixture.owner);
  admin = await enroll(owner.email === 'teviq.platform.mfa+clerk_test@example.com'
    ? 'teviq.transfer.recipient+clerk_test@example.com' : 'teviq.platform.mfa+clerk_test@example.com');
  assert.notEqual(admin.id, owner.id);

  async function requests(account) {
    const response = await api(account, '/ownership-transfers');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const directory = await response.json();
    assert.equal(directory.scopedBrandId, scopedBrand);
    return directory.transfers;
  }

  assert.deepEqual(await requests(owner), []);
  sql(`select 1 from public.brands where id='${scopedBrand}' for update;
    do $$ begin
      if exists(select 1 from public.workspace_team_members where brand_id='${scopedBrand}' and user_id in ('${admin.id}','${otherNominee}'))
         or exists(select 1 from public.workspace_ownership_transfer_requests where brand_id='${scopedBrand}'
           and (recipient_user_id='${admin.id}' or (accepted_at is null and cancelled_at is null and expires_at>now())))
      then raise exception 'The dedicated transfer workspace is already in use'; end if;
    end $$;
    insert into public.workspace_team_members(brand_id,user_id,role,status)
    values ('${scopedBrand}','${admin.id}','agent','active'),('${scopedBrand}','${otherNominee}','agent','active');`);
  try {
    await owner.page.evaluate(id => localStorage.setItem('teviq:selectedBrandId', id), scopedBrand);
    await owner.page.goto(origin + '/settings');
    const ownerRegion = owner.page.getByRole('region', { name: 'Workspace ownership transfer' });
    const chooser = ownerRegion.getByRole('combobox', { name: 'New owner' });
    await chooser.selectOption({ value: admin.id });
    const creation = owner.page.waitForResponse(response => response.url() === backend + '/api/workspace-team' + transferPath
      && response.request().method() === 'POST');
    await ownerRegion.getByRole('button', { name: 'Request transfer', exact: true }).press('Enter');
    const created = await creation;
    assert.equal(created.status(), 201);
    const { requestId } = await created.json();
    assert.match(requestId, /^[a-f0-9-]{36}$/);
    const item = transferPath + '/' + requestId;
    const cancel = ownerRegion.getByRole('button', { name: 'Cancel request', exact: true });
    await cancel.waitFor();

    await admin.page.goto(origin + '/team/activity');
    const nomineeRegion = admin.page.getByRole('region', { name: 'Workspace ownership transfer' });
    const accept = nomineeRegion.getByRole('button', { name: 'Accept ownership', exact: true });
    const decline = nomineeRegion.getByRole('button', { name: 'Decline', exact: true });
    await accept.waitFor();
    await decline.waitFor();
    assert.equal(await admin.page.evaluate(() => document.visibilityState), 'visible');
    const suspended = await api(owner, '/' + scopedBrand + '/members/' + admin.id + '/status', 'PATCH', { status: 'suspended' });
    assert.equal(suspended.status, 204);
    assert.deepEqual(await requests(admin), []);
    assert.equal((await api(admin, item, 'DELETE')).status, 403);
    assert.equal((await api(admin, item + '/accept', 'POST')).status, 403);
    await accept.waitFor({ state: 'detached', timeout: 42000 });
    assert.equal(await decline.count(), 0);
    assert.equal(await admin.page.evaluate(() => window.Clerk.session.id), admin.sid);

    assert.equal((await requests(owner))[0]?.id, requestId);
    await cancel.press('Enter');
    await ownerRegion.getByRole('status').filter({ hasText: 'Request cancelled.' }).waitFor();
    await chooser.selectOption({ value: otherNominee });
    assert.equal(await chooser.inputValue(), otherNominee);
    assert.equal(await chooser.locator('option[value="' + admin.id + '"]').count(), 0);
    assert.deepEqual(await requests(owner), []);
    const provenance = JSON.parse(sql(`select json_build_object(
      'cancelledByOwner',exists(select 1 from public.workspace_ownership_transfer_requests
        where id='${requestId}' and brand_id='${scopedBrand}' and cancelled_by='${owner.id}' and accepted_at is null),
      'ownerPreserved',exists(select 1 from public.client_workspace_owners where brand_id='${scopedBrand}' and owner_user_id='${owner.id}'));`));
    assert.deepEqual(provenance, { cancelledByOwner: true, ownerPreserved: true });
    console.log('PASS visible nominee tab revoked without reload, owner cancellation and next nominee selection.');
  } finally {
    sql(`delete from public.workspace_ownership_transfer_requests
        where brand_id='${scopedBrand}' and owner_user_id='${owner.id}' and recipient_user_id='${admin.id}' and accepted_at is null;
      delete from public.workspace_team_member_audit
        where brand_id='${scopedBrand}' and actor_user_id='${owner.id}' and member_user_id='${admin.id}';
      delete from public.workspace_team_members where brand_id='${scopedBrand}' and user_id in ('${admin.id}','${otherNominee}');`);
    console.log('Scoped transfer fixtures removed.');
  }
}

async function verifyMemberRemoval() {
  const invitations = '/' + brand + '/invitations';
  const pending = await api(owner, invitations, 'POST', {
    email: 'pending-' + tag + '@example.com', role: 'agent', delivery: 'manual'
  });
  assert.equal(pending.status, 201);
  const { invitationId } = await pending.json();
  assert.match(invitationId, /^[a-f0-9-]{36}$/);
  assert.equal((await api(admin, path)).status, 200);
  const { page } = owner;
  const ownerNotices = async () => {
    const response = await api(owner, '/activity');
    assert.equal(response.status, 200);
    return (await response.json()).activity.filter(event =>
      event.kind === 'seat_capacity_reached' && event.workspaceName === 'Customer Assistant QA');
  };
  const notices = await ownerNotices();
  assert.equal(notices.length, 1);
  const capacityEvent = notices[0];
  assert.equal(capacityEvent.read, false);
  assert.equal((await api(admin, '/activity/' + capacityEvent.id + '/read', 'PUT')).status, 404);
  await page.goto(origin + '/team/activity');
  const noticeRow = page.getByRole('listitem').filter({
    hasText: 'Your workspace reached its team seat limit. Review members and pending invitations in Settings.'
  });
  const markedRead = page.waitForResponse(response => response.request().method() === 'PUT'
    && decodeURIComponent(new URL(response.url()).pathname).endsWith(capacityEvent.id + '/read'));
  await noticeRow.getByRole('button', { name: 'Mark as read', exact: true }).press('Enter');
  assert.equal((await markedRead).status(), 204);
  assert.equal((await ownerNotices())[0]?.read, true);
  const remove = page.getByRole('button', { name: 'Remove', exact: true });
  const confirmation = page.getByRole('group', { name: 'Remove member access?', exact: true });
  const keep = confirmation.getByRole('button', { name: 'Keep member', exact: true });
  const confirm = confirmation.getByRole('button', { name: 'Confirm removal', exact: true });
  const capacity = page.getByText('2 active · 1 reserved · 0 available of 3', { exact: true });
  const review = page.getByRole('link', { name: 'Review plans and payment', exact: true });
  const focusIsOn = locator => locator.evaluate(node => document.activeElement === node);
  for (const theme of ['light', 'dark']) {
    await page.evaluate(({ brand, theme }) => {
      localStorage.setItem('teviq:selectedBrandId', brand);
      localStorage.setItem('teviq:theme', theme);
    }, { brand, theme });
    await page.goto(origin + '/settings');
    await capacity.waitFor();
    await page.getByText('Starter plan', { exact: true }).waitFor();
    await review.waitFor();
    assert.equal(await review.getAttribute('href'), '/billing');
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), theme === 'dark');
    assert.equal(await capacity.evaluate(node => {
      const panel = node.closest('section');
      return panel.getBoundingClientRect().right <= innerWidth && panel.scrollWidth <= panel.clientWidth + 1;
    }), true, 'The workspace team panel fits a 320 px viewport.');
    const role = page.getByRole('combobox', { name: 'Role', exact: true });
    await role.selectOption('viewer');
    assert.equal(await role.evaluate(node => document.getElementById(node.getAttribute('aria-describedby')).textContent),
      'Reads Knowledge or Analytics when the owner explicitly allows access.');
    await remove.press('Enter');
    assert.equal(await focusIsOn(keep), true);
    await page.keyboard.press('Escape');
    await confirmation.waitFor({ state: 'detached' });
    assert.equal(await focusIsOn(remove), true);
    assert.equal((await api(admin, path)).status, 200);
  }
  await remove.press('Enter');
  await page.keyboard.press('Tab');
  assert.equal(await focusIsOn(confirm), true);
  await page.keyboard.press('Enter');
  await page.getByText('Member removed.', { exact: true }).waitFor();
  await page.getByText('1 active · 1 reserved · 1 available of 3', { exact: true }).waitFor();
  assert.equal(await focusIsOn(page.getByRole('heading', { name: 'Members', exact: true })), true);
  assert.equal(await review.count(), 0);
  assert.equal(await admin.page.evaluate(() => window.Clerk.session.id), admin.sid);
  assert.equal((await api(admin, path)).status, 403);
  const audit = await api(owner, '/' + brand + '/member-audit');
  assert.equal(audit.status, 200);
  const removals = (await audit.json()).events.filter(event => event.member_user_id === admin.id && event.new_status === 'removed');
  assert.deepEqual(removals.map(event => [event.previous_status, event.actor_user_id]), [['active', owner.id]]);
  assert.deepEqual((await ownerNotices()).map(event => event.id), [capacityEvent.id]);
  const assets = localAssets ? 'guarded local assets' : 'canonical Preview assets';
  console.log('PASS hosted verified plan, owner-only seat notice, keyboard removal, same-session denial and audit with ' + assets + '.');
}


async function verifyOwnerPanelRevocation() {
  const pendingEmail = 'synthetic-pending@example.com';
  sql(`insert into public.workspace_team_invitations(brand_id,inviter_user_id,email,role,token_hash,created_at,expires_at)
    values ('${brand}','${owner.id}','${pendingEmail}','agent',
      replace('${subscription}','-','') || repeat('a',32),now(),now()+interval '48 hours');`);

  const context = owner.page.context();
  await context.addInitScript(() => {
    let state = 'visible';
    Object.defineProperty(document, 'visibilityState', { get: () => state });
    window.setTestVisibility = visibility => {
      state = visibility;
      document.dispatchEvent(new Event('visibilitychange'));
    };
  });
  const second = await context.newPage();
  second.setDefaultTimeout(15000);
  await configurePreview(second);
  await owner.page.evaluate(id => localStorage.setItem('teviq:selectedBrandId', id), brand);
  await Promise.all([owner.page.goto(origin + '/settings'), second.goto(origin + '/settings')]);
  await second.waitForFunction(() => window.Clerk?.session?.id);
  assert.equal(await second.evaluate(() => window.Clerk.session.id), owner.sid);

  const disclosure = page => page.getByText(pendingEmail, { exact: true });
  await Promise.all([disclosure(owner.page).waitFor(), disclosure(second).waitFor()]);
  await second.evaluate(() => window.setTestVisibility('hidden'));
  await disclosure(second).waitFor({ state: 'detached' });
  await second.evaluate(() => window.setTestVisibility('visible'));
  await disclosure(second).waitFor();

  // Keep the shell's background directory request pending to verify that the
  // Team panel clears independently of a subsequent workspace directory read.
  const directory = backend + '/api/workspace-team';
  const holdDirectory = Promise.withResolvers();
  for (const page of [owner.page, second]) {
    await page.route(directory, async route => {
      await holdDirectory.promise;
      await route.abort().catch(() => {});
    });
  }
  await second.evaluate(() => {
    window.ownerPanelSignal = null;
    window.ownerPanelObserver = new BroadcastChannel('teviq:workspace-team-owner-access');
    window.ownerPanelObserver.onmessage = event => { window.ownerPanelSignal = event.data; };
  });
  try {
    sql(`update public.client_workspace_owners set owner_user_id='${admin.id}'
      where brand_id='${brand}' and owner_user_id='${owner.id}' and provisioned_by_user_id='${brand}-provisioner';`);
    const memberPath = '/api/workspace-team/' + brand + '/members';
    const deniedMutation = owner.page.waitForResponse(response => new URL(response.url()).pathname ===
      memberPath + '/' + admin.id + '/status' && response.request().method() === 'PATCH');
    await owner.page.getByRole('button', { name: 'Suspend', exact: true }).click();
    const denied = await deniedMutation;
    assert.equal(denied.status(), 403);
    assert.equal((await denied.json()).error, 'workspace_access_denied');
    await second.waitForFunction(id => window.ownerPanelSignal?.brandId === id, brand);
    await Promise.all([disclosure(owner.page).waitFor({ state: 'detached' }), disclosure(second).waitFor({ state: 'detached' })]);
    assert.equal(await owner.page.evaluate(() => window.Clerk.session.id), owner.sid);
    assert.equal(await second.evaluate(() => window.Clerk.session.id), owner.sid);
    assert.equal((await api(owner, '/' + brand + '/member-audit')).status, 403);
    assert.equal((await api(admin, '/' + brand + '/members')).status, 200);
    console.log('PASS returning tab revalidation and cross-tab clearing after hosted owner access denial.');
  } finally {
    holdDirectory.resolve();
  }
}

async function verifyStructuredKnowledge() {
  const knowledge = (account, path, method = 'GET', body) =>
    api(account, '/' + brand + path, method, body, '/api/knowledge');
  const created = await knowledge(admin, '/faqs', 'POST', { question: 'Synthetic delivery FAQ',
    answer: 'Original synthetic answer.' });
  assert.equal(created.status, 201);
  const { faq } = await created.json();
  assert.match(faq.id, /^faq_[0-9]+_[a-f0-9]+$/);
  const faqPath = '/faqs/' + faq.id;
  const policyResponse = await knowledge(owner, '/policies', 'POST', {
    policyType: 'shipping', title: 'Synthetic policy', content: 'Original synthetic shipping policy.'
  });
  assert.equal(policyResponse.status, 201);
  const { policy } = await policyResponse.json();
  const policyPath = '/policies/' + policy.id;
  const policyUpdated = await knowledge(admin, policyPath, 'PUT', {
    expectedUpdatedAt: policy.updatedAt, content: 'Updated synthetic shipping policy.'
  });
  assert.equal(policyUpdated.status, 200);
  const policyRevision = (await policyUpdated.json()).policy.updatedAt;

  await admin.page.evaluate(id => localStorage.setItem('teviq:selectedBrandId', id), brand);
  await admin.page.goto(origin + '/knowledge');
  await admin.page.getByRole('button', { name: 'FAQs', exact: true }).click();
  await admin.page.getByRole('button', { name: 'Edit', exact: true }).click();
  await admin.page.getByPlaceholder('Write a clear customer-facing answer.').fill('Stale browser draft.');
  const latest = await knowledge(owner, faqPath, 'PUT', {
    expectedUpdatedAt: faq.updatedAt, answer: 'Current verified synthetic answer.'
  });
  assert.equal(latest.status, 200);
  const faqRevision = (await latest.json()).faq.updatedAt;
  await admin.page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await admin.page.getByText('This item changed while you were editing. Reopen it before saving.', { exact: true }).waitFor();
  assert.equal((await knowledge(admin, faqPath + '?' + new URLSearchParams({
    expectedUpdatedAt: faq.updatedAt
  }), 'DELETE')).status, 409);

  sql(`do $$ begin
    if not exists (select 1 from public.structured_knowledge where brand_id='${brand}' and id='${faq.id}'
      and answer='Current verified synthetic answer.')
      or not exists (select 1 from public.knowledge_chunks where brand_id='${brand}' and source_id='${faq.id}'
      and text like '%Current verified synthetic answer.%')
      or exists (select 1 from public.knowledge_chunks where brand_id='${brand}' and source_id='${faq.id}'
      and text like '%Stale browser draft.%')
    then raise exception 'The saved FAQ and retrieval chunks are inconsistent'; end if;
  end $$;`);
  const suspension = await api(owner, '/' + brand + '/members/' + admin.id + '/status', 'PATCH', { status: 'suspended' });
  assert.equal(suspension.status, 204);
  assert.equal(await admin.page.evaluate(() => window.Clerk.session.id), admin.sid);
  assert.equal((await knowledge(admin, policyPath, 'PUT', { content: 'Denied stale-session draft.' })).status, 403);
  for (const [path, value] of [[faqPath, faqRevision], [policyPath, policyRevision]]) {
    assert.equal((await knowledge(owner, path + '?' + new URLSearchParams({ expectedUpdatedAt: value }), 'DELETE')).status, 200);
  }
  sql(`do $$ begin
    if exists (select 1 from public.structured_knowledge where brand_id='${brand}')
      or exists (select 1 from public.knowledge_chunks where brand_id='${brand}')
    then raise exception 'Deleted items left retrievable content'; end if;
  end $$;`);
  console.log('PASS hosted FAQ and policy publication, stale browser edit, stale deletion, role revocation and index cleanup.');
}

async function verifyAssistantSettings() {
  const [ownerInitial, adminInitial] = await Promise.all([api(owner,path),api(admin,path)]);
  assert.equal(ownerInitial.status,200);
  assert.equal(ownerInitial.headers.get('cache-control'),'private, no-store');
  assert.equal(adminInitial.status,200);
  assert.deepEqual(await adminInitial.json(),await ownerInitial.json());
  assert.equal((await api(admin,path+'/audit')).status,403);
  assert.equal((await api(admin,'/' + brand + '-elsewhere/assistant-settings')).status,403);

  const save = panel => panel.getByRole('button', { name: 'Save assistant settings', exact: true });
  const tone = panel => panel.getByLabel('AI support reply tone', { exact: true });
  const language = panel => panel.getByLabel('Sales reply language', { exact: true });
  const focused = locator => locator.evaluate(node => document.activeElement === node);

  async function open(account, theme) {
    await account.page.evaluate(({ id, theme }) => {
      localStorage.setItem('teviq:selectedBrandId', id);
      localStorage.setItem('teviq:theme', theme);
    }, { id: brand, theme });
    await account.page.goto(origin + '/settings');
    const edit = account.page.getByRole('button', { name: 'Edit assistant settings', exact: true });
    await edit.press('Enter');
    const section = account.page.getByRole('region', { name: 'Assistant settings', exact: true });
    await tone(section).waitFor();
    await account.page.keyboard.press('Tab');
    assert.equal(await focused(tone(section)), true);
    await account.page.keyboard.press('Tab');
    assert.equal(await focused(language(section)), true);
    const layout = await section.evaluate(panel => ({
      viewport: innerWidth, left: panel.getBoundingClientRect().left, right: panel.getBoundingClientRect().right,
      width: panel.clientWidth, contentWidth: panel.scrollWidth
    }));
    assert.ok(layout.left >= 0 && layout.right <= layout.viewport && layout.contentWidth <= layout.width + 1,
      'Assistant settings should fit the narrow viewport ' + JSON.stringify(layout));
    assert.equal(await account.page.evaluate(() => document.documentElement.classList.contains('dark')), theme === 'dark');
    return section;
  }

  const [ownerPanel, adminPanel] = await Promise.all([open(owner, 'dark'), open(admin, 'light')]);
  await tone(ownerPanel).selectOption('friendly');
  await tone(adminPanel).selectOption('formal');
  await language(adminPanel).selectOption('Hindi');
  await save(adminPanel).press('Enter');
  await adminPanel.getByText('Assistant settings saved.', { exact: true }).waitFor();
  assert.equal(await focused(save(adminPanel)), true);
  await save(adminPanel).press('Enter');

  const staleResponse = owner.page.waitForResponse(response =>
    response.url() === backend + '/api/workspace-team' + path && response.request().method() === 'PATCH');
  await save(ownerPanel).press('Enter');
  assert.equal((await staleResponse).status(), 409);
  await ownerPanel.getByRole('alert').filter({ hasText: 'Someone changed these settings.' }).waitFor();
  const reload = ownerPanel.getByRole('button', { name: 'Reload assistant settings', exact: true });
  assert.equal(await focused(reload), true);
  await reload.press('Enter');
  assert.equal(await focused(ownerPanel.getByRole('button', { name: 'Close assistant settings', exact: true })), true);
  await tone(ownerPanel).waitFor();
  assert.equal(await tone(ownerPanel).inputValue(),'formal');
  assert.equal(await language(ownerPanel).inputValue(),'Hindi');

  await ownerPanel.getByRole('button',{name:'View change history',exact:true}).click();
  const history = ownerPanel.getByRole('region',{name:'Assistant settings change history',exact:true});
  await history.getByText('Reply tone changed from Default to Formal.',{exact:true}).waitFor();
  await history.getByText('Sales reply language changed from English to Hindi.',{exact:true}).waitFor();
  assert.equal(await adminPanel.getByRole('button',{name:'View change history',exact:true}).count(),0);
  const audit = await api(owner,path+'/audit');
  assert.equal(audit.status,200);
  const { events } = await audit.json();
  assert.equal(events.length,1);
  assert.equal(events[0].actorId,admin.id);
  assert.equal(events[0].actorRole,'admin');

  const memberPath = '/' + brand + '/members/' + admin.id;
  const roleSelector = owner.page.getByRole('combobox', { name: 'Role for ' + admin.id, exact: true });
  async function setRole(role) {
    const pending = owner.page.waitForResponse(response =>
      response.url() === backend + '/api/workspace-team' + memberPath + '/role' &&
      response.request().method() === 'PATCH');
    await roleSelector.selectOption(role);
    assert.equal((await pending).status(), 204);
    await owner.page.waitForFunction(({ label, value }) => Array.from(document.querySelectorAll('select'))
      .some(select => select.getAttribute('aria-label') === label && select.value === value),
    { label: 'Role for ' + admin.id, value: role });
  }
  const sameSession = async () => assert.equal(
    await admin.page.evaluate(() => window.Clerk.session.id), admin.sid
  );

  // Confirm an already-open draft loses access on demotion with the existing session.
  await tone(adminPanel).selectOption('friendly');
  for (const role of ['manager', 'agent', 'viewer']) {
    await setRole(role);
    await sameSession();
    assert.equal((await api(admin, path)).status, 403);
    assert.equal((await api(admin, path, 'PATCH', { version: 1, replyTone: 'friendly' })).status, 403);
    if (role === 'manager' && await save(adminPanel).isVisible()) await save(adminPanel).press('Enter');
    await tone(adminPanel).waitFor({ state: 'detached' });
  }
  await setRole('admin');
  await sameSession();
  const restored = await open(admin, 'light');
  assert.equal(await tone(restored).inputValue(), 'formal');
  await tone(restored).selectOption('friendly');

  const revoke = await api(owner, memberPath + '/status', 'PATCH', { status: 'suspended' });
  assert.equal(revoke.status,204);
  await sameSession();
  const denied = await api(admin,path,'PATCH',{version:1,replyTone:'friendly'});
  assert.equal(denied.status,403);
  assert.equal((await api(admin,path)).status,403);
  if (await save(restored).isVisible()) await save(restored).press('Enter');
  await tone(restored).waitFor({ state:'detached' });
  assert.deepEqual(await (await api(owner,path)).json(), {
    brandId:brand,replyTone:'formal',salesLanguage:'Hindi',version:1
  });
  const roleAudit = await api(owner, '/' + brand + '/member-audit');
  assert.equal(roleAudit.status, 200);
  const membership = (await roleAudit.json()).events.filter(event => event.previous_role !== event.new_role);
  assert.deepEqual(membership.map(event => [event.previous_role, event.new_role, event.actor_user_id]).reverse(), [
    ['admin', 'manager', owner.id], ['manager', 'agent', owner.id],
    ['agent', 'viewer', owner.id], ['viewer', 'admin', owner.id]
  ]);
  const assetSource = localAssets ? 'guarded local assets' : 'canonical Preview assets';
  console.log('PASS Customer Team settings, keyboard, conflict, role changes, audit and same-session revocation with ' + assetSource + '.');
}

async function verifyCustomerWorkspace() {
  owner = await enroll('teviq.platform.mfa+clerk_test@example.com');
  admin = await enroll('teviq.transfer.recipient+clerk_test@example.com');
  assert.notEqual(owner.id,admin.id);
  if (downgradeSeats) seedDowngradeSeats();
  else sql(`
    insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values ('${brand}','Customer Assistant QA','fashion','English',true);
    insert into public.client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id)
    values ('${owner.id}','${brand}','${brand}-provisioner');
    ${invitationHistory || invitationPermissions ? '' : `insert into public.workspace_team_members(brand_id,user_id,role,status)
    values ('${brand}','${admin.id}','${conversationRevocation ? 'agent' : analyticsRevocation || deliveryReview ? 'manager' : 'admin'}','active');`}
    ${conversationRevocation ? `insert into public.chat_logs(brand_id,customer_id,channel,message)
      values ('${brand}','qa-first','widget','First synthetic transcript'),
             ('${brand}','qa-second','widget','Second synthetic transcript');
      insert into public.conversation_handoffs(brand_id,customer_id,channel,assigned_user_id)
      values ('${brand}','qa-first','widget','${admin.id}'), ('${brand}','qa-second','widget','${admin.id}');` : ''}
    ${deliveryReview ? `
      insert into public.chat_logs (brand_id,customer_id,channel,message)
      values ('${brand}','qa-wa-review','whatsapp','QA WhatsApp transcript'),
             ('${brand}','qa-ig-review','instagram','QA Instagram transcript');
      insert into public.channel_message_inbox(channel,account_id,message_id,brand_id,customer_id,message,event_at,status)
      values ('whatsapp','${brand}','${brand}','${brand}','qa-wa-review','Synthetic WhatsApp delivery review',now(),'needs_review'),
             ('instagram','${brand}','${brand}','${brand}','qa-ig-review','Synthetic Instagram delivery review',now(),'needs_review');
    ` : ''}
    ${analyticsRevocation ? `
      insert into public.conversation_handoff_actions(brand_id,channel,customer_id,actor_id,paused,action_kind)
      values ('${brand}','widget','qa-private-analytics','${owner.id}',true,'handoff');
      insert into public.ai_usage_events (id,brand_id,usage_day,channel,model,status,reserved_tokens,total_tokens)
      values(gen_random_uuid(),'${brand}',(now() at time zone 'Asia/Kolkata')::date,'widget','fixture','completed',4500,4132);
    ` : ''}
    insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,
      amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,access_started_at)
    values ('${subscription}','${brand}','${billingActor}','starter-test-v1','fixture',
      99900,'INR','["widget"]',30,30000,'fixture',date_trunc('second',now()));
    ${billingRetentionOwner ? `
      update public.billing_subscriptions set provider_status='completed', access_started_at=now()-interval '5 days',
        trial_started_at=now()-interval '5 days', trial_ends_at=now()-interval '42 hours' where id='${subscription}';
      insert into public.ai_trial_limits(brand_id,enabled,access_mode,starts_at,ends_at)
      select brand_id,false,'trial',access_started_at,access_started_at+interval '72 hours'
      from public.billing_subscriptions where id='${subscription}';` : ''}
    ${invitationHistory || invitationPermissions || knowledgeAccess || analyticsRevocation || billingOwnerRevocation || memberRemoval ? `
      update public.billing_subscriptions set paid_until=now()+interval '1 day',
        ${analyticsRevocation ? `plan_version='growth-test-v1',amount_paise=319900,features='["widget","whatsapp","instagram"]',`
          : knowledgeAccess || invitationPermissions ? `plan_version='standard-test-v1',amount_paise=249900,features='["widget","whatsapp"]',` : ''}
        trial_started_at=now()-interval '43 days', trial_ends_at=now()-interval '40 days',
        access_started_at=now()-interval '43 days' where id='${subscription}';
      insert into public.ai_usage_cycles(id,brand_id,subscription_id,period_start,period_end,cycle_kind,included_allowance)
      values (gen_random_uuid(),'${brand}','${subscription}',now()-interval '29 days',now()+interval '1 day','paid',${analyticsRevocation ? 6000000 : knowledgeAccess || invitationPermissions ? 3000000 : 1000000});
      ${billingOwnerRevocation ? `
        insert into public.ai_credit_accounts (brand_id,available_subpaise)
        values ('${brand}',125000000);
        insert into public.ai_credit_ledger(id,brand_id,entry_type,amount_subpaise,reference)
        values (gen_random_uuid(),'${brand}','correction',125000000,'qa-owner-revocation-seed');
      ` : ''}
      ${invitationHistory ? `insert into public.workspace_team_invitations(brand_id,inviter_user_id,email,role,token_hash,created_at,expires_at)
      select '${brand}','${owner.id}','expired-'||n||'@example.com','agent',
        replace('${subscription}','-','')||lpad(n::text,32,'f'),now()-interval '60 hours',now()-interval '12 hours'
      from generate_series(1,52) n;` : ''}` : `
    insert into public.ai_usage_cycles(id,brand_id,subscription_id,period_start,period_end,cycle_kind,included_allowance)
    select gen_random_uuid(),brand_id,id,access_started_at,least(trial_ends_at,access_started_at+interval '72 hours'),
      'trial',100000 from public.billing_subscriptions where id='${subscription}';`}`);

  seeded = true;

  if (invitationHistory) await verifyInvitationHistory();
  else if (invitationPermissions) await verifyInvitationPermissions();
  else if (structuredKnowledge) await verifyStructuredKnowledge();
  else if (knowledgeDocuments) await verifyKnowledgeDocuments();
  else if (knowledgeAccess) await verifyKnowledgeAccess();
  else if (ownerPanel) await verifyOwnerPanelRevocation();
  else if (conversationRevocation) await verifyConversationRevocation();
  else if (analyticsRevocation) await verifyAnalyticsRevocation();
  else if (deliveryReview) await verifyDeliveryReview();
  else if (billingOwnerRevocation) await verifyBillingOwnerRevocation();
  else if (billingRetentionOwner) await verifyBillingRetentionOwner();
  else if (playgroundRevocation) await verifyPlaygroundRevocation();
  else if (memberRemoval) await verifyMemberRemoval();
  else if (downgradeSeats) await verifyDowngradeSeats();
  else await verifyAssistantSettings();
}

try {
  if (transferNominee) await verifyTransferNominee();
  else await verifyCustomerWorkspace();
} catch (error) {
  console.error(error.stack?.split('\n').slice(0,12).join('\n'));
  process.exitCode=1;
} finally {
  try {
    if (seeded) {
      let storageCleaned = false;
      if (documentBucket) {
        try {
          const paths = (await listDocumentFiles()).map(name => brand + '/' + name);
          if (paths.length) {
            const { error } = await documentBucket.remove(paths);
            assert.ok(!error, 'Synthetic Knowledge files could not be removed.');
          }
          storageCleaned = true;
        } catch {
          console.error('Synthetic Knowledge file cleanup was deferred to the staging queue.');
          process.exitCode = 1;
        }
      }
      sql(`
        ${downgradeSeats ? `delete from public.workspace_team_activity_reads receipt using public.workspace_team_member_audit audit
            where audit.brand_id='${brand}' and receipt.event_id='member:'||audit.id;
          delete from public.workspace_team_downgrade_retention where brand_id='${brand}';
          delete from public.workspace_team_downgrade_notices where brand_id='${brand}';
          delete from public.ai_trial_limits where brand_id='${brand}';
          delete from public.billing_mandate_replacements where id='${replacement}';` : ''}
        ${knowledgeDocuments || knowledgeAccess || structuredKnowledge
          ? `delete from public.knowledge_chunks where brand_id='${brand}';` : ''}
        ${knowledgeDocuments || knowledgeAccess ? `
          ${storageCleaned ? `delete from public.workspace_knowledge_file_queue where brand_id='${brand}';` : `
            insert into public.workspace_knowledge_file_queue (brand_id,stored_file_name,kind,due_at)
            select brand_id,stored_file_name,'delete',clock_timestamp() from public.knowledge_documents
            where brand_id='${brand}' and stored_file_name ~ '^[a-zA-Z0-9._-]+$'
            on conflict do nothing;`}
          delete from public.knowledge_chunks where brand_id='${brand}';
          delete from public.knowledge_documents where brand_id='${brand}';` : ''}
        ${structuredKnowledge || knowledgeAccess ? `delete from public.knowledge_chunks where brand_id='${brand}';
        delete from public.structured_knowledge where brand_id='${brand}';` : ''}
        ${deliveryReview ? `delete from public.workspace_manual_reply_reservations where brand_id='${brand}';
        delete from public.channel_message_reviews where event_id in (select id from public.channel_message_inbox where brand_id='${brand}');
        delete from public.channel_message_inbox where brand_id='${brand}';
        delete from public.conversation_handoff_actions where brand_id='${brand}';
        delete from public.conversation_handoffs where brand_id='${brand}';
        delete from public.chat_logs where brand_id='${brand}';` : ''}
        ${analyticsRevocation ? `delete from public.ai_usage_events where brand_id='${brand}';
        delete from public.conversation_handoff_actions where brand_id='${brand}';` : ''}
        ${conversationRevocation ? `delete from public.conversation_handoff_actions where brand_id='${brand}';
        delete from public.conversation_handoffs where brand_id='${brand}';
        delete from public.chat_logs where brand_id='${brand}';` : ''}
        delete from public.workspace_team_invitations where brand_id='${brand}';
        delete from public.customer_assistant_settings_audit where brand_id='${brand}';
        delete from public.workspace_team_member_audit where brand_id='${brand}';
        delete from public.workspace_team_permission_overrides where brand_id='${brand}';
        delete from public.workspace_team_members where brand_id='${brand}' ${downgradeSeats ? '' : `and user_id='${admin.id}'`};
        ${memberRemoval ? `delete from public.workspace_team_activity_reads where recipient_user_id='${owner.id}'
          and event_id in (select 'seat-capacity:' || id from public.workspace_team_capacity_notices where brand_id='${brand}');` : ''}
        ${billingOwnerRevocation ? `delete from public.ai_credit_ledger where brand_id='${brand}';
        delete from public.ai_credit_accounts where brand_id='${brand}';
        delete from public.ai_spending_policy_audit where brand_id='${brand}';
        delete from public.ai_spending_policies where brand_id='${brand}';` : ''}
        delete from public.ai_usage_cycles where brand_id='${brand}' and subscription_id='${subscription}';
        ${downgradeSeats ? `delete from public.billing_subscription_payments where subscription_id='${subscription}';` : ''}
        delete from public.billing_subscriptions where brand_id='${brand}' and id='${subscription}';
        delete from public.client_workspace_owners where brand_id='${brand}' and provisioned_by_user_id='${brand}-provisioner';
        delete from public.brands where id='${brand}';`);
      console.log('Synthetic customer settings workspace and audit fixtures removed.');
    }
  } finally {
    try {
      const cleanup = await Promise.allSettled(accounts.map(async ({ page, sid }) => {
        const sessionId = sid ?? await page.evaluate(() => window.Clerk?.session?.id);
        if (!sessionId) return;
        assert.match(sessionId, /^sess_[A-Za-z0-9]+$/);
        const response = await fetch('https://api.clerk.com/v1/sessions/' + sessionId + '/revoke', {
          method: 'POST', headers: { Authorization: 'Bearer ' + env.CLERK_SECRET_KEY }
        });
        assert.ok(response.ok, 'Could not revoke the synthetic Clerk session.');
        assert.equal((await response.json()).status, 'revoked');
      }));
      assert.ok(cleanup.every(result => result.status === 'fulfilled'), 'Synthetic Clerk session cleanup failed.');
      console.log('Synthetic Clerk sessions revoked.');
    } finally {
      await browser.close();
    }
  }
}
