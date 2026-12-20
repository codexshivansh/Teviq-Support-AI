const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { stagingConnection } = require('./test-staging-team-sql');

const env = stagingConnection();
const args = ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose'];
const tag = randomBytes(12).toString('hex');
const owner = 'user_QaDelegationRaceOwner' + tag;
const delegate = 'user_QaDelegationRaceMember' + tag;
const targets = [1, 2].map(index => ({
  user: 'user_QaDelegationRaceRecipient' + index + tag,
  email: 'qa-delegate-race-' + index + '-' + tag + '@example.invalid',
  hash: randomBytes(32).toString('hex')
}));
const targetIds = targets.map(target => "'" + target.user + "'").join(',');

function query(sql, expectLock = false) {
  const result = spawnSync('psql', args, { input: sql, env, encoding: 'utf8', timeout: 18000 });
  if (result.error) throw result.error;
  const errors = result.stderr.replaceAll(env.PGPASSWORD, '[redacted]').trim();
  if (expectLock) {
    assert.notEqual(result.status, 0, 'Concurrent invitation mutation did not wait on the held authority.');
    assert.match(errors, /55P03/);
  } else if (result.status !== 0) {
    throw new Error(errors || 'Isolated PostgreSQL check failed.');
  }
  return result.stdout.trim();
}

async function order(first, second, expectedSecond) {
  const holder = spawn('psql', args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => holder.once('close', resolve));
  let output = '';
  let readyTimeout;
  try {
    await new Promise((resolve, reject) => {
      readyTimeout = setTimeout(() => reject(new Error('First invitation mutation did not confirm its held transaction.')), 15000);
      holder.once('error', reject);
      holder.stdin.once('error', reject);
      holder.stderr.setEncoding('utf8').once('data', error => reject(new Error(error.replaceAll(env.PGPASSWORD, '[redacted]'))));
      holder.stdout.setEncoding('utf8').on('data', chunk => {
        output += chunk;
        if (/^t\ndelegation_lock_ready/m.test(output)) resolve();
      });
      holder.stdin.write(`begin; set local statement_timeout='15s'; set local idle_in_transaction_session_timeout='35s';
        set local role service_role;
        ${first}
        select 'delegation_lock_ready';\n`);
    });
    query(second, true);
    holder.stdin.end('commit;\n');
    assert.equal(await closed, 0);
    assert.equal(query(second), expectedSecond);
  } finally {
    clearTimeout(readyTimeout);
    if (!holder.stdin.writableEnded) holder.stdin.end('rollback;\n');
    await closed;
  }
}

async function main() {
  query(`insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
    values ('${owner}','platform_owner','active','${owner}','${tag}',statement_timestamp()),
      ('${delegate}','cofounder_admin','active','${owner}','${tag}',statement_timestamp());`);
  try {
    for (const [index, target] of targets.entries()) {
      const delegation = query(`select public.grant_platform_invitation_delegation
        ('${owner}','${delegate}','support_staff',now()+interval '30 minutes');`);
      assert.match(delegation, /^[a-f0-9-]{36}$/);
      const invitation = query(`select public.reserve_platform_team_invitation
        ('${delegate}','${target.email}','support_staff','${target.hash}',null);`);
      assert.match(invitation, /^[a-f0-9-]{36}$/);
      const revoke = `select public.revoke_platform_invitation_delegation('${owner}','${delegate}','${delegation}');`;
      const accept = `select public.accept_platform_team_invitation('${target.user}',array['${target.email}'],'${target.hash}');`;
      if (index === 0) await order(revoke, accept, 'f');
      else await order(accept, revoke, 't');
      assert.equal(query(`select count(*) from public.platform_team_members where user_id='${target.user}'
        and role='support_staff' and verification_reference='platform-invitation:${invitation}';`), String(index));
      assert.equal(query(accept), 'f');
    }
    console.log('PASS concurrent revoke and acceptance serialize in both orders without replay or role changes.');
  } finally {
    query(`begin;
      delete from public.platform_team_invitation_audit where invitation_id in (
        select id from public.platform_team_invitations where invited_by='${delegate}');
      delete from public.platform_team_invitations where invited_by='${delegate}';
      delete from public.platform_invitation_delegations where member_id='${delegate}' and granted_by='${owner}';
      delete from public.platform_team_members where user_id in ('${owner}','${delegate}',${targetIds});
      commit;`);
    assert.equal(query(`select count(*) from public.platform_team_members
      where user_id in ('${owner}','${delegate}',${targetIds});`), '0');
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
