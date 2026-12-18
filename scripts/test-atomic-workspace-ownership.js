const assert = require('node:assert/strict');
const fs = require('node:fs');
const { PGlite } = require('@electric-sql/pglite');

(async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create table public.brands (
        id text primary key, brand_name text not null, brand_category text not null,
        support_language text not null, escalation_whatsapp text,
        is_active boolean not null default true
      );
    `);
    await db.exec(fs.readFileSync('supabase/migrations/0042_atomic_workspace_ownership.sql', 'utf8'));
    const create = (owner, brand) => db.query(
      'select public.create_client_workspace($1,$2,$3,$4,$5,$6) as id',
      [owner, brand, brand, 'Fashion', 'English', null]
    );

    const concurrent = await Promise.allSettled([create('owner', 'first-brand'), create('owner', 'second-brand')]);
    assert.equal(concurrent.filter(item => item.status === 'fulfilled').length, 1);
    assert.equal((await db.query('select count(*)::int as n from public.brands')).rows[0].n, 1);
    assert.equal((await db.query('select count(*)::int as n from public.client_workspace_owners')).rows[0].n, 1);

    const claimedBrand = (await db.query('select brand_id from public.client_workspace_owners where owner_user_id=$1', ['owner'])).rows[0].brand_id;
    await assert.rejects(create('another-owner', claimedBrand));
    await create('another-owner', 'third-brand');
    await db.exec(fs.readFileSync('supabase/migrations/20261218201000_workspace_owner_claim_identity.sql', 'utf8'));
    await db.query('update public.client_workspace_owners set owner_user_id=$1 where brand_id=$2',
      ['another-owner', claimedBrand]);
    const claims = (await db.query(
      'select brand_id, provisioned_by_user_id from public.client_workspace_owners where owner_user_id=$1 order by created_at, brand_id',
      ['another-owner']
    )).rows;
    assert.equal(claims.length, 2);
    assert.equal(claims.find(claim => claim.brand_id === claimedBrand).provisioned_by_user_id, 'owner');
    await assert.rejects(create('owner', 'duplicate-after-transfer'), { code: '23505' });
    await assert.rejects(create('another-owner', 'duplicate-existing-owner'), { code: '23505' });
    assert.equal((await db.query('select count(*)::int as n from public.brands')).rows[0].n, 2);
    await db.query('delete from public.brands where id=$1', ['third-brand']);
    assert.equal((await db.query('select count(*)::int as n from public.client_workspace_owners')).rows[0].n, 1);

    await db.exec('set role authenticated');
    await assert.rejects(create('unauthorized', 'bad-brand'));
    await assert.rejects(db.query('select * from public.client_workspace_owners'));
    await db.exec('reset role');

    const legacyTables = [
      'cart_recovery_alerts_sent', 'chat_logs', 'conversation_states', 'delay_alerts_sent',
      'knowledge_chunks', 'knowledge_documents', 'return_requests', 'structured_knowledge'
    ];
    for (const table of legacyTables) {
      await db.exec(`create table public.${table} (brand_id text);
        insert into public.${table} values ('fixture');
      `);
    }
    const protectedTables = ['brands', ...legacyTables].map(table => `public.${table}`);
    await db.exec(`alter role service_role bypassrls;
      grant select on ${protectedTables.join(', ')} to anon, authenticated, service_role;
    `);
    await db.exec(fs.readFileSync('supabase/migrations/0061_enable_rls_on_legacy_workspace_tables.sql', 'utf8'));
    for (const role of ['anon', 'authenticated', 'service_role']) {
      await db.exec(`set role ${role}`);
      for (const table of protectedTables) {
        const { rows } = await db.query(`select count(*)::int as n from ${table}`);
        assert.equal(rows[0].n, role === 'service_role' ? 1 : 0, `${role} visibility for ${table}`);
      }
    }
    await db.exec('reset role');
    console.log('PASS atomic workspace ownership, concurrent duplicate prevention, cleanup and database role isolation');
  } finally {
    await db.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
