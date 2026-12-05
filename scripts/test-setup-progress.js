const assert = require('node:assert/strict');
const fs = require('node:fs');
const { PGlite } = require('@electric-sql/pglite');

(async () => {
  const db = new PGlite();
  try {
    await db.exec("create role anon; create role authenticated; create role service_role; create table public.brands(id text primary key); insert into public.brands values('client'),('other'); create table public.chat_logs(brand_id text, channel text, source text, is_fallback boolean, escalated boolean, reply text, created_at timestamptz default now());");
    await db.exec(fs.readFileSync('supabase/migrations/0044_workspace_setup_progress.sql', 'utf8'));
    await db.exec(fs.readFileSync('supabase/migrations/0050_verify_setup_ai_reply.sql', 'utf8'));
    const confirm = (brand, flag) => db.query('select * from public.confirm_workspace_setup($1,$2)', [brand, flag]);
    await assert.rejects(confirm('client', 'live'));
    await assert.rejects(confirm('client', 'unknown'));
    await assert.rejects(confirm('client', 'playground'), 'a direct API call cannot confirm an untested AI reply');
    await db.exec("insert into public.chat_logs(brand_id,channel,source,is_fallback,escalated,reply) values('other','widget','groq',false,false,'Valid answer'),('client','widget','system',false,false,'Generic system reply'),('client','widget','groq',true,false,'Fallback'),('client','widget','groq',false,true,'Escalation');");
    await assert.rejects(confirm('client', 'playground'), 'other workspace or fallback/system replies are insufficient');
    await db.exec("insert into public.chat_logs(brand_id,channel,source,is_fallback,escalated,reply) values('client','widget','groq',false,false,'Grounded answer');");
    await Promise.all([confirm('client', 'install'), confirm('client', 'playground')]);
    await confirm('client', 'live');
    const row = (await db.query("select * from public.workspace_setup_progress where brand_id='client'")).rows[0];
    assert.ok(row.playground_confirmed_at && row.widget_installed_at && row.live_message_confirmed_at);
    assert.equal((await db.query("select count(*)::int as n from public.workspace_setup_progress where brand_id='other'")).rows[0].n, 0);
    await db.exec('set role authenticated');
    await assert.rejects(confirm('other', 'install'));
    await assert.rejects(db.query('select * from public.workspace_setup_progress'));
    await db.exec('reset role');
    console.log('PASS workspace setup progress, concurrent flags, install prerequisite and role isolation');
  } finally {
    await db.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
