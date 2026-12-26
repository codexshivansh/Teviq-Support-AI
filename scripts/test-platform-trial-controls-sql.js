const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { randomUUID } = require("node:crypto");
const { PGlite } = require("@electric-sql/pglite");

const migration = name => readFileSync(`supabase/migrations/${name}`, "utf8");

async function main() {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create schema teviq_billing_private;
      create table brands(id text primary key,brand_name text,is_active boolean default true);
      create table platform_team_members(user_id text primary key,role text,status text,verified_at timestamptz);
      create table platform_team_workspace_scopes(id uuid primary key default gen_random_uuid(),user_id text,brand_id text,
        revoked_at timestamptz,granted_at timestamptz,expires_at timestamptz);
      create table billing_verified_businesses(id uuid primary key,trial_consumed_at timestamptz,trial_subscription_id uuid);
      create table billing_subscriptions(brand_id text);
      create table ai_trial_limits(brand_id text,enabled boolean);
      create table ai_usage_events(id uuid primary key);
      create table groq_list_rate_versions(id uuid primary key);
      create table client_workspace_owners(brand_id text, owner_user_id text);
      create table teviq_billing_private.regional_credit_contract_reservations(request_id uuid primary key,brand_id text,
        workspace_owner_id text,business_id uuid,currency text,terms jsonb);
      create table teviq_billing_private.regional_paid_mandate_reviews(id uuid primary key);
      create table teviq_billing_private.regional_mandate_setup_claims(brand_id text);
      create table teviq_billing_private.regional_paid_mandates(provider_subscription_id text primary key,brand_id text,currency text);
      create table teviq_billing_private.regional_paid_cycles(provider_subscription_id text,currency text,provider_paid_at timestamptz);
      create function public.resolve_reviewed_workspace_billing_market(text,text) returns jsonb language sql as
        $$select case when $1 in ('scoped-india','scoped-pilot','scoped-conversion','other-tenant','teviq-billing-qa-5b5960340dba') then '{}'::jsonb end$$;
      insert into platform_team_members values ('admin','platform_owner','active',now()),('support','support_staff','active',now());
    `);
    const lock = migration("20261220022302_fence_platform_manual_wallet_refund_reversals.sql").split(
      "create function public.record_verified_wallet_refund_as_platform_owner("
    )[0];
    await db.exec(lock);
    await db.exec(migration("20261226152000_unified_regional_trials.sql"));
    await db.exec(migration("20261226163000_add_scoped_platform_trial_controls.sql"));
    const scalar = async (sql, values = []) => (await db.query(sql, values)).rows[0]?.result;
    const grant = async (brand, id, until) => scalar(
      "select grant_platform_regional_trial_pilot('admin',$1,$2,$3,'Approved scoped pilot') result", [brand,id,until]
    );
    const adjust = async (brand, action, tokens, cost, oldTokens, oldCost) => scalar(
      "select adjust_platform_regional_trial('admin',$1,$2,'Operator reason',$3,$4,$5,$6) result",
      [brand,action,tokens,cost,oldTokens,oldCost]
    );
    const page = () => scalar("select list_platform_regional_trials('admin',null) result");
    for (const brand of ["scoped-india","scoped-pilot","scoped-conversion","other-tenant"]) {
      const business = randomUUID();
      await db.query("insert into brands(id,brand_name) values($1,$1)", [brand]);
      await db.query("insert into client_workspace_owners values($1,'verified-owner')", [brand]);
      await db.query("insert into billing_verified_businesses(id) values($1)", [business]);
      await db.query(`insert into teviq_billing_private.regional_credit_contract_reservations
        (request_id,brand_id,workspace_owner_id,business_id,currency)
        values(gen_random_uuid(),$1,'verified-owner',$2,'INR')`, [brand,business]);
      if (brand !== "other-tenant") await db.query(`insert into platform_team_workspace_scopes
        (user_id,brand_id,granted_at,expires_at) values('admin',$1,now()-interval '1 hour',now()+interval '1 hour')`, [brand]);
    }
    const until = new Date(Date.now() + 3600000).toISOString();
    const id = randomUUID();
    assert.equal(await grant("other-tenant", randomUUID(), until), "denied");
    assert.equal(await grant("scoped-india", id, until), "granted");
    assert.equal(await grant("scoped-india", id, until), "already_granted");
    assert.equal(await grant("scoped-conversion", randomUUID(), until), "granted");
    assert.equal((await page()).length, 2);
    assert.equal(await scalar("select list_platform_regional_trials('support',null) result"), null);

    const hold = randomUUID();
    await db.query("insert into ai_usage_events values($1)", [hold]);
    await db.query(`insert into teviq_billing_private.regional_trial_holds
      (reservation_id,trial_id,operation_id,worker_id,max_tokens,held_cost_microrupees,usd_to_inr,input_picousd,
        output_picousd,cached_input_picousd,dispatch_before)
      values($1,$2,gen_random_uuid(),gen_random_uuid(),10000,1000000,90,1,1,1,now()+interval '5 minutes')`, [hold,id]);
    assert.equal((await page()).find(item => item.brandId === "scoped-india").heldTokens, 10000);
    assert.equal(await adjust("scoped-india","adjust_caps",9999,1200000,500000,30000000), "cap_below_usage");
    assert.equal(await adjust("scoped-india","adjust_caps",12000,999999,500000,30000000), "cap_below_usage");
    assert.equal(await adjust("scoped-india","adjust_caps",12000,1200000,500000,30000000), "updated");
    assert.equal(await adjust("scoped-india","adjust_caps",15000,1300000,500000,30000000), "changed");
    assert.equal(await adjust("scoped-india","suspend",null,null,null,null), "updated");
    assert.equal(await adjust("scoped-india","suspend",null,null,null,null), "unchanged");
    const suspended = (await page()).find(item => item.brandId === "scoped-india");
    assert.equal(suspended.state, "suspended");
    assert.equal(suspended.tokenCap, 12000);
    assert.equal(Date.parse(suspended.expiresAt), Date.parse(until));
    assert.equal(suspended.heldTokens, 10000);

    await db.exec("alter table teviq_billing_private.regional_paid_mandates disable trigger activate_reviewed_regional_trial");
    await db.exec(`insert into teviq_billing_private.regional_paid_mandates values ('sub_fixture','scoped-conversion','INR');
      insert into teviq_billing_private.regional_paid_cycles values ('sub_fixture','INR',clock_timestamp())`);
    assert.equal((await page()).find(item => item.brandId === "scoped-conversion").state, "converted");
    assert.equal(await adjust("scoped-conversion","suspend",null,null,null,null), "unavailable");

    assert.deepEqual(await scalar(`select jsonb_agg(action order by action) result
      from teviq_billing_private.platform_trial_audit where brand_id='scoped-india'`), ["adjust_caps","grant_pilot","suspend"]);
    await db.exec("update platform_team_workspace_scopes set revoked_at=now() where brand_id='scoped-india'");
    assert.equal((await page()).some(item => item.brandId === "scoped-india"), false);
    assert.equal(await adjust("scoped-india","suspend",null,null,null,null), "denied");
    assert.equal(await scalar(`select has_function_privilege('authenticated','list_platform_regional_trials(text,text)','execute') result`), false);
    assert.equal(await scalar(`select has_table_privilege('service_role','teviq_billing_private.platform_trial_audit','insert') result`), false);
    await db.exec(migration("20261226195000_delegate_isolated_qa_trial_controls.sql"));
    await db.exec(`
      insert into public.brands(id,brand_name) values ('teviq-billing-qa-5b5960340dba','Synthetic QA');
      insert into public.client_workspace_owners values ('teviq-billing-qa-5b5960340dba','qa-owner');
      with business as (insert into public.billing_verified_businesses(id) values(gen_random_uuid()) returning id)
      insert into teviq_billing_private.regional_credit_contract_reservations
        (request_id,brand_id,workspace_owner_id,business_id,currency)
        select gen_random_uuid(),'teviq-billing-qa-5b5960340dba','qa-owner',id,'INR' from business;
    `);
    const issue=(issuer,recipient)=>scalar("select public.issue_qa_trial_delegation($1,$2,'Reviewed isolated QA') result",[issuer,recipient]);
    assert.equal(await issue("admin","admin"),null);
    assert.equal(await issue("support","qa-owner"),null);
    assert.equal(await issue("admin","verified-owner"),null);
    const qaScope=await issue("admin","qa-owner");
    assert.match(qaScope,/^[0-9a-f-]{36}$/);
    assert.equal(await issue("admin","qa-owner"),qaScope);
    assert.equal(await scalar("select public.issue_qa_trial_delegation('admin','qa-owner','Second concurrent review') result"),null);
    assert.equal(await scalar(`select extract(epoch from expires_at-granted_at)=5400 result
      from teviq_billing_private.qa_trial_delegations where id=$1`,[qaScope]),true);
    const qaAction=(actor,action,{trial=null,end=null,tokens=null,cost=null,oldTokens=null,oldCost=null}={})=>scalar(
      "select public.apply_qa_trial_delegation($1,$2,$3,'QA verification',$4,$5,$6,$7,$8,$9) result",
      [actor,qaScope,action,trial,end,tokens,cost,oldTokens,oldCost]);
    assert.equal(await qaAction("verified-owner","read"),null);
    assert.equal(await scalar("select list_platform_regional_trials('qa-owner',null) result"),null);
    assert.equal((await qaAction("qa-owner","read")).trial,null);
    const qaTrial=randomUUID();
    assert.equal((await qaAction("qa-owner","grant_pilot",{trial:qaTrial,end:new Date(Date.now()+3*3600000)})).status,"invalid");
    const qaEnd=new Date(Date.now()+20*60000);
    assert.equal((await qaAction("qa-owner","grant_pilot",{trial:qaTrial,end:qaEnd})).status,"granted");
    assert.equal((await qaAction("qa-owner","grant_pilot",{trial:qaTrial,end:qaEnd})).status,"already_granted");
    assert.equal((await qaAction("qa-owner","read")).trial.tokenCap,500000);
    assert.equal((await qaAction("qa-owner","read")).trial.costCapMicrorupees,30000000);
    assert.equal((await qaAction("qa-owner","adjust_caps",{tokens:500001,cost:30000000})).status,"invalid");
    assert.equal((await qaAction("qa-owner","adjust_caps",{tokens:480000,cost:28000000,oldTokens:500000,oldCost:30000000})).status,"updated");
    assert.equal((await qaAction("qa-owner","read")).trial.tokenCap,480000);
    assert.deepEqual(await scalar("select jsonb_agg(action order by action) result from teviq_billing_private.qa_trial_delegation_audit"),
      ["adjust_caps","grant_pilot"]);
    assert.equal(await scalar("select count(*)::int result from public.platform_team_workspace_scopes where user_id='qa-owner'"),0);
    assert.equal(await scalar("select public.revoke_qa_trial_delegation('admin',$1) result",[qaScope]),true);
    assert.equal(await qaAction("qa-owner","read"),null);
    assert.equal(await issue("admin","qa-owner"),null);
    await db.exec(`insert into teviq_billing_private.qa_trial_delegations
      (id,brand_id,grantor_id,delegate_id,review_reference,granted_at,expires_at)
      values (gen_random_uuid(), 'teviq-billing-qa-5b5960340dba','admin','qa-owner','Expiry fixture',
        now()-interval '2 hours',now()-interval '30 minutes')`);
    const expired=await scalar("select id result from teviq_billing_private.qa_trial_delegations where review_reference='Expiry fixture'");
    assert.equal(await scalar("select public.apply_qa_trial_delegation('qa-owner',$1,'read',null,null,null,null,null,null,null) result",[expired]),null);
    assert.equal(await scalar("select has_function_privilege('authenticated','issue_qa_trial_delegation(text,text,text)','execute') result"),false);
    console.log("PASS QA trial-only delegation, non-self grant, pilot defaults, cap audit, revocation and automatic expiry.");
  } finally {
    await db.close();
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
