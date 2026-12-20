const assert = require('node:assert/strict');
const { spawnSync, execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { parse } = require('dotenv');
const { isBillingTestDatabaseConfigured } = require('../config/env');
const { plans } = require('../services/billingCatalog.service');

const config = parse(readFileSync(join(__dirname, '../.env.staging')));
const project = 'eqhuiejxacgjmgrbubgw';
const backend = 'https://teviq-support-ai-staging.onrender.com';
const origin = 'https://teviq-support-ai-dashboard-git-staging-teviq-ai.vercel.app';
const instance = 'ins_3FpCZAHvYPBc3Gjm4EY0qltvale';
const database = new URL(config.DATABASE_URL);
const dbUser = decodeURIComponent(database.username);
const pooler = database.hostname.endsWith('.pooler.supabase.com') && dbUser.endsWith('.' + project);
assert.ok(isBillingTestDatabaseConfigured(config) && config.SUPABASE_URL === 'https://' + project + '.supabase.co');
assert.ok(['postgres:', 'postgresql:'].includes(database.protocol));
assert.ok(database.hostname === 'db.' + project + '.supabase.co' || pooler);
assert.match(config.CLERK_SECRET_KEY, /^sk_test_[A-Za-z0-9]+$/);

const tiers = [
  { plan: 'starter-test-v1', seats: 3 },
  { plan: 'standard-test-v1', seats: 5 },
  { plan: 'growth-test-v1', seats: 10 }
];

function sql(query, variables) {
  const args = Object.entries(variables).flatMap(([name, value]) => ['-v', name + '=' + value]);
  const result = spawnSync('psql', ['-X', '-w', '-Atq', '-v', 'ON_ERROR_STOP=1', ...args], {
    input: query, encoding: 'utf8', timeout: 25000,
    env: {
      PATH: process.env.PATH, PGHOST: database.hostname, PGPORT: database.port || '5432',
      PGUSER: dbUser, PGPASSWORD: decodeURIComponent(database.password),
      PGDATABASE: database.pathname.slice(1), PGSSLMODE: 'require', PGCONNECT_TIMEOUT: '10',
      PGOPTIONS: '-c statement_timeout=15000 -c lock_timeout=5000'
    }
  });
  if (result.status !== 0) {
    const failure = result.stderr?.split('\n').find(line => line.startsWith('ERROR:'));
    throw new Error(failure || 'Isolated seat test SQL did not finish.');
  }
  return result.stdout.trim();
}

function request(url, options) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(18000), redirect: 'error' });
}

async function clerk(endpoint, method = 'GET', body) {
  const response = await request('https://api.clerk.com/v1/' + endpoint, {
    method, headers: { authorization: 'Bearer ' + config.CLERK_SECRET_KEY, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  assert.ok(response.ok, 'Clerk Development ' + method + ' returned HTTP ' + response.status);
  return response.json();
}

async function verifyTier(tier, session, revision) {
  const id = randomUUID();
  const brand = 'qa-mixed-seat-' + id;
  const member = brand + '-suspended';
  const plan = plans.find(({ id: planId }) => planId === tier.plan);
  assert.ok(plan, 'The hosted seat test plan is missing from the staging catalog.');
  const vars = {
    ...tier, owner: session.user_id, id, brand, member,
    allowance: plan.included_tokens_per_paid_cycle, amount: plan.amount_paise, currency: plan.currency,
    features: JSON.stringify(plan.features), maxCalls: plan.max_calls_per_day, maxTokens: plan.max_tokens_per_day
  };
  const base = backend + '/api/workspace-team/' + brand;
  const inviteEmail = 'teviq-mixed-seat+' + id + '@example.invalid';
  const { jwt } = await clerk('sessions/' + session.id + '/tokens', 'POST', {});
  const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
  assert.equal(claims.sub, session.user_id);
  assert.equal(claims.sid, session.id);
  assert.match(new URL(claims.iss).hostname, /\.clerk\.accounts\.dev$/);
  assert.ok(claims.exp > Date.now() / 1000 && claims.exp - Date.now() / 1000 <= 120);
  const headers = { authorization: 'Bearer ' + jwt, origin, 'content-type': 'application/json' };
  const mutate = (suffix, method, payload) => request(base + suffix, {
    method, headers, body: JSON.stringify(payload)
  });
  const invite = () => mutate('/invitations', 'POST', { email: inviteEmail, role: 'agent', delivery: 'manual' });
  const changeStatus = (status) => mutate('/members/' + member + '/status', 'PATCH', { status });
  const snapshot = () => JSON.parse(sql(
    "select json_build_object('capacity',(select seat_limit from public.workspace_team_paid_entitlements(:'brand')), " +
    "'claimed',public.workspace_team_seats_claimed(:'brand',:'owner',clock_timestamp()), " +
    "'status',(select status from public.workspace_team_members where brand_id=:'brand' and user_id=:'member'), " +
    "'activeInvites',(select count(*) from public.workspace_team_invitations where brand_id=:'brand' and accepted_at is null and revoked_at is null and expires_at > now()), " +
    "'capacityNotices',(select count(*) from public.workspace_team_capacity_notices where brand_id=:'brand' and owner_user_id=:'owner' and seat_limit=:'seats'), " +
    "'activations',(select count(*) from public.workspace_team_member_audit where brand_id=:'brand' and member_user_id=:'member' and actor_user_id=:'owner' and previous_status='suspended' and new_status='active'), " +
    "'emailSends',(select count(*) from public.workspace_member_email_outbox where brand_id=:'brand' and (attempts<>0 or provider_id is not null)));",
    vars
  ));
  console.log('Seat race fixture ' + brand + ' on ' + revision.slice(0, 7));
  try {
    sql(
      "begin; " +
      "insert into public.brands(id,brand_name,brand_category,support_language,is_active) values (:'brand','Seat race QA','fashion','English',true); " +
      "insert into public.client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id) values (:'owner',:'brand',:'brand' || '-provisioner'); " +
      "insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,paid_until,trial_started_at,trial_ends_at,access_started_at) " +
      "values (:'id',:'brand',:'owner',:'plan','fixture',:'amount',:'currency',:'features',:'maxCalls',:'maxTokens','fixture',now()+interval '1 day',now()-interval '32 days',now()-interval '29 days',now()-interval '32 days'); " +
      "insert into public.ai_usage_cycles(id,brand_id,subscription_id,period_start,period_end,cycle_kind,included_allowance) " +
      "select gen_random_uuid(),brand_id,id,trial_ends_at,paid_until,'paid',:'allowance' from public.billing_subscriptions where id=:'id'; " +
      "insert into public.workspace_team_members(brand_id,user_id,role,status) " +
      "select :'brand',:'brand' || '-active-' || number,'agent','active' from generate_series(1, :'seats'::integer - 2) number; " +
      "insert into public.workspace_team_members(brand_id,user_id,role,status) values (:'brand',:'member','agent','suspended'); commit;",
      vars
    );
    assert.deepEqual(snapshot(), {
      capacity: tier.seats, claimed: tier.seats - 1, status: 'suspended',
      activeInvites: 0, capacityNotices: 0, activations: 0, emailSends: 0
    });

    const outcomes = await Promise.allSettled([invite(), changeStatus('active')]);
    assert.ok(outcomes.every(outcome => outcome.status === 'fulfilled'), 'Both hosted requests must return.');
    const [invitation, reactivation] = outcomes.map(outcome => outcome.value);
    for (const response of [invitation, reactivation]) assert.match(response.headers.get('cache-control'), /no-store/);
    const inviteWon = invitation.status === 201;
    assert.deepEqual([invitation.status, reactivation.status], inviteWon ? [201, 409] : [409, 204]);
    const rejected = await (inviteWon ? reactivation : invitation).json();
    assert.equal(rejected.error, 'team_seat_limit_reached');
    const invitationId = inviteWon ? (await invitation.json()).invitationId : null;
    if (inviteWon) assert.match(invitationId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(snapshot(), {
      capacity: tier.seats, claimed: tier.seats, status: inviteWon ? 'suspended' : 'active',
      activeInvites: inviteWon ? 1 : 0, capacityNotices: 1, activations: inviteWon ? 0 : 1, emailSends: 0
    });

    if (tier.seats === 5) {
      const released = inviteWon ? await mutate('/invitations/' + invitationId, 'DELETE') : await changeStatus('suspended');
      assert.equal(released.status, 204);
      assert.equal(snapshot().claimed, tier.seats - 1);
      const retried = inviteWon ? await changeStatus('active') : await invite();
      assert.equal(retried.status, inviteWon ? 204 : 201);
      assert.deepEqual(snapshot(), {
        capacity: 5, claimed: 5, status: inviteWon ? 'active' : 'suspended',
        activeInvites: inviteWon ? 0 : 1, capacityNotices: 1, activations: 1, emailSends: 0
      });
    }
    console.log('PASS hosted ' + tier.seats + '-seat contention (' + (inviteWon ? 'invitation' : 'reactivation') + ' won).');
  } finally {
    sql("begin; delete from public.workspace_team_invitations where brand_id=:'brand'; " +
      "delete from public.workspace_team_member_audit where brand_id=:'brand'; " +
      "delete from public.workspace_team_members where brand_id=:'brand'; " +
      "delete from public.ai_usage_cycles where brand_id=:'brand' and subscription_id=:'id'; " +
      "delete from public.billing_subscriptions where brand_id=:'brand' and id=:'id'; " +
      "delete from public.brands where id=:'brand'; commit;", vars);
    assert.equal(sql(
      "select (select count(*) from public.brands where id=:'brand') + " +
      "(select count(*) from public.workspace_member_email_outbox where brand_id=:'brand') + " +
      "(select count(*) from public.workspace_team_capacity_notices where brand_id=:'brand');", vars), '0');
  }
}

async function main() {
  const expected = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: __dirname, encoding: 'utf8' }).trim();
  const verifyRevision = async () => {
    const response = await request(backend + '/health');
    const health = await response.json();
    assert.deepEqual([health.ok, health.environment, health.revision], [true, 'staging', expected]);
  };
  await verifyRevision();
  const clerkInstance = await clerk('instance');
  assert.deepEqual([clerkInstance.id, clerkInstance.environment_type], [instance, 'development']);
  const owner = await clerk('users', 'POST', {
    email_address: ['teviq-mixed-seat-owner+' + randomUUID() + '@example.com'], skip_password_requirement: true
  });
  assert.match(owner.id, /^user_[A-Za-z0-9]+$/);
  try {
    const session = await clerk('sessions', 'POST', { user_id: owner.id });
    assert.match(session.id, /^sess_[A-Za-z0-9]+$/);
    try {
      assert.equal(session.user_id, owner.id);
      for (const tier of tiers) await verifyTier(tier, session, expected);
      await verifyRevision();
    } finally {
      assert.equal((await clerk('sessions/' + session.id + '/revoke', 'POST', {})).status, 'revoked');
    }
  } finally {
    assert.equal((await clerk('users/' + owner.id, 'DELETE')).deleted, true);
  }
  console.log('Synthetic seat contention fixtures and Clerk Development account removed.');
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
