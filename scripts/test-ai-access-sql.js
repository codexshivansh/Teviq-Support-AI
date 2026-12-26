const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
(async () => {
  const db = new PGlite();
  try {
    await db.exec("create role anon; create role authenticated; create role service_role; create table brands(id text primary key); insert into brands values ('a'),('b'),('missing'),('teviq');");
    for (const file of ['0027_add_ai_trial_usage.sql','0031_add_ai_access_modes.sql','0037_add_internal_ai_access.sql']) {
      await db.exec(fs.readFileSync(path.join(__dirname, '../supabase/migrations', file), 'utf8'));
    }
    const reserve = async (brand='a', tokens=100, global=10000, channel='widget') => {
      const id = randomUUID();
      const result = await db.query('select reserve_ai_usage($1,$2,$3,$4,$5,$6) as result', [id,brand,channel,'model',tokens,global]);
      return { id, result: result.rows[0].result };
    };
    assert.equal((await reserve('missing')).result, 'access_unconfigured');
    await db.exec("insert into ai_trial_limits(brand_id,enabled,access_mode,starts_at,ends_at,max_calls_per_day,max_tokens_per_day) values ('a',true,'trial',now()-interval '1 day',now()+interval '2 days',1,1000),('b',false,'disabled',now()-interval '1 day',now()+interval '2 days',10,1000)");
    assert.equal((await reserve('b')).result, 'access_disabled');
    const contenders = await Promise.all(Array.from({length: 12}, (_, i) => reserve('a',100,10000,i%2 ? 'instagram' : 'whatsapp')));
    assert.equal(contenders.filter(x=>x.result==='allowed').length,1, 'last allowance assigned once across channels');
    assert.equal(contenders.filter(x=>x.result==='brand_limit').length,11);
    const first = contenders.find(x=>x.result==='allowed');
    await db.query('select finish_ai_usage($1,null,null,null)',[first.id]);
    const unknown = (await db.query('select status,total_tokens from ai_usage_events where id=$1',[first.id])).rows[0];
    assert.deepEqual(unknown,{status:'unknown',total_tokens:100});
    assert.equal((await reserve()).result,'brand_limit','unknown provider usage does not release capacity');
    await db.exec("update ai_usage_events set usage_day=(now() at time zone 'Asia/Kolkata')::date-1");
    assert.equal((await reserve('a',200,150)).result,'global_limit');
    assert.equal((await reserve('a',1001)).result,'brand_limit');
    assert.equal((await reserve()).result,'allowed','prior India calendar day does not consume today');
    await db.exec("update ai_trial_limits set ends_at=now()-interval '1 second' where brand_id='a'");
    assert.equal((await reserve()).result,'trial_inactive');
    await db.exec("update ai_trial_limits set access_mode='paid' where brand_id='a'");
    assert.equal((await reserve()).result,'paid_access_inactive');
    await db.exec("update ai_trial_limits set starts_at=now()+interval '1 hour',ends_at=now()+interval '1 day' where brand_id='a'");
    assert.equal((await reserve()).result,'paid_access_inactive');
    await db.exec("update ai_trial_limits set starts_at=now()-interval '1 hour',max_calls_per_day=2 where brand_id='a'");
    assert.equal((await reserve()).result,'allowed');
    await assert.rejects(reserve('a',100,10000,'forged'));
    const { parseAccessSettings } = require('../services/aiAccessSettings.service');
    const config = { enabled:true, accessMode:'internal', noCap:true, maxCallsPerDay:1, maxTokensPerDay:1 };
    assert.throws(()=>parseAccessSettings('a',config));
    assert.throws(()=>parseAccessSettings('teviq',{...config,accessMode:'paid'}));
    assert.equal(parseAccessSettings('teviq',config).ends_at,null);
    await assert.rejects(db.exec("update ai_trial_limits set access_mode='internal',starts_at=null,ends_at=null where brand_id='a'"));
    await assert.rejects(db.exec("update ai_trial_limits set no_cap=true where brand_id='a'"));
    await db.exec("insert into ai_trial_limits(brand_id,enabled,access_mode,no_cap,max_calls_per_day,max_tokens_per_day) values ('teviq',true,'internal',false,1,1000)");
    assert.equal((await reserve('teviq')).result,'allowed');
    assert.equal((await reserve('teviq')).result,'brand_limit');
    await db.exec("update ai_trial_limits set no_cap=true where brand_id='teviq'");
    assert.equal((await reserve('teviq',20000,1)).result,'allowed','Internal no cap ignores both software caps but records usage');
    assert.ok((await db.query("select count(*)::int as n from ai_usage_events where brand_id='teviq'")).rows[0].n >= 2);
    await db.exec("update ai_trial_limits set enabled=false where brand_id='teviq'");
    assert.equal((await reserve('teviq')).result,'access_disabled');
    await db.exec('set role authenticated');
    await assert.rejects(reserve());
    await db.exec('reset role');
    await db.exec(`
      create schema teviq_billing_private;
      create table teviq_billing_private.regional_trials (brand_id text, owner_id text, expires_at timestamptz, cost_cap_microrupees bigint);
      create table client_workspace_owners (brand_id text, owner_user_id text);
      create table fixture_memberships (brand text, actor text);
      create function public.workspace_team_read_allowed(text,text,text) returns boolean
        language sql stable as $$select $3='analytics.read' and exists(select from public.fixture_memberships where (brand,actor)=($1,$2))$$;
      insert into fixture_memberships values ('a','owner-a'),('b','owner-b');
      insert into client_workspace_owners values ('a','owner-a');
      insert into teviq_billing_private.regional_trials values ('a','owner-a','2026-12-27T12:00:00Z',30000000);
      update ai_usage_events set status='completed',prompt_tokens=500,completion_tokens=734,total_tokens=1234 where id='${first.id}';
      update ai_usage_events set usage_day=(now() at time zone 'Asia/Kolkata')::date where id='${first.id}';
    `);
    const migrations = file => fs.readFileSync(path.join(__dirname, '../supabase/migrations', file), 'utf8');
    await db.exec(migrations('20261220180000_project_customer_credit_balance_and_usage.sql').split('create function public.read_customer_credit_balance')[0]);
    await db.exec(migrations('20261226201500_project_customer_ai_usage_credits.sql'));
    const readCustomer = async (brand, actor) =>
      (await db.query('select public.read_customer_workspace_ai_usage($1,$2) as report', [brand, actor])).rows[0].report;
    await db.exec('set role service_role');
    const customerReport = await readCustomer('a', 'owner-a');
    assert.deepEqual(Object.keys(customerReport).sort(), ['creditsConsumed', 'day', 'trialExpiresAt']);
    assert.equal(customerReport.creditsConsumed, '1.234', 'reserved and unknown usage is excluded');
    assert.equal(Date.parse(customerReport.trialExpiresAt), Date.parse('2026-12-27T12:00:00Z'));
    assert.equal(await readCustomer('b', 'owner-a'), null);
    assert.equal(await readCustomer('a', 'owner-b'), null);
    await db.exec("reset role; delete from fixture_memberships where actor='owner-a'; set role service_role");
    assert.equal(await readCustomer('a', 'owner-a'), null);
    for (const role of ['anon', 'authenticated']) {
      await db.exec(`reset role; set role ${role}`);
      await assert.rejects(readCustomer('a', 'owner-a'), /permission denied/);
    }
    await db.exec('reset role');
    console.log('PASS access modes, expiry, daily boundary, shared caps, unknown usage and RPC permissions (embedded SQL; hosted contention still required)');
  } finally { await db.close(); }
})().catch(error=>{ console.error(error); process.exitCode=1; });
