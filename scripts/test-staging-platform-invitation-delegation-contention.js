const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { parseArgs } = require('node:util');
const { stagingConnection } = require('./test-staging-team-sql');

const { values } = parseArgs({ options: { 'ca-file': { type: 'string' }, candidate: { type: 'boolean' } } });
const migration = values.candidate ? readFileSync(join(__dirname, '../supabase/migrations',
  '20261221045003_recheck_platform_invitation_expiry_after_membership_insert.sql'), 'utf8') : '';
const env = stagingConnection();
if (values['ca-file']) {
  env.PGSSLMODE = 'verify-full';
  env.PGSSLROOTCERT = resolve(values['ca-file']);
}
const args = ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose'];
const tag = randomBytes(12).toString('hex');
const owner = 'user_QaDelegationRaceOwner' + tag;
const delegate = 'user_QaDelegationRaceMember' + tag;
const targets = [1, 2, 3, 4, 5].map(index => ({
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

async function holdTransaction(first, afterLock) {
  const holder = spawn('psql', args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => holder.once('close', resolve));
  let output = '';
  let readyTimeout;
  try {
    const { transcript, blocker } = await new Promise((resolve, reject) => {
      readyTimeout = setTimeout(() => reject(new Error('First invitation mutation did not confirm its held transaction.')), 15000);
      holder.once('error', reject);
      holder.stdin.once('error', reject);
      holder.stderr.setEncoding('utf8').once('data', error => reject(new Error(error.replaceAll(env.PGPASSWORD, '[redacted]'))));
      holder.stdout.setEncoding('utf8').on('data', chunk => {
        output += chunk;
        const ready = /delegation_lock_ready:(\d+)\n/.exec(output);
        if (ready) resolve({ transcript: output, blocker: Number(ready[1]) });
      });
      holder.stdin.write(`begin; set local statement_timeout='15s'; set local idle_in_transaction_session_timeout='35s';
        ${first}
        select 'delegation_lock_ready:'||pg_backend_pid();\n`);
    });
    holder.stdin.end(await afterLock({ transcript, blocker }));
    assert.equal(await closed, 0);
  } finally {
    clearTimeout(readyTimeout);
    if (!holder.stdin.writableEnded) holder.stdin.end('rollback;\n');
    await closed;
  }
}

async function order(first, second, expectedSecond) {
  await holdTransaction(`set local role service_role; ${first}`, ({ transcript }) => {
    assert.equal(transcript.split('\n')[0], 't');
    query(second, true);
    return 'commit;\n';
  });
  assert.equal(query(second), expectedSecond);
}

async function assertExpiryWhilstBlocked(target, delegation, invitation, accept, lockOutbox) {
  const application = 'qa-invite-expiry-' + target.user.slice(-32);
  const deadline = delegation
    ? `select expires_at from public.platform_invitation_delegations where id='${delegation}'`
    : `select expires_at from public.platform_team_invitations where id='${invitation}'`;
  let attempt;
  let output = '';
  const lock = lockOutbox
    ? `select 1 from public.platform_invitation_email_outbox where invitation_id='${invitation}' for update;`
    : `insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
       values ('${target.user}','support_staff','active','${owner}','${tag}',clock_timestamp());`;
  if (lockOutbox) query(`insert into public.platform_invitation_email_outbox(invitation_id,state)
    values ('${invitation}','needs_review');`);
  try {
    await holdTransaction(lock, async ({ blocker }) => {
      const expiry = delegation
        ? `update public.platform_invitation_delegations set expires_at=clock_timestamp()+interval '4 seconds' where id='${delegation}';`
        : `with deadline as (select clock_timestamp()+interval '4 seconds' as at)
          update public.platform_team_invitations set expires_at=at, created_at=at-interval '48 hours'
          from deadline where id='${invitation}';`;
      query(expiry);
      const worker = spawn('psql', args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
      attempt = new Promise(resolve => {
        worker.once('close', resolve);
        worker.once('error', error => { output += error.code; });
      });
      worker.stdin.on('error', () => {});
      worker.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
      worker.stderr.setEncoding('utf8').on('data', chunk => { output += chunk.replaceAll(env.PGPASSWORD, '[redacted]'); });
      worker.stdin.end(`begin; set local statement_timeout='10s'; set local application_name='${application}';
        ${migration}
        set local role service_role; ${accept}
        reset role;
        select (select count(*) from public.platform_team_members where user_id='${target.user}'),
          (select count(*) from public.platform_team_invitation_audit where invitation_id='${invitation}'
            and action='platform.invitation.accepted'),
          (select accepted_at is null from public.platform_team_invitations where id='${invitation}'),
          (select count(*) from public.platform_invitation_email_outbox where invitation_id='${invitation}');
        rollback;`);
      for (let index = 0; index < 8; index++) {
        if (query(`select exists(select from pg_stat_activity where application_name='${application}'
          and ${blocker}=any(pg_blocking_pids(pid)));`) === 't') {
          return `select pg_sleep(greatest(0,extract(epoch from (${deadline})-clock_timestamp()))+0.05);
            rollback;\n`;
        }
        await delay(80);
      }
      throw new Error('Invitation acceptance did not wait for the fixture lock.');
    });
    assert.equal(await attempt, 0, output);
    assert.equal(output.trim(), `f\n0|0|t|${lockOutbox ? 1 : 0}`);
  } finally {
    if (attempt) await attempt;
  }
}

async function main() {
  query(`insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
    values ('${owner}','platform_owner','active','${owner}','${tag}',statement_timestamp()),
      ('${delegate}','cofounder_admin','active','${owner}','${tag}',statement_timestamp());`);
  try {
    for (const [index, target] of targets.entries()) {
      const inviter = index >= 3 ? owner : delegate;
      const delegation = inviter === delegate ? query(`select public.grant_platform_invitation_delegation
        ('${owner}','${delegate}','support_staff',now()+interval '30 minutes');`) : null;
      if (inviter === delegate) assert.match(delegation, /^[a-f0-9-]{36}$/);
      const invitation = query(`select public.reserve_platform_team_invitation
        ('${inviter}','${target.email}','support_staff','${target.hash}',null);`);
      assert.match(invitation, /^[a-f0-9-]{36}$/);
      const revoke = `select public.revoke_platform_invitation_delegation('${owner}','${delegate}','${delegation}');`;
      const accept = `select public.accept_platform_team_invitation('${target.user}',array['${target.email}'],'${target.hash}');`;
      if (index >= 2) {
        await assertExpiryWhilstBlocked(target, delegation, invitation, accept, index === 4);
        assert.equal(query(accept), 'f');
        continue;
      }
      if (index === 0) await order(revoke, accept, 'f');
      else await order(accept, revoke, 't');
      assert.equal(query(`select count(*) from public.platform_team_members where user_id='${target.user}'
        and role='support_staff' and verification_reference='platform-invitation:${invitation}';`), String(index));
      assert.equal(query(accept), 'f');
    }
    console.log('PASS both revocation orders, expiry during membership and outbox contention, and fixture cleanup.');
  } finally {
    query(`begin;
      delete from public.platform_team_invitation_audit where invitation_id in (
        select id from public.platform_team_invitations where invited_by in ('${delegate}','${owner}'));
      delete from public.platform_invitation_email_outbox where invitation_id in (
        select id from public.platform_team_invitations where invited_by in ('${delegate}','${owner}'));
      delete from public.platform_team_invitations where invited_by in ('${delegate}','${owner}');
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
