const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { parseArgs } = require('node:util');
const { parse } = require('dotenv');
const { checkStagingEmailDelivery } = require('./check-staging-email-delivery');
const { stagingConnection } = require('./test-staging-team-sql');

const clerkInstance = 'ins_3FpCZAHvYPBc3Gjm4EY0qltvale';
const consent = 'staging-resend-qa-v1';
const subjectId = /^user_[A-Za-z0-9]+$/;

async function main() {
  const { values } = parseArgs({ options: {
    action: { type: 'string', default: 'inspect' },
    kind: { type: 'string' },
    outcome: { type: 'string' },
    run: { type: 'string' },
    'ca-file': { type: 'string' }
  } });
  const { action, kind, outcome, run } = values;
  if (!['inspect', 'prepare', 'verify', 'cleanup'].includes(action) ||
      !['delivered', 'bounced'].includes(outcome) || !/^[a-f0-9]{12}$/.test(run || '') || !values['ca-file']) {
    throw new Error('Supply --action, --outcome delivered or bounced, --run with 12 hex characters, and --ca-file.');
  }
  if (kind !== undefined && (action !== 'verify' || !['wallet', 'member'].includes(kind))) {
    throw new Error('--kind wallet or member is available only with --action verify.');
  }
  const env = parse(readFileSync(join(__dirname, '../.env.staging')));
  const connection = stagingConnection(env);
  connection.PGSSLMODE = 'verify-full';
  connection.PGSSLROOTCERT = resolve(values['ca-file']);
  assert.match(env.CLERK_SECRET_KEY || '', /^sk_test_[A-Za-z0-9]+$/);
  const brand = 'qa-resend-' + outcome + '-' + run;
  const fixtureMarker = 'system:' + brand;
  const recipient = outcome + '+teviq-' + run + '@resend.dev';
  const label = 'Resend simulator ' + outcome + ' ' + run;

  async function clerk(path, method = 'GET', body) {
    const response = await fetch(new URL('/v1/' + path, 'https://api.clerk.com'), {
      method, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error',
      headers: { authorization: 'Bearer ' + env.CLERK_SECRET_KEY, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error('Clerk Development returned HTTP ' + response.status + '.');
    return response.json();
  }

  function sql(text, readOnly = false) {
    const result = spawnSync('psql', ['-XqwAt', '-v', 'ON_ERROR_STOP=1'], {
      env: connection,
      input: (readOnly ? 'begin read only;' : 'begin;') +
        "\nset local statement_timeout='10s'; set local lock_timeout='3s';\n" + text + '\ncommit;',
      encoding: 'utf8', timeout: 25000
    });
    if (result.status !== 0) {
      const message = result.stderr?.replaceAll(connection.PGPASSWORD, '[redacted]').split('\n')[0];
      throw new Error(message || 'Isolated staging fixture transaction failed.');
    }
    return result.stdout.trim();
  }

  function inspect() {
    const row = sql(`
      select jsonb_build_object(
        'marked', b.brand_name='${label}' and c.provisioned_by_user_id='${fixtureMarker}' and
          s.consent_version='${consent}' and s.owner_user_id=c.owner_user_id
          and s.provider_subscription_id is null and s.paid_until is null,
        'user',c.owner_user_id,
        'wallet',(select jsonb_agg(jsonb_build_object('id',a.id,'status',j.status,
          'attempts',j.attempt_count,'reason',j.last_error,'lease',j.lease_until,
          'matchingReceipts',(select count(*) from public.ai_wallet_alert_delivery_events e
            where e.alert_id=j.alert_id and e.provider_email_id=j.provider_email_id
              and e.event_type='${outcome}' and j.delivery_recipient='${recipient}')))
          from public.ai_wallet_usage_alerts a join public.ai_wallet_alert_emails j on j.alert_id=a.id
          where a.brand_id=b.id and j.brand_id=b.id),
        'member',(select jsonb_agg(jsonb_build_object('id',event_id,'status',state,'attempts',attempts,
          'expectedRecipient',recipient_user_id=c.owner_user_id,'lease',lease_until,
          'matchingReceipts',(select count(*) from public.workspace_member_email_delivery_events e
            where e.outbox_event_id=j.event_id and e.provider_email_id=j.provider_id
              and e.event_type='${outcome}' and j.delivery_recipient='${recipient}')))
          from public.workspace_member_email_outbox j where j.brand_id=b.id)
      )
      from public.brands b left join public.client_workspace_owners c on c.brand_id=b.id
      left join public.billing_subscriptions s on s.brand_id=b.id where b.id='${brand}';
    `, true);
    if (!row) return null;
    const fixture = JSON.parse(row);
    if (fixture.marked !== true || !subjectId.test(fixture.user || '') ||
        fixture.wallet?.length !== 1 || fixture.member?.length !== 1 || fixture.member[0].expectedRecipient !== true) {
      throw new Error('The workspace does not match the exact isolated email fixture.');
    }
    return fixture;
  }

  const instance = await clerk('instance');
  assert.deepEqual([instance.id, instance.environment_type], [clerkInstance, 'development']);
  const found = await clerk('users?' + new URLSearchParams({ email_address: recipient, limit: '2' }));
  assert.ok(Array.isArray(found) && found.length <= 1, 'Expected at most one isolated simulator identity.');
  let user = found[0];
  let fixture = inspect();
  if (action === 'prepare' && !fixture && !user) {
    user = await clerk('users', 'POST', {
      email_address: [recipient], skip_password_requirement: true, external_id: brand
    });
  }
  if (user) {
    const email = user.email_addresses?.find(entry => entry.id === user.primary_email_address_id);
    if (!subjectId.test(user.id || '') || user.external_id !== brand || email?.email_address !== recipient ||
        email?.verification?.status !== 'verified' || user.banned || user.locked) {
      throw new Error('Clerk identity does not match the verified staging simulator recipient.');
    }
  }
  if (fixture && fixture.user !== user?.id) throw new Error('The Clerk user and staged owner claim differ.');

  if (action === 'prepare' && !fixture) {
    sql(`
      insert into public.brands(id,brand_name,brand_category,support_language,is_active)
        values ('${brand}','${label}','fashion','English',true);
      insert into public.client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id)
        values ('${user.id}','${brand}','${fixtureMarker}');
      insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,amount_paise,
        currency,features,max_calls_per_day,max_tokens_per_day,consent_version,provider_status,cancelled_at)
        values (gen_random_uuid(),'${brand}','${user.id}','starter-test-v1','fixture',99900,'INR','["widget"]',
          30,30000,'${consent}','cancelled',clock_timestamp());
      insert into public.ai_credit_accounts(brand_id) values ('${brand}');
      insert into public.ai_wallet_usage_alerts(brand_id,kind) values ('${brand}','low_prepaid');
      insert into public.workspace_team_member_audit(brand_id,actor_user_id,member_user_id,previous_status,new_status,occurred_at)
        values ('${brand}','system:billing_seat_reconciliation','${user.id}','active','suspended',clock_timestamp());
    `);
    fixture = inspect();
    assert.ok(fixture, 'The staging outbox entries were not prepared.');
  }

  if (action === 'verify') {
    if (!fixture) throw new Error('Prepare the exact staging email fixture first.');
    const kinds = kind ? [kind] : ['wallet', 'member'];
    const results = await Promise.all(kinds.map(async emailKind => {
      const row = fixture[emailKind][0];
      const result = await checkStagingEmailDelivery({
        env, kind: emailKind, brandId: brand, eventId: row.id, expected: outcome
      });
      assert.equal(row.matchingReceipts, 1, `Expected exactly one bound ${emailKind} ${outcome} receipt.`);
      assert.equal(result.attempts, 1, `Expected exactly one ${emailKind} send attempt.`);
      return { ...result, matchingReceipts: row.matchingReceipts };
    }));
    console.log(JSON.stringify({ brand, recipient, results }, null, 2));
    return;
  }

  if (action === 'cleanup') {
    if (fixture) {
      sql(`
        select id from public.brands where id='${brand}' and brand_name='${label}' for update;
        select alert_id from public.ai_wallet_alert_emails where brand_id='${brand}' for update;
        select event_id from public.workspace_member_email_outbox where brand_id='${brand}' for update;
        do $cleanup$ begin
          if exists(select from public.ai_wallet_alert_emails where brand_id='${brand}' and lease_until>clock_timestamp())
            or exists(select from public.workspace_member_email_outbox where brand_id='${brand}' and lease_until>clock_timestamp())
          then raise exception 'Wait for both fixture email leases to finish before cleanup'; end if;
        end $cleanup$;
        delete from public.workspace_team_member_audit where brand_id='${brand}';
        delete from public.ai_wallet_usage_alerts where brand_id='${brand}';
        delete from public.ai_credit_accounts where brand_id='${brand}';
        delete from public.billing_subscriptions where brand_id='${brand}' and consent_version='${consent}';
        delete from public.client_workspace_owners where brand_id='${brand}' and provisioned_by_user_id='${fixtureMarker}';
        delete from public.brands where id='${brand}' and brand_name='${label}';
      `);
      assert.equal(inspect(), null);
    }
    if (user) {
      assert.equal(sql(`select exists(select from public.client_workspace_owners where owner_user_id='${user.id}')
        or exists(select from public.workspace_team_members where user_id='${user.id}');`, true), 'f',
      'The fixture subject still has a workspace assignment.');
      assert.equal((await clerk('users/' + user.id, 'DELETE')).deleted, true);
    }
    console.log(JSON.stringify({ brand, removed: true }));
    return;
  }

  console.log(JSON.stringify({ brand, recipient, ...fixture }, null, 2));
}

main().catch(error => {
  console.error('[staging-resend-simulator]', error.message);
  process.exitCode = 1;
});
