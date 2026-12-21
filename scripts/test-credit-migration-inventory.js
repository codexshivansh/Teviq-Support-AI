const assert = require('node:assert/strict');
const { test } = require('node:test');
const { PGlite } = require('@electric-sql/pglite');
const { creditMigrationSql } = require('./check-staging-credit-migration');

test('credit migration inventory preserves exact values and flags unresolved obligations', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create table brands(id text primary key,is_active boolean);
    create table client_workspace_owners(brand_id text,owner_user_id text);
    create function workspace_team_role(actor text,workspace text) returns text language sql as
      $$select 'owner'::text from client_workspace_owners where owner_user_id=actor and brand_id=workspace$$;
    create table billing_verified_businesses(id text,trial_subscription_id text,trial_consumed_at timestamptz);
    create table billing_verified_business_workspaces(brand_id text,business_id text);
    create table ai_trial_limits(brand_id text,enabled boolean,access_mode text,starts_at timestamptz,ends_at timestamptz);
    create table billing_subscriptions(id text,brand_id text,owner_user_id text,plan_version text,
      currency text,amount_paise integer,provider_subscription_id text,provider_status text,paid_until timestamptz,
      cancel_requested_at timestamptz,cancelled_at timestamptz,review_required boolean,
      renewal_charge_review_required boolean,subscription_refund_review_required boolean);
    create table billing_orders(brand_id text,status text,plan_version text,currency text,amount_paise integer);
    create table billing_subscription_payments(payment_id text,subscription_id text,period_start timestamptz,period_end timestamptz);
    create table ai_usage_cycles(brand_id text,subscription_id text,source_payment_id text,cycle_kind text,
      period_start timestamptz,period_end timestamptz);
    create table billing_mandate_replacements(subscription_id text,activated_at timestamptz,closed_at timestamptz);
    create table billing_paid_upgrade_intents(subscription_id text,applied_at timestamptz,closed_aborted_at timestamptz,closed_unstarted_at timestamptz);
    create table ai_credit_accounts(brand_id text,available_subpaise bigint,reserved_subpaise bigint);
    create table ai_credit_ledger(brand_id text,amount_subpaise bigint);
    create table ai_wallet_reservations(id text,brand_id text,status text,
      purchased_units_reserved bigint,prepaid_tokens_used bigint);
    create table ai_wallet_recharges(id text,brand_id text,status text,review_required boolean,
      credit_units bigint,refund_reversed_at timestamptz);
    create table ai_credit_unit_ledger(recharge_id text,kind text,units bigint);
    create table ai_purchased_credit_lots(recharge_id text,available_units bigint,held_units bigint);
    create table ai_purchased_credit_allocations(reservation_id text,recharge_id text,held_units bigint,used_units bigint);
    create table ai_purchased_credit_usage_movements(reservation_id text,recharge_id text,units bigint);
    create table ai_wallet_auto_topup_consents(id text,brand_id text,disabled_at timestamptz,
      verified_at timestamptz,provider_revoked_at timestamptz,provider_expires_at timestamptz);
    create table ai_wallet_auto_topup_registrations(consent_id text,checkout_kind text,checkout_opened_at timestamptz,
      late_token_closed_at timestamptz,mandate_expires_at timestamptz,provider_cancelled_at timestamptz,
      checkout_expires_at timestamptz,late_payment_id text);
    create table ai_wallet_auto_topup_reservations(brand_id text,released_at timestamptz,completed_at timestamptz);

    insert into brands values ('retained',true),('unmatched',true),('wallet-only',false),
      ('pending',true),('closed',true),('trial',true),('same-business',true),('consumed-trial',true);
    insert into client_workspace_owners values ('retained','private-current-owner');
    insert into client_workspace_owners values ('trial','private-trial-owner'),('same-business','private-branch-owner'),
      ('consumed-trial','private-consumed-owner');
    insert into billing_verified_businesses values ('private-new-business',null,null),
      ('private-consumed-business','some-prior-sub',now()),('private-unowned-business',null,null);
    insert into billing_verified_business_workspaces values
      ('trial','private-new-business'),('same-business','private-new-business'),('consumed-trial','private-consumed-business'),
      ('pending','private-unowned-business');
    insert into ai_trial_limits values ('retained',true,'paid',now()-interval '1 day',now()+interval '1 day'),
      ('trial',true,'trial',now()-interval '1 day',now()+interval '1 day');
    insert into billing_subscriptions values
      ('retained-sub','retained','private-billing-actor','standard-test-v1','INR',249900,
       'private-provider-subscription','active',now()+interval '1 day',null,null,false,false,false),
      ('unmatched-sub','unmatched','private-unmatched-owner','starter-test-v1','INR',99900,
       null,'creating',now()+interval '1 day',now(),null,true,false,false),
      ('closed-sub','closed','private-current-owner','credit-subscription-inr-v1','INR',99900,
       'private-closed-subscription','cancelled',null,null,now(),false,false,false);
    insert into client_workspace_owners values ('closed','private-current-owner');
    insert into billing_orders values ('pending','pending','legacy-order-v1','INR',49900),
      ('retained','activated','legacy-order-v1','INR',49900),('closed','cancelled','legacy-order-v1','INR',49900);
    insert into billing_subscription_payments values
      ('private-payment','retained-sub',now()-interval '1 day',now()+interval '1 day'),
      ('private-mismatch','unmatched-sub',now()-interval '1 day',now()+interval '2 days');
    insert into ai_usage_cycles values
      ('retained','retained-sub','private-payment','paid',now()-interval '1 day',now()+interval '1 day'),
      ('unmatched','unmatched-sub','private-mismatch','paid',now()-interval '1 day',now()+interval '1 day'),
      ('unmatched','retained-sub','private-payment','paid',now()-interval '1 day',now()+interval '1 day');
    insert into billing_mandate_replacements values ('retained-sub',null,null),('closed-sub',now(),null);
    insert into billing_paid_upgrade_intents values ('retained-sub',null,null,null),('closed-sub',null,now(),null);
    insert into ai_credit_accounts values ('retained',9007199254740993,9);
    insert into ai_credit_ledger values ('retained',9007199254741003),('retained',-1),('wallet-only',300);
    insert into ai_wallet_reservations values
      ('private-legacy-held','retained','reserved',null,null),('private-legacy-paid','retained','settled',null,100),
      ('private-legacy-unknown','wallet-only','unknown',null,null);
    insert into ai_wallet_recharges values
      ('private-order','pending','order_created',false,null,null),
      ('private-reviewed-order','retained','paid',true,null,null),
      ('private-closed-order','closed','paid',false,null,null);
    insert into ai_wallet_auto_topup_consents values
      ('attempted','retained',now(),null,null,null),
      ('revoked','closed',now(),now(),now(),now()+interval '1 day'),
      ('expired','closed',now(),null,null,null);
    insert into ai_wallet_auto_topup_registrations values
      ('attempted','standard_checkout',now(),null,now()+interval '1 day',null,now()-interval '1 hour',null),
      ('expired','standard_checkout',now()-interval '2 days',null,now()-interval '1 day',null,now()-interval '1 day',null);
    insert into ai_wallet_auto_topup_reservations values ('pending',null,null),('closed',null,now());
  `);
  const inventory = async details =>
    (await db.exec(creditMigrationSql(details))).find(result => result.rows.length).rows[0].jsonb_build_object;
  const report = await inventory();
  assert.equal(report.workspaceReview,null);
  assert.equal(report.workspacesWithMigrationEvidence,5);
  assert.equal(report.currentlyFundedPaidCycles,1,'Unmatched and foreign invoice periods do not verify paid funding');
  assert.equal(report.unsettledUsageReservations,2);
  assert.equal(report.openRechargeIntents,1);
  assert.deepEqual(report.creditAdmission,{trialSchemaPresent:false,verifiedWorkspaceLinks:4,businessesWithUnattemptedTrial:1});
  assert.deepEqual(report.legacyWallet,{
    available_accounts:1,reserved_accounts:1,ledger_mismatches:1,
    available_subpaise:'9007199254740993',reserved_subpaise:'9',posted_subpaise:'9007199254741302'
  });
  assert.deepEqual(report.legacyContracts.map(plan => [plan.plan_version,plan.amount_paise]),[
    ['standard-test-v1',249900],['starter-test-v1',99900]
  ]);
  assert.deepEqual(report.legacyOrders,[{
    plan_version:'legacy-order-v1',currency:'INR',amount_paise:49900,pending_orders:1,activated_orders:1,cancelled_orders:1
  }]);
  assert.doesNotMatch(JSON.stringify(report),/private-|wallet-only|"retained"/);

  const detailed = await inventory(true);
  const workspace = Object.fromEntries(detailed.workspaceReview.map(row => [row.workspaceId,row]));
  assert.equal(workspace.closed,undefined);
  assert.deepEqual(workspace.retained.flags,[
    'legacy_subscription','legacy_paid_order','different_historical_billing_actor','active_paid_entitlement',
    'nonterminal_subscription_mandate','replacement_mandate_pending','paid_upgrade_pending','legacy_prepaid_value',
    'legacy_prepaid_hold','usage_in_flight','manual_recharge_pending_or_in_review','auto_recharge_consent_or_closure_pending'
  ]);
  assert.equal(workspace.retained.legacyAvailableSubpaise,'9007199254740993');
  assert.deepEqual(workspace.unmatched.flags,[
    'legacy_subscription','missing_owner_claim','paid_through_without_current_invoice_cycle',
    'unbound_subscription_creation','subscription_cancellation_pending','subscription_payment_review'
  ]);
  assert.equal(workspace['wallet-only'].workspaceActive,false);
  assert.deepEqual(workspace['wallet-only'].flags,['legacy_ledger_mismatch','unknown_usage_outcome']);
  assert.deepEqual(workspace.pending.flags,[
    'legacy_payment_order_pending','manual_recharge_pending_or_in_review','auto_recharge_debit_pending'
  ]);
  assert.deepEqual(workspace.trial.flags,['active_trial_entitlement']);
  assert.equal(report.reviewCounts.manual_recharge_pending_or_in_review,2);
  assert.doesNotMatch(JSON.stringify(detailed),/private-/);
  assert.equal((await inventory()).workspaceReview,null,'Workspace detail cannot carry to the next transaction');

  await db.exec(`
    insert into ai_wallet_recharges values
      ('private-credits-good','closed','paid',false,500000,null),
      ('private-credits-missing-hold','retained','paid',false,200000,null),
      ('private-credits-refund','closed','paid',false,7000,now()),
      ('private-credits-uncaptured','closed','refunded',false,12000,null),
      ('private-credits-review','closed','paid',true,5000,null);
    insert into ai_credit_unit_ledger values
      ('private-credits-good','manual_purchase',500000),('private-credits-missing-hold','manual_purchase',200000),
      ('private-credits-refund','manual_purchase',7000),('private-credits-refund','manual_purchase_refund',-7000),
      ('private-credits-review','manual_purchase',5000);
    insert into ai_purchased_credit_lots values
      ('private-credits-good',445000,20000),('private-credits-missing-hold',200000,0),
      ('private-credits-refund',0,0),('private-credits-review',5000,0);
    insert into ai_wallet_reservations values
      ('private-settled','closed','settled',75000,35000),('private-held','closed','unknown',20000,null),
      ('private-foreign-hold','closed','reserved',1000,null),
      ('private-missing-allocation','pending','reserved',1500,null);
    insert into ai_purchased_credit_allocations values
      ('private-settled','private-credits-good',75000,50000),
      ('private-held','private-credits-good',20000,null),
      ('private-foreign-hold','private-credits-missing-hold',1000,null);
    insert into ai_purchased_credit_usage_movements values
      ('private-settled','private-credits-good',-50000),('private-settled','private-credits-good',15000);
  `);
  const purchasedReport = await inventory(true);
  assert.deepEqual(purchasedReport.purchasedCredit,{
    orders:5,lots:4,order_mismatches:1,reservation_mismatches:2,unsettled_reservations:3,
    purchased_units:'712000',refunded_units:'7000',used_units:'35000',available_units:'645000',
    review_units:'5000',held_units:'20000'
  });
  assert.deepEqual(purchasedReport.legacyWallet,report.legacyWallet,'Credit units must remain independent of INR principal');
  assert.equal(purchasedReport.reviewCounts.purchased_credit_order_mismatch,1);
  assert.equal(purchasedReport.reviewCounts.purchased_credit_reservation_mismatch,2);
  assert.doesNotMatch(JSON.stringify(purchasedReport),/private-/);
  await db.exec(`
    update ai_purchased_credit_lots set available_units=available_units+10000 where recharge_id='private-credits-good';
    update ai_purchased_credit_lots set available_units=available_units-10000 where recharge_id='private-credits-missing-hold';
  `);
  const offsetting = (await inventory()).purchasedCredit;
  assert.equal(offsetting.available_units,purchasedReport.purchasedCredit.available_units);
  assert.equal(offsetting.order_mismatches,2,'Offsetting lot discrepancies must be detected per order');

  const writeAttempt = creditMigrationSql().replace('rollback;', "insert into brands values ('unexpected-write',true); rollback;");
  await assert.rejects(db.exec(writeAttempt),/read-only transaction/i);
  await db.exec('rollback');
  assert.deepEqual((await db.query("select id from brands where id='unexpected-write'")).rows,[]);
});
