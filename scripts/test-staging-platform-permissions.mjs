import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac, randomUUID } from 'node:crypto';
import { assertExpectedPreviewAsset, previewOrigin, stagingBackend } from './staging-team-preview.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dashboard = process.env.TEVIQ_QA_DASHBOARD_CHECKOUT;
assert.ok(dashboard && process.env.VERCEL_OIDC_TOKEN, 'Use a dashboard checkout and its Preview OIDC token.');
const hosted = process.argv.includes('--hosted');
const browserFlow = process.argv.includes('--browser');
const supportActivity = process.argv.includes('--activity');
const finance = process.argv.includes('--finance');
const wallet = process.argv.includes('--wallet-ledger');
const fundedUsage = process.argv.includes('--funded-usage');
const scopeExpiry = process.argv.includes('--scope-expiry');
const assistant = process.argv.includes('--assistant');
const transferAudit = process.argv.includes('--transfer-audit');
const billingReviewRevocation = process.argv.includes('--billing-review-revocation');
const legacyRenewalReview = process.argv.includes('--legacy-renewal-review');
const authoritySeparation = process.argv.includes('--authority-separation');
const staffRemoval = process.argv.includes('--staff-removal');
const retryDispatch = process.argv.includes('--retry-dispatch');
const staffInvitation = process.argv.includes('--staff-invitation');
const invitationDelegation = process.argv.includes('--invitation-delegation');
const walletRefundDelegation = process.argv.includes('--wallet-refund-delegation');
const localAssets = process.argv.includes('--local-assets');
assert.ok([finance, wallet, fundedUsage, scopeExpiry, supportActivity, assistant, transferAudit, authoritySeparation, staffRemoval, retryDispatch, staffInvitation, invitationDelegation, walletRefundDelegation].filter(Boolean).length <= 1,
  'Choose one additional permission scenario.');
const scenario = {
  role: 'technical_admin', permission: 'inbox_review', label: 'Inbox diagnostics',
  detail: 'Needs attention', eligible: ['inbox_review', 'assistant_settings']
};
if (supportActivity) Object.assign(scenario, {
  role: 'operations_manager', permission: 'support_activity', label: 'Support activity',
  detail: 'Support activity in the last 7 days', eligible: ['onboarding', 'subscription_support', 'support_activity']
});
if (finance) Object.assign(scenario, {
  role: 'cofounder_admin', permission: 'subscription_finance', label: 'Subscription ledger',
  detail: '₹988.50', eligible: ['onboarding', 'subscription_support', 'support_activity', 'subscription_finance', 'assistant_settings']
});
if (assistant) Object.assign(scenario, {
  role: 'technical_admin', permission: 'assistant_settings', label: 'Assistant settings',
  eligible: ['inbox_review', 'assistant_settings']
});
const { role: staffRole, permission, label: permissionLabel } = scenario;
const expectedActivity = { conversations: 2, humanReplies: 1, escalatedTurns: 1 };
assert.ok(!browserFlow || hosted, 'The browser flow requires the hosted staging API.');
assert.ok(!localAssets || browserFlow, 'Local assets require the guarded browser flow.');
assert.ok(!authoritySeparation || browserFlow, 'Verify authority separation in the signed-in browser.');
assert.ok(!wallet || browserFlow, 'Verify the prepaid wallet ledger in the signed-in browser.');
assert.ok(!fundedUsage || browserFlow, 'Verify funded usage review in the signed-in browser.');
assert.ok(!scopeExpiry || browserFlow, 'Verify natural grant expiry in the signed-in browser.');
assert.ok(!staffRemoval || browserFlow, 'Verify staff removal in the signed-in browser.');
assert.ok(!retryDispatch || browserFlow, 'Verify queued retry revocation in the signed-in browser.');
assert.ok(!(staffInvitation || invitationDelegation) || browserFlow, 'Verify staff invitations in the signed-in browser.');
assert.ok(!billingReviewRevocation || (transferAudit && browserFlow), 'The billing review check requires the hosted browser ownership transfer.');
assert.ok(!legacyRenewalReview || billingReviewRevocation, 'The legacy review check requires the signed-in Billing Review.');
assert.ok(!walletRefundDelegation || browserFlow, 'Verify wallet refund delegation in the signed-in browser.');
const dashboardBuild = resolve(dashboard, 'dist');
if (localAssets) {
  assert.match(readFileSync(resolve(dashboardBuild, 'index.html'), 'utf8'), /\/assets\/[^"']+\.js/,
    'Build the guarded staging dashboard before using local assets.');
}
const requireBackend = createRequire(repo + '/package.json');
const { chromium } = createRequire(dashboard + '/package.json')('playwright');
const env = requireBackend('dotenv').parse(readFileSync(repo + '/.env.staging'));
const origin = previewOrigin;
const backend = stagingBackend;
let local;
const db = new URL(env.DATABASE_URL);
const ref = new URL(env.ISOLATED_TEST_SUPABASE_URL).hostname.split('.')[0];
const tag = randomUUID().slice(0, 8);
const expenseAccount = 'qa-groq-account-' + tag;
const financePayment = 'pay_Finance' + tag;
const financeRefund = 'rfnd_' + tag;
const settlementSource = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
const marker = 'synthetic-platform-permissions-' + tag;
const brand = 'qa-platform-scope-' + tag;
const subscriptionId = randomUUID();
const samePlanReviewId = randomUUID();
const samePlanPredecessor = 'fixture-predecessor-' + subscriptionId;
const samePlanMandate = 'fixture-replacement-' + subscriptionId;
const samePlanEvidenceSuffix = subscriptionId.replaceAll('-', '');
const samePlanInvoice = 'inv_QaRenewal' + samePlanEvidenceSuffix;
const samePlanPayment = 'pay_QaRenewal' + samePlanEvidenceSuffix;
const fundingCycleId = randomUUID();
const reservationId = randomUUID();
const customerBrand = brand + '-customer';
const customerSubscriptionId = randomUUID();
const ownerEmail = 'teviq.platform.mfa+clerk_test@example.com';
const staffEmail = 'teviq.transfer.recipient+clerk_test@example.com';
const unmatchedEmail = 'teviq.platform.invitation.' + tag + '@example.com';
const delegatedEmail = 'teviq.platform.delegate.' + tag + '+clerk_test@example.com';
const privateOwnerInviteEmail = 'teviq.platform.owner.' + tag + '@example.com';
assert.ok(requireBackend('./config/env').isBillingTestDatabaseConfigured(env));
assert.equal(new URL(env.ISOLATED_TEST_SUPABASE_URL).origin, 'https://eqhuiejxacgjmgrbubgw.supabase.co');
assert.ok(db.hostname === 'db.' + ref + '.supabase.co' ||
  (db.hostname.endsWith('.pooler.supabase.com') && decodeURIComponent(db.username).endsWith('.' + ref)));
assert.match(env.CLERK_SECRET_KEY, /^sk_test_/);
assert.equal((await (await fetch(backend + '/health')).json()).environment, 'staging');

async function clerk(path, method = 'GET', payload) {
  const response = await fetch('https://api.clerk.com/v1' + path, {
    method, headers: { Authorization: 'Bearer ' + env.CLERK_SECRET_KEY, 'Content-Type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload)
  });
  if (!response.ok) throw Error('Clerk HTTP ' + response.status);
  return response.json();
}
const instance = await clerk('/instance');
assert.equal(instance.id, 'ins_3FpCZAHvYPBc3Gjm4EY0qltvale');
assert.equal(instance.environment_type, 'development');

function sql(statement) {
  const result = spawnSync('psql', ['-X', '-w', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose'], {
    input: "begin; set local statement_timeout='12s';\n" + statement + '\ncommit;',
    env: { ...process.env, PGHOST: db.hostname, PGPORT: db.port || '5432',
      PGUSER: decodeURIComponent(db.username), PGPASSWORD: decodeURIComponent(db.password),
      PGDATABASE: db.pathname.slice(1), PGSSLMODE: 'require', PGCONNECT_TIMEOUT: '10' },
    encoding: 'utf8', timeout: 24000
  });
  if (result.status !== 0) {
    const sqlState = result.stderr?.match(/^ERROR:\s+([0-9A-Z]{5}):/m)?.[1];
    throw Error(sqlState ? `Isolated staging SQL failed (SQLSTATE ${sqlState}).` : 'Isolated staging SQL failed (fixture or cleanup).');
  }
  return result.stdout;
}

const emptyRoster = sql('select not exists (select from public.platform_team_members);');
assert.ok(emptyRoster.split('\n').some(line => line.trim() === 't'),
  'Platform fixture requires an empty isolated roster. Existing memberships were preserved and no test identities were enrolled.');

const executablePath = process.env.TEVIQ_QA_BROWSER_PATH;
const browser = await chromium.launch(executablePath ? { executablePath } : {});
const accounts = [];
let owner, staff, seeded = false;
let delegatedClerkUserId;
let delegatedRecipient;
const refundBrand = 'teviq-billing-qa-e6904ffba856';
const hostedRefundId = randomUUID();
const hostedRefundPayment = 'pay_RefundFixture' + tag;
let refundScopeId;

function cleanupWalletRefundDelegation() {
  if (!refundScopeId) return;
  sql(`
    delete from public.platform_wallet_refund_activity where recharge_id='${hostedRefundId}' and actor_user_id='${staff.id}';
    delete from public.platform_wallet_refund_delegations where scope_id='${refundScopeId}' and granted_by='${owner.id}';
    delete from public.platform_team_workspace_access_audit where scope_id='${refundScopeId}' and brand_id='${refundBrand}';
    delete from public.platform_team_workspace_scopes where id='${refundScopeId}' and user_id='${staff.id}' and brand_id='${refundBrand}';
    delete from public.ai_wallet_recharges where id='${hostedRefundId}' and provider_payment_id='${hostedRefundPayment}';
    update public.platform_team_members set role='${staffRole}' where user_id='${staff.id}' and verification_reference='${marker}';`);
  refundScopeId = undefined;
}

async function verifyWalletRefundDelegation() {
  const { page: ownerPage } = owner;
  const { page: staffPage } = staff;
  const button = (scope, name) => scope.getByRole('button', { name, exact: true });
  const path = '/workspaces/' + refundBrand;
  const accessPath = path + '/wallet-refund-access';
  const lookup = reference => path + '/wallet-refunds/lookup?reference=' + reference;
  const reconcile = path + '/wallet-refunds/' + hostedRefundId + '/reconcile';
  assert.equal((await fetch(backend + '/api/platform-team' + accessPath)).status, 401);
  assert.equal((await api(staff, accessPath)).status, 403);
  const scoped = await api(owner, '/workspace-scopes', 'POST', {
    memberId: staff.id, brandId: refundBrand,
    expiresAt: new Date(Date.now() + 3600000).toISOString(), evidenceReference: marker
  });
  assert.equal(scoped.status, 201);
  const { scopeId } = await scoped.json();
  assert.match(scopeId, /^[0-9a-f-]{36}$/i);
  refundScopeId = scopeId;
  // Synthetic replay only. Do not call Razorpay, change the shared balance or create credits.
  sql(`
    update public.platform_team_members set role='cofounder_admin'
      where user_id='${staff.id}' and verification_reference='${marker}';
    insert into public.ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,tax_paise,total_paise,
      provider_order_id,provider_payment_id,status,paid_at,refund_reversed_at)
    values ('${hostedRefundId}','${refundBrand}','${marker}',10000,1800,11800,
      'order_RefundFixture${tag}','${hostedRefundPayment}','paid',now(),now());`);
  const permission = '/workspace-scopes/' + refundScopeId + '/wallet-refund-delegation';
  assert.equal((await api(staff, permission, 'PUT', { allowed: true })).status, 403);
  assert.equal((await api(staff, lookup(hostedRefundPayment))).status, 403);
  const viewport = staffPage.viewportSize();
  await staffPage.setViewportSize({ width: 320, height: viewport.height });
  for (const page of [ownerPage, staffPage]) {
    await page.goto(origin + '/platform/team');
    await page.getByRole('heading', { name: 'Platform team', exact: true }).waitFor();
  }
  await button(ownerPage.getByRole('listitem').filter({ hasText: refundBrand }), 'Manage permissions').click();
  await button(ownerPage, 'Grant wallet refund permission').click();
  await button(ownerPage, 'Revoke wallet refund permission').waitFor();
  await button(staffPage, 'View setup status').click();
  const panel = staffPage.getByRole('region', { name: 'Wallet refund reconciliation' });
  await panel.waitFor({ timeout: 15000 });
  assert.ok(await panel.evaluate(region => region.scrollWidth <= region.clientWidth + 1));
  const before = await api(staff, accessPath);
  assert.equal(before.status, 200);
  assert.equal(before.headers.get('cache-control'), 'private, no-store');
  assert.equal((await api(staff, lookup(randomUUID()))).status, 404);
  assert.equal((await api(staff, '/workspaces/' + brand + '/wallet-refund-access')).status, 404);
  await panel.getByLabel('Recharge or payment ID', { exact: true }).fill(hostedRefundPayment);
  await button(panel, 'Find wallet recharge').click();
  await panel.getByText('Original payment ₹118.00', { exact: true }).waitFor();
  await panel.getByText('Wallet refund reconciled.', { exact: true }).waitFor();
  assert.equal(await button(panel, 'Reconcile processed refund').count(), 0);
  assert.deepEqual(await (await api(staff, reconcile, 'POST', {})).json(), { status: 'already_reversed' });
  const sessionId = await staffPage.evaluate(() => window.Clerk.session.id);
  await button(ownerPage, 'Revoke wallet refund permission').click();
  await button(ownerPage, 'Grant wallet refund permission').waitFor();
  assert.equal((await api(staff, reconcile, 'POST', {})).status, 403);
  assert.equal((await api(staff, lookup(hostedRefundPayment))).status, 403);
  await panel.waitFor({ state: 'detached', timeout: 45000 });
  assert.equal(await staffPage.evaluate(() => window.Clerk.session.id), sessionId);
  assert.equal((await api(staff, '/audit')).status, 403);
  const audit = await api(owner, '/audit');
  assert.equal(audit.status, 200);
  assert.equal(audit.headers.get('cache-control'), 'private, no-store');
  const payload = await audit.json();
  const events = payload.events.filter(event => event.scopeId === refundScopeId);
  assert.ok(events.some(event => event.action === 'workspace.wallet_refund_permission.granted' &&
    event.actorId === owner.id && event.memberId === staff.id && event.brandId === refundBrand));
  assert.ok(events.some(event => event.action === 'workspace.wallet_refund_permission.revoked' &&
    event.actorId === owner.id && event.memberId === staff.id && event.brandId === refundBrand));
  assert.equal(events.filter(event => event.action === 'workspace.wallet_refund.evidence_read' &&
    event.actorId === staff.id && event.rechargeId === hostedRefundId).length, 2);
  assert.ok(!JSON.stringify(events).includes(hostedRefundPayment));

  const ownerViewport = ownerPage.viewportSize();
  await ownerPage.setViewportSize({ width: 320, height: ownerViewport.height });
  const refreshAudit = button(ownerPage, 'Refresh audit history');
  await refreshAudit.click();
  const auditRow = label => ownerPage.getByRole('listitem').filter({ has: ownerPage.getByText(label, { exact: true }) });
  await auditRow('Wallet refund permission granted').getByText('Staff member ' + staff.id, { exact: true }).waitFor();
  await auditRow('Wallet refund permission revoked').getByText('By ' + owner.id, { exact: true }).waitFor();
  const activityRow = auditRow('Wallet refund evidence viewed').first();
  await activityRow.getByText('Wallet recharge ' + hostedRefundId, { exact: true }).waitFor();
  assert.ok(await activityRow.evaluate(row => row.scrollWidth <= row.clientWidth + 1), 'Refund activity overflows its audit row.');
  await ownerPage.setViewportSize(ownerViewport);
  sql(`do $$ begin
    if (select count(*) from public.platform_wallet_refund_activity
          where recharge_id='${hostedRefundId}' and actor_user_id='${staff.id}' and action='evidence_read')<>2
      or exists(select 1 from public.platform_wallet_refund_activity where recharge_id='${hostedRefundId}' and action<>'evidence_read')
      or not exists(select 1 from public.platform_wallet_refund_delegations
         where scope_id='${refundScopeId}' and granted_by='${owner.id}' and revoked_by='${owner.id}' and revoked_reason='owner_revoked')
    then raise exception 'Unexpected scoped refund replay audit'; end if;
  end $$;`);
  await staffPage.setViewportSize(viewport);
  cleanupWalletRefundDelegation();
  console.log('Verified exact wallet refund delegation, replay, audit and same-session revocation at 320 px');
}

async function verifyStaffInvitation() {
  const { page: ownerPage } = owner;
  const { page: staffPage } = staff;
  for (const page of [ownerPage, staffPage]) await page.setViewportSize({ width: 320, height: 812 });
  await ownerPage.reload();
  const create = ownerPage.getByRole('button', { name: 'Create invitation', exact: true });
  const form = ownerPage.locator('form').filter({ has: create });
  const email = form.getByLabel('Staff email', { exact: true });
  const displayedCode = ownerPage.getByLabel('Invitation code', { exact: true });
  const submit = staffPage.getByRole('button', { name: 'Accept invitation', exact: true });
  const unavailable = staffPage.getByRole('alert').filter({ hasText: 'This invitation is unavailable.' });
  const invitations = '/invitations';
  const row = (recipient, status) => ownerPage.getByRole('listitem').filter({
    has: ownerPage.getByText(recipient, { exact: true })
  }).filter({ has: ownerPage.getByText(status, { exact: true }) });

  async function captureCode() {
    await displayedCode.waitFor();
    const value = await displayedCode.inputValue();
    assert.ok(/^[A-Za-z0-9_-]{43}$/.test(value), 'Expected a new manual invitation code.');
    return value;
  }

  async function issue(recipient) {
    await email.fill(recipient);
    await form.getByRole('combobox').selectOption({ value: staffRole });
    await create.click();
    await row(recipient, 'pending').waitFor();
    return captureCode();
  }

  async function submitCode(token) {
    await staffPage.getByLabel('Invitation code', { exact: true }).fill(token);
    await submit.click();
  }

  const staffSession = await staffPage.evaluate(() => window.Clerk.session.id);
  assert.equal((await api(staff, '/me')).status, 403);
  const wrongRecipientCode = await issue(unmatchedEmail);
  await staffPage.goto(origin + '/platform/team/invitation');
  await submitCode(wrongRecipientCode);
  await unavailable.waitFor();
  const mismatched = row(unmatchedEmail, 'pending');
  await mismatched.getByRole('button', { name: 'Revoke', exact: true }).click();
  await mismatched.getByRole('button', { name: 'Confirm revoke', exact: true }).click();
  await row(unmatchedEmail, 'revoked').waitFor();

  const oldCode = await issue(staffEmail);
  await row(staffEmail, 'pending').getByRole('button', { name: 'Replace code', exact: true }).click();
  await row(staffEmail, 'revoked').waitFor();
  const freshCode = await captureCode();
  assert.ok(freshCode !== oldCode, 'Replacing an invitation must issue a new code.');
  await submitCode(oldCode);
  await unavailable.waitFor();
  assert.equal((await api(staff, '/me')).status, 403);
  await submitCode(freshCode);
  await staffPage.getByRole('heading', { name: 'Invitation accepted', exact: true }).waitFor();
  assert.equal(await staffPage.evaluate(() => window.Clerk.session.id), staffSession);
  const replay = await api(staff, invitations + '/accept', 'POST', { token: freshCode });
  assert.equal(replay.status, 403);
  assert.equal((await api(staff, invitations)).status, 403);
  assert.equal((await api(staff, '/audit')).status, 403);

  await ownerPage.getByRole('button', { name: 'Refresh invitations', exact: true }).click();
  await row(staffEmail, 'accepted').waitFor();
  const listing = await api(owner, invitations);
  assert.equal(listing.status, 200);
  assert.equal(listing.headers.get('cache-control'), 'private, no-store');
  const directory = (await listing.json()).invitations;
  const revoked = directory.find(entry => entry.email === staffEmail && entry.status === 'revoked');
  const accepted = directory.find(entry => entry.email === staffEmail && entry.status === 'accepted');
  assert.equal(accepted?.role, staffRole);
  const audit = await api(owner, '/audit');
  assert.equal(audit.status, 200);
  const auditBody = await audit.text();
  assert.ok([staffEmail, unmatchedEmail, oldCode, freshCode, wrongRecipientCode].every(value => !auditBody.includes(value)),
    'Invitation audit must omit contact addresses and invitation codes.');
  const events = JSON.parse(auditBody).events;
  const targeted = events.filter(event => [revoked?.invitationId, accepted?.invitationId].includes(event.invitationId) && event.invitationId);
  assert.ok(targeted.some(event => event.action === 'platform.invitation.created' && event.actorId === owner.id));
  assert.ok(targeted.some(event => event.action === 'platform.invitation.revoked' && event.actorId === owner.id));
  assert.ok(targeted.some(event => event.action === 'platform.invitation.replaced' && event.actorId === owner.id));
  assert.ok(targeted.some(event => event.action === 'platform.invitation.accepted' && event.actorId === staff.id));
  await staffPage.getByRole('link', { name: 'Open Platform Team', exact: true }).click();
  await staffPage.getByRole('heading', { name: 'Platform team', exact: true }).waitFor();
  console.log('PASS signed-in staff invitation, verified email, replacement, exact role, replay denial and actor audit.');
}

async function enrollDelegatedRecipient() {
  const created = await clerk('/users', 'POST', { email_address: [delegatedEmail], skip_password_requirement: true });
  assert.match(created.id, /^user_[A-Za-z0-9]+$/);
  delegatedClerkUserId = created.id;
  const recipient = await enroll(delegatedEmail);
  assert.equal(recipient.id, delegatedClerkUserId);
  return recipient;
}

async function verifyStaffInvitationDelegation() {
  const recipient = delegatedRecipient;
  await recipient.page.setViewportSize({ width: 320, height: 812 });
  const ownerPage = owner.page;
  const delegatePage = staff.page;
  const memberPath = '/members/' + staff.id;
  const invitationPath = '/invitations';
  const ownInvite = await api(owner, invitationPath, 'POST', { email: privateOwnerInviteEmail, role: 'support_staff' });
  assert.equal(ownInvite.status, 201);
  const privateInvitation = (await ownInvite.json()).invitationId;
  assert.equal((await api(owner, memberPath, 'PATCH', { role: 'cofounder_admin' })).status, 204);
  assert.equal((await api(staff, invitationPath, 'POST', { email: delegatedEmail, role: 'support_staff' })).status, 403);
  const initialPermissions = await api(owner, memberPath + '/invitation-delegations');
  assert.equal(initialPermissions.status, 200, 'Owner could not read the new Co-founder permission directory.');
  assert.deepEqual(await initialPermissions.json(), { delegations: [], next: null });
  await ownerPage.reload();
  const staffAccess = ownerPage.getByRole('heading', { name: 'Staff access', exact: true }).locator('..');
  const row = staffAccess.getByRole('listitem').filter({ has: ownerPage.getByText(staff.id, { exact: true }) });
  await row.getByRole('button', { name: 'Manage invitation permissions', exact: true }).click();
  const panel = row.getByRole('region', { name: 'Staff invitation permissions', exact: true });
  await panel.getByText('No invitation permissions recorded.', { exact: true }).waitFor();

  const expiresLocal = await ownerPage.evaluate(() => {
    const future = new Date(Date.now() + 90 * 60 * 1000);
    return new Date(future.getTime() - future.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  });
  async function allowInvitation() {
    await panel.getByRole('combobox', { name: 'Can invite this role', exact: true }).selectOption('support_staff');
    await panel.getByLabel('Permission expiry (local time)', { exact: true }).fill(expiresLocal);
    await panel.getByRole('button', { name: 'Grant invitation permission', exact: true }).click();
    await panel.getByText('Invitation permission granted.', { exact: true }).waitFor();
    const own = await api(staff, '/invitation-permissions');
    assert.equal(own.status, 200);
    assert.deepEqual((await own.json()).permissions.map(item => item.role), ['support_staff']);
  }

  async function issueCode() {
    const create = delegatePage.getByRole('button', { name: 'Create invitation', exact: true });
    const form = delegatePage.locator('form').filter({ has: create });
    await form.getByLabel('Staff email', { exact: true }).fill(delegatedEmail);
    assert.deepEqual(await form.getByRole('option').evaluateAll(options => options.map(option => option.value)), ['support_staff']);
    await create.click();
    const displayed = delegatePage.getByLabel('Invitation code', { exact: true });
    await displayed.waitFor();
    return displayed.inputValue();
  }

  await allowInvitation();
  await delegatePage.reload();
  await delegatePage.waitForFunction(() => Boolean(window.Clerk?.loaded && window.Clerk.session?.id));
  const delegateSession = await delegatePage.evaluate(() => window.Clerk.session.id);
  const revokedCode = await issueCode();
  const visible = await api(staff, invitationPath);
  assert.equal(visible.status, 200);
  const privateNames = (await visible.json()).invitations.map(invite => invite.email);
  assert.deepEqual(privateNames, [delegatedEmail]);
  assert.equal((await api(staff, invitationPath + '/' + privateInvitation, 'DELETE')).status, 403);
  assert.equal((await api(staff, invitationPath, 'POST', { email: delegatedEmail, role: 'cofounder_admin' })).status, 403);
  assert.equal((await api(staff, memberPath, 'PATCH', { role: 'platform_owner' })).status, 403);
  assert.equal((await api(staff, '/audit')).status, 403);

  await panel.getByRole('button', { name: 'Revoke invitation permission', exact: true }).click();
  await panel.getByRole('button', { name: 'Confirm permission revoke', exact: true }).click();
  await panel.getByText('Invitation permission revoked.', { exact: true }).waitFor();
  assert.equal((await api(staff, invitationPath)).status, 403);
  assert.equal((await api(recipient, invitationPath + '/accept', 'POST', { token: revokedCode })).status, 403);
  await delegatePage.getByRole('heading', { name: 'Staff invitations', exact: true }).waitFor({ state: 'detached', timeout: 45000 });
  assert.equal(await delegatePage.getByLabel('Invitation code', { exact: true }).count(), 0);
  assert.equal(await delegatePage.evaluate(() => window.Clerk.session.id), delegateSession);

  await allowInvitation();
  await delegatePage.reload();
  await delegatePage.waitForFunction(() => Boolean(window.Clerk?.loaded && window.Clerk.session?.id));
  assert.equal(await delegatePage.evaluate(() => window.Clerk.session.id), delegateSession);
  assert.equal((await api(recipient, invitationPath + '/accept', 'POST', { token: revokedCode })).status, 403);
  const issued = await issueCode();
  assert.notEqual(issued, revokedCode);
  await recipient.page.goto(origin + '/platform/team/invitation');
  await recipient.page.getByLabel('Invitation code', { exact: true }).fill(issued);
  await recipient.page.getByRole('button', { name: 'Accept invitation', exact: true }).click();
  await recipient.page.getByRole('heading', { name: 'Invitation accepted', exact: true }).waitFor();
  assert.deepEqual(await (await api(recipient, '/me')).json(), { role: 'support_staff' });
  assert.deepEqual(await (await api(recipient, '/workspaces')).json(), { workspaces: [], next: null });
  const audit = await (await api(owner, '/audit')).json();
  const createdInvite = audit.events.find(event => event.action === 'platform.invitation.created' && event.actorId === staff.id);
  assert.ok(createdInvite);
  assert.ok(audit.events.some(event => event.action === 'platform.invitation.accepted' && event.actorId === recipient.id));

  // Restore the role expected by the shared permission and grant tests.
  assert.equal((await api(owner, memberPath, 'PATCH', { role: staffRole })).status, 204);
  console.log('PASS explicit Owner invitation delegation at 320px, same-session revoke, verified recipient and independent scopes.');
}

async function verifyQueuedRetryRevocation() {
  const scope = randomUUID();
  const worker = randomUUID();
  const reason = 'Confirmed non-delivery in the isolated acceptance fixture.';
  const eventRows = sql(`
    insert into public.channel_message_inbox(channel,account_id,message_id,brand_id,customer_id,message,event_at,status,reply)
    values ('instagram','${brand}','${brand}-blocker','${brand}','synthetic-recipient','Synthetic older event',now(),'needs_review',null),
           ('instagram','${brand}','${brand}-retry','${brand}','synthetic-recipient','Synthetic retry',now(),'needs_review','Saved QA answer');
    select id from public.channel_message_inbox where brand_id='${brand}' and message_id='${brand}-retry';`);
  const eventId = eventRows.match(/^\s*([1-9][0-9]*)\s*$/m)?.[1];
  assert.ok(eventId, 'The synthetic retry ID was missing.');
  const path = '/workspaces/' + brand + '/delivery-review/' + eventId + '/retry';
  const retry = account => api(account, path, 'POST', { reason, confirmedNotDelivered: true });
  assert.equal((await retry(staff)).status, 403);
  assert.equal((await retry(owner)).status, 403);
  sql(`
    insert into public.platform_team_workspace_scopes(id,user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
    values ('${scope}','${owner.id}','${brand}','${owner.id}','${marker}',now(),now()+interval '15 minutes');`);
  assert.equal((await api(owner, path, 'POST', { reason, confirmedNotDelivered: false })).status, 400);
  const queued = await retry(owner);
  assert.equal(queued.status, 202);
  assert.deepEqual(await queued.json(), { status: 'queued' });
  sql(`
    update public.channel_message_inbox set worker_id='${worker}',lease_until=now()+interval '2 minutes'
    where id=${eventId} and brand_id='${brand}' and status='ready'
      and platform_retry_scope_id='${scope}' and platform_retry_actor_id='${owner.id}';
    do $$ begin
      if not exists(select from public.channel_message_inbox where id=${eventId} and worker_id='${worker}') then
        raise exception 'The Platform API did not bind the exact retry grant';
      end if;
    end $$;`);
  const sessionId = await owner.page.evaluate(() => window.Clerk.session.id);
  assert.equal((await api(owner, '/workspace-scopes/' + scope, 'DELETE')).status, 204);
  const authorization = await fetch(new URL('/rest/v1/rpc/authorize_platform_retry_send', env.SUPABASE_URL), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, authorization: 'Bearer ' + env.SUPABASE_SERVICE_ROLE_KEY,
      'content-type': 'application/json' },
    body: JSON.stringify({ p_id: eventId, p_worker_id: worker, p_funded: true, p_platform_enabled: true })
  });
  assert.equal(authorization.status, 200);
  assert.equal(await authorization.json(), null);
  const audit = await api(owner, '/audit');
  assert.equal(audit.status, 200);
  const actions = (await audit.json()).events.filter(event => event.scopeId === scope && event.actorId === owner.id)
    .map(event => event.action);
  assert.ok(actions.includes('workspace.delivery.retry') && actions.includes('workspace.scope.revoked'));
  assert.equal(await owner.page.evaluate(() => window.Clerk.session.id), sessionId);
  assert.equal((await retry(owner)).status, 403);
  sql(`do $$ begin
    if not exists(select from public.channel_message_inbox where id=${eventId} and brand_id='${brand}'
        and status='needs_review' and error_code='platform_retry_access_denied' and provider_message_id is null)
    then raise exception 'The revoked retry did not stay in human review'; end if;
  end $$;`);
  console.log('PASS genuine Clerk MFA, hosted Platform retry, exact grant binding, revocation before dispatch and actor audit.');
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const period = () => Math.floor(Date.now() / 30000);
function code(secret) {
  const bits = [...secret.toUpperCase().replace(/=+$/, '')].map(c =>
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(period()));
  const hash = createHmac('sha1', key).update(counter).digest();
  return String((hash.readUInt32BE(hash.at(-1) & 15) & 0x7fffffff) % 1000000).padStart(6, '0');
}
async function evaluateWithNavigation(page, task, value) {
  try { return await page.evaluate(task, value); }
  catch (error) {
    if (!error.message.includes('Execution context was destroyed')) throw error;
  }
}
async function first(account, expectsMfa) {
  const { page, email } = account;
  await page.waitForFunction(() => window.Clerk?.loaded && window.Clerk?.client);
  let status;
  for (let attempt = 0; attempt < 3; attempt++) {
    status = await evaluateWithNavigation(page, async identifier => {
    const c = window.Clerk;
    if (!c?.client) return 'client_unavailable';
    const signIn = await c.client.signIn.create({ identifier });
    const factor = signIn.supportedFirstFactors.find(item => item.strategy === 'email_code');
    await signIn.prepareFirstFactor({ strategy: 'email_code', emailAddressId: factor.emailAddressId });
    const result = await signIn.attemptFirstFactor({ strategy: 'email_code', code: '424242' });
    if (result.status === 'complete') await c.setActive({ session: result.createdSessionId });
    return result.status;
    }, email);
    if (status !== 'client_unavailable' && (status !== undefined || !expectsMfa)) break;
    await page.waitForFunction(() => window.Clerk?.loaded && window.Clerk?.client);
  }
  if (expectsMfa) assert.equal(status, 'needs_second_factor');
  else await page.waitForFunction(() => window.Clerk?.user?.id);
}
async function api(account, path, method = 'GET', payload, target = hosted ? backend : local, namespace = '/api/platform-team') {
  const token = await account.page.evaluate(() => window.Clerk.session.getToken());
  return fetch(target + namespace + path, {
    method, headers: { Authorization: 'Bearer ' + token, Origin: origin, 'Content-Type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
    signal: AbortSignal.timeout(15000)
  });
}
function customerTeamApi(account, path, method = 'GET', payload) {
  return api(account, path, method, payload, backend, '/api/workspace-team');
}

async function verifyGroqInvoiceEvidence(owner, cofounder) {
  const pathname = '/groq-billing-evidence';
  const issue = new Date().toISOString().slice(0, 10);
  const query = pathname + '?from=' + issue + '&through=' + issue;
  const invoice = {
    accountRef: expenseAccount, invoiceRef: 'qa-invoice-' + tag, currency: 'USD', issuedOn: issue,
    periodFrom: '2002-01-01', periodThrough: '2002-01-18', subtotalMinor: '90071992547409932',
    taxMinor: '3', appliedCreditsMinor: '4', totalMinor: '90071992547409931',
    documentRef: 'qa-archive-' + tag, documentSha256: randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '')
  };
  assert.equal((await fetch(backend + '/api/platform-team' + query)).status, 401);
  assert.equal((await api(cofounder, query)).status, 403);
  assert.equal((await api(cofounder, pathname, 'POST', invoice)).status, 403);
  const page = await owner.page.context().newPage();
  await page.setViewportSize({ width: 320, height: 780 });
  try {
    await configurePreview(page);
    await page.goto(origin + '/admin/billing-review');
    const heading = page.getByRole('heading', { name: 'Groq account invoices', exact: true });
    await heading.waitFor({ timeout: 20000 });
    await page.getByRole('button', { name: 'Record invoice evidence', exact: true }).click();
    const fields = {
      'Groq account reference': invoice.accountRef, 'Invoice number': invoice.invoiceRef, 'Issue date': invoice.issuedOn,
      'Coverage starts': invoice.periodFrom, 'Coverage ends': invoice.periodThrough, 'Secure document reference': invoice.documentRef,
      'SHA-256 of the document': invoice.documentSha256, Subtotal: '900719925474099.32', Tax: '0.03',
      'Applied credits': '0.04', 'Invoice total': '900719925474099.31'
    };
    for (const [name, value] of Object.entries(fields)) await page.getByLabel(name, { exact: true }).fill(value);
    const pending = page.waitForResponse(response => response.url() === backend + '/api/platform-team' + pathname &&
      response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Save invoice evidence', exact: true }).click();
    const saved = await pending;
    assert.equal(saved.status(), 201);
    const recorded = await saved.json();
    const invoiceCard = page.locator('article').filter({ has: page.getByRole('heading', { name: invoice.invoiceRef, exact: true }) });
    await invoiceCard.getByText('$900,719,925,474,099.31', { exact: true }).waitFor();
    await invoiceCard.getByText('Source and review details', { exact: true }).click();
    await invoiceCard.getByText(invoice.documentRef, { exact: true }).waitFor();
    const fits = await page.getByRole('button', { name: 'Correct invoice', exact: true }).evaluate(control => {
      const rect = control.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= window.innerWidth;
    });
    assert.ok(fits, 'Invoice correction control overflowed the 320px viewport.');

    await invoiceCard.getByRole('button', { name: 'Correct invoice', exact: true }).click();
    const correction = {
      ...invoice, expectedRevision: 1, documentRef: invoice.documentRef + '-revised',
      taxMinor: '5', totalMinor: '90071992547409933'
    };
    await page.getByLabel('Secure document reference', { exact: true }).fill(correction.documentRef);
    await page.getByLabel('Tax', { exact: true }).fill('0.05');
    await page.getByLabel('Invoice total', { exact: true }).fill('900719925474099.33');
    await page.getByRole('button', { name: 'Save invoice evidence', exact: true }).click();
    await page.getByText(`Invoice ${invoice.invoiceRef} saved at revision 2.`, { exact: true }).waitFor();
    await invoiceCard.getByText('$900,719,925,474,099.33', { exact: true }).waitFor();
    const replay = await api(owner, pathname, 'POST', correction);
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { status: 'replayed', invoiceId: recorded.invoiceId, revision: 2 });

    const next = ['6', '7'].map((tax, index) => ({
      ...correction, taxMinor: tax, expectedRevision: 2, totalMinor: '9007199254740993' + (4 + index),
      documentSha256: randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '')
    }));
    const results = await Promise.all(next.map(fields => api(owner, pathname, 'POST', fields)));
    assert.deepEqual(results.map(response => response.status).sort(), [201, 409]);
    const evidence = await api(owner, query);
    assert.equal(evidence.status, 200);
    assert.equal(evidence.headers.get('cache-control'), 'private, no-store');
    const invoiceRows = (await evidence.json()).invoices.filter(item => item.accountRef === invoice.accountRef);
    assert.equal(invoiceRows.length, 1);
    const [current] = invoiceRows;
    assert.equal(current.invoiceId, recorded.invoiceId);
    assert.equal(current.revision, 3);
    assert.equal(current.reviewedBy, owner.id);
    assert.equal(current.totalMinor, next[results.findIndex(response => response.status === 201)].totalMinor);
    const allocationPath = pathname + '/' + recorded.invoiceId + '/workspace-allocations';
    const scopedPath = '/workspaces/' + brand + '/groq-billed-cost?from=' + issue + '&through=' + issue;
    assert.equal((await api(cofounder, allocationPath)).status, 403);
    assert.equal((await api(cofounder, scopedPath)).status, 403);
    const writeScope = randomUUID();
    const readScope = randomUUID();
    sql(`insert into public.platform_team_workspace_scopes(id,user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
      values ('${writeScope}','${owner.id}','${brand}','${owner.id}','${marker}',now(),now()+interval '15 minutes'),
        ('${readScope}','${cofounder.id}','${brand}','${owner.id}','${marker}',now(),now()+interval '15 minutes');`);

    await page.getByRole('button', { name: 'Load invoices', exact: true }).click();
    await invoiceCard.getByText('Revision 3', { exact: false }).waitFor();
    await invoiceCard.getByRole('button', { name: 'Workspace allocations', exact: true }).click();
    const panel = invoiceCard.getByRole('region', { name: 'Groq workspace allocations', exact: true });
    await panel.getByRole('button', { name: 'Edit reviewed allocations', exact: true }).click();
    await panel.getByRole('button', { name: 'Add workspace allocation', exact: true }).click();
    const allocationSha = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
    const allocationFields = {
      'Allocation archive reference': 'qa-allocation-' + tag, 'Allocation document SHA-256': allocationSha,
      'Workspace ID': brand, 'Groq project reference': 'qa-project', 'Allocated subtotal': '101.02',
      'Allocated tax': '0.05', 'Allocated applied credits': '0.02'
    };
    for (const [label, value] of Object.entries(allocationFields)) await panel.getByLabel(label, { exact: true }).fill(value);
    await panel.getByRole('button', { name: 'Save reviewed allocations', exact: true }).click();
    await panel.getByText('Allocation revision 1 saved.', { exact: true }).waitFor();
    const ownerReview = await api(owner, allocationPath);
    assert.equal(ownerReview.status, 200);
    const { lines, unallocated } = await ownerReview.json();
    assert.deepEqual(lines, [{ brandId: brand, projectRef: 'qa-project', subtotalMinor: '10102', taxMinor: '5', creditsMinor: '2' }]);
    assert.equal(unallocated.totalMinor, (BigInt(current.totalMinor) - 10105n).toString());

    const scopedCost = await api(cofounder, scopedPath);
    assert.equal(scopedCost.status, 200);
    assert.equal(scopedCost.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual((await scopedCost.json()).currencies,
      [{ currency: 'USD', invoices: 1, subtotalMinor: '10102', taxMinor: '5', creditsMinor: '2', totalMinor: '10105' }]);
    const competingAllocations = await Promise.all([0, 1].map(number => api(owner, allocationPath, 'POST', {
      invoiceRevision: 3, expectedAllocationRevision: 1, archiveRef: 'qa-correction-' + tag + '-' + number,
      archiveSha256: randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''),
      lines: [lines[0]]
    })));
    assert.deepEqual(competingAllocations.map(response => response.status).sort(), [201, 409]);
    sql(`update public.platform_team_workspace_scopes set revoked_at=clock_timestamp() where id in ('${writeScope}','${readScope}');`);
    assert.equal((await api(cofounder, scopedPath)).status, 403);
    assert.equal((await api(owner, allocationPath)).status, 403);
    sql(`delete from public.platform_team_workspace_scopes where id in ('${writeScope}','${readScope}') and revoked_at is not null;`);
    console.log('PASS hosted allocation form at 320px, exact unallocated remainder, scoped costs, concurrent correction and same-session revocation.');

    sql(`do $$ begin
      if (select count(*) from public.groq_billing_invoice_revisions where invoice_id='${recorded.invoiceId}')<>3
        or not exists(select from public.groq_billing_evidence_reads where actor_user_id='${owner.id}' and issued_from='${issue}')
        or exists(select from public.groq_billing_evidence_reads where actor_user_id='${cofounder.id}')
      then raise exception 'Unexpected hosted Groq evidence activity'; end if;
    end $$;`);
  } finally {
    await page.close();
  }
  console.log('PASS Groq account invoice owner access, mobile form, exact amounts, replay, concurrent correction and audit.');
}

async function configurePreview(page) {
  await page.route(origin + '/**', route => route.continue({
    headers: {...route.request().headers(), 'x-vercel-trusted-oidc-idp-token':process.env.VERCEL_OIDC_TOKEN}
  }));
  if (localAssets) await page.route(origin + '/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET') return route.fallback();
    if (request.isNavigationRequest() && ['/', '/platform/team', '/platform/team/invitation', '/settings', '/sign-in', '/login', '/admin/billing-review'].includes(path)) {
      return route.fulfill({ path: resolve(dashboardBuild, 'index.html'), contentType: 'text/html' });
    }
    if (/^\/assets\/[A-Za-z0-9_.-]+\.(js|css|woff2)$/.test(path)) {
      return route.fulfill({ path: resolve(dashboardBuild, '.' + path) });
    }
    return route.fallback();
  });
}

async function enroll(email) {
  const page = await (await browser.newContext()).newPage();
  const account = { page, email };
  accounts.push(account);
  await configurePreview(page);
  await page.goto(origin);
  await assertExpectedPreviewAsset(page, localAssets);
  await first(account, false);
  account.id = await page.evaluate(() => window.Clerk.user.id);
  assert.match(account.id, /^user_[a-zA-Z0-9]+$/);
  const user = await clerk('/users/' + account.id);
  assert.ok(user.email_addresses.some(item => item.email_address === email));
  assert.equal(user.totp_enabled, false);
  if (hosted) {
    const withoutMfa = await api(account, '/me');
    assert.equal(withoutMfa.status, 403);
    assert.equal((await withoutMfa.json()).error, 'platform_mfa_required');
  }
  const secret = await page.evaluate(async () => (await window.Clerk.user.createTOTP()).secret);
  const enrollment = period();
  await page.evaluate(value => window.Clerk.user.verifyTOTP({ code: value }), code(secret));
  account.enrolled = true;
  await evaluateWithNavigation(page, () => window.Clerk?.signOut());
  await page.goto(origin);
  await page.waitForFunction(() => window.Clerk?.loaded && window.Clerk?.client && !window.Clerk.user);
  await first(account, true);
  if (period() === enrollment) await pause((enrollment + 1) * 30000 - Date.now() + 500);
  await evaluateWithNavigation(page, async value => {
    const c = window.Clerk;
    const result = await c.client.signIn.attemptSecondFactor({ strategy: 'totp', code: value });
    await c.setActive({ session: result.createdSessionId });
  }, code(secret));
  await page.waitForFunction(id => window.Clerk?.user?.id === id, account.id);
  const factorVerified = await page.evaluate(async () => {
    const token = await window.Clerk.session.getToken();
    const claims = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return claims.azp === location.origin && claims.fva?.[1] >= 0;
  });
  assert.ok(factorVerified);
  console.log('Verified fresh staging MFA for synthetic participant');
  return account;
}
async function verifyTransferAudit() {
  async function request() {
    const response = await api(owner, '/owner-transfers', 'POST', { recipientId: staff.id });
    assert.equal(response.status, 201);
    const { transferId } = await response.json();
    assert.match(transferId, /^[0-9a-f-]{36}$/);
    return transferId;
  }

  const cancelled = await request();
  for (let replay = 0; replay < 2; replay++) {
    assert.equal((await api(staff, '/owner-transfers/' + cancelled, 'DELETE')).status, 204);
  }
  const accepted = await request();
  const billingTab = billingReviewRevocation ? await openOwnerBillingReview() : null;
  for (let replay = 0; replay < 2; replay++) {
    assert.equal((await api(staff, '/owner-transfers/' + accepted + '/accept', 'POST')).status, 204);
  }
  if (billingTab) await billingTab.verifyRevocation();
  assert.equal((await api(owner, '/audit')).status, 403);
  const response = await api(staff, '/audit');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  const { events } = await response.json();
  const transfers = events.filter(event => [cancelled, accepted].includes(event.transferId));
  assert.equal(new Set(transfers.map(event => event.eventId)).size, 4);
  assert.deepEqual(transfers.map(({ action, actorId, transferId, fromUserId, toUserId }) =>
    [action, actorId, transferId, fromUserId, toUserId]), [
    ['accepted', staff.id, accepted],
    ['requested', owner.id, accepted],
    ['cancelled', staff.id, cancelled],
    ['requested', owner.id, cancelled]
  ].map(([action, actor, transferId]) => ['platform.ownership_transfer.' + action, actor, transferId, owner.id, staff.id]));
  const cursor = new URLSearchParams({ beforeAt: transfers[0].occurredAt, beforeId: transfers[0].eventId });
  const prior = await api(staff, '/audit?' + cursor);
  assert.equal(prior.status, 200);
  const history = (await prior.json()).events.filter(event => [cancelled, accepted].includes(event.transferId));
  assert.deepEqual(history.map(event => event.eventId), transfers.slice(1).map(event => event.eventId));
  if (browserFlow) {
    await staff.page.reload();
    const acceptedRow = staff.page.getByRole('listitem').filter({
      has: staff.page.getByText('Platform ownership transfer accepted', { exact: true }), hasText: accepted
    });
    await acceptedRow.getByText(owner.id, { exact: true }).waitFor();
    await acceptedRow.getByText(staff.id, { exact: true }).waitFor();
    const cancelledRow = staff.page.getByRole('listitem').filter({
      has: staff.page.getByText('Platform ownership transfer cancelled', { exact: true }), hasText: cancelled
    });
    await cancelledRow.waitFor();
    await owner.page.reload();
    await owner.page.getByText('Support staff', { exact: true }).waitFor();
    assert.equal(await owner.page.getByRole('heading', { name: 'Platform audit history' }).count(), 0);
  }
  console.log('PASS ownership request, cancellation, acceptance, replay, audit ordering and former-owner denial.');
}

async function openOwnerBillingReview() {
  const issuePath = '/issues/' + subscriptionId + '/actions';
  const acknowledge = account => api(account, issuePath, 'POST', {
    reason: 'manual_payment_review', action: 'acknowledged'
  }, backend, '/api/admin/billing');
  const auditIssue = async account => {
    const response = await acknowledge(account);
    assert.equal(response.status, 201);
    assert.match(response.headers.get('cache-control'), /no-store/);
    const { action } = await response.json();
    assert.equal(action.subscription_id, subscriptionId);
    assert.equal(action.operator_user_id, account.id);
  };
  await auditIssue(owner);
  assert.equal((await acknowledge(staff)).status, 403);

  // An unallocated UUID exercises the hosted role gate without touching a payment or refund.
  const refundPath = '/wallet-auto-topup-reviews/' + randomUUID() + '/reverse-full-refund';
  const requestRefundReview = account => api(account, refundPath, 'POST', undefined, backend, '/api/admin/billing');
  const absentRefund = await requestRefundReview(owner);
  assert.equal(absentRefund.status, 404, 'The authenticated Platform Owner must reach the isolated lookup.');
  assert.match(absentRefund.headers.get('cache-control'), /no-store/);
  const deniedStaffRefund = await requestRefundReview(staff);
  assert.equal(deniedStaffRefund.status, 403);
  assert.match(deniedStaffRefund.headers.get('cache-control'), /no-store/);

  const page = await owner.page.context().newPage();
  await configurePreview(page);
  await page.addInitScript(() => {
    let visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', { get: () => visibility });
    window.setReviewVisibility = state => {
      visibility = state;
      document.dispatchEvent(new Event('visibilitychange'));
    };
  });
  let reads = 0;
  page.on('request', request => {
    if (request.method() === 'GET' && request.url().startsWith(backend + '/api/admin/billing/')) reads++;
  });
  const scan = page.waitForResponse(response => response.url() === backend + '/api/admin/billing/issues');
  const accountEvidence = page.waitForResponse(response => response.url().startsWith(backend + '/api/platform-team/groq-billing-evidence?'));
  await page.goto(origin + '/admin/billing-review');
  const heading = page.getByRole('heading', { name: 'Billing review queue', exact: true });
  await heading.waitFor();
  const scanResponse = await scan;
  const expenseHeading = page.getByRole('heading', { name: 'Groq account invoices', exact: true });
  await expenseHeading.waitFor();
  assert.equal((await accountEvidence).status(), 200);
  assert.equal(scanResponse.status(), 200);
  assert.match(scanResponse.headers()['cache-control'], /no-store/);
  await page.getByText(/subscription issues across \d+ scanned subscriptions/).waitFor();
  const evidenceRead = page.waitForResponse(response => response.url() === backend + '/api/admin/billing' + issuePath);
  await page.locator('article').filter({ hasText: brand }).getByRole('button', { name: 'View activity', exact: true }).click();
  const evidence = await evidenceRead;
  assert.equal(evidence.status(), 200);
  assert.match(evidence.headers()['cache-control'], /no-store/);
  const { renewalChargeReviews } = await evidence.json();
  assert.equal(renewalChargeReviews.length, 1);
  assert.deepEqual(renewalChargeReviews.map(({ source, replacement_id, reported_invoice_id, reported_payment_id }) =>
    [source, replacement_id, reported_invoice_id, reported_payment_id]),
  [['same_plan_renewal', samePlanReviewId, samePlanInvoice, samePlanPayment]]);
  await page.getByRole('region', { name: 'Renewal charge review evidence', exact: true })
    .getByText(/Charge review for a replacement AutoPay mandate/).waitFor();
  let reviewedHistory;
  if (legacyRenewalReview) {
    const { issues } = await scanResponse.json();
    const matching = issues.filter(issue => issue.brandId === 'qa-transfer-hosted' && issue.reviewHolds?.includes('renewal_charge'));
    assert.equal(matching.length, 1, 'Expected the exact isolated legacy renewal hold.');
    reviewedHistory = '/issues/' + matching[0].subscriptionId + '/actions';
    const read = page.waitForResponse(response => response.url() === backend + '/api/admin/billing' + reviewedHistory);
    await page.locator('article').filter({ hasText: 'qa-transfer-hosted' }).getByRole('button', { name: 'View activity', exact: true }).click();
    const history = await read;
    assert.equal(history.status(), 200);
    assert.match(history.headers()['cache-control'], /no-store/);
    const historyBody = await history.json();
    assert.deepEqual(historyBody.renewalChargeReviews, []);
    assert.equal(historyBody.renewalChargeReviewsTruncated, false);
    await page.getByRole('region', { name: 'Renewal charge review evidence', exact: true })
      .getByText('No trigger evidence was recorded for this renewal hold.', { exact: true }).waitFor();
    console.log('PASS hosted legacy renewal review shows missing trigger evidence without clearing the hold.');
  }
  const sessionId = await page.evaluate(() => window.Clerk.session.id);
  await page.getByLabel('Recharge ID or Razorpay payment ID').fill('pay_StagingFixtureOnly');
  const originalReads = reads;
  return {
    async verifyRevocation() {
      try {
        await page.evaluate(() => {
          window.setReviewVisibility('hidden');
          window.setReviewVisibility('visible');
        });
        await page.getByRole('alert').getByText('Platform owner access is required.', { exact: true }).waitFor();
        assert.equal(await heading.count(), 0);
        assert.equal(await expenseHeading.count(), 0);
        const formerOwnerEvidence = await api(owner, '/groq-billing-evidence');
        assert.equal(formerOwnerEvidence.status, 403);
        assert.match(formerOwnerEvidence.headers.get('cache-control'), /no-store/);
        const successorEvidence = await api(staff, '/groq-billing-evidence');
        assert.equal(successorEvidence.status, 200);
        assert.match(successorEvidence.headers.get('cache-control'), /no-store/);
        assert.equal(await page.getByLabel('Recharge ID or Razorpay payment ID').count(), 0);
        assert.equal(await page.evaluate(() => window.Clerk.session.id), sessionId);
        assert.equal(reads, originalReads);
        for (const path of ['/issues', '/wallet-recharge-issues', '/upgrade-reviews', issuePath, ...(reviewedHistory ? [reviewedHistory] : [])]) {
          const denied = await api(owner, path, 'GET', undefined, backend, '/api/admin/billing');
          assert.equal(denied.status, 403);
          assert.match(denied.headers.get('cache-control'), /no-store/);
        }
        const deniedRefund = await requestRefundReview(owner);
        assert.equal(deniedRefund.status, 403);
        assert.match(deniedRefund.headers.get('cache-control'), /no-store/);
        const successorRefund = await requestRefundReview(staff);
        assert.equal(successorRefund.status, 404, 'The new Platform Owner must reach the same isolated lookup.');
        assert.match(successorRefund.headers.get('cache-control'), /no-store/);
        assert.equal((await acknowledge(owner)).status, 403);
        await auditIssue(staff);
        const actions = await api(staff, issuePath, 'GET', undefined, backend, '/api/admin/billing');
        assert.equal(actions.status, 200);
        const successorHistory = await actions.json();
        assert.deepEqual(successorHistory.actions.map(action => action.operator_user_id).sort(),
          [owner.id, staff.id].sort());
        assert.deepEqual(successorHistory.renewalChargeReviews, renewalChargeReviews);
        console.log('PASS same-plan renewal charge evidence is visible only to the current Platform Owner.');
        console.log('PASS hosted billing issue audits follow the current Platform Owner.');
        console.log('PASS hosted Auto Top-up refund authority before and after the Platform Owner transfer.');
        console.log('PASS hosted billing review tab-return after owner transfer, with same-session denial for all three queues.');
      } finally {
        await page.close();
      }
    }
  };
}

async function verifyStaffRemoval({ grant, scopeId, setupPath, staffSessionId }) {
  const additionalGrant = await api(owner, '/workspace-scopes', 'POST', {
    ...grant, evidenceReference: marker + '-additional'
  });
  assert.equal(additionalGrant.status, 201);
  const { scopeId: additionalScopeId } = await additionalGrant.json();
  assert.match(additionalScopeId, /^[0-9a-f-]{36}$/i);
  assert.notEqual(additionalScopeId, scopeId);
  const ownerPage = owner.page;
  await ownerPage.setViewportSize({ width: 320, height: 740 });
  await ownerPage.reload();
  const button = (name, scope = ownerPage) => scope.getByRole('button', { name, exact: true });
  const focused = element => element.evaluate(node => node === document.activeElement);
  const counts = ownerPage.getByRole('region', { name: 'Platform member counts', exact: true });
  const removedCount = counts.getByText('Removed', { exact: true }).locator('..').locator('dd');
  await removedCount.getByText('0', { exact: true }).waitFor();
  const scopes = ownerPage.getByRole('listitem').filter({ hasText: brand, has: button('Select for revocation') });
  await scopes.nth(1).waitFor();
  assert.equal(await scopes.count(), 2);
  await button('Select for revocation', scopes.first()).click();
  const grantInput = ownerPage.getByLabel('Grant ID', { exact: true });
  assert.ok([scopeId, additionalScopeId].includes(await grantInput.inputValue()));

  await ownerPage.getByRole('textbox', { name: 'User ID starts with' }).fill(staff.id);
  await ownerPage.getByRole('combobox', { name: 'Status', exact: true }).selectOption('active');
  await button('Apply filters').press('Enter');
  await button('Clear filters').waitFor();
  const row = ownerPage.getByRole('listitem').filter({ has: ownerPage.getByText(staff.id, { exact: true }) });
  const remove = button('Remove', row);
  const confirmation = ownerPage.getByRole('group', { name: 'Remove staff access?', exact: true });
  const confirm = button('Confirm removal', confirmation);
  await remove.press('Enter');
  assert.equal(await focused(button('Keep staff member', confirmation)), true);
  assert.equal(await confirmation.evaluate(panel =>
    panel.getBoundingClientRect().right <= innerWidth && panel.scrollWidth <= panel.clientWidth + 1
  ), true);
  await ownerPage.keyboard.press('Escape');
  await confirmation.waitFor({ state: 'detached' });
  assert.equal(await focused(remove), true);
  assert.equal((await api(staff, setupPath)).status, 200);

  await remove.press('Enter');
  await ownerPage.keyboard.press('Tab');
  assert.equal(await focused(confirm), true);
  await ownerPage.keyboard.press('Enter');
  await ownerPage.getByRole('status').filter({ hasText: 'Staff access removed and workspace grants revoked.' }).waitFor();
  await removedCount.getByText('1', { exact: true }).waitFor();
  await ownerPage.getByText('No staff match these filters.', { exact: true }).waitFor();
  await ownerPage.getByText('No current workspace grants.', { exact: true }).waitFor();
  assert.equal(await grantInput.inputValue(), '');
  assert.equal(await focused(ownerPage.getByRole('heading', { name: 'Staff access', exact: true })), true);
  assert.equal(await scopes.count(), 0);
  const after = await api(owner, '/audit');
  assert.equal(after.status, 200);
  const { events } = await after.json();
  const removals = events.filter(event => event.action === 'platform.member.updated' &&
    event.memberId === staff.id && event.newStatus === 'removed');
  assert.deepEqual(removals.map(event => [event.actorId, event.previousStatus]), [[owner.id, 'active']]);
  for (const id of [scopeId, additionalScopeId]) {
    const matches = events.filter(event => event.action === 'workspace.scope.revoked' && event.scopeId === id);
    assert.deepEqual(matches.map(event => event.actorId), [owner.id]);
    assert.equal((await api(owner, '/workspace-scopes/' + id + '/permissions')).status, 403);
  }
  await button('Refresh audit history').click();
  await ownerPage.getByText('Technical admin (active) → Technical admin (removed)', { exact: true }).waitFor();
  assert.equal((await api(owner, '/me')).status, 200);
  const denied = await api(staff, '/me');
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('cache-control'), 'private, no-store');
  await staff.page.evaluate(() => {
    let visibility = 'hidden';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    document.dispatchEvent(new Event('visibilitychange'));
    visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await staff.page.getByRole('alert').filter({ hasText: 'Platform team access is unavailable for this session.' }).waitFor();
  assert.equal(await staff.page.getByText('Installation unconfirmed', { exact: true }).count(), 0);
  assert.equal(await staff.page.evaluate(() => window.Clerk.session.id), staffSessionId);
  console.log('PASS keyboard staff removal, two overlapping grants revoked, attributed audit and same-session Platform denial.');
}

async function verifyIndependentAuthorities({ owner, staff, grant, setupPath, staffSessionId }) {
  const customerPath = '/' + customerBrand + '/assistant-settings';
  const platformSettingsPath = '/workspaces/' + customerBrand + '/assistant-settings';
  const original = await customerTeamApi(staff, customerPath);
  assert.equal(original.status, 200);
  assert.deepEqual(await original.json(), {
    brandId: customerBrand, replyTone: 'default', salesLanguage: 'English', version: 0
  });
  assert.equal((await api(staff, platformSettingsPath)).status, 403);
  assert.equal((await api(staff, platformSettingsPath, 'PATCH', { version: 0, replyTone: 'formal' })).status, 403);
  assert.equal((await api(staff, setupPath)).status, 403);

  await staff.page.evaluate(id => localStorage.setItem('teviq:selectedBrandId', id), customerBrand);
  const customerPage = await staff.page.context().newPage();
  try {
    await configurePreview(customerPage);
    await customerPage.goto(origin + '/settings');
    await customerPage.waitForFunction(() => window.Clerk?.session?.id);
    assert.equal(await customerPage.evaluate(() => window.Clerk.session.id), staffSessionId);
    const editor = customerPage.getByRole('region', { name: 'Assistant settings', exact: true });
    const tone = editor.getByLabel('AI support reply tone', { exact: true });
    await editor.getByRole('button', { name: 'Edit assistant settings', exact: true }).click();
    await tone.selectOption('formal');
    await editor.getByRole('button', { name: 'Save assistant settings', exact: true }).click();
    await editor.getByRole('status').filter({ hasText: 'Assistant settings saved.' }).waitFor();

    const audit = await customerTeamApi(owner, customerPath + '/audit');
    assert.equal(audit.status, 200);
    const { events } = await audit.json();
    assert.equal(events.length, 1);
    assert.equal(events[0].actorId, staff.id);
    assert.equal(events[0].actorRole, 'admin');

    const regranted = await api(owner, '/workspace-scopes', 'POST', { ...grant, evidenceReference: marker + '-regrant' });
    assert.equal(regranted.status, 201);
    assert.equal((await customerTeamApi(staff, '/' + brand + '/assistant-settings')).status, 403);
    assert.equal((await customerTeamApi(staff, '/' + brand + '/assistant-settings', 'PATCH',
      { version: 0, replyTone: 'formal' })).status, 403);
    assert.equal((await api(staff, setupPath)).status, 200);

    await tone.selectOption('friendly');
    const suspension = await customerTeamApi(owner, '/' + customerBrand + '/members/' + staff.id + '/status',
      'PATCH', { status: 'suspended' });
    assert.equal(suspension.status, 204);
    assert.equal((await customerTeamApi(staff, customerPath)).status, 403);
    assert.equal((await customerTeamApi(staff, customerPath, 'PATCH', { version: 1, replyTone: 'friendly' })).status, 403);
    assert.equal(await customerPage.evaluate(() => window.Clerk.session.id), staffSessionId);
    if (await tone.isVisible()) await editor.getByRole('button', { name: 'Save assistant settings', exact: true }).press('Enter');
    await tone.waitFor({ state: 'detached' });
    const saved = await customerTeamApi(owner, customerPath);
    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), {
      brandId: customerBrand, replyTone: 'formal', salesLanguage: 'English', version: 1
    });

    assert.equal((await api(staff, setupPath)).status, 200);
    await staff.page.goto(origin + '/platform/team');
    await staff.page.getByRole('button', { name: 'View setup status', exact: true }).click();
    await staff.page.getByText('Installation unconfirmed', { exact: true }).waitFor();
    assert.equal(await staff.page.evaluate(() => window.Clerk.session.id), staffSessionId);
    console.log('PASS one Clerk MFA session preserves independent Customer editing and Platform scope under separate revocations.');
  } finally {
    await customerPage.close();
  }
}

async function verifyWalletLedger({ grant, staffSessionId, button }) {
  const path = '/workspaces/' + brand + '/wallet-ledger';
  sql(`update public.platform_team_members set role='platform_owner'
    where user_id='${staff.id}' and verification_reference='${marker}' and role='technical_admin';`);
  assert.deepEqual(await (await api(staff, '/me')).json(), { role: 'platform_owner' },
    'The synthetic participant did not become a Platform Owner before the wallet ledger check.');
  assert.equal((await api(staff, path)).status, 403, 'The new Platform Owner had wallet access before a peer grant.');
  assert.equal((await api(owner, path)).status, 403, 'The unassigned Platform Owner had wallet access.');
  const peerGrant = await api(owner, '/workspace-scopes', 'POST', { ...grant, evidenceReference: marker + '-wallet' });
  assert.equal(peerGrant.status, 201, 'The exact workspace peer grant for wallet review was not created.');
  const { scopeId } = await peerGrant.json();

  const walletRead = await api(staff, path);
  assert.equal(walletRead.status, 200, 'The granted Platform Owner could not read the wallet ledger.');
  assert.equal(walletRead.headers.get('cache-control'), 'private, no-store', 'The wallet response was cacheable.');
  assert.deepEqual(await walletRead.json(), {
    brandId: brand, currency: 'INR', availableSubpaise: '124360000', reservedSubpaise: '100003',
    depositsSubpaise: '125500000', usageSubpaise: '-250003', refundsSubpaise: '-800000',
    correctionsSubpaise: '10006'
  }, 'The wallet ledger did not match the exact isolated fixture totals.');
  assert.equal((await api(staff, '/workspaces/' + brand + '-other/wallet-ledger')).status, 403,
    'The wallet grant allowed a read outside the granted workspace.');

  const { page } = staff;
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto(origin + '/platform/team');
  await button(page, 'View setup status').click();
  await button(page, 'View prepaid wallet ledger').click();
  const panel = page.getByRole('region', { name: 'Prepaid wallet ledger', exact: true });
  for (const displayed of ['₹124.360000', '₹0.100003', '₹125.500000', '−₹0.250003', '−₹0.800000', '₹0.010006']) {
    await panel.getByText(displayed, { exact: true }).waitFor();
  }
  assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth), 'The wallet panel overflowed at 320 px.');
  const audit = await api(owner, '/audit');
  assert.equal(audit.status, 200, 'The Platform Owner could not read the wallet audit evidence.');
  const { events } = await audit.json();
  assert.ok(events.some(event => event.action === 'workspace.wallet_ledger.read'
    && event.scopeId === scopeId && event.actorId === staff.id && event.brandId === brand),
    'The wallet read audit did not record the exact actor, workspace and grant.');

  assert.equal((await api(owner, '/workspace-scopes/' + scopeId, 'DELETE')).status, 204,
    'The exact wallet grant could not be revoked.');
  assert.equal((await api(staff, path)).status, 403, 'The original session retained wallet access after grant revocation.');
  await panel.waitFor({ state: 'detached', timeout: 42000 });
  await page.getByText('No workspace grants are active.', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.Clerk.session.id), staffSessionId,
    'The wallet revocation check must use the original Clerk session.');
  sql(`do $$ begin
    if not exists(select from public.ai_credit_accounts where brand_id='${brand}'
        and available_subpaise=124360000 and reserved_subpaise=100003)
      or (select count(*) from public.ai_credit_ledger where brand_id='${brand}')<>4
    then raise exception 'Wallet ledger read changed staged financial records'; end if;
  end $$;`);
  console.log('PASS scoped wallet ledger, exact credit totals, owner audit and same-session grant revocation.');
}

async function verifyFundedUsage({ grant, staffSessionId, button }) {
  const path = '/workspaces/' + brand + '/funded-usage-review';
  sql(`update public.platform_team_members set role='platform_owner'
    where user_id='${staff.id}' and verification_reference='${marker}' and role='technical_admin';`);
  assert.deepEqual(await (await api(staff, '/me')).json(), { role: 'platform_owner' });
  assert.equal((await api(staff, path)).status, 403);
  assert.equal((await api(owner, path)).status, 403);
  const peerGrant = await api(owner, '/workspace-scopes', 'POST', { ...grant, evidenceReference: marker + '-usage' });
  assert.equal(peerGrant.status, 201);
  const { scopeId } = await peerGrant.json();

  const review = await api(staff, path);
  assert.equal(review.status, 200);
  assert.equal(review.headers.get('cache-control'), 'private, no-store');
  const { reservations, next } = await review.json();
  assert.equal(next, null);
  assert.equal(reservations.length, 1);
  assert.deepEqual(reservations[0], {
    id: reservationId, createdAt: reservations[0].createdAt, channel: 'whatsapp', status: 'unknown',
    maximumTokens: 3880, includedTokensHeld: 2880, prepaidSubpaiseHeld: '100003', receipt: null
  });
  assert.equal((await api(staff, '/workspaces/' + brand + '-other/funded-usage-review')).status, 403);

  const { page } = staff;
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto(origin + '/platform/team');
  await button(page, 'View setup status').click();
  await button(page, 'View funded usage review').click();
  const panel = page.getByRole('region', { name: 'Funded usage review', exact: true });
  for (const displayed of ['WhatsApp · Provider outcome unknown', '3,880 tokens', '₹0.100003', 'No Groq receipt recorded.']) {
    await panel.getByText(displayed, { exact: true }).waitFor();
  }
  assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth));
  const audit = await api(owner, '/audit');
  assert.equal(audit.status, 200);
  assert.ok((await audit.json()).events.some(event => event.action === 'workspace.funded_usage_review.read'
    && event.scopeId === scopeId && event.actorId === staff.id && event.brandId === brand));

  assert.equal((await api(owner, '/workspace-scopes/' + scopeId, 'DELETE')).status, 204);
  assert.equal((await api(staff, path)).status, 403);
  await panel.waitFor({ state: 'detached', timeout: 42000 });
  assert.equal(await page.evaluate(() => window.Clerk.session.id), staffSessionId);
  sql(`do $$ begin
    if not exists(select from public.ai_wallet_reservations where id='${reservationId}'
      and brand_id='${brand}' and status='unknown' and credit_reserved_subpaise=100003 and actual_tokens is null)
    or exists(select from public.ai_credit_ledger where brand_id='${brand}')
    or exists(select from public.ai_groq_request_receipts where reservation_id='${reservationId}')
    then raise exception 'Funded usage review changed staged financial records'; end if;
  end $$;`);
  console.log('PASS scoped funded usage review, protected evidence, actor audit and same-session grant revocation.');
}

async function verifyScopeExpiry({ grant, setupPath, staffSessionId, validateDirectory, button }) {
  const expiryMs = Date.now() + 22000;
  const response = await api(owner, '/workspace-scopes', 'POST', {
    ...grant, expiresAt: new Date(expiryMs).toISOString(), evidenceReference: marker + '-expiry'
  });
  assert.equal(response.status, 201);
  const { scopeId } = await response.json();
  const current = await validateDirectory(staff);
  assert.equal(current.status, 200);
  const { grants } = await current.json();
  assert.deepEqual(grants.map(row => [row.brandId, Date.parse(row.expiresAt)]), [[brand, expiryMs]]);

  const page = staff.page;
  await page.goto(origin + '/platform/team');
  const workspace = page.getByRole('listitem').filter({ has: button(page, 'View setup status') });
  await button(workspace, 'View setup status').click();
  const detail = page.getByText('Installation unconfirmed', { exact: true });
  await detail.waitFor();
  assert.ok(Date.now() < expiryMs, 'The workspace must be visible before the actual deadline.');
  await workspace.waitFor({ state: 'detached', timeout: 28000 });
  assert.ok(Date.now() < expiryMs + 4000, 'Directory visibility must end before the next periodic access check.');
  assert.equal(await detail.count(), 0);
  await page.getByText('No workspace grants are active.', { exact: true }).waitFor();
  assert.equal((await api(staff, setupPath)).status, 403);
  const expired = await validateDirectory(staff);
  assert.equal(expired.status, 200);
  assert.deepEqual(await expired.json(), { brandIds: [], grants: [] });
  assert.equal(await page.evaluate(() => window.Clerk.session.id), staffSessionId);

  const audit = await api(owner, '/audit');
  assert.equal(audit.status, 200);
  const events = (await audit.json()).events.filter(event => event.scopeId === scopeId);
  assert.ok(events.some(event => event.action === 'workspace.setup.read' && event.actorId === staff.id));
  assert.ok(events.every(event => event.action !== 'workspace.scope.revoked'));
  console.log('PASS natural workspace grant expiry, immediate browser concealment and same-session setup denial.');
}

const express = requireBackend('express');
const app = express();
process.env.CLERK_SECRET_KEY = env.CLERK_SECRET_KEY;
process.env.BILLING_TEST_ENABLED = 'true';
process.env.NODE_ENV = 'test';
app.use(express.json());
app.use('/api/platform-team', requireBackend('./middleware/clerkAuth.middleware').requireClerkAuth,
  requireBackend('./routes/platformTeam.routes').createPlatformTeamRouter({
    env: { ...env, NODE_ENV: 'test', PLATFORM_TEAM_STAGING_ENABLED: 'true' }
  }));
const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
local = 'http://127.0.0.1:' + server.address().port;
try {
  if (invitationDelegation) {
    const participants = await Promise.allSettled([enroll(ownerEmail), enroll(staffEmail), enrollDelegatedRecipient()]);
    for (const result of participants) if (result.status === 'rejected') throw result.reason;
    [owner, staff, delegatedRecipient] = participants.map(result => result.value);
  } else {
    owner = await enroll(ownerEmail);
    staff = await enroll(staffEmail);
  }
  const deployedGate = await api(owner, '/me', 'GET', undefined, backend);
  if (hosted) {
    assert.equal(deployedGate.status, 403, 'Hosted staging must enable Platform Team, with no existing synthetic owner access.');
  } else {
    assert.equal(deployedGate.status, 404, 'Expected existing hosted Platform Team gate off in local-router mode.');
  }
  if (browserFlow) {
    for (const { page } of [owner, staff]) {
      await page.goto(origin + '/platform/team');
      await page.getByRole('heading', { name: 'Platform team', exact: true }).waitFor({ timeout: 15000 })
        .catch(error => { throw Error('The deployed staging Preview did not render Platform Team.', { cause: error }); });
    }
  }
  const ledgerFixture = `
    insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,
      provider_subscription_id,amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,
      consent_version,trial_started_at,trial_ends_at,access_started_at)
    values ('${subscriptionId}','${brand}','${brand}-payer','starter-test-v1','fixture-plan','${brand}-mandate',
      99900,'INR','["widget"]',30,30000,'fixture',now()-interval '8 days',now()-interval '5 days',now()-interval '8 days');
    insert into public.billing_subscription_payments(payment_id,invoice_id,subscription_id,period_start,
      period_end,amount_paise,provider_subscription_id)
    values ('${financePayment}','${brand}-invoice','${subscriptionId}',now()-interval '5 days',
      now()+interval '25 days',99900,'${brand}-mandate');
    update public.billing_subscriptions
      set paid_until=now()+interval '25 days',provider_status='active',last_checked_at=now()
      where id='${subscriptionId}' and brand_id='${brand}';
    insert into public.billing_subscription_refund_events(provider_refund_id,payment_id,amount_paise,currency)
    values ('${financeRefund}','${financePayment}',1050,'INR');
    insert into public.groq_list_rate_versions(model,applies_from,applies_until,input_picousd,
      cached_input_picousd,output_picousd,source_url)
    values ('${brand}',now()-interval '1 hour',now()+interval '1 hour',170000,90000,360000,
      'https://console.groq.com/docs/model/openai/gpt-oss-20b');
    insert into public.ai_usage_cycles(id,brand_id,subscription_id,period_start,period_end,cycle_kind,included_allowance)
    values ('${fundingCycleId}','${brand}','${subscriptionId}',now()-interval '5 days',now()+interval '25 days','paid',100000);
    insert into public.ai_wallet_reservations(id,brand_id,cycle_id,channel,model,max_tokens,included_reserved,
      credit_reserved_subpaise,rate_subpaise_per_million,status,actual_tokens)
    values ('${reservationId}','${brand}','${fundingCycleId}','widget','requested-model',200,200,0,199000000,'settled',125),
      (gen_random_uuid(),'${brand}','${fundingCycleId}','instagram','requested-model',200,200,0,199000000,'unknown',null);
    insert into public.ai_groq_request_receipts(reservation_id,completion_id,http_status,prompt_tokens,
      completion_tokens,total_tokens,response_model)
    values ('${reservationId}','chatcmpl-Cost${tag}',200,100,25,125,'${brand}');
    select public.reconcile_razorpay_test_settlement_report('${settlementSource}',
      (now() at time zone 'Asia/Kolkata')::date-1,
      jsonb_build_array(
        jsonb_build_object('entryType','payment','entityId','${financePayment}','currency','INR','amountMinor','99900',
          'creditMinor','97000','debitMinor','0','feeMinor','2900','taxMinor','522','onHold',false,'settled',true,
          'createdAt',1738380000,'settledAt',1738390000,'settlementId','setl_Finance${tag}','paymentId',null,'orderId',null),
        jsonb_build_object('entryType','refund','entityId','${financeRefund}','currency','INR','amountMinor','1050',
          'creditMinor','0','debitMinor','1050','feeMinor','0','taxMinor','0','onHold',false,'settled',true,
          'createdAt',1738380000,'settledAt',1738390000,'settlementId','setl_Finance${tag}','paymentId','${financePayment}','orderId',null)
      ),true);`;
  sql(`
    do $$ begin
      if exists(select from public.platform_team_members) then raise exception 'Expected empty isolated platform roster'; end if;
    end $$;
    insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
      values ('${owner.id}','platform_owner','active','${marker}','${marker}',now())
      ${staffInvitation ? '' : `, ('${staff.id}','${staffRole}','active','${marker}','${marker}',now())`};
    insert into public.brands(id,brand_name,brand_category,support_language,is_active)
      values ('${brand}','Synthetic platform retry','fashion','English',true);
    ${finance ? ledgerFixture : ''}
    ${billingReviewRevocation ? `
      insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,
        provider_subscription_id,amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,
        provider_status)
      values ('${subscriptionId}','${brand}','${brand}-payer','starter-test-v1','fixture-plan','${samePlanPredecessor}',
        99900,'INR','["widget"]',30,30000,'fixture','cancelled');
      insert into public.billing_mandate_replacements(id,subscription_id,old_provider_subscription_id,provider_subscription_id,
        provider_plan_id,plan_version,scheduled_start_at,consent_version,provider_status)
      values ('${samePlanReviewId}','${subscriptionId}','${samePlanPredecessor}','${samePlanMandate}','fixture-plan',
        'starter-test-v1',now()+interval '4 days','renewal-autopay-2026-11-21-v1','created');
      do $$ begin
        if not public.record_same_plan_renewal_terminal_observation('${subscriptionId}','${samePlanReviewId}',
          '${samePlanPredecessor}','${samePlanMandate}','created',null,'cancelled',true,'${samePlanInvoice}','${samePlanPayment}')
        then raise exception 'Could not seed the synthetic renewal review evidence'; end if;
      end $$;` : ''}
    ${wallet ? `insert into public.ai_credit_accounts(brand_id,available_subpaise,reserved_subpaise)
       values ('${brand}',124360000,100003);
      insert into public.ai_credit_ledger(id,brand_id,entry_type,amount_subpaise,reference)
       values (gen_random_uuid(),'${brand}','deposit',125500000,'wallet-fixture-deposit'),
        (gen_random_uuid(),'${brand}','usage',-250003,'wallet-fixture-usage'),
        (gen_random_uuid(),'${brand}','refund',-800000,'wallet-fixture-refund'),
        (gen_random_uuid(),'${brand}','correction',10006,'wallet-fixture-correction');` : ''}
    ${fundedUsage ? `
      insert into public.ai_usage_cycles(id,brand_id,period_start,period_end,included_allowance,included_reserved)
      values ('${fundingCycleId}','${brand}',now()-interval '1 day',now()+interval '29 days',100000,2880);
      insert into public.ai_credit_accounts(brand_id,reserved_subpaise) values ('${brand}',100003);
      insert into public.ai_wallet_reservations(id,brand_id,cycle_id,channel,model,max_tokens,included_reserved,
        credit_reserved_subpaise,rate_subpaise_per_million,status,created_at)
      values ('${reservationId}','${brand}','${fundingCycleId}','whatsapp','fixture-model',3880,2880,
        100003,100003000,'unknown',now()-interval '10 minutes');` : ''}
    ${authoritySeparation ? `
      insert into public.brands(id,brand_name,brand_category,support_language,is_active)
      values ('${customerBrand}','Synthetic Customer Team','fashion','English',true);
      insert into public.client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id)
      values ('${owner.id}','${customerBrand}','${marker}');
      insert into public.workspace_team_members(brand_id,user_id,role,status)
      values ('${customerBrand}','${staff.id}','admin','active');
      -- The workspace claim controls Customer roles. Keep billing attribution
      -- unique so the existing QA owner's historical subscription stays intact.
      insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,
        amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,access_started_at)
      values ('${customerSubscriptionId}','${customerBrand}','${customerBrand}-payer','starter-test-v1','fixture',99900,
        'INR','["widget"]',30,30000,'fixture',date_trunc('second',now()));
      insert into public.ai_usage_cycles(id,brand_id,subscription_id,period_start,period_end,cycle_kind,included_allowance)
      select gen_random_uuid(),brand_id,id,access_started_at,least(trial_ends_at,access_started_at+interval '72 hours'),
        'trial',100000 from public.billing_subscriptions where id='${customerSubscriptionId}';
    ` : ''}

    ${supportActivity ? `insert into public.chat_logs(brand_id,customer_id,channel,message,source,escalated)
      values ('${brand}','synthetic-customer','widget','fixture-private-message','human_agent',false),
             ('${brand}','synthetic-customer','whatsapp','fixture-private-message','ai',true),
             ('${brand}','synthetic-customer','whatsapp','fixture-private-message','ai',false);` : ''}
    ${!finance && !supportActivity && !assistant ? `insert into public.shopify_connections(brand_id,shop_domain,access_token_encrypted,status)
      values ('${brand}','${brand}.myshopify.com','fixture-private-token','error');` : ''}
  `);
  seeded = true;
  if (staffInvitation) await verifyStaffInvitation();
  if (invitationDelegation) await verifyStaffInvitationDelegation();
  if (walletRefundDelegation) await verifyWalletRefundDelegation();
  assert.deepEqual(await (await api(owner, '/me')).json(), { role: 'platform_owner' });
  assert.deepEqual(await (await api(staff, '/me')).json(), { role: staffRole });
  const mfaPath = '/members/' + staff.id + '/mfa';
  assert.equal((await api(staff, mfaPath)).status, 403);
  const mfaResponse = await api(owner, mfaPath);
  assert.equal(mfaResponse.status, 200);
  assert.deepEqual(await mfaResponse.json(), { enrolled: true });
  assert.equal(mfaResponse.headers.get('cache-control'), 'private, no-store');
  console.log('Verified the exact staff MFA status and owner-only access');
  if (retryDispatch) await verifyQueuedRetryRevocation();
  const setupPath = '/workspaces/' + brand + '/setup';
  const ledgerPath = '/workspaces/' + brand + '/subscription-finance';
  const portfolioPath = '/subscription-portfolio';
  async function verifyPortfolio(account, scoped) {
    const response = await api(account, portfolioPath + '?brandId=' + brand);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const { asOf, scopeExpiresAt, razorpaySettlement, ...totals } = await response.json();
    assert.ok(Number.isFinite(Date.parse(asOf)));
    if (scoped) assert.ok(Date.parse(scopeExpiresAt) > Date.parse(asOf));
    else assert.equal(scopeExpiresAt, null);
    const indiaToday = Math.floor((Date.parse(asOf) + 330 * 60000) / 86400000) * 86400000;
    assert.deepEqual(razorpaySettlement, {
      mode: 'test', from: new Date(indiaToday - 30 * 86400000).toISOString().slice(0, 10),
      through: new Date(indiaToday - 86400000).toISOString().slice(0, 10),
      subscriptions: scoped ? [{ currency: 'INR', matchedEntries: 2, creditMinor: '97000',
        debitMinor: '1050', feeMinor: '2900', taxMinor: '522' }] : [],
      prepaidWallet: []
    });
    assert.deepEqual(totals, {
      currency: 'INR', scopedWorkspaces: scoped, paidWorkspaces: scoped, renewableWorkspaces: scoped,
      mrrPaise: scoped ? '99900' : '0', arrPaise: scoped ? '1198800' : '0',
      chargesPaise: scoped ? '99900' : '0', refundsPaise: scoped ? '1050' : '0', netPostedPaise: scoped ? '98850' : '0',
      groqListCost: { currency: 'USD', basis: 'groq_on_demand_list', totalRequests: scoped * 2,
        pricedRequests: scoped, rangedRequests: scoped, unpricedRequests: scoped, zeroTokenRequests: 0,
        lowerPicoUsd: scoped ? '18000000' : null, upperPicoUsd: scoped ? '26000000' : null }
    });
  }
  if (finance) {
    assert.equal((await api(staff, ledgerPath)).status, 403);
    await verifyPortfolio(owner, 0);
    await verifyPortfolio(staff, 0);
    if (browserFlow) await verifyGroqInvoiceEvidence(owner, staff);
  }
  const assistantPath = '/workspaces/' + brand + '/assistant-settings';
  if (assistant) assert.equal((await api(staff, assistantPath)).status, 403);
  assert.equal((await api(staff, setupPath)).status, 403, 'Workspace setup was readable before a grant.');
  const grant = {
    memberId: staff.id, brandId: brand,
    expiresAt: new Date(Date.now() + 3600000).toISOString(), evidenceReference: marker
  };
  assert.equal((await api(staff, '/workspace-scopes', 'POST', grant)).status, 403,
    'The assigned staff member could issue their own workspace grant.');
  const grantResponse = await api(owner, '/workspace-scopes', 'POST', grant);
  assert.equal(grantResponse.status, 201, 'The verified Platform Owner could not grant the test workspace.');
  const { scopeId } = await grantResponse.json();
  assert.match(scopeId, /^[0-9a-f-]{36}$/i);
  if (wallet) assert.equal((await api(staff, '/workspaces/' + brand + '/wallet-ledger')).status, 403,
    'The workspace grant incorrectly gave a Technical Admin wallet ledger access.');
  if (fundedUsage) assert.equal((await api(staff, '/workspaces/' + brand + '/funded-usage-review')).status, 403);
  const validateDirectory = account => api(account, '/workspaces/revalidate', 'POST', {
    brandIds: [brand, brand + '-unassigned']
  });
  const currentDirectory = await validateDirectory(staff);
  assert.equal(currentDirectory.status, 200, 'The staff directory did not revalidate the new workspace grant.');
  assert.equal(currentDirectory.headers.get('cache-control'), 'private, no-store', 'The scoped directory response was cacheable.');
  const { brandIds, grants } = await currentDirectory.json();
  assert.deepEqual(brandIds, [brand]);
  assert.deepEqual(grants.map(row => [row.brandId, Date.parse(row.expiresAt)]), [[brand, Date.parse(grant.expiresAt)]]);
  const staffSessionId = await staff.page.evaluate(() => window.Clerk.session.id);

  const path = '/workspace-scopes/'+scopeId+'/permissions';
  assert.equal((await api(staff,path)).status,403);
  assert.deepEqual(await (await api(owner,path)).json(),{
    eligible: scenario.eligible,
    restricted: []
  });
  const readSetup = async () => {
    const response = await api(staff, setupPath);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.status,200);
    const setup = await response.json();
    assert.equal(setup.shopifyStatus, staffRole === 'technical_admin' ? (assistant ? 'disconnected' : 'error') : undefined);
    assert.ok(!JSON.stringify(setup).includes('.myshopify.com'));
    assert.ok(!JSON.stringify(setup).includes('fixture-private'));
    return setup;
  };
  const ownerPage = owner.page;
  const staffPage = staff.page;
  const assistantPanel = staffPage.getByRole('region', { name: 'Assistant settings', exact: true });
  const detail = assistant ? assistantPanel.getByLabel('AI support reply tone', { exact: true })
    : (finance ? staffPage.getByRole('region', { name: 'Subscription ledger', exact: true }) : staffPage)
      .getByText(scenario.detail, { exact: true });
  const portfolioPanel = staffPage.getByRole('region', { name: 'Subscription finance', exact: true });
  async function verifyPortfolioDisplay(scoped) {
    const shown = scoped
      ? portfolioPanel.getByText('Annual recurring revenue (ARR)', { exact: true })
      : portfolioPanel.getByText('No finance-enabled workspace grants are active.', { exact: true });
    await shown.waitFor();
    if (scoped) {
      await portfolioPanel.getByText('₹11,988.00', { exact: true }).waitFor();
      await portfolioPanel.getByText('₹988.50', { exact: true }).waitFor();
      const cost = portfolioPanel.getByRole('region', { name: 'Groq cost estimate · Last 30 days' });
      await cost.getByText('$0.000018 – $0.000026', { exact: true }).waitFor();
      await cost.getByText('1 request lacks usage or rate evidence and is excluded.', { exact: true }).waitFor();
      const settlement = portfolioPanel.getByRole('region', { name: 'Razorpay Test settlements' });
      for (const amount of ['₹970.00','₹10.50','₹29.00','₹5.22']) {
        await settlement.getByText(amount, { exact: true }).waitFor();
      }
      assert.equal(await settlement.getByText('Prepaid wallet', { exact: true }).count(), 0);
    } else {
      assert.equal(await portfolioPanel.getByText('₹11,988.00', { exact: true }).count(), 0);
      assert.equal(await portfolioPanel.getByText('$0.000018 – $0.000026', { exact: true }).count(), 0);
      assert.equal(await portfolioPanel.getByRole('region', { name: 'Razorpay Test settlements' }).count(), 0);
    }
  }
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  if (browserFlow) {
    for (const page of [ownerPage, staffPage]) {
      await page.goto(origin + '/platform/team');
      await page.getByRole('heading', { name: 'Platform team', exact: true }).waitFor({ timeout: 15000 });
    }
    await button(staffPage, 'View setup status').click();
    await staffPage.getByText('Installation unconfirmed', { exact: true }).waitFor();
    if (finance) {
      await button(staffPage, 'View subscription ledger').click();
      await button(portfolioPanel, 'View finance summary').click();
      await verifyPortfolioDisplay(true);
      const viewport = staffPage.viewportSize();
      await staffPage.setViewportSize({ width: 320, height: viewport.height });
      await button(staffPage, 'View billed Groq costs').click();
      const billedCosts = staffPage.getByRole('region', { name: 'Billed Groq costs', exact: true });
      await billedCosts.getByText('$101.05', { exact: true }).waitFor();
      assert.ok(await billedCosts.evaluate(region => region.scrollWidth <= region.clientWidth + 1),
        'Reviewed workspace cost totals overflow at 320 px.');
      await verifyPortfolioDisplay(true);
      assert.ok(await portfolioPanel.getByRole('region', { name: 'Razorpay Test settlements' })
        .evaluate(region => region.scrollWidth <= region.clientWidth + 1), 'Settlement totals overflow at 320 px.');
      await staffPage.setViewportSize(viewport);
    }
    if (assistant) await button(assistantPanel, 'Edit assistant settings').click();
    await detail.waitFor();
    const grantRow = ownerPage.getByRole('listitem').filter({ hasText: brand });
    await button(grantRow, 'Manage permissions').click();
  }
  const setRestriction = async restricted => {
    if (browserFlow) {
      const action = restricted ? 'Restrict' : 'Restore';
      const reverse = restricted ? 'Restore' : 'Restrict';
      await button(ownerPage, action + ' ' + permissionLabel).click();
      await button(ownerPage, reverse + ' ' + permissionLabel).waitFor();
      if (assistant) {
        await button(staffPage, 'Refresh setup status').click();
        await button(assistantPanel, 'Edit assistant settings').click();
        if (restricted) {
          await assistantPanel.getByRole('alert')
            .filter({ hasText: 'Platform team access is unavailable for this session.' }).waitFor();
        } else {
          await detail.waitFor();
        }
      }
      if (finance) {
        await button(staffPage, 'Refresh ledger totals').click();
        if (restricted) {
          await staffPage.getByRole('alert')
            .filter({ hasText: 'Subscription ledger access is unavailable for this workspace.' }).waitFor();
        }
        await detail.waitFor({ state: restricted ? 'detached' : 'visible' });
        await button(staffPage, 'Refresh billed Groq costs').click();
        const billedTotal = staffPage.getByRole('region', { name: 'Billed Groq costs', exact: true }).getByText('$101.05', { exact: true });
        await billedTotal.waitFor({ state: restricted ? 'detached' : 'visible' });
        await button(portfolioPanel, 'Refresh finance summary').click();
        await verifyPortfolioDisplay(!restricted);
      }
      if (supportActivity) {
        await button(staffPage, 'Refresh setup status').click();
        await staffPage.getByText('Installation unconfirmed', { exact: true }).waitFor();
        await detail.waitFor({ state: restricted ? 'detached' : 'visible' });
      }
    } else {
      assert.equal((await api(owner, path + '/' + permission, 'PUT', { restricted })).status, 204);
    }
  };
  if (assistant) {
    const before = await api(staff, assistantPath);
    assert.equal(before.status, 200);
    assert.equal(before.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await before.json(), { brandId: brand, replyTone: 'default', salesLanguage: 'English', version: 0 });
    if (browserFlow) {
      await detail.selectOption('formal');
      await assistantPanel.getByLabel('Sales reply language', { exact: true }).selectOption('Hindi');
      await button(assistantPanel, 'Save assistant settings').click();
      await assistantPanel.getByRole('status').filter({ hasText: 'Assistant settings saved.' }).waitFor();
    } else {
      assert.equal((await api(staff, assistantPath, 'PATCH', { version: 0, replyTone: 'formal', salesLanguage: 'Hindi' })).status, 200);
    }
    assert.equal((await api(staff, assistantPath, 'PATCH', { version: 0, replyTone: 'friendly' })).status, 409);
  }
  async function verifySetup(restricted) {
    const setup = await readSetup();
    if (finance) {
      await verifyPortfolio(staff, restricted ? 0 : 1);
      const response = await api(staff, ledgerPath);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.status, restricted ? 403 : 200);
      if (!restricted) assert.deepEqual(await response.json(), {
        brandId: brand, currency: 'INR', chargesPaise: '99900', refundsPaise: '1050', netPostedPaise: '98850'
      });
    } else if (assistant) {
      const response = await api(staff, assistantPath);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.status, restricted ? 403 : 200);
      if (restricted) assert.equal((await api(staff, assistantPath, 'PATCH', {
        version: 1, replyTone: 'friendly'
      })).status, 403);
      else assert.deepEqual(await response.json(), {
        brandId: brand, replyTone: 'formal', salesLanguage: 'Hindi', version: 1
      });
    } else if (supportActivity) {
      assert.deepEqual(setup.supportActivity, restricted ? undefined : expectedActivity);
    } else {
      assert.equal('inboxReview' in setup, !restricted);
    }
  }
  await verifySetup(false);
  await setRestriction(true);
  await verifySetup(true);
  await setRestriction(false);
  await verifySetup(false);
  const audit = await api(owner,'/audit');
  assert.equal(audit.status,200);
  const events = (await audit.json()).events;
  if (finance) assert.ok(events.some(event => event.scopeId === scopeId && event.actorId === staff.id
    && event.action === 'workspace.financial_summary.read'));
  if (assistant) {
    const changed = events.find(event => event.scopeId === scopeId && event.actorId === staff.id
      && event.action === 'workspace.assistant_settings.updated');
    assert.deepEqual(changed?.changes, {
      before: { replyTone: 'default', salesLanguage: 'English' },
      after: { replyTone: 'formal', salesLanguage: 'Hindi' }
    });
  }
  const scopedEvents = events.filter(event=>event.scopeId===scopeId && event.permission===permission);
  assert.deepEqual(scopedEvents.map(({action,actorId,memberId})=>({action,actorId,memberId})),
    ['restored','restricted'].map(action=>({action:'workspace.permission.'+action,actorId:owner.id,memberId:staff.id})));
  assert.equal((await api(staff, '/workspace-scopes/' + scopeId, 'DELETE')).status, 403);
  if (staffRemoval) {
    await verifyStaffRemoval({ grant, scopeId, setupPath, staffSessionId });
  } else if (browserFlow) {
    const grantRow = ownerPage.getByRole('listitem').filter({ hasText: brand, has: button(ownerPage, 'Select for revocation') });
    await button(grantRow, 'Select for revocation').click();
    assert.equal(await ownerPage.getByLabel('Grant ID', { exact: true }).inputValue(), scopeId);
    await button(ownerPage, 'Revoke grant').click();
    await grantRow.waitFor({ state: 'detached' });
    const directory = staffPage.getByRole('listitem').filter({ has: button(staffPage, 'View setup status') });
    await directory.waitFor({ state: 'detached', timeout: 42000 });
    await staffPage.getByText('No workspace grants are active.', { exact: true }).waitFor();
    assert.equal(await staffPage.getByText('Installation unconfirmed', { exact: true }).count(), 0);
    assert.equal(await detail.count(), 0);
    assert.equal(await staffPage.evaluate(() => window.Clerk.session.id), staffSessionId);
  } else {
    assert.equal((await api(owner, '/workspace-scopes/' + scopeId, 'DELETE')).status, 204);
  }
  const checkedDirectory = await validateDirectory(staff);
  assert.equal(checkedDirectory.status, staffRemoval ? 403 : 200);
  if (!staffRemoval) assert.deepEqual(await checkedDirectory.json(), { brandIds: [], grants: [] });
  const afterRevocation = await api(owner, '/audit');
  assert.equal(afterRevocation.status, 200);
  const revokedEvents = (await afterRevocation.json()).events.filter(event =>
    event.scopeId === scopeId && event.action === 'workspace.scope.revoked');
  assert.equal(revokedEvents.length, 1);
  assert.equal(revokedEvents[0].actorId, owner.id);
  if (browserFlow && !staffRemoval) {
    await button(ownerPage, 'Refresh audit history').click();
    const labels = {
      'workspace.permission.restricted': 'Workspace read access restricted',
      'workspace.permission.restored': 'Workspace read access restored',
      'workspace.scope.revoked': 'Workspace access revoked'
    };
    const workspaceAudit = ownerPage.getByRole('listitem').filter({
      has: ownerPage.getByText('Workspace ' + brand, { exact: true })
    });
    for (const event of [...scopedEvents, ...revokedEvents]) {
      const entry = workspaceAudit.filter({
        has: ownerPage.locator('time[datetime=' + JSON.stringify(event.occurredAt) + ']')
      });
      await entry.getByText(labels[event.action], { exact: true }).waitFor();
    }
    console.log('PASS signed-in staging browser restriction, restore, revocation and audit display.');
  }
  assert.equal((await api(owner,path)).status,403);
  assert.equal((await api(staff, setupPath)).status, 403);
  if (finance) {
    assert.equal((await api(staff, ledgerPath)).status, 403);
    await verifyPortfolio(staff, 0);
    if (browserFlow) {
      await button(portfolioPanel, 'Refresh finance summary').click();
      await verifyPortfolioDisplay(false);
    }
    const audit = sql(`select exists (select from public.platform_team_subscription_portfolio_audit
      where actor_user_id='${staff.id}' and actor_role='cofounder_admin' and scope_ids=array['${scopeId}'::uuid]);`);
    assert.ok(audit.split('\n').some(line => line.trim() === 't'), 'Portfolio reads must audit the exact scope used.');
    console.log('PASS scoped INR portfolio totals, toggled finance access, grant revocation and exact audit.');
  }
  if (assistant) {
    assert.equal((await api(staff, assistantPath)).status, 403);
    assert.equal((await api(staff, assistantPath, 'PATCH', { version: 1, replyTone: 'friendly' })).status, 403);
    sql(`update public.platform_team_members set role='platform_owner'
      where user_id='${staff.id}' and verification_reference='${marker}' and role='technical_admin';`);
    assert.deepEqual(await (await api(staff, '/me')).json(), { role: 'platform_owner' });
    assert.equal((await api(staff, assistantPath)).status, 403);
    assert.equal((await api(owner, '/workspace-scopes', 'POST', { ...grant, memberId: owner.id })).status, 403);
    const peerGrant = await api(owner, '/workspace-scopes', 'POST', {
      ...grant, evidenceReference: marker + '-peer'
    });
    assert.equal(peerGrant.status, 201);
    const { scopeId: peerScopeId } = await peerGrant.json();
    assert.equal((await api(staff, assistantPath)).status, 200);
    assert.equal((await api(owner, '/workspace-scopes/' + peerScopeId, 'DELETE')).status, 204);
    assert.equal((await api(staff, assistantPath)).status, 403);
    console.log('PASS peer owner grant, self-grant denial and revocation on hosted or local API.');
  }
  if (transferAudit) await verifyTransferAudit();
  if (authoritySeparation) await verifyIndependentAuthorities({ owner, staff, grant, setupPath, staffSessionId });
  if (wallet) await verifyWalletLedger({ grant, staffSessionId, button });
  if (fundedUsage) await verifyFundedUsage({ grant, staffSessionId, button });
  if (scopeExpiry) await verifyScopeExpiry({ grant, setupPath, staffSessionId, validateDirectory, button });
  console.log(`PASS live Clerk Development MFA, ${hosted ? 'hosted' : 'local'} Platform HTTP and isolated permission, audit and revocation checks.`);
} catch (error) {
  console.log('QA result:', error.name, error.errors?.map(item => item.code) || error.message.split('\n')[0].replace(/https?:\/\/\S+/g, '[url]'));
  const frame = error.stack?.match(/test-staging-platform-permissions\.mjs:(\d+):(\d+)/);
  if (frame) console.log('Hosted QA assertion at line ' + frame[1] + ', column ' + frame[2]);
  process.exitCode = 1;
} finally {
  try {
    if (seeded) {
      cleanupWalletRefundDelegation();
      sql(`${finance ? `delete from public.platform_team_subscription_portfolio_audit
        where actor_user_id in ('${owner.id}','${staff.id}');` : ''}
        ${finance || billingReviewRevocation ? `delete from public.groq_billing_evidence_reads
          where actor_user_id in ('${owner.id}','${staff.id}');` : ''}
        ${finance ? `delete from public.groq_invoice_allocation_reads where actor_user_id in ('${owner.id}','${staff.id}');
          delete from public.groq_invoice_allocation_lines where batch_id in (
            select b.id from public.groq_invoice_allocation_batches b join public.groq_billing_invoices i on i.id=b.invoice_id
            where i.account_ref='${expenseAccount}');
          delete from public.groq_invoice_allocation_batches where invoice_id in
            (select id from public.groq_billing_invoices where account_ref='${expenseAccount}');
          delete from public.groq_billing_invoice_revisions where invoice_id in
            (select id from public.groq_billing_invoices where account_ref='${expenseAccount}');
          delete from public.groq_billing_invoices where account_ref='${expenseAccount}';` : ''}
        delete from public.platform_workspace_read_restrictions where brand_id='${brand}';
        delete from public.platform_team_workspace_access_audit where brand_id='${brand}';
        delete from public.platform_team_workspace_scopes where brand_id='${brand}';
        delete from public.platform_team_member_audit where actor_user_id='${owner.id}' and member_user_id='${staff.id}';
        ${staffInvitation || invitationDelegation ? `create temporary table qa_staff_invitations on commit drop as
            select id from public.platform_team_invitations
            where (invited_by='${owner.id}' and invitee_email in ('${staffEmail}','${unmatchedEmail}','${privateOwnerInviteEmail}'))
              or (invited_by='${staff.id}' and invitee_email='${delegatedEmail}');
          delete from public.platform_team_invitation_audit where invitation_id in (select id from qa_staff_invitations);
          delete from public.platform_team_invitations where id in (select id from qa_staff_invitations);
          delete from public.platform_invitation_delegations where member_id='${staff.id}' and granted_by='${owner.id}';
          delete from public.platform_team_members where user_id in ('${staff.id}','${delegatedClerkUserId || ''}') and verification_reference in
            (select 'platform-invitation:' || id from qa_staff_invitations);` : ''}
        ${transferAudit ? `delete from public.platform_team_owner_transfers
          where from_user_id='${owner.id}' and to_user_id='${staff.id}';
          delete from public.platform_team_member_audit
          where actor_user_id='${staff.id}' and member_user_id in ('${owner.id}','${staff.id}');` : ''}
        delete from public.platform_team_members where user_id='${staff.id}' and verification_reference='${marker}';
        delete from public.platform_team_members where user_id='${owner.id}' and verification_reference='${marker}';
        ${supportActivity ? `delete from public.chat_logs where brand_id='${brand}';` : ''}
        ${wallet ? `delete from public.ai_credit_ledger where brand_id='${brand}';
          delete from public.ai_credit_accounts where brand_id='${brand}';` : ''}
        ${fundedUsage ? `delete from public.ai_wallet_reservations where brand_id='${brand}' and id='${reservationId}';
          delete from public.ai_usage_cycles where brand_id='${brand}' and id='${fundingCycleId}';
          delete from public.ai_credit_accounts where brand_id='${brand}';` : ''}
        ${finance ? `delete from public.razorpay_test_settlement_reports where source_key_fingerprint='${settlementSource}';
          delete from public.ai_groq_request_receipts where reservation_id='${reservationId}';
          delete from public.ai_wallet_reservations where cycle_id='${fundingCycleId}' and brand_id='${brand}';
          delete from public.ai_usage_cycles where id='${fundingCycleId}' and brand_id='${brand}';
          delete from public.groq_list_rate_versions where model='${brand}';
          delete from public.billing_subscription_refund_events where payment_id='${financePayment}';
          delete from public.billing_subscription_payments where subscription_id='${subscriptionId}';
          delete from public.billing_subscriptions where id='${subscriptionId}' and brand_id='${brand}';` : ''}
        ${billingReviewRevocation ? `delete from public.billing_issue_actions where subscription_id='${subscriptionId}';
          delete from public.billing_renewal_charge_review_events where replacement_id='${samePlanReviewId}' and subscription_id='${subscriptionId}';
          delete from public.billing_mandate_replacements where id='${samePlanReviewId}' and subscription_id='${subscriptionId}';
          delete from public.billing_subscriptions where id='${subscriptionId}' and brand_id='${brand}';` : ''}
        ${authoritySeparation ? `
          delete from public.customer_assistant_settings_audit where brand_id='${customerBrand}';
          delete from public.workspace_team_member_audit where brand_id='${customerBrand}';
          delete from public.workspace_team_members where brand_id='${customerBrand}' and user_id='${staff.id}';
          delete from public.ai_usage_cycles where brand_id='${customerBrand}' and subscription_id='${customerSubscriptionId}';
          delete from public.billing_subscriptions where brand_id='${customerBrand}' and id='${customerSubscriptionId}';
          delete from public.client_workspace_owners where brand_id='${customerBrand}' and provisioned_by_user_id='${marker}';
          delete from public.brands where id='${customerBrand}';
        ` : ''}
        ${retryDispatch ? `delete from public.channel_message_inbox where brand_id='${brand}' and account_id='${brand}';` : ''}
        delete from public.brands where id='${brand}';`);
      console.log('Staging platform fixtures removed');
    }
  } finally {
    const outcomes = await Promise.allSettled(accounts.map(async account => {
      try {
        await evaluateWithNavigation(account.page, () => window.Clerk?.signOut());
      } finally {
        if (account.enrolled) await clerk('/users/' + account.id + '/totp', 'DELETE');
      }
    }));
    await browser.close();
    await new Promise(resolve=>server.close(resolve));
    if (delegatedClerkUserId) await clerk('/users/' + delegatedClerkUserId, 'DELETE');
    assert.ok(outcomes.every(outcome => outcome.status === 'fulfilled'), 'Synthetic account cleanup needs review.');
    console.log('Synthetic accounts signed out and temporary authenticators removed');
  }
}
