const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { PGlite } = require('@electric-sql/pglite');

(async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role;
      create schema teviq_billing_private;
      create table public.brands (id text primary key, is_active boolean default true, owner_id text);
      create function public.workspace_team_role(actor text, brand text) returns text language sql stable
      as $$ select 'owner' from public.brands where id=brand and is_active and owner_id=actor $$;
      insert into public.brands (id, owner_id) values ('alpha', 'owner-a'), ('beta', 'owner-b');
      create table teviq_billing_private.regional_paid_mandates (provider_subscription_id text primary key, brand_id text);
      create table teviq_billing_private.regional_paid_cycles
        (provider_subscription_id text, payment_id text primary key, provider_paid_at timestamptz);
      create table teviq_billing_private.regional_prepaid_orders (id uuid primary key, brand_id text, credit_tokens bigint);
      create table teviq_billing_private.regional_prepaid_credits (order_id uuid primary key, posted_at timestamptz);
      create table teviq_billing_private.regional_renewal_observations
        (id int primary key, paid_payment_id text, failed_invoice_id text, provider_observed_at timestamptz);
      create table public.ai_wallet_usage_alerts (id uuid primary key, brand_id text, kind text, created_at timestamptz);
      create table public.workspace_team_member_audit (id uuid primary key, brand_id text, occurred_at timestamptz);
      create table public.whatsapp_connections
        (phone_number_id text primary key, brand_id text, is_active boolean, updated_at timestamptz);
      create table public.instagram_connections
        (instagram_user_id text primary key, brand_id text, status text, updated_at timestamptz);
    `);
    await db.exec(readFileSync('supabase/migrations/20261226171000_workspace_notification_center.sql', 'utf8'));
    await db.exec(`
      insert into teviq_billing_private.regional_paid_mandates values ('sub_a', 'alpha');
      insert into teviq_billing_private.regional_paid_cycles values ('sub_a', 'pay_a', now());
      insert into teviq_billing_private.regional_renewal_observations values
        (1, 'pay_a', 'inv_failed', now()),
        (2, 'pay_a', 'inv_failed', now()), (3, 'pay_a', null, now());
      insert into teviq_billing_private.regional_prepaid_orders values ('c02cbdf4-62bd-4255-a223-a77fa377712e', 'alpha', 1000000);
      insert into teviq_billing_private.regional_prepaid_credits values ('c02cbdf4-62bd-4255-a223-a77fa377712e', now());
      insert into public.whatsapp_connections values ('qa', 'alpha', true, now());
      update public.whatsapp_connections set updated_at=now() where phone_number_id='qa';
      update public.whatsapp_connections set is_active=false, updated_at=now() where phone_number_id='qa';
      insert into public.instagram_connections values ('qa', 'alpha', 'disconnected', now());
      update public.instagram_connections set status='active', updated_at=now() where instagram_user_id='qa';
      insert into public.workspace_team_member_audit values (gen_random_uuid(), 'alpha', now());
      insert into public.ai_wallet_usage_alerts values (gen_random_uuid(), 'alpha', 'credit_recharge_paid', now());
      select teviq_billing_private.emit_workspace_notification('alpha','trial_credits_carried','charge-a',now(),312345,1312345);
      select teviq_billing_private.emit_workspace_notification('alpha','trial_credits_carried','charge-a',now(),1,1000001);
      select teviq_billing_private.emit_workspace_notification('beta','trial_activated','trial-b',now());
      select teviq_billing_private.emit_workspace_notification('alpha','trial_expired','trial-a',now()+interval '1 hour');
    `);
    const query = async (sql, args = []) => (await db.query(sql, args)).rows[0].result;
    const read = (brand, actor, before = null) => query('select public.read_workspace_notification_center($1,$2,$3) as result', [brand, actor, before]);
    const mark = (brand, actor, id, value = true) => query('select public.set_workspace_notification_read($1,$2,$3,$4) as result', [brand, actor, id, value]);
    const alpha = await read('alpha', 'owner-a');
    assert.equal(alpha.unread, 9);
    assert.equal(alpha.events.filter(event => event.kind === 'payment_failed').length, 1);
    const carried = alpha.events.find(event => event.kind === 'trial_credits_carried');
    assert.equal(carried.creditTokens, 312345);
    assert.equal(carried.totalTokens, 1312345);
    assert.equal('source_key' in carried, false);
    assert.equal(await read('alpha', 'owner-b'), null);
    assert.equal(await mark('beta', 'owner-b', carried.id), false);
    assert.equal(await read('beta', 'owner-b', carried.id), null);
    assert.equal(await mark('alpha', 'owner-a', carried.id), true);
    assert.equal((await read('alpha', 'owner-a')).unread, 8);
    assert.equal(await mark('alpha', 'owner-a', carried.id, false), true);
    assert.equal((await read('alpha', 'owner-a')).unread, 9);
    assert.equal(await mark('alpha', 'owner-a', null), true);
    const scheduledUnread = await query(`select not exists (
      select from teviq_billing_private.workspace_notification_reads r
      join teviq_billing_private.workspace_notifications n on n.id=r.notification_id
      where n.kind='trial_expired'
    ) as result`);
    assert.equal(scheduledUnread, true);
    assert.equal((await read('alpha', 'owner-a')).unread, 0);
    assert.equal((await read('beta', 'owner-b')).unread, 1);
    await db.exec(`
      select teviq_billing_private.emit_workspace_notification('alpha','trial_low_balance','usage:'||i,now(),300)
      from generate_series(1,25) i;
    `);
    const recent = await read('alpha', 'owner-a');
    const earlier = await read('alpha', 'owner-a', recent.next);
    assert.equal(recent.unread, 25);
    assert.equal(recent.events.length, 20);
    assert.equal(earlier.events.length, 14);
    assert.equal(new Set([...recent.events, ...earlier.events].map(event => event.id)).size, 34);
    await db.exec("update public.brands set owner_id='owner-new' where id='alpha'");
    assert.equal(await read('alpha', 'owner-a'), null);
    assert.equal(await mark('alpha', 'owner-a', null), false);
    assert.equal((await read('alpha', 'owner-new')).unread, 34);
    assert.equal(await query(`select has_function_privilege('anon','public.read_workspace_notification_center(text,text,bigint)','execute')
      or has_function_privilege('authenticated','public.set_workspace_notification_read(text,text,bigint,boolean)','execute') as result`), false);
    assert.equal(await query(`select has_function_privilege('service_role','public.read_workspace_notification_center(text,text,bigint)','execute') as result`), true);
    console.log('PASS notification event sources, replay, tenant fences, member role change, read states and pagination.');
  } finally {
    await db.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
