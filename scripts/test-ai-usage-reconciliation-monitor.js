const assert = require('node:assert/strict');
const { listStaleReservations, parseStaleReservationCursor, recoverFundedGroqReceipts, startAiUsageReconciliationMonitor } =
  require('../services/aiUsageReconciliation.service');

(async () => {
  const now = Date.parse('2026-12-07T12:00:00Z');
  const calls = [];
  const rows = Array.from({ length: 101 }, (_, index) => ({
    id: `d09a0c19-0961-447d-af09-${String(index).padStart(12, "0")}`, brand_id: 'a', status: 'unknown', channel: 'widget',
    created_at: '2026-12-07T11:00:00.123456+00:00'
  }));
  const query = {
    select(...args) { calls.push(['select', ...args]); return this; },
    in(...args) { calls.push(['in', ...args]); return this; },
    lt(...args) { calls.push(['lt', ...args]); return this; },
    or(...args) { calls.push(['or', ...args]); return this; },
    order(...args) { calls.push(['order', ...args]); return this; },
    limit(...args) { calls.push(['limit', ...args]); return Promise.resolve({ data: rows, error: null }); }
  };
  const db = { from(table) { assert.equal(table, 'ai_wallet_reservations'); return query; } };
  const result = await listStaleReservations(db, now);
  assert.equal(result.reservations.length, 100);
  assert.equal(result.more, true);
  assert.deepEqual(calls.find(call => call[0] === 'in'),
    ['in', 'status', ['reserved', 'unknown']]);
  assert.deepEqual(calls.find(call => call[0] === 'lt'),
    ['lt', 'created_at', '2026-12-07T11:55:00.000Z']);

  const after = parseStaleReservationCursor(result.next);
  assert.deepEqual(after, { createdAt: rows[99].created_at, id: rows[99].id });
  assert.equal(parseStaleReservationCursor(['duplicate']), null);
  assert.equal(parseStaleReservationCursor(Buffer.from('2026-12-07T11:00:00Z|),status.eq.settled').toString('base64url')), null);
  assert.deepEqual(calls.filter(call => call[0] === 'order'), [
    ['order', 'created_at', { ascending: true }], ['order', 'id', { ascending: true }]
  ]);

  process.env.NODE_ENV = 'production';
  process.env.AI_FUNDED_USAGE_ENABLED = 'true';
  process.env.AI_WALLET_FOUNDATION_ENABLED = 'true';
  assert.equal(typeof startAiUsageReconciliationMonitor({ db }), 'function');
  assert.equal(calls.length, 6, 'production monitor must remain disabled');
  process.env.NODE_ENV = 'test';
  const originalError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try {
    const stop = startAiUsageReconciliationMonitor({ db, intervalMs: 60000 });
    await new Promise(resolve => setTimeout(resolve, 10));
    stop();
    assert.ok(logged.some(([message]) => message.includes('Stale reservations require reconciliation')));
  } finally {
    console.error = originalError;
  }
  await listStaleReservations(db, now, after);
  assert.deepEqual(calls.findLast(call => call[0] === 'or'),
    ['or', `created_at.gt.${after.createdAt},and(created_at.eq.${after.createdAt},id.gt.${after.id})`]);
  process.env.NODE_ENV = 'staging';
  process.env.SUPABASE_URL = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
  await listStaleReservations(db, now);
  assert.match(calls.findLast(call => call[0] === 'select')[1], /groq_receipt:ai_groq_request_receipts/);
  process.env.SUPABASE_URL = 'https://different-project.supabase.co';
  await listStaleReservations(db, now);
  assert.doesNotMatch(calls.findLast(call => call[0] === 'select')[1], /groq_receipt/);
  const env = {
    NODE_ENV: 'staging', SUPABASE_URL: 'https://eqhuiejxacgjmgrbubgw.supabase.co',
    AI_FUNDED_USAGE_ENABLED: 'true', AI_WALLET_FOUNDATION_ENABLED: 'true', AI_TRIAL_METERING_ENABLED: 'true'
  };
  let recoveredCalls = 0;
  const recoveryDb = { async rpc(name) {
    assert.equal(name, 'recover_funded_groq_receipts');
    recoveredCalls += 1;
    return recoveredCalls === 1
      ? {data:{checked:1,recovered:1,pending:2,errors:0}}
      : {data:{checked:0,recovered:0,pending:2,errors:0}};
  }};
  assert.equal(await recoverFundedGroqReceipts({env:{...env,NODE_ENV:'production'},db:recoveryDb}),null);
  assert.equal(await recoverFundedGroqReceipts({env:{...env,SUPABASE_URL:'https://wrong.supabase.co'},db:recoveryDb}),null);
  assert.deepEqual(await recoverFundedGroqReceipts({env,db:recoveryDb}),{recovered:1,pending:2,errors:0});
  assert.equal(recoveredCalls,2);
  console.log('PASS stale funded reservations are bounded, persisted and monitored only outside production');
})().catch(error => { console.error(error); process.exitCode = 1; });
