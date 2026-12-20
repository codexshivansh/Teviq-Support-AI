const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { stagingConnection } = require('./test-staging-team-sql');

const env = stagingConnection();
const args = ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose'];
const suffix = randomUUID().replaceAll('-', '');
const brand = 'qa-recharge-transfer-' + suffix;
const owner = brand + '-owner';
const nominee = brand + '-nominee';
const recharge = randomUUID();
const transfer = randomUUID();
const order = 'order_' + suffix;
const payment = 'pay_' + suffix;
const dispute = 'disp_' + suffix;

function query(input, lockTimeoutExpected = false) {
  const result = spawnSync('psql', args, { input, encoding: 'utf8', env, timeout: 25000 });
  if (result.error) throw result.error;
  if (lockTimeoutExpected) {
    assert.notEqual(result.status, 0, 'Transfer did not wait for the recharge dispute');
    assert.match(result.stderr, /55P03/);
  } else if (result.status !== 0) {
    throw Error(result.stderr.trim());
  }
  return result.stdout.trim();
}

async function holdTransaction(statement, finish) {
  const holder = spawn('psql', args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => holder.once('close', resolve));
  let output = '';
  let readyTimeout;

  try {
    await new Promise((resolve, reject) => {
      readyTimeout = setTimeout(() => reject(Error('Fixture transaction did not reach its lock')), 15000);
      holder.once('error', reject);
      holder.stdin.once('error', reject);
      holder.stderr.setEncoding('utf8').once('data', error => reject(Error(error)));
      holder.stdout.setEncoding('utf8').on('data', chunk => {
        output += chunk;
        if (output.includes('transfer_lock_ready')) resolve();
      });
      holder.stdin.write(`begin;
        set local statement_timeout='14s';
        set local idle_in_transaction_session_timeout='35s';
        ${statement}
        select 'transfer_lock_ready';\n`);
    });
    holder.stdin.end(await finish(output) + ';\n');
    assert.equal(await closed, 0);
  } finally {
    clearTimeout(readyTimeout);
    if (!holder.stdin.writableEnded) holder.stdin.end('rollback;\n');
    await closed;
  }
}

function seedTransfer() {
  query(`begin;
    insert into public.brands(id,brand_name,brand_category,support_language,is_active)
      values ('${brand}','Transfer wallet dispute QA','fashion','English',true);
    insert into public.client_workspace_owners(brand_id,owner_user_id,provisioned_by_user_id)
      values ('${brand}','${owner}','${brand}-provisioner');
    insert into public.workspace_team_members(brand_id,user_id,role,status)
      values ('${brand}','${nominee}','agent','active');
    insert into public.workspace_ownership_transfer_requests(id,brand_id,owner_user_id,recipient_user_id,created_at,expires_at)
      values ('${transfer}','${brand}','${owner}','${nominee}',now(),now()+interval '10 minutes');
    commit;`);
}

function insertSubscription(status) {
  return `insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,
      amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,provider_status,last_checked_at)
      values (gen_random_uuid(),'${brand}','${owner}','starter-test-v1','plan_Fixture','sub_${suffix}',
        99900,'INR','["widget"]',30,30000,'fixture','${status}',now());`;
}

async function verifyRechargeDispute() {
  query(`begin;
    ${insertSubscription('cancelled')}
    insert into public.ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,tax_paise,total_paise,
      currency,provider_order_id,provider_payment_id,status,paid_at)
      values ('${recharge}','${brand}','${owner}',10000,1800,11800,'INR','${order}','${payment}','paid',now());
    insert into public.ai_credit_accounts(brand_id,available_subpaise) values ('${brand}',100000000);
    commit;`);
  const fingerprint = query(`select public.workspace_transfer_billing_snapshot('${brand}','${owner}')->>'fingerprint';`);
  assert.match(fingerprint, /^[0-9a-f]{64}$/);

  for (const [finish, expected] of [['rollback', 'accepted'], ['commit', 'billing_handoff_required']]) {
    const checkedAt = new Date(Date.now() - 1000).toISOString();
    const acceptance = `select public.accept_workspace_ownership_transfer('${brand}','${nominee}','${transfer}',
      '${fingerprint}','${checkedAt}');`;
    await holdTransaction(`set local role service_role;
      select public.record_verified_wallet_recharge_dispute('${recharge}','${order}','${payment}',
        '${dispute}',11800,11800,'INR','open','chargeback',0);`, async output => {
      assert.match(output, /^recorded\s/m);
      query(`begin; set local lock_timeout='1100ms'; set local role service_role; ${acceptance} rollback;`, true);
      return finish;
    });
    assert.equal(query('begin; set local role service_role; ' + acceptance + ' rollback;'), expected);
  }
  assert.equal(query(`select owner_user_id from public.client_workspace_owners where brand_id='${brand}';`), owner);
  assert.equal(query(`select available_subpaise from public.ai_credit_accounts where brand_id='${brand}';`), '100000000');
  assert.equal(query(`select accepted_at is null from public.workspace_ownership_transfer_requests where id='${transfer}';`), 't');
}

async function verifyFirstSubscription() {
  const application = 'qa-transfer-' + suffix;
  let acceptance;
  let output = '';
  try {
    await holdTransaction(`select id from public.brands where id='${brand}' for update;
      ${insertSubscription('active')}`, async () => {
      const reader = spawn('psql', args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
      acceptance = new Promise((resolve, reject) => {
        reader.once('error', reject);
        reader.stdin.once('error', reject);
        reader.once('close', resolve);
      });
      reader.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
      reader.stderr.setEncoding('utf8').on('data', chunk => { output += chunk; });
      reader.stdin.end(`begin; set local statement_timeout='20s';
        set local application_name='${application}';
        set local role service_role;
        select public.accept_workspace_ownership_transfer('${brand}','${nominee}','${transfer}',null,null);
        rollback;`);
      for (let attempt = 0; attempt < 9; attempt++) {
        const waiting = query(`select exists(select from pg_stat_activity
          where application_name='${application}' and wait_event_type='Lock');`);
        if (waiting === 't') return 'commit';
        await new Promise(resolve => setTimeout(resolve, 150));
      }
      throw Error('Transfer did not wait for the first subscription transaction');
    });
    assert.equal(await acceptance, 0, output);
    assert.equal(output.trim(), 'billing_handoff_required');
    assert.equal(query(`select owner_user_id from public.client_workspace_owners where brand_id='${brand}';`), owner);
  } finally {
    if (acceptance) await acceptance;
  }
}

function cleanFixture() {
  query(`begin; set local lock_timeout='4s';
    delete from public.ai_wallet_recharge_dispute_observations where provider_dispute_id='${dispute}';
    delete from public.ai_wallet_recharge_disputes where provider_dispute_id='${dispute}';
    delete from public.ai_credit_accounts where brand_id='${brand}';
    delete from public.ai_wallet_recharges where id='${recharge}' and brand_id='${brand}';
    delete from public.workspace_ownership_transfer_requests where id='${transfer}' and brand_id='${brand}';
    delete from public.workspace_team_members where brand_id='${brand}';
    delete from public.client_workspace_owners where brand_id='${brand}';
    delete from public.billing_subscriptions where brand_id='${brand}';
    delete from public.brands where id='${brand}';
    commit;`);
}

async function main() {
  for (const verify of [verifyRechargeDispute, verifyFirstSubscription]) {
    seedTransfer();
    try {
      await verify();
    } finally {
      cleanFixture();
    }
  }
  console.log('PASS workspace transfer waits for recharge disputes and requires fresh handoff after first subscription creation.');
}

main().catch(error => {
  console.error(error.message.replaceAll(env.PGPASSWORD, '[redacted]'));
  process.exitCode = 1;
});
