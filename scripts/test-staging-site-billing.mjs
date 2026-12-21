import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { previewOrigin, stagingBackend } from './staging-team-preview.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(root + 'package.json');
const { stagingConnection } = require('./scripts/test-staging-team-sql');
const staging = require('dotenv').parse(readFileSync(resolve(root, '.env.staging')));
const pg = stagingConnection(staging);
const site = 'https://teviq-in-git-staging-teviq-ai.vercel.app';
const clerkOrigin = 'https://smiling-baboon-91.clerk.accounts.dev';
const siteToken = process.env.TEVIQ_QA_SITE_OIDC_TOKEN;
const dashboardToken = process.env.VERCEL_OIDC_TOKEN;
const dashboardCheckout = process.env.TEVIQ_QA_DASHBOARD_CHECKOUT;
assert.ok(siteToken && dashboardToken && dashboardCheckout, 'Load both linked Preview OIDC environments.');
assert.equal(staging.ISOLATED_TEST_SITE_URL, site);
assert.equal(staging.ISOLATED_TEST_DASHBOARD_URL, previewOrigin);
assert.match(staging.CLERK_SECRET_KEY, /^sk_test_[A-Za-z0-9]+$/);
const { chromium } = createRequire(resolve(dashboardCheckout, 'package.json'))('playwright');
const tokens = new Map([[site, siteToken], [previewOrigin, dashboardToken]]);
const tag = randomUUID().replaceAll('-', '').slice(0, 12);
const brandName = 'QA Billing Journey ' + tag;
const email = 'teviq.billing.journey.' + tag + '+clerk_test@example.com';
const onboardingWrites = new Set(['/api/onboarding/brand-setup', '/api/onboarding/complete']);
const unexpected = [];
let identity;

async function json(url, options) {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(15000) });
  assert.ok(response.ok, 'Expected a successful response from ' + new URL(url).hostname + '.');
  return response.json();
}

function clerk(path, method = 'GET', body) {
  return json('https://api.clerk.com/v1/' + path, {
    method,
    headers: { authorization: 'Bearer ' + staging.CLERK_SECRET_KEY, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

function query(sql) {
  const result = spawnSync('psql', ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1'], {
    input: sql, env: pg, encoding: 'utf8', timeout: 28000
  });
  assert.equal(result.status, 0, 'Isolated workspace read or cleanup failed.');
  return result.stdout.trim();
}

function workspace() {
  const row = query(`begin read only;
    select json_build_object('id',b.id,'subscriptions',(select count(*) from public.billing_subscriptions s where s.brand_id=b.id),
      'orders',(select count(*) from public.billing_orders p where p.brand_id=b.id))
    from public.brands b join public.client_workspace_owners o on o.brand_id=b.id
    where o.owner_user_id='${identity}' and b.brand_name='${brandName}';
    rollback;`);
  return row ? JSON.parse(row) : null;
}

function cleanupWorkspace() {
  const fixture = workspace();
  if (!fixture) return;
  assert.match(fixture.id, /^qa-billing-journey-[a-f0-9]{12}-[a-f0-9]{12}$/);
  assert.deepEqual([fixture.subscriptions, fixture.orders], [0, 0], 'The QA workspace unexpectedly has billing records.');
  query(`begin;
    delete from public.workspace_setup_progress where brand_id='${fixture.id}';
    delete from public.client_workspace_owners where owner_user_id='${identity}' and brand_id='${fixture.id}';
    delete from public.brands where id='${fixture.id}' and brand_name='${brandName}';
    commit;`);
  assert.equal(query(`select count(*) from public.brands where id='${fixture.id}';`), '0');
}

async function immediatePreviewAsset(origin) {
  const response = await fetch(origin + '/', {
    headers: { 'x-vercel-trusted-oidc-idp-token': tokens.get(origin) },
    redirect: 'manual', signal: AbortSignal.timeout(15000)
  });
  assert.ok(response.ok, 'Preview authentication failed for ' + new URL(origin).hostname + ' with HTTP ' + response.status + '.');
  const html = await response.text();
  const asset = html.match(/<script\b[^>]*\bsrc="(\/assets\/index-[A-Za-z0-9_-]+\.js)"/)?.[1];
  assert.ok(asset, 'Expected an authenticated website or dashboard Vite preview.');
  if (origin === site) {
    assert.match(html, /noindex, nofollow/);
    assert.doesNotMatch(html, /widget-v1\.4\.0|googletagmanager\.com|teviq-support-ai-backend\.onrender\.com/);
  }
  return asset;
}

function displayedAsset(page, asset) {
  return page.evaluate(expected => [...document.scripts].some(s => s.getAttribute('src') === expected), asset);
}

const launchPath = process.env.TEVIQ_QA_BROWSER_PATH;
const browser = await chromium.launch(launchPath ? { executablePath: launchPath } : {});
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
const blockedHosts = new Set(['teviq.in', 'www.teviq.in', 'dashboard.teviq.in', 'teviq-support-ai-backend.onrender.com',
  'teviq-support-ai-widget.vercel.app', 'www.googletagmanager.com', 'www.google-analytics.com', 'api.web3forms.com']);

try {
  const [health, siteAsset, dashboardAsset, instance] = await Promise.all([
    json(stagingBackend + '/health'), immediatePreviewAsset(site), immediatePreviewAsset(previewOrigin), clerk('instance')
  ]);
  assert.ok(health.ok && health.environment === 'staging');
  assert.equal(instance.id, 'ins_3FpCZAHvYPBc3Gjm4EY0qltvale');
  assert.equal(instance.environment_type, 'development');

  await page.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (blockedHosts.has(url.hostname) || /(^|\.)razorpay\.com$/.test(url.hostname) ||
        (url.origin === site && (url.pathname.startsWith('/_vercel/insights/') || url.pathname === '/widget-v1.4.0.js')) ||
        (url.origin === stagingBackend && !['GET', 'OPTIONS'].includes(request.method()) &&
          !(request.method() === 'POST' && onboardingWrites.has(url.pathname)))) {
      unexpected.push(request.method() + ' ' + url.origin + url.pathname);
      return route.abort();
    }
    if (tokens.has(url.origin)) return route.continue({
      headers: { ...request.headers(), 'x-vercel-trusted-oidc-idp-token': tokens.get(url.origin) }
    });
    return route.continue();
  });

  const plansPath = stagingBackend + '/api/checkout-plans';
  const denyCatalog = route => route.fulfill({ status: 503, headers: { 'access-control-allow-origin': site } });
  await page.route(plansPath, denyCatalog);
  await page.goto(site + '/pricing');
  assert.ok(await displayedAsset(page, siteAsset));
  const unavailable = page.getByRole('button', { name: 'Checkout unavailable', exact: true });
  await unavailable.first().waitFor();
  assert.equal(await unavailable.count(), 3);
  assert.ok(await unavailable.first().isDisabled());
  assert.equal(await page.getByRole('link', { name: /^Try .* checkout$/ }).count(), 0);
  await page.unroute(plansPath, denyCatalog);

  const ready = page.waitForResponse(response => response.url() === plansPath && response.ok());
  await page.reload();
  const { plans } = await (await ready).json();
  assert.deepEqual(plans.map(plan => plan.name), ['Starter', 'Standard', 'Growth']);
  for (const plan of plans) {
    const label = page.getByRole('link', { name: 'Try ' + plan.name + ' checkout', exact: true });
    await label.waitFor();
    assert.equal(await label.getAttribute('href'), previewOrigin + '/billing?plan=' + plan.name.toLowerCase());
    const price = '₹' + (plan.amount_paise / 100).toLocaleString('en-IN');
    assert.match(await label.locator('..').innerText(), new RegExp(price));
  }
  await page.getByRole('link', { name: 'Try Standard checkout', exact: true }).click();
  await page.waitForURL(previewOrigin + '/billing?plan=standard');
  assert.ok(await displayedAsset(page, dashboardAsset));
  await page.getByText('Sign in to manage your AI support workspace.').waitFor();
  assert.equal(await page.evaluate(() => sessionStorage.getItem('teviq:purchase-plan')), 'standard');
  assert.equal(await page.evaluate(() => window.Clerk?.user?.id ?? null), null);
  console.log('PASS staging catalog, blocked checkout on catalog failure, and Standard handoff to protected dashboard sign-in.');

  const created = await clerk('users', 'POST', { email_address: [email], skip_password_requirement: true });
  assert.match(created.id, /^user_[A-Za-z0-9]+$/);
  identity = created.id;
  await page.waitForFunction(() => window.Clerk?.loaded && window.Clerk?.client);
  // Sign in with the Clerk Development verifier for the isolated test address.
  await page.evaluate(async identifier => {
    const client = window.Clerk;
    const signIn = await client.client.signIn.create({ identifier });
    const factor = signIn.supportedFirstFactors.find(item => item.strategy === 'email_code');
    await signIn.prepareFirstFactor({ strategy: 'email_code', emailAddressId: factor.emailAddressId });
    const result = await signIn.attemptFirstFactor({ strategy: 'email_code', code: '424242' });
    if (result.status !== 'complete') throw new Error('Expected an isolated verified sign-in.');
    await client.setActive({ session: result.createdSessionId });
  }, email).catch(error => {
    if (!error.message.includes('Execution context was destroyed')) throw error;
  });
  await page.waitForFunction(id => window.Clerk?.user?.id === id, identity);
  const token = await page.evaluate(() => window.Clerk.session.getToken());
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
  assert.equal(new URL(claims.iss).origin, clerkOrigin);
  assert.equal(claims.sub, identity);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('teviq:purchase-plan')), 'standard');

  await page.getByPlaceholder('e.g. Urban Threads').fill(brandName);
  await page.getByRole('button', { name: 'Save and continue' }).click();
  await page.getByRole('button', { name: 'Skip for now', exact: true }).click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('button', { name: "I'll do this later", exact: true }).click();
  const fixture = workspace();
  assert.ok(fixture, 'Expected the newly onboarded isolated workspace.');
  const subscriptionPath = '/api/subscriptions/' + encodeURIComponent(fixture.id);
  const isWorkspaceBilling = url => url.origin === stagingBackend && url.pathname === subscriptionPath;
  const isDashboardCatalog = url => url.origin === stagingBackend && url.pathname === subscriptionPath + '/plans';
  const failedBillingRead = route => route.request().method() === 'GET'
    ? route.fulfill({
      status: 503,
      json: { message: 'Controlled QA read failure' },
      headers: { 'access-control-allow-origin': previewOrigin }
    })
    : route.fallback();
  await page.route(isWorkspaceBilling, failedBillingRead);
  await page.route(isDashboardCatalog, failedBillingRead);
  await page.getByRole('button', { name: 'Mark as done', exact: true }).click();
  const review = page.getByRole('heading', { name: '2. Review Standard and authorize', exact: true });
  const checkout = page.getByRole('button', { name: 'Continue to Razorpay', exact: true });
  const retryPlans = page.getByRole('button', { name: 'Retry loading plans', exact: true });
  const retryStatus = page.getByRole('button', { name: 'Retry billing status', exact: true });
  await retryPlans.waitFor();
  await retryStatus.waitFor();
  assert.equal(await review.count(), 0);
  assert.equal(await checkout.count(), 0);
  await page.unroute(isDashboardCatalog, failedBillingRead);
  const plansRead = page.waitForResponse(response => isDashboardCatalog(new URL(response.url())) && response.ok());
  await retryPlans.click();
  await plansRead;
  assert.equal(await review.count(), 0);
  assert.equal(await checkout.count(), 0);
  await page.unroute(isWorkspaceBilling, failedBillingRead);
  await retryStatus.click();
  await review.waitFor();
  const selected = page.locator('label').filter({ has: page.locator('input[name="trial-plan"]:checked') });
  const standard = plans.find(plan => plan.name === 'Standard');
  await selected.waitFor({ timeout: 25000 });
  assert.equal(await selected.count(), 1);
  const amount = '₹' + (standard.amount_paise / 100).toLocaleString('en-IN');
  assert.ok((await selected.innerText()).includes(amount), 'Standard pricing differs between website and billing.');
  assert.match(await selected.innerText(), /Standard[\s\S]*Website widget · WhatsApp/);
  assert.ok(await checkout.isDisabled());
  const createdWorkspace = workspace();
  assert.ok(createdWorkspace && !createdWorkspace.subscriptions && !createdWorkspace.orders);
  assert.deepEqual(unexpected, []);
  console.log('PASS isolated sign-in and onboarding preserve Standard and its price through failed billing reads and retry into consent review without contacting Razorpay.');
} finally {
  try {
    await browser.close();
    if (identity) cleanupWorkspace();
  } finally {
    if (identity) {
      const response = await clerk('users/' + identity, 'DELETE');
      assert.ok(response.deleted, 'The isolated Clerk identity could not be removed.');
    }
  }
}
