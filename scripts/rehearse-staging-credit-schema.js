const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { parseArgs } = require('node:util');
const { readStagingPlan } = require('./check-staging-migration-plan');
const { stagingConnection } = require('./test-staging-team-sql');

const expectedVersions = [
  '20261220173500', '20261220175000', '20261220175500', '20261220180000', '20261220181500',
  '20261220200000', '20261220203000', '20261220210000', '20261220220000', '20261220223000', '20261220230000'
];
const originalCheckpoint = '20261220172000';
const foundationCheckpoint = '20261220220000';
const fixtureGroups = [
  ['test-workspace-funded-channel-send.sql'],
  ['test-single-plan-credit-trial.sql','test-credit-conversation-analytics.sql'],
  ['test-single-plan-paid-cycle.sql'],
  ['test-credit-paid-daily-safety.sql'],
  ['test-credit-cycle-spending.sql'],
  ['test-credit-notifications.sql'],
  ['test-credit-subscription-notices.sql']
];

function transactionBody(sql, name, fixture = false) {
  const wrapped = fixture && /^begin;\s*[\s\S]*\srollback;\s*$/i.test(sql);
  const body = wrapped ? sql.replace(/^begin;/i, '').replace(/rollback;\s*$/i, '') : sql;
  if (/^\s*(?:(?:begin|start\s+transaction|commit|end\s+transaction|rollback|prepare\s+transaction)\b[^\n]*;|\\)/im.test(body)) {
    throw new Error(`Unexpected transaction or psql control in ${name}.`);
  }
  return body;
}

// Compare all existing values in billing and entitlement tables, excluding only
// new columns. Digests and row identifiers never leave the staging transaction.
const preservedTables = {
  billing_subscriptions: ['credit_trial_units','credit_paid_daily_safety_units'],
  billing_subscription_payments: [],
  billing_mandate_replacements: [],
  billing_orders: [],
  billing_paid_upgrade_intents: [],
  ai_trial_limits: [],
  ai_credit_accounts: [],
  ai_credit_ledger: [],
  ai_usage_cycles: [],
  ai_usage_events: [],
  ai_usage_funding_corrections: ['returned_credit_units'],
  ai_wallet_reservations: ['purchased_units_reserved','chat_operation_id','chat_origin','chat_attempt'],
  ai_wallet_recharges: ['credit_price_version','credit_units','credit_tax_bps'],
  ai_wallet_usage_alerts: ['credit_recharge_id','credit_subscription_id','credit_mandate_id','credit_billing_boundary','credit_failed_invoice_id'],
  ai_wallet_alert_emails: [],
  ai_wallet_auto_topup_consents: [],
  ai_wallet_auto_topup_registrations: [],
  ai_wallet_auto_topup_reservations: [],
  channel_message_inbox: ['reply_operation_id'],
  client_workspace_owners: []
};
const snapshot = Object.entries(preservedTables).map(([table, columns]) => {
  const exclusion = columns.length ? ` - array[${columns.map(column => `'${column}'`).join(',')}]` : '';
  return `select '${table}' as name, count(*) as rows,
    sha256(convert_to(coalesce(string_agg(row_text,E'\\n' order by row_text collate "C"),''),'UTF8')) as digest
    from (select (to_jsonb(row_data)${exclusion})::text as row_text from public.${table} row_data) projected`;
}).join('\nunion all\n');
const channelAccess = `
  select b.id, c.channel,
    public.billing_automated_channel_access(b.id,c.channel,1) as admission,
    public.billing_automated_channel_access(b.id,c.channel,null) as delivery
  from public.brands b
  cross join (values ('widget'),('whatsapp'),('instagram')) as c(channel)
`;

function rehearse(connection, plan) {
  const { currentVersion, pending } = plan.report;
  const foundationInstalled = currentVersion === foundationCheckpoint;
  const expectedPending = foundationInstalled ? expectedVersions.slice(9) : expectedVersions;
  if ((!foundationInstalled && currentVersion !== originalCheckpoint) ||
    JSON.stringify(pending.map(file => file.split('_')[0])) !== JSON.stringify(expectedPending)) {
    throw new Error('The pending migrations or installed predecessor differ from the approved credit schema package.');
  }
  const projectedByName = new Map(plan.projected.map(file => [file.name,file.bytes]));
  const migrationSql = pending.map(name => {
    const sql = transactionBody(projectedByName.get(name).toString('utf8'),name);
    return `\\echo Rehearsing ${name}\n${sql}`;
  });
  const fixtureSql = fixtureGroups.map(group => {
    const scripts = group.map(name => {
      const sql = transactionBody(readFileSync(join(__dirname,name),'utf8'),name,true);
      return `\\echo Running ${name}\n${sql}`;
    });
    return ['savepoint credit_fixture;', ...scripts,
      'rollback to savepoint credit_fixture; release savepoint credit_fixture;'].join('\n');
  });
  const result = spawnSync('psql',['-X','-w','-qAt','-v','ON_ERROR_STOP=1','-v','VERBOSITY=verbose'],{
    input:[
      `begin isolation level repeatable read;
      set local lock_timeout='3s';
      set local statement_timeout='20s';
      do $gate$ begin
        -- Match the existing admission and claim lock order relative to DDL.
        -- Rehearsal leaves active staging work to its current workers.
        if not pg_try_advisory_xact_lock(71224701) or not pg_try_advisory_xact_lock(628041) then
          raise exception using errcode='55P03', message='Staging AI admission or channel claim is in flight';
        end if;
        if exists (select from public.channel_message_inbox e
          where (e.status in ('processing','sending') and e.lease_until<now())
            or ((e.status='pending' or (e.status='ready' and e.lease_until<now()))
              and not exists (select from public.channel_message_inbox older
                where older.channel=e.channel and older.account_id=e.account_id
                  and older.customer_id=e.customer_id and older.id<e.id
                  and older.status not in ('sent','resolved')))) then
          raise exception using errcode='55006', message='Existing channel inbox work needs its normal worker';
        end if;
      end $gate$;`,
      `create temporary table credit_before on commit drop as ${snapshot};`,
      `create temporary table access_before on commit drop as ${channelAccess};`,
      ...migrationSql,
      `create temporary table credit_after on commit drop as ${snapshot};
      create temporary table access_after on commit drop as ${channelAccess};
      do $check$ begin
        if exists (select * from credit_before except select * from credit_after) then
          raise exception 'A credit migration changed legacy workspace, billing or usage evidence';
        end if;
        if exists (select * from access_before except select * from access_after) then
          raise exception 'The credit schema changed legacy automation or delivery decisions';
        end if;
        if exists (select from public.ai_credit_unit_ledger) or exists (select from public.ai_purchased_credit_lots) then
          raise exception 'The schema package opened a purchased-credit balance';
        end if;
      end $check$;
      \\echo Verified legacy row preservation across ${Object.keys(preservedTables).length} tables and channel access`,
      ...fixtureSql,
      "rollback;",
      `begin read only;
      select case when (to_regprocedure('public.customer_credit_trial_status(text,text)') is not null)=${foundationInstalled}
        and (to_regclass('public.ai_credit_unit_ledger') is not null)=${foundationInstalled}
        and (to_regclass('teviq_billing_private.widget_chat_operations') is not null)=${foundationInstalled}
        and to_regclass('public.credit_billing_notification_preferences') is null
        and not exists(select from public.brands where id='credit-trial-qa')
        then 'rollback_verified' else 'rollback_failed' end;
      rollback;`
    ].join('\n'),
    env:connection,encoding:'utf8',timeout:120000
  });
  const steps = result.stdout?.split('\n').filter(line => /^(?:Rehearsing |Running |Verified legacy )/.test(line)) ?? [];
  if (result.status!==0 || !result.stdout?.trimEnd().endsWith('\nrollback_verified')) {
    const diagnostic = result.stderr ?? '';
    const state = /ERROR:\s+([0-9A-Z]{5})/.exec(diagnostic)?.[1];
    const cycle = [...diagnostic.matchAll(/Process \d+ waits for ([a-zA-Z]+Lock) on (relation|advisory lock|transaction|tuple)/g)]
      .map(([,lock,resource])=>`${lock} on ${resource}`);
    const context = /PL\/pgSQL function ([a-zA-Z_][a-zA-Z0-9_.]*)\([^\n]*\) line \d+ at/.exec(diagnostic)?.[1];
    const message = /ERROR:\s+[0-9A-Z]{5}:\s+([^\n]+)/.exec(diagnostic)?.[1];
    const knownAssertions = fixtureSql.flatMap(sql => [...sql.matchAll(/raise exception '([^'%\n]+)'/gi)].map(([,assertion])=>assertion));
    const assertion = knownAssertions.includes(message) ? ` Fixture assertion: ${message}.` : '';
    throw new Error(`The isolated rollback rehearsal failed after ${steps.at(-1) ?? 'opening its transaction'}${state ? ` (SQLSTATE ${state})` : ''}.${context ? ` Routine ${context}.` : ''}${cycle.length ? ` Locks ${cycle.join(', ')}.` : ''}${assertion}`);
  }
  return steps;
}

try {
  const { values } = parseArgs({ options: { 'ca-file': { type:'string' } } });
  if (!values['ca-file']) throw new Error('Supply --ca-file for the isolated Supabase project.');
  const connection = {
    ...stagingConnection(),PGSSLMODE:'verify-full',PGSSLROOTCERT:resolve(values['ca-file'])
  };
  const plan = readStagingPlan(connection);
  const steps = rehearse(connection,plan);
  const after = readStagingPlan(connection);
  if (JSON.stringify(after.report)!==JSON.stringify(plan.report)) throw new Error('Staging migration history changed during the rehearsal.');
  for (const step of steps) console.log(step);
  console.log(`Verified rollback of ${plan.report.pending.length} migrations and ${fixtureGroups.flat().length} acceptance fixtures. Staging migration history is unchanged.`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
