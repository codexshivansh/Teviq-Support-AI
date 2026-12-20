const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { stagingConnection } = require('./test-staging-team-sql');

const env = stagingConnection();
const args = ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose'];
const tag = randomUUID().replaceAll('-', '');
const owner = 'user_QaWalletRefundRaceOwner' + tag;
const delegate = 'user_QaWalletRefundRaceDelegate' + tag;

function query(sql, waitsForLock = false) {
  const result = spawnSync('psql', args, { input: sql, env, encoding: 'utf8', timeout: 20000 });
  if (result.error) throw result.error;
  const errors = result.stderr.replaceAll(env.PGPASSWORD, '[redacted]').trim();
  if (waitsForLock) {
    assert.notEqual(result.status, 0, 'The competing operation did not wait for the authority lock.');
    assert.match(errors, /55P03/);
  } else if (result.status !== 0) {
    throw new Error(errors || 'Isolated PostgreSQL check failed.');
  }
  return result.stdout.trim();
}

async function assertOrder(first, firstResult, second, secondResult) {
  const holder = spawn('psql', args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => holder.once('close', resolve));
  let timer;
  try {
    await new Promise((resolve, reject) => {
      let output = '';
      timer = setTimeout(() => reject(new Error('The first wallet refund transaction did not report readiness.')), 15000);
      holder.once('error', reject);
      holder.stdin.once('error', reject);
      holder.stderr.setEncoding('utf8').once('data', error => reject(new Error(error.replaceAll(env.PGPASSWORD, '[redacted]'))));
      holder.stdout.setEncoding('utf8').on('data', chunk => {
        output += chunk;
        if (output.includes(firstResult + '\nrefund_lock_ready\n')) resolve();
      });
      holder.stdin.write(`begin; set local statement_timeout='15s'; set local idle_in_transaction_session_timeout='40s';
        set local role service_role;
        ${first}
        select 'refund_lock_ready';\n`);
    });
    query(second, true);
    holder.stdin.end('commit;\n');
    assert.equal(await closed, 0);
    assert.equal(query(second), secondResult);
  } finally {
    clearTimeout(timer);
    if (!holder.stdin.writableEnded) holder.stdin.end('rollback;\n');
    await closed;
  }
}

async function main() {
  const brands = [1, 2].map(index => 'qa-refund-contention-' + tag + '-' + index);
  query(`insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
    values ('${owner}','platform_owner','active','${owner}','${tag}',now()),
           ('${delegate}','cofounder_admin','active','${owner}','${tag}',now());`);
  try {
    for (const [index, brand] of brands.entries()) {
      const scope = randomUUID();
      const recharge = randomUUID();
      const order = 'order_' + tag + index;
      const payment = 'pay_' + tag + index;
      const refund = 'rfnd_' + tag + index;
      const delegation = query(`begin;
        insert into public.brands(id,brand_name,brand_category,support_language,is_active)
          values ('${brand}','QA refund contention','fashion','English',true);
        insert into public.platform_team_workspace_scopes(id,user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
          values ('${scope}','${delegate}','${brand}','${owner}','${tag}',now(),now()+interval '1 hour');
        insert into public.ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,tax_paise,total_paise,provider_order_id,status)
          values ('${recharge}','${brand}','${tag}',10000,1800,11800,'${order}','order_created');
        select public.post_verified_wallet_recharge('${recharge}','${brand}','${order}','${payment}',11800,'INR');
        select public.set_platform_wallet_refund_delegation('${owner}','${scope}','${brand}',true);
        select id from public.platform_wallet_refund_delegations where scope_id='${scope}';
        commit;`).split('\n').at(-1);
      assert.match(delegation, /^[a-f0-9-]{36}$/);
      const revoke = `select public.set_platform_wallet_refund_delegation('${owner}','${scope}','${brand}',false);`;
      const reconcile = `select public.recover_scoped_wallet_recharge_refund('${delegate}','${brand}','${delegation}',
        '${recharge}','${order}','${payment}','INR',11800,array['${refund}'],array[11800::bigint]);`;
      if (index === 0) await assertOrder(revoke, 't', reconcile, 'wallet_refund_permission_required');
      else await assertOrder(reconcile, 'reversed', revoke, 't');
      assert.equal(query(reconcile), 'wallet_refund_permission_required');
      const result = query(`select available_subpaise,(select count(*) from public.platform_wallet_refund_activity
        where recharge_id='${recharge}' and action='credit_reversed') from public.ai_credit_accounts where brand_id='${brand}';`);
      assert.equal(result, index === 0 ? '100000000|0' : '0|1');
    }
  } finally {
    const list = brands.map(brand => "'" + brand + "'").join(',');
    query(`begin;
      delete from public.platform_wallet_refund_activity where actor_user_id='${delegate}';
      delete from public.platform_wallet_refund_delegations where granted_by='${owner}';
      delete from public.platform_team_workspace_scopes where user_id='${delegate}' and brand_id in (${list});
      delete from public.ai_wallet_refund_events where recharge_id in (
        select id from public.ai_wallet_recharges where brand_id in (${list}));
      delete from public.ai_wallet_recharge_refund_reversals where recharge_id in (
        select id from public.ai_wallet_recharges where brand_id in (${list}));
      delete from public.ai_credit_ledger where brand_id in (${list});
      delete from public.ai_credit_accounts where brand_id in (${list});
      delete from public.ai_wallet_recharges where brand_id in (${list});
      delete from public.ai_wallet_usage_alerts where brand_id in (${list});
      delete from public.brands where id in (${list});
      delete from public.platform_team_members where user_id in ('${owner}','${delegate}');
      commit;`);
    assert.equal(query(`select count(*) from public.brands where id in (${list});`), '0');
  }
  console.log('PASS refund and revocation serialize in both orders, with one exact reversal and fixture cleanup.');
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
