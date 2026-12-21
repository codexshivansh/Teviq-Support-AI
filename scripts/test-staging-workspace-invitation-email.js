const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { parseArgs } = require('node:util');
const { parse } = require('dotenv');
const { checkStagingEmailDelivery } = require('./check-staging-email-delivery');
const { stagingConnection } = require('./test-staging-team-sql');
const { plans } = require('../services/billingCatalog.service');

const backend = 'https://teviq-support-ai-staging.onrender.com';
const origin = 'https://teviq-support-ai-dashboard-git-staging-teviq-ai.vercel.app';
const clerkInstance = 'ins_3FpCZAHvYPBc3Gjm4EY0qltvale';
const consent = 'staging-workspace-invite-email-qa-v1';
const subjectId = /^user_[A-Za-z0-9]+$/;
const sessionId = /^sess_[A-Za-z0-9]+$/;
const invitationId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const outcomes = ['delivered', 'bounced'];
const queueErrors = new Set([
  'invitation_email_unavailable', 'invitation_unavailable', 'workspace_access_unavailable',
  'team_seat_limit_reached', 'team_invitation_rate_limited', 'team_invitation_duplicate'
]);

async function main() {
  const { values } = parseArgs({ options: {
    action: { type: 'string', default: 'inspect' }, run: { type: 'string' },
    outcome: { type: 'string' }, 'ca-file': { type: 'string' }
  } });
  const { action, run, outcome } = values;
  assert.ok(['inspect', 'prepare', 'probe', 'queue', 'verify', 'cleanup'].includes(action) &&
    /^[a-f0-9]{12}$/.test(run || '') && values['ca-file'] &&
    (['probe', 'queue', 'verify'].includes(action) ? outcomes.includes(outcome) : outcome === undefined),
  'Supply --action, --run with 12 hex characters, --ca-file, and --outcome for probe, queue or verify.');

  const env = parse(readFileSync(join(__dirname, '../.env.staging')));
  const connection = { ...stagingConnection(env), PGSSLMODE: 'verify-full', PGSSLROOTCERT: resolve(values['ca-file']) };
  assert.ok(/^sk_test_[A-Za-z0-9]+$/.test(env.CLERK_SECRET_KEY || ''), 'The Clerk Development credential is required.');
  const brand = 'qa-invite-mail-' + run;
  const label = 'Workspace invitation simulator ' + run;
  const marker = 'system:' + brand;
  const ownerEmail = brand + '@example.com';
  const recipients = Object.fromEntries(outcomes.map(value => [value, value + '+teviq-invite-' + run + '@resend.dev']));

  function sql(statement, readOnly = false) {
    const result = spawnSync('psql', ['-XqwAt', '-v', 'ON_ERROR_STOP=1'], {
      env: connection,
      input: (readOnly ? 'begin read only;' : 'begin;') +
        "\nset local statement_timeout='10s';set local lock_timeout='3s';\n" + statement + '\ncommit;',
      encoding: 'utf8', timeout: 25000
    });
    if (result.status !== 0) throw new Error('The isolated invitation fixture SQL did not complete.');
    return result.stdout.trim();
  }

  async function clerk(path, method = 'GET', body) {
    const response = await fetch('https://api.clerk.com/v1/' + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: { authorization: 'Bearer ' + env.CLERK_SECRET_KEY, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    if (!response.ok) throw new Error('Clerk Development returned HTTP ' + response.status + '.');
    return response.json();
  }

  const instance = await clerk('instance');
  assert.deepEqual([instance.id, instance.environment_type], [clerkInstance, 'development']);
  const users = await clerk('users?' + new URLSearchParams({ email_address: ownerEmail, limit: '2' }));
  assert.ok(Array.isArray(users) && users.length <= 1, 'Expected at most one isolated owner identity.');
  let owner = users[0];
  function verifyOwner(user) {
    assert.ok(subjectId.test(user?.id || '') && user.external_id === brand &&
      user.email_addresses?.some(address => address.id === user.primary_email_address_id &&
        address.email_address === ownerEmail && address.verification?.status === 'verified'),
    'The exact synthetic Clerk owner is required.');
  }
  if (owner) verifyOwner(owner);

  function inspect() {
    const row = sql(`
      select jsonb_build_object(
        'marked',b.brand_name='${label}' and c.provisioned_by_user_id='${marker}' and
          s.owner_user_id=c.owner_user_id and s.consent_version='${consent}'
          and s.provider_subscription_id is null and s.provider_status='cancelled',
        'owner',c.owner_user_id,
        'currentSeats',(select seat_limit from public.workspace_team_paid_entitlements(b.id)),
        'invitations',coalesce((select jsonb_agg(jsonb_build_object(
          'id',i.id,'email',i.email,'role',i.role,'state',o.state,'attempts',o.attempts,
          'accepted',i.accepted_at is not null,'leased',o.lease is not null,'providerId',o.provider_id,
          'ciphertextPresent',o.encrypted_code is not null,'receipts',(select count(*)
            from public.invitation_email_delivery_events e where e.invitation_kind='workspace'
              and e.provider_email_id=o.provider_id and e.recipient=i.email)))
          from public.workspace_team_invitations i
          left join public.workspace_invitation_email_outbox o on o.invitation_id=i.id
          where i.brand_id=b.id), '[]'::jsonb))
      from public.brands b left join public.client_workspace_owners c on c.brand_id=b.id
      left join public.billing_subscriptions s on s.brand_id=b.id where b.id='${brand}';
    `, true);
    if (!row) return null;
    const fixture = JSON.parse(row);
    assert.ok(fixture.marked === true && fixture.owner === owner?.id && fixture.invitations.length <= outcomes.length &&
      fixture.invitations.every(invite => Object.values(recipients).includes(invite.email) &&
        invite.role === 'viewer' && !invite.accepted),
    'The workspace does not match the isolated invitation fixture.');
    return fixture;
  }

  let fixture = inspect();
  if (action === 'prepare' && !fixture) {
    if (!owner) {
      owner = await clerk('users', 'POST', {
        email_address: [ownerEmail], external_id: brand, skip_password_requirement: true
      });
      verifyOwner(owner);
    }
    const starter = plans.find(plan => plan.id === 'starter-test-v1');
    assert.ok(starter && starter.currency === 'INR', 'The isolated Starter plan is required.');
    sql(`
      insert into public.brands(id,brand_name,brand_category,support_language,is_active)
        values ('${brand}','${label}','fashion','English',true);
      insert into public.client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id)
        values ('${owner.id}','${brand}','${marker}');
      with synthetic as (
        insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,
          amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,provider_status,
          paid_until,trial_started_at,trial_ends_at,access_started_at,cancelled_at)
        values (gen_random_uuid(),'${brand}','${owner.id}','${starter.id}','fixture',
          ${starter.amount_paise},'INR','${JSON.stringify(starter.features)}',${starter.max_calls_per_day},
          ${starter.max_tokens_per_day},'${consent}','cancelled',now()+interval '1 day',
          now()-interval '32 days',now()-interval '29 days',now()-interval '32 days',now()) returning id,trial_ends_at,paid_until
      )
      insert into public.ai_usage_cycles(id,brand_id,subscription_id,period_start,period_end,cycle_kind,included_allowance)
        select gen_random_uuid(),'${brand}',id,trial_ends_at,paid_until,'paid',${starter.included_tokens_per_paid_cycle} from synthetic;
    `);
    fixture = inspect();
    assert.equal(fixture?.currentSeats, 3, 'The synthetic paid seat cycle was not available.');
  }

  if (action === 'probe' || action === 'queue') {
    assert.equal(fixture?.currentSeats, 3, 'Prepare a current isolated workspace first.');
    const existing = fixture.invitations.find(invite => invite.email === recipients[outcome]);
    if (action === 'queue' && existing) {
      console.log(JSON.stringify({ brand, outcome, invitationId: existing.id, priorState: existing.state }));
      return;
    }
    const health = await fetch(backend + '/health', { redirect: 'error', signal: AbortSignal.timeout(25000) });
    assert.ok(health.ok, 'Healthy Render staging is required.');
    const deployment = await health.json();
    assert.ok(deployment?.environment === 'staging' && deployment.service === 'teviq-support-ai-backend',
      'The isolated hosted backend is required.');

    const session = await clerk('sessions', 'POST', { user_id: owner.id });
    assert.ok(sessionId.test(session.id || '') && session.user_id === owner.id, 'The exact test session is required.');
    try {
      const { jwt } = await clerk('sessions/' + session.id + '/tokens', 'POST', {});
      try {
        const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
        assert.ok(claims.sub === owner.id && claims.sid === session.id &&
          new URL(claims.iss).hostname.endsWith('.clerk.accounts.dev') &&
          claims.exp > Date.now() / 1000 && claims.exp <= Date.now() / 1000 + 120);
      } catch {
        throw new Error('The bearer must be a short-lived token for the exact test session.');
      }
      const endpoint = backend + '/api/workspace-team/' + brand + '/invitations';
      const headers = { authorization: 'Bearer ' + jwt, origin };
      const readiness = await fetch(endpoint, { headers, redirect: 'error', signal: AbortSignal.timeout(18000) });
      if (!readiness.ok) throw new Error('Hosted invitation readiness returned HTTP ' + readiness.status + '.');
      assert.match(readiness.headers.get('cache-control') || '', /no-store/);
      const scope = await readiness.json();
      assert.ok(Array.isArray(scope?.invitations), 'Expected the hosted invitation list.');
      const sender = scope.emailTestRecipient === undefined ? 'unavailable' :
        scope.emailTestRecipient === recipients[outcome] ? 'ready' : 'recipient_mismatch';
      if (action === 'probe') {
        console.log(JSON.stringify({ brand, outcome, sender, revision: deployment.revision }));
        return;
      }
      assert.equal(sender, 'ready', 'Hosted workspace invitation sender is ' + sender + '.');

      const response = await fetch(endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(18000),
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ email: recipients[outcome], role: 'viewer', delivery: 'email' })
      });
      if (response.status !== 201) {
        const failure = await response.json().catch(() => null);
        const reason = queueErrors.has(failure?.error) ? ' (' + failure.error + ')' : '';
        throw new Error('Hosted invitation queue returned HTTP ' + response.status + reason + '.');
      }
      const result = await response.json();
      assert.ok(result.delivery === 'queued' && invitationId.test(result.invitationId) &&
        !Object.hasOwn(result, 'token'), 'Expected a queued invitation acknowledgement without a credential.');
      assert.match(response.headers.get('cache-control') || '', /no-store/);
      console.log(JSON.stringify({ brand, outcome, invitationId: result.invitationId, revision: deployment.revision }));
    } finally {
      await clerk('sessions/' + session.id + '/revoke', 'POST', {});
    }
    return;
  }

  if (action === 'verify') {
    const invite = fixture?.invitations.find(candidate => candidate.email === recipients[outcome]);
    assert.ok(invite && invite.attempts === 1 && invite.receipts === 1 &&
      !invite.ciphertextPresent && !invite.leased && invitationId.test(invite.providerId),
    'Expected one accepted send, one signed receipt and no retained invitation ciphertext.');
    const evidence = await checkStagingEmailDelivery({
      env, kind: 'workspace-invitation', brandId: brand, eventId: invite.id, expected: outcome
    });
    console.log(JSON.stringify({ ...evidence, brand, providerId: invite.providerId, matchingReceipts: invite.receipts }));
    return;
  }

  if (action === 'cleanup') {
    if (fixture) {
      sql(`
        select id from public.brands where id='${brand}' and brand_name='${label}' for update;
        select o.invitation_id from public.workspace_invitation_email_outbox o
          join public.workspace_team_invitations i on i.id=o.invitation_id where i.brand_id='${brand}' for update of o;
        do $cleanup$ begin
          if not exists(select from public.brands b
              join public.client_workspace_owners c on c.brand_id=b.id
              join public.billing_subscriptions s on s.brand_id=b.id
              where b.id='${brand}' and b.brand_name='${label}' and c.owner_user_id='${owner.id}'
                and c.provisioned_by_user_id='${marker}' and s.consent_version='${consent}'
                and s.provider_subscription_id is null and s.provider_status='cancelled')
            or exists(select from public.workspace_team_members where brand_id='${brand}')
            or exists(select from public.workspace_team_invitations i
              left join public.workspace_invitation_email_outbox o on o.invitation_id=i.id
              where i.brand_id='${brand}' and (i.accepted_at is not null or i.role <> 'viewer'
                or i.email not in ('${recipients.delivered}','${recipients.bounced}')
                or o.lease_until > clock_timestamp())) then
            raise exception 'The isolated fixture has unexpected or active state';
          end if;
        end $cleanup$;
        delete from public.invitation_email_delivery_events
          where invitation_kind='workspace' and recipient in ('${recipients.delivered}','${recipients.bounced}');
        delete from public.workspace_team_invitations where brand_id='${brand}';
        delete from public.workspace_team_member_audit where brand_id='${brand}';
        delete from public.ai_usage_cycles where brand_id='${brand}';
        delete from public.billing_subscriptions where brand_id='${brand}' and consent_version='${consent}';
        delete from public.client_workspace_owners where brand_id='${brand}' and provisioned_by_user_id='${marker}';
        delete from public.brands where id='${brand}' and brand_name='${label}';
      `);
      assert.equal(inspect(), null);
    }
    if (owner) {
      assert.equal(sql(`select exists(select from public.client_workspace_owners where owner_user_id='${owner.id}')
        or exists(select from public.workspace_team_members where user_id='${owner.id}')
        or exists(select from public.platform_team_members where user_id='${owner.id}');`, true), 'f',
      'The synthetic identity still has a team assignment.');
      assert.equal((await clerk('users/' + owner.id, 'DELETE')).deleted, true);
    }
    console.log(JSON.stringify({ brand, removed: true }));
    return;
  }

  console.log(JSON.stringify({ brand, recipients, ...(fixture && { currentSeats: fixture.currentSeats, invitations: fixture.invitations }) }));
}

main().catch(error => {
  console.error('[staging-workspace-invitation-email] ' + (error.name === 'AssertionError' ?
    error.message.split('\n')[0] : error.message));
  process.exitCode = 1;
});
