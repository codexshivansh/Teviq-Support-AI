const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { resolve } = require('node:path');
const { isDeepStrictEqual, parseArgs } = require('node:util');
const { stagingConnection } = require('./test-staging-team-sql');

const backend = 'https://teviq-support-ai-staging.onrender.com';
const qaBrand = 'teviq-billing-qa-e6904ffba856';
const site = 'https://teviq-in-git-staging-teviq-ai.vercel.app';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function read(sql, { caFile, brand, requestId }) {
  const result = spawnSync('psql', [
    '-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1', '-v', 'brand=' + brand, '-v', 'request=' + requestId
  ], {
    input: "begin read only; set local statement_timeout='10s';\n" + sql + '\nrollback;',
    env: { ...stagingConnection(), PGSSLMODE: 'verify-full', PGSSLROOTCERT: resolve(caFile) },
    encoding: 'utf8', timeout: 25000
  });
  assert.equal(result.status, 0, 'Could not read the isolated staging evidence over verified TLS.');
  return JSON.parse(result.stdout);
}

const readiness = `
  select jsonb_build_object(
    'verifiedBusiness', exists(select from public.billing_verified_business_workspaces where brand_id=:'brand'),
    'fundedCreditCycle', exists(
      select from public.billing_subscriptions s
      join public.ai_usage_cycles c on c.brand_id=s.brand_id and c.subscription_id=s.id
      where s.brand_id=:'brand' and s.plan_version='credit-subscription-inr-v1'
        and c.period_start<=now() and c.period_end>now()
        and c.included_allowance>c.included_used+c.included_reserved
        and not (s.review_required or s.renewal_charge_review_required or s.subscription_refund_review_required)
        and public.billing_channel_allowed(s.brand_id,'widget')
    ),
    'hasSpendablePrepaid', exists(
      select from public.spendable_purchased_credit_lots(:'brand') where available_units>0 or held_units>0
    ),
    'existingRequest', exists(select from teviq_billing_private.widget_chat_operations where request_id=:'request'::uuid)
  );`;

const operationEvidence = `
  with operations as (
    select id,brand_id,customer_id,response_status,response
    from teviq_billing_private.widget_chat_operations where brand_id=:'brand' and request_id=:'request'::uuid
  ), requests as (
    select r.id,r.status,r.max_tokens,r.actual_tokens,r.included_tokens_used,r.prepaid_tokens_used,
      r.chat_attempt,r.chat_origin,r.credit_reserved_subpaise,
      coalesce(e.status='completed' and e.total_tokens=r.actual_tokens,false) as daily_matches,
      coalesce(g.http_status=200 and g.completion_id is not null and g.total_tokens=r.actual_tokens,false) as receipt_matches
    from operations o
    join public.ai_wallet_reservations r on r.chat_operation_id=o.id and r.brand_id=o.brand_id and r.channel='widget'
    left join public.ai_usage_events e on e.id=r.id and e.brand_id=r.brand_id and e.channel=r.channel
    left join public.ai_groq_request_receipts g on g.reservation_id=r.id
  )
  select jsonb_build_object(
    'operations',(select count(*) from operations),
    'cachedReply',exists(select from operations where response_status=200 and response->>'source'='groq'
      and not (response ? 'sessionToken')),
    'transcriptReplies',(select count(*) from public.chat_logs l
      join operations o on l.id=o.id and l.brand_id=o.brand_id and l.customer_id=o.customer_id
      where l.channel='widget' and l.source='groq' and l.reply is not null),
    'requests',coalesce((select jsonb_agg(to_jsonb(r) order by r.id) from requests r),'[]'::jsonb)
  );`;

function request(path, body) {
  return fetch(backend + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', Origin: site },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(80000)
  });
}

async function checkRevision(expected) {
  const response = await request('/health');
  assert.ok(response.ok, 'Isolated Render health check failed.');
  const health = await response.json();
  assert.ok(health.ok && health.environment === 'staging' && health.service === 'teviq-support-ai-backend'
    && health.revision === expected, 'Unexpected Render staging revision.');
}

async function main() {
  const { values } = parseArgs({ options: {
    'ca-file': { type: 'string' }, revision: { type: 'string' }, brand: { type: 'string', default: qaBrand },
    'request-id': { type: 'string' }, run: { type: 'boolean', default: false },
    inspect: { type: 'boolean', default: false }
  } });
  const { brand, revision, run, inspect } = values;
  const requestId = values['request-id'] || randomUUID();
  assert.ok(values['ca-file'] && /^[a-f0-9]{40}$/.test(revision || ''),
    'Supply the isolated CA file and full expected Render staging revision.');
  assert.ok(/^teviq-billing-qa-[a-f0-9]{12}$/.test(brand), 'Use an isolated Teviq Billing QA workspace.');
  assert.ok(!(run && inspect), 'Choose either a funded run or read-only inspection.');
  assert.ok(uuid.test(requestId) && (!(run || inspect) || values['request-id']),
    'A funded run or read-only inspection requires an explicit v4 request UUID.');
  const scope = { caFile: values['ca-file'], brand, requestId };
  await checkRevision(revision);
  if (inspect) {
    const { requests, ...evidence } = read(operationEvidence, scope);
    console.log(JSON.stringify({ ...evidence,
      requests: requests.map(row => ({ status: row.status, receiptMatches: row.receipt_matches }))
    }));
    return;
  }
  const preflight = read(readiness, scope);
  const response = await request('/api/chat/session', { brandId: brand });
  const session = await response.json();
  const sessionAvailable = response.ok && typeof session.sessionToken === 'string'
    && Date.parse(session.expiresAt) > Date.now() + 300000;
  console.log(JSON.stringify({ ...preflight, widgetSessionStatus: response.status, sessionAvailable }));
  if (!run) return;
  assert.ok(preflight.verifiedBusiness && preflight.fundedCreditCycle && !preflight.hasSpendablePrepaid
    && !preflight.existingRequest && sessionAvailable,
  'Use an eligible included-credit-only QA workspace, a fresh request and an active widget session.');

  console.log('Starting one funded Website operation with QA request ' + requestId + '.');
  const original = { brandId: brand, sessionToken: session.sessionToken, requestId,
    message: 'Where can I find the warranty policy, and what details should I keep ready to get help?' };
  const first = await request('/api/chat', original);
  const reply = await first.json();
  assert.ok(first.status === 200 && reply.source === 'groq' && reply.reply && reply.warnings?.length === 0,
    'The first response did not return a completed Groq answer. Inspect the exact operation before any retry.');
  const proof = read(operationEvidence, scope);
  const [attempt] = proof.requests;
  assert.ok(proof.operations === 1 && proof.cachedReply && proof.transcriptReplies === 1 && proof.requests.length === 1
    && attempt.status === 'settled' && attempt.chat_attempt === 1 && attempt.chat_origin === 'customer'
    && attempt.actual_tokens > 0 && attempt.actual_tokens <= attempt.max_tokens
    && attempt.included_tokens_used === attempt.actual_tokens && attempt.prepaid_tokens_used === 0
    && attempt.credit_reserved_subpaise === 0 && attempt.daily_matches && attempt.receipt_matches,
  'Expected one included-credit settlement with matching daily usage, transcript and provider evidence.');

  const replays = await Promise.all([request('/api/chat', original), request('/api/chat', original)]);
  for (const replay of replays) {
    assert.ok(replay.status === 200 && isDeepStrictEqual(await replay.json(), reply), 'Replay changed the original answer.');
  }
  const conflict = await request('/api/chat', { ...original, message: 'Where is the shipping policy?' });
  assert.ok(conflict.status === 409 && (await conflict.json()).error === 'widget_request_conflict',
    'A changed message reused the same request identity.');
  assert.ok(isDeepStrictEqual(read(operationEvidence, scope), proof), 'Replay changed the funded settlement or transcript.');
  await checkRevision(revision);
  console.log('PASS identical hosted replays, one exact included-credit settlement and no prepaid debit.');
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
