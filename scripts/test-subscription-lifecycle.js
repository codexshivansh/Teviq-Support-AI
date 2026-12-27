const assert=require('node:assert/strict');const fs=require('node:fs');const {randomUUID}=require('node:crypto');const {PGlite}=require('@electric-sql/pglite');
const {verifyInvoice,paidInvoiceNeedsReview,paidPlanInvoiceMissingPeriod,publicState}=require('../services/subscriptionBilling.service');
const {catalogQuery,assertRegionalContractCatalogParity}=require('./test-regional-credit-contract-catalog');
const {btree_gist}=require('@electric-sql/pglite/contrib/btree_gist');
(async()=>{const db=new PGlite({extensions:{btree_gist}});try{
 await db.exec("create role anon;create role authenticated;create role service_role bypassrls;create table brands(id text primary key,brand_name text,brand_category text,support_language text,is_active boolean default true); grant select on brands to service_role; insert into brands(id) values('client'),('other'),('late'),('teviq');");
 for(const name of ['0027_add_ai_trial_usage.sql','0031_add_ai_access_modes.sql','0037_add_internal_ai_access.sql','0038_add_billing_orders.sql','0039_enforce_paid_ai_channels.sql','0040_subscription_trials.sql','0042_atomic_workspace_ownership.sql','0043_authorized_trial_start.sql','0045_guard_cancelled_trial_payments.sql','0046_billing_issue_actions.sql','0047_record_trial_access_start.sql','0048_billing_provider_check_evidence.sql','0049_billing_renewal_issue_reason.sql','0051_full_authorized_trial.sql','0052_archive_retry_mandates.sql','0053_authorization_window_issue_reason.sql','0054_completed_mandate_issue_reason.sql','0055_require_trial_before_paid.sql','0056_contiguous_paid_periods.sql','0057_renewal_warning_issue_reasons.sql','0058_payment_mandate_identity.sql','0059_renewal_mandate_intents.sql','0060_cancel_pending_renewal.sql','0064_wallet_usage_foundation.sql','0065_subscription_usage_cycles.sql','0071_exact_trial_access_window.sql','20261207122649_bind_subscription_reconciliation_mandate.sql','20261207123800_request_subscription_cancellation_atomically.sql','20261207193544_verified_business_trial_lifetime_guard.sql','20261207194131_guard_paid_renewal_after_cancellation.sql','20261207194522_resume_cancelled_paid_mandate.sql','20261207195328_expired_paid_reactivation.sql','20261207195932_reactivation_plan_snapshot.sql','20261207200428_used_trial_paid_checkout.sql','20261208011317_audit_processed_subscription_refunds.sql'])await db.exec(fs.readFileSync(`supabase/migrations/${name}`,'utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261208014222_guard_unposted_subscription_refunds.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261208064146_stage_verified_scheduled_downgrades.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261208065509_fence_active_downgrade_handoff.sql','utf8'));
 for(const name of ['0066_atomic_funded_ai_usage.sql','0067_prevent_trial_wallet_spend.sql','0072_verified_renewal_grace.sql',
  '0073_exclude_funded_usage_from_cycle_backfill.sql','0074_atomic_additional_usage_caps.sql','0075_spending_policy_audit.sql',
  '0080_auditable_funded_usage_split.sql',
  '20261208015307_share_wallet_spending_capacity.sql','20261208062215_record_wallet_usage_alerts.sql',
  '20261208062751_record_wallet_funding_blocks.sql','20261213203140_verify_downgrade_renewal_grace.sql',
  '20261217185600_require_verified_same_plan_renewal_observation.sql','0063_end_trial_on_cancellation_intent.sql',
  '20261217191300_preview_workspace_retention.sql']){
  await db.exec(fs.readFileSync(`supabase/migrations/${name}`,'utf8'));
 }
 await db.exec(fs.readFileSync('supabase/migrations/20261216162647_paid_upgrade_quote_evidence.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261216192236_fence_paid_upgrade_confirmation.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261216192748_bind_verified_paid_upgrade_mandate.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261216193243_record_verified_upgrade_authorization.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261216194105_verify_paid_upgrade_predecessor_hold.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261216194707_recover_aborted_paid_upgrade.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261216195713_bind_paid_upgrade_proration_checkout.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261216200703_record_paid_upgrade_proration_webhooks.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261216201454_apply_verified_paid_upgrade_atomically.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261216202319_recover_paid_upgrades_in_background.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261216203439_reconcile_paid_upgrade_financial_reviews.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261216204714_resolve_paid_upgrade_mandate_history.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261217050100_apply_subscription_payment_with_usage_cycle.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261217072703_recover_paid_upgrade_authorization.sql','utf8'));
 for (const name of ['0076_verified_wallet_recharges.sql','0077_wallet_recharge_review.sql','0078_freeze_disputed_prepaid_spend.sql',
   '20261217073300_wallet_auto_topup_consent.sql',
   '20261217073845_reserve_wallet_auto_topup_budget.sql','20261217074359_reconcile_wallet_auto_topup_debit.sql',
   '20261217075245_accept_razorpay_recurring_token_format.sql','20261217075811_recover_pending_wallet_auto_topup_debits.sql',
   '20261217080443_record_wallet_auto_topup_financial_reviews.sql',
   '20261217081221_reverse_verified_full_wallet_auto_topup_refunds.sql',
   '20261217082232_bind_wallet_auto_topup_registration_links.sql',
   '20261217084200_verify_wallet_auto_topup_predebit_notices.sql',
   '20261217085110_dispatch_wallet_auto_topup_recurring_payments.sql',
   '20261217090310_reconcile_cancelled_wallet_mandate_checkouts.sql',
   '20261217100100_revoke_disabled_wallet_mandates.sql',
   '20261217110500_bind_wallet_standard_checkout.sql',
   '20261217113000_reconcile_late_wallet_mandate_tokens.sql',
   '20261217150815_close_uncaptured_wallet_credit_after_verified_refund.sql',
   '20261217213507_reconcile_concurrent_included_usage.sql',
   '20261217213732_fence_topup_during_included_funding_correction.sql',
   '20261208063257_wallet_alert_email_outbox.sql',
   '20261217215904_fence_low_prepaid_email_after_recovery.sql']) {
   await db.exec(fs.readFileSync(`supabase/migrations/${name}`,'utf8'));
 }
 for (const plan of require('../services/billingCatalog.service').plans) {
   const {rows:[{allowance}]}=await db.query('select subscription_token_allowance($1,false) as allowance',[plan.id]);
   assert.equal(Number(allowance),plan.included_tokens_per_paid_cycle);
 }
 await db.exec(fs.readFileSync('supabase/migrations/20261217222233_recover_first_same_plan_renewal.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261217223143_scope_billing_test_reconciliation_queue.sql','utf8'));
 await db.exec('begin');
 await db.exec(fs.readFileSync('scripts/test-billing-reconciliation-queue.sql','utf8'));
 await db.exec('rollback');
 console.log('PASS staging billing queue excludes closed provider-free fixtures before the limit and preserves recovery evidence');
 await db.exec(fs.readFileSync('supabase/migrations/20261217195933_share_auto_topup_checkout_closure_gate.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261217223934_reconcile_provider_revoked_wallet_mandates.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261217224851_fence_replacement_wallet_mandate_during_revocation.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261217225656_schedule_verified_wallet_mandate_reconciliation.sql','utf8'));
 await db.exec('begin');
 await db.exec(fs.readFileSync('scripts/test-provider-revoked-wallet-mandates.sql','utf8'));
 await db.exec('rollback');
 console.log('PASS provider mandate cancellation and scheduled recovery preserve tenant isolation, submitted debit and prepaid credit');
 await db.exec(fs.readFileSync('supabase/migrations/20261217145415_schedule_late_wallet_mandate_reconciliation.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261217230909_discover_missed_wallet_checkout_captures.sql','utf8'));
 await db.exec('begin');
 await db.exec(fs.readFileSync('scripts/test-missed-wallet-checkout-captures.sql','utf8'));
 await db.exec('rollback');
 console.log('PASS missed wallet checkout captures enter recovery without relaxing provider or ownership evidence');
 await db.exec(fs.readFileSync('supabase/migrations/20261217231738_gate_automated_channel_replies_during_grace.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261217232431_apply_funded_automation_gate_to_widget.sql','utf8'));
 await db.exec('begin');
 await db.exec(fs.readFileSync('scripts/test-automated-channel-grace-access.sql','utf8'));
 await db.exec('rollback');
 console.log('PASS Website, WhatsApp and Instagram grace require verified failure, prepaid capacity and entitlement at delivery');
 await db.exec(fs.readFileSync('supabase/migrations/20261217233206_retain_verified_grace_expiry_evidence.sql','utf8'));
 for (const name of [
  '0017_add_widget_welcome_and_quick_replies.sql',
  '0018_add_widget_input_placeholder.sql',
  '0019_add_brand_contact_info.sql',
  '0020_add_widget_theme_color.sql',
  '0024_add_instagram_connections.sql',
  '0025_add_widget_appearance.sql',
  '0026_add_whatsapp_embedded_signup.sql',
  '0014_add_chat_logs_table.sql',
  '0015_add_chat_logs_fallback_and_timing.sql',
  '0016_add_channel_to_chat_logs.sql',
  '0030_add_conversation_handoffs.sql',
  '0032_add_support_data_erasure.sql',
  '0035_add_chat_log_provider_message_id.sql',
  '0044_workspace_setup_progress.sql',
  '0050_verify_setup_ai_reply.sql',
  '20261218162622_team_access_foundation.sql',
  '20261218172350_workspace_team_activity.sql',
  '20261218172741_workspace_team_conversation_assignees.sql',
  '20261218180000_platform_grant_directory.sql',
  '20261218181000_workspace_conversation_member_filter.sql',
  '20261218182000_workspace_brand_settings_write.sql',
  '20261218183000_workspace_setup_role_guard.sql',
  '20261218184000_workspace_channel_disconnect_guard.sql',
  '20261218185000_workspace_channel_connect_guard.sql',
  '20261218190000_workspace_inviter_activity.sql',
  '20261218191000_workspace_invitation_email_outbox.sql',
  '20261218192000_workspace_invitation_email_worker.sql',
  '20261218193000_workspace_invitation_email_status.sql',
  '20261218194000_workspace_manual_reply_reservations.sql',
  '20261218195000_include_manual_replies_in_support_erasure.sql',
  '20261218200000_workspace_ownership_transfer_requests.sql',
  '20261219171157_bind_workspace_handoff_to_conversation.sql'
 ]) {
  await db.exec(fs.readFileSync(`supabase/migrations/${name}`, 'utf8'));
 }
 for (const fixture of [
  'test-workspace-team-role.sql',
  'test-workspace-team-entitlements.sql',
  'test-workspace-team-downgrade.sql',
  'test-workspace-team-operational-access.sql',
  'test-workspace-team-manual-channel.sql',
  'test-workspace-team-activity.sql'
 ]) {
  const sql = fs.readFileSync(`scripts/${fixture}`, 'utf8').replace(/^\\set ON_ERROR_STOP on\r?\n/, '');
  try {
   await db.exec(sql);
  } catch (error) {
   throw new Error(`Team migration fixture failed (${fixture}): ${error.message}`, { cause: error });
  }
 }
 await db.exec(fs.readFileSync('supabase/migrations/20261218201000_workspace_owner_claim_identity.sql', 'utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261219225200_read_wallet_usage_analytics.sql', 'utf8'));
 await db.exec(fs.readFileSync('scripts/test-workspace-wallet-analytics.sql', 'utf8'));
 console.log('PASS wallet analytics exact funding, tenant and owner scope, range, service-only access and inconsistent data rejection');
 for(const name of ['20261208013724_record_verified_wallet_refunds.sql',
  '20261217092457_reconcile_manual_wallet_refunds_and_disputes.sql',
  '20261217210314_close_uncredited_manual_wallet_refunds.sql','20261219230100_read_wallet_summary_snapshot.sql']){
  await db.exec(fs.readFileSync(`supabase/migrations/${name}`,'utf8'));
 }
 await db.exec(fs.readFileSync('scripts/test-workspace-wallet-summary.sql','utf8'));
 await db.exec('begin');
 await db.exec(fs.readFileSync('scripts/test-workspace-grace-retention.sql','utf8'));
 await db.exec('rollback');
 console.log('PASS wallet summary and retention use exact balances, caps, current owner, verified grace and its cutoff');
 await db.exec(fs.readFileSync('supabase/migrations/20261218202000_workspace_owner_spending_caps.sql', 'utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261218203000_bind_wallet_alerts_to_current_owner.sql', 'utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261218204000_workspace_owner_transfer_acceptance.sql', 'utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261218205000_reserve_workspace_owner_recharge.sql', 'utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261218210000_request_workspace_owner_subscription_cancellation.sql', 'utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261218211000_workspace_transfer_billing_blockers.sql', 'utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261218212000_workspace_transfer_billing_snapshot.sql', 'utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261218213000_bind_paid_workspace_transfer_acceptance.sql', 'utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261220034037_fence_workspace_transfer_during_manual_recharge_review.sql', 'utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261220034724_recheck_first_subscription_during_ownership_transfer.sql', 'utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261218214000_workspace_transfer_acceptance_context.sql', 'utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261218215000_workspace_owner_renewal_consent.sql', 'utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261218220000_list_workspace_ownership_transfers.sql', 'utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/0028_add_channel_message_inbox.sql', 'utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261219231300_authorize_funded_channel_send.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-workspace-funded-channel-send.sql','utf8'));
 console.log('PASS funded messaging dispatch ownership, paid and grace cutoffs, human takeover and saved-reply delivery');
 for (const migration of [
  '20261218221000_platform_team_audit_directory.sql',
  '20261218222000_platform_team_invitations.sql',
  '20261218223000_platform_invitation_email_outbox.sql',
  '20261218224000_platform_invitation_audit.sql',
  '20261218225000_platform_workspace_setup_status.sql',
  '20261218230000_workspace_team_activity_analytics.sql',
  '20261218231000_workspace_transfer_activity.sql',
  '20261218232000_workspace_downgrade_activity.sql',
  '20261218233000_preserve_workspace_invitation_expiry.sql',
  '20261218234000_filter_platform_team_members.sql',
  '20261218235000_platform_team_member_counts.sql',
  '20261219000000_add_scoped_platform_inbox_diagnostics.sql',
  '20261219001000_workspace_invitation_rate_limit.sql',
  '20261219002000_add_scoped_platform_onboarding_status.sql',
  '20261219004000_add_scoped_platform_subscription_support.sql',
  '20261219005000_page_workspace_team_activity.sql',
  '0029_add_channel_inbox_review.sql',
  '0041_allow_human_takeover_retry.sql',
  '20261219007000_scope_platform_delivery_retry.sql',
  '20261219008000_workspace_member_email_outbox.sql',
  '20261219009000_workspace_member_email_delivery_evidence.sql',
  '20261219010000_workspace_transfer_email_outbox.sql',
  '20261219011000_workspace_invitation_and_expiry_email.sql',
  '20261219232200_bind_platform_retry_to_dispatch_scope.sql',
  '20261219194800_workspace_team_activity_access.sql',
  '20261219203014_billing_renewal_charge_review_evidence.sql',
  '20261219210651_workspace_transfer_nominee_access.sql',
  '20261219211607_revalidate_workspace_transfer_email.sql',
  '20261219212247_queue_verified_downgrade_email.sql',
  '20261219213042_snapshot_workspace_transfer_billing_advisory.sql',
  '20261220012951_bind_team_downgrade_to_consenting_owner.sql',
  '20261220014511_bind_scheduled_downgrade_to_provider_observation.sql'
 ]) {
  await db.exec(fs.readFileSync(`supabase/migrations/${migration}`, 'utf8'));
 }
 for (const fixture of [
  'test-platform-team-scopes.sql',
  'test-platform-team-invitations.sql',
  'test-platform-invitation-email.sql',
  'test-platform-invitation-audit.sql',
  'test-platform-workspace-setup.sql',
  'test-workspace-team-activity-analytics.sql',
  'test-workspace-transfer-activity.sql',
  'test-workspace-transfer-nominee-access.sql',
  'test-workspace-downgrade-activity.sql',
  'test-workspace-downgrade-consenting-owner.sql',
  'test-workspace-invitation-expiry-activity.sql',  'test-platform-team-member-filter.sql',
  'test-platform-team-member-counts.sql',
  'test-workspace-invitation-rate-limit.sql',
  'test-workspace-team-activity-pagination.sql',
  'test-platform-delivery-retry-dispatch.sql'
 ]) {
  const sql = fs.readFileSync(`scripts/${fixture}`, 'utf8').replace(/^\\set ON_ERROR_STOP on\r?\n/, '');
  try {
   await db.exec(sql);
  } catch (error) {
   throw new Error(`Team migration fixture failed (${fixture}): ${error.message}`, { cause: error });
  }
 }
 await db.exec(`begin;
   insert into public.brands(id,brand_name) values ('transfer-test','Transfer QA'),('transfer-other','Other QA');
   insert into public.client_workspace_owners(brand_id,owner_user_id,provisioned_by_user_id)
   values ('transfer-test','transfer-original','transfer-original'),
          ('transfer-other','transfer-successor','transfer-successor');
   insert into public.workspace_team_members(brand_id,user_id,role,status)
   values('transfer-test','transfer-successor','admin','active');`);
 const transferId=(await db.query(`select request_workspace_ownership_transfer(
   'transfer-test','transfer-original','transfer-successor') as id`)).rows[0].id;
 const listTransfers=async actor=>(await db.query(
   'select id,direction from list_workspace_ownership_transfers($1)',[actor])).rows;
 assert.deepEqual(await listTransfers('transfer-successor'),[{id:transferId,direction:'incoming'}]);
 assert.deepEqual(await listTransfers('transfer-original'),[{id:transferId,direction:'outgoing'}]);
 assert.deepEqual(await listTransfers('unrelated-account'),[]);
 const acceptTransfer=async (brand, actor)=>(await db.query(
   'select accept_workspace_ownership_transfer($1,$2,$3) as outcome',[brand,actor,transferId])).rows[0].outcome;
 assert.equal(await acceptTransfer('transfer-other','transfer-successor'),'unavailable');
 assert.equal(await acceptTransfer('transfer-test','transfer-original'),'unavailable');
 await db.exec(`insert into public.ai_wallet_usage_alerts(brand_id,kind)
   values('transfer-test','low_prepaid');
   update public.ai_wallet_alert_emails set payload_fingerprint=repeat('a',64)
     where brand_id='transfer-test';`);
 assert.equal(await acceptTransfer('transfer-test','transfer-successor'),'wallet_alert_delivery_pending');
 await db.exec(`update public.ai_wallet_alert_emails set status='needs_review' where brand_id='transfer-test'`);
 await db.exec(`savepoint transfer_billing_handoff;
   insert into public.billing_orders
     (id,brand_id,owner_user_id,provider_order_id,plan_version,amount_paise,currency,duration_days,
      max_calls_per_day,max_tokens_per_day,features)
   values(gen_random_uuid(),'transfer-test','transfer-original','order_TransferFixture','starter-test-v1',
     99900,'INR',30,10,1000,'["widget"]');`);
 assert.equal(await acceptTransfer('transfer-test','transfer-successor'),'billing_handoff_required');
 const billingBlockers=async actor=>(await db.query(
  "select workspace_transfer_billing_blockers('transfer-test',$1) as blockers",[actor])).rows[0].blockers;
 const billingAdvisory=async actor=>(await db.query(
  "select workspace_transfer_billing_advisory('transfer-test',$1) as advisory",[actor])).rows[0].advisory;
 assert.equal(await billingBlockers('transfer-successor'),null);
 assert.deepEqual(await billingBlockers('transfer-original'),['checkout_unresolved']);
 assert.equal(await billingAdvisory('transfer-successor'),null);
 assert.deepEqual(await billingAdvisory('transfer-original'),{blockers:['checkout_unresolved'],snapshot:null});

 await db.exec('rollback to savepoint transfer_billing_handoff; release savepoint transfer_billing_handoff');
 assert.deepEqual(await billingAdvisory('transfer-original'),{blockers:[],snapshot:null});
 await db.exec(`savepoint paid_transfer_acceptance;
   insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,
     provider_subscription_id,amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,
     consent_version,provider_status,last_checked_at,trial_started_at,trial_ends_at,access_started_at,paid_until)
   values(gen_random_uuid(),'transfer-test','transfer-original','starter-test-v1','plan_TransferFixture',
     'sub_TransferFixture',99900,'INR','["widget"]',10,1000,'test','completed',now(),
     date_trunc('second',now())-interval '4 days',date_trunc('second',now())-interval '18 hours',
     date_trunc('second',now())-interval '90 hours',date_trunc('second',now())+interval '30 days');`);
 const paidDigest=async ()=>(await db.query(`select workspace_transfer_billing_snapshot(
   'transfer-test','transfer-original')->>'fingerprint' as fingerprint`)).rows[0].fingerprint;
 const acceptPaid=async (fingerprint, checkedAt)=>(await db.query(
   "select accept_workspace_ownership_transfer('transfer-test','transfer-successor',$1,$2,$3) as outcome",
   [transferId,fingerprint,checkedAt])).rows[0].outcome;
 const digestBeforeChange=await paidDigest();
 const ownerAdvisory=await billingAdvisory('transfer-original');
 assert.deepEqual(ownerAdvisory.blockers,[]);
 assert.equal(ownerAdvisory.snapshot.fingerprint,digestBeforeChange);
 const transferContext=async (brand,actor)=>(await db.query(
   'select workspace_transfer_acceptance_context($1,$2,$3) as context',[brand,actor,transferId])).rows[0].context;
 assert.equal(await transferContext('transfer-test','transfer-original'),null);
 assert.equal(await transferContext('transfer-other','transfer-successor'),null);
 const pendingContext=await transferContext('transfer-test','transfer-successor');
 assert.equal(pendingContext.blocked,false);
 assert.equal(pendingContext.snapshot.fingerprint,digestBeforeChange);

 const checkedAt=new Date(Date.now()-1000);
 assert.equal(await acceptPaid(digestBeforeChange,new Date(Date.now()-180000)),'billing_handoff_required');
 await db.exec("update billing_subscriptions set consent_version='changed' where brand_id='transfer-test'");
 assert.equal(await acceptPaid(digestBeforeChange,checkedAt),'subscription_billing_state_changed');
 const freshDigest=await paidDigest();
 await db.exec("update billing_subscriptions set renewal_charge_review_required=true where brand_id='transfer-test'");
 assert.equal(await acceptPaid(freshDigest,checkedAt),'billing_handoff_required');
 await db.exec("update billing_subscriptions set renewal_charge_review_required=false where brand_id='transfer-test'");
 await db.exec(`savepoint manual_recharge_dispute;
   insert into public.ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,tax_paise,total_paise,
     currency,provider_order_id,provider_payment_id,status,paid_at,review_required,review_reason)
   values(gen_random_uuid(),'transfer-test','transfer-original',10000,1800,11800,'INR',
     'order_TransferRecharge','pay_TransferRecharge','paid',now(),true,'verified_recharge_dispute');`);
 assert.equal(await acceptPaid(freshDigest,checkedAt),'billing_handoff_required');
 assert.equal((await db.query("select owner_user_id from client_workspace_owners where brand_id='transfer-test'"))
   .rows[0].owner_user_id,'transfer-original');
 await db.exec('rollback to savepoint manual_recharge_dispute; release savepoint manual_recharge_dispute');
 assert.equal(await acceptPaid(freshDigest,checkedAt),'accepted');
 assert.equal(await billingAdvisory('transfer-original'),null);
 assert.equal((await db.query(`select has_function_privilege('authenticated',
  'public.workspace_transfer_billing_advisory(text,text)','execute') as allowed`)).rows[0].allowed,false);
 assert.deepEqual(await transferContext('transfer-test','transfer-successor'),{accepted:true});
 assert.deepEqual(await listTransfers('transfer-successor'),[]);
 assert.equal((await db.query(`select has_function_privilege('authenticated',
   'public.workspace_transfer_acceptance_context(text,text,uuid)','execute') as allowed`)).rows[0].allowed,false);
 assert.equal((await db.query('select accepted_billing_fingerprint from workspace_ownership_transfer_requests where id=$1',
   [transferId])).rows[0].accepted_billing_fingerprint,freshDigest);
 assert.equal((await db.query("select owner_user_id from billing_subscriptions where brand_id='transfer-test'"))
   .rows[0].owner_user_id,'transfer-original');
 const paidTransferSubscription=(await db.query(
   "select id,paid_until from billing_subscriptions where brand_id='transfer-test'")).rows[0];
 const successorRenewalId=randomUUID();
 const reserveSuccessorRenewal=actor=>db.query(`select create_workspace_owner_renewal_intent(
   'transfer-test',$1,$2,$3,'renewal-autopay-2026-11-21-v1','sub_TransferFixture','completed',$4,null,null,null)`,
  [actor,paidTransferSubscription.id,successorRenewalId,paidTransferSubscription.paid_until]);
 await db.exec('savepoint prior_owner_renewal');
 await assert.rejects(reserveSuccessorRenewal('transfer-original'),/renewal_not_ready/);
 await db.exec('rollback to savepoint prior_owner_renewal; release savepoint prior_owner_renewal');
 await reserveSuccessorRenewal('transfer-successor');
 assert.deepEqual((await db.query(`select consenting_user_id,old_provider_subscription_id
   from billing_mandate_replacements where id=$1`,[successorRenewalId])).rows[0],
  {consenting_user_id:'transfer-successor',old_provider_subscription_id:'sub_TransferFixture'});
 await db.exec('rollback to savepoint paid_transfer_acceptance; release savepoint paid_transfer_acceptance');

 assert.equal(await acceptTransfer('transfer-test','transfer-successor'),'accepted');
 assert.equal(await acceptTransfer('transfer-test','transfer-successor'),'accepted');
 assert.deepEqual((await db.query(`select workspace_team_role('transfer-original','transfer-test') as former,
   workspace_team_role('transfer-successor','transfer-test') as successor,
   workspace_team_role('transfer-successor','transfer-other') as other,
   (select count(*)::int from public.workspace_team_member_audit where brand_id='transfer-test') as audit_count`)).rows[0],
  {former:null,successor:'owner',other:'owner',audit_count:2});
 assert.equal((await db.query(`select has_function_privilege('service_role',
   'public.accept_workspace_ownership_transfer(text,text,uuid)','execute') as allowed`)).rows[0].allowed,false);
 await db.exec('rollback');
 console.log('PASS internal workspace transfer acceptance, outbound email fence, replay and audit');
 console.log('PASS complete team migration against the subscription lifecycle schema and workspace/platform fixtures');
 {
  const firstRenewalId=randomUUID(),firstReplacementId=randomUUID();
  const renewalAnchor=new Date(Math.floor(Date.now()/1000)*1000-60000);
  const renewalTrialEnd=new Date(renewalAnchor.getTime()-30*86400000);
  const renewalEnd=new Date(renewalAnchor.getTime()+31*86400000);
  const renewalPaidAt=new Date(renewalAnchor.getTime()+2000);
  await db.exec("insert into brands values('same-plan-renewal')");
  await db.query(`insert into billing_subscriptions(
   id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,provider_status,amount_paise,
   currency,features,max_calls_per_day,max_tokens_per_day,trial_started_at,trial_ends_at,access_started_at,consent_version
  ) values($1,'same-plan-renewal','same-plan-owner','starter-test-v1','plan_Starter','sub_FirstOld','completed',99900,
   'INR','["widget"]',30,30000,$2::timestamptz-interval '78 hours',$2,$2::timestamptz-interval '72 hours','test')`,
  [firstRenewalId,renewalTrialEnd.toISOString()]);
  await db.query(`select apply_subscription_payment_with_usage_cycle(
   $1,'sub_FirstOld','pay_FirstOld','inv_FirstOld',99900,'INR',$2,$3,$2
  )`,[firstRenewalId,renewalTrialEnd.toISOString(),renewalAnchor.toISOString()]);
  await db.query(`insert into billing_mandate_replacements(
   id,subscription_id,old_provider_subscription_id,provider_subscription_id,provider_plan_id,plan_version,
   scheduled_start_at,provider_status,consent_version
  ) values($1,$2,'sub_FirstOld','sub_FirstNew','plan_Starter','starter-test-v1',$3,'created','renewal-autopay-2026-11-21-v1')`,
  [firstReplacementId,firstRenewalId,renewalAnchor.toISOString()]);
  const firstPaymentArgs=[firstReplacementId,'same-plan-owner','sub_FirstNew','pay_FirstNew','inv_FirstNew',99900,'INR',
   renewalAnchor.toISOString(),renewalEnd.toISOString(),renewalPaidAt.toISOString(),true];
  const postFirstPayment=(args=firstPaymentArgs)=>db.query(`select apply_verified_first_same_plan_renewal(
   $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11
  ) as outcome`,args);
  for(const [index,value] of [[1,'foreign-owner'],[2,'sub_Foreign'],[5,1],[7,renewalTrialEnd.toISOString()],
   [9,renewalTrialEnd.toISOString()]]){
   const conflicting=[...firstPaymentArgs];
   conflicting[index]=value;
   await assert.rejects(postFirstPayment(conflicting),/renewal_payment_requires_review/);
  }
  await db.exec('set role anon');
  await assert.rejects(postFirstPayment(),/permission denied/);
  await db.exec('reset role; set role authenticated');
  await assert.rejects(postFirstPayment(),/permission denied/);
  await db.exec('reset role');
  await db.query('update billing_subscriptions set subscription_refund_review_required=true where id=$1',[firstRenewalId]);
  await assert.rejects(postFirstPayment(),/renewal_payment_requires_review/);
  await db.query('update billing_subscriptions set subscription_refund_review_required=false where id=$1',[firstRenewalId]);
  await db.query('update billing_mandate_replacements set cancel_requested_at=now() where id=$1',[firstReplacementId]);
  await assert.rejects(postFirstPayment(),/renewal_payment_requires_review/);
  await db.query('update billing_mandate_replacements set cancel_requested_at=null where id=$1',[firstReplacementId]);
  const wrongLedgerPayment=[...firstPaymentArgs];
  wrongLedgerPayment[3]='pay_FirstOld';
  await assert.rejects(postFirstPayment(wrongLedgerPayment),/Payment reused/);
  const beforeRenewal=await db.query('select provider_subscription_id,paid_until from billing_subscriptions where id=$1',[firstRenewalId]);
  assert.equal(beforeRenewal.rows[0].provider_subscription_id,'sub_FirstOld');
  assert.equal(beforeRenewal.rows[0].paid_until.toISOString(),renewalAnchor.toISOString());
  await db.exec('set role service_role');
  assert.equal((await postFirstPayment()).rows[0].outcome,'paid');
  assert.equal((await postFirstPayment()).rows[0].outcome,'already_applied');
  await db.exec('reset role');
  const usageAfterRenewal=await db.query(`select cycle.included_allowance,payment.provider_subscription_id,
   subscription.provider_status,subscription.paid_until,subscription.trial_ends_at
   from public.ai_usage_cycles cycle
   join public.billing_subscription_payments payment on payment.payment_id=cycle.source_payment_id
   join public.billing_subscriptions subscription on subscription.id=payment.subscription_id
   where cycle.source_payment_id='pay_FirstNew'`);
  assert.equal(usageAfterRenewal.rows.length,1);
  assert.equal(Number(usageAfterRenewal.rows[0].included_allowance),1000000);
  assert.equal(usageAfterRenewal.rows[0].provider_subscription_id,'sub_FirstNew');
  assert.equal(usageAfterRenewal.rows[0].provider_status,'active');
  assert.equal(usageAfterRenewal.rows[0].paid_until.toISOString(),renewalEnd.toISOString());
  assert.equal(usageAfterRenewal.rows[0].trial_ends_at.toISOString(),renewalTrialEnd.toISOString());
  console.log('PASS same-plan first renewal recovery, payment and token cycle replay, refund and cancellation fences, role isolation');
 }
 await db.exec("insert into brands values('upgrade-qa')");
 const upgradeSubscription = randomUUID(), quoteId = randomUUID();
 const { rows: [upgradePeriod] } = await db.query(`insert into billing_subscriptions (
   id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,
   amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,
   trial_started_at,trial_ends_at,access_started_at,provider_start_at,provider_status
 ) values ($1,'upgrade-qa','upgrade-owner','starter-test-v1','plan_S','sub_S',
   99900,'INR','["widget"]',30,30000,'test',
   date_trunc('second',now())-interval '15 days 78 hours',
   date_trunc('second',now())-interval '15 days',
   date_trunc('second',now())-interval '15 days 78 hours',
   date_trunc('second',now())-interval '15 days','active'
 ) returning trial_ends_at as starts_at, trial_ends_at + interval '30 days' as ends_at`, [upgradeSubscription]);
 await db.query(`select apply_verified_subscription_payment($1,'sub_S','pay_UpgradeSource','inv_UpgradeSource',
   99900,'INR',$2,$3,$2)`, [upgradeSubscription, upgradePeriod.starts_at, upgradePeriod.ends_at]);
 const {rows:[upgradeCycle]}=await db.query(
   "select record_subscription_usage_cycle($1,'pay_UpgradeSource') as cycle",[upgradeSubscription]);
 await db.query('update ai_usage_cycles set included_used=400000 where id=$1',[upgradeCycle.cycle]);
 const upgradeQuote = (id, { owner = 'upgrade-owner', brand = 'upgrade-qa', amount = 249900, tax = 1800 } = {}) =>
   db.query('select * from record_paid_upgrade_quote($1,$2,$3,$4,$5,$6,$7,$8)',
     [id, brand, owner, 'standard-test-v1', amount, 'INR', 'test-tax-v1', tax]).then(r => r.rows[0]);
 await db.exec('set role authenticated');
 await assert.rejects(upgradeQuote(quoteId), /permission denied/);
 await assert.rejects(db.query('select * from billing_paid_upgrade_quotes'), /permission denied/);
 await db.exec('set role service_role');
 await assert.rejects(upgradeQuote(quoteId, { owner: 'other-owner' }), /query returned no rows/);
 await assert.rejects(upgradeQuote(quoteId, { tax: null }), /invalid_upgrade_quote_terms/);
 const paidQuote = await upgradeQuote(quoteId);
 assert.equal(paidQuote.source_payment_id, 'pay_UpgradeSource');
 assert.equal(paidQuote.provider_subscription_id, 'sub_S');
 assert.equal(paidQuote.period_end.getTime(), upgradePeriod.ends_at.getTime());
 assert.equal(paidQuote.expires_at.getTime() - paidQuote.quoted_at.getTime(), 600000);
 const base = BigInt(paidQuote.period_end - paidQuote.period_start);
 const remaining = BigInt(paidQuote.period_end - paidQuote.quoted_at);
 assert.equal(paidQuote.subtotal_paise, Number((300000n * remaining + base) / (2n * base)));
 assert.equal(BigInt(paidQuote.included_token_increment), 2000000n * remaining / base);
 assert.equal(paidQuote.tax_paise, Math.round(paidQuote.subtotal_paise * 0.18));
 assert.equal(paidQuote.total_paise, paidQuote.subtotal_paise + paidQuote.tax_paise);
 assert.deepEqual(await upgradeQuote(quoteId), paidQuote);
 await assert.rejects(upgradeQuote(quoteId, { amount: 249901 }), /upgrade_quote_id_conflict/);
 await assert.rejects(db.query('update billing_paid_upgrade_quotes set tax_paise=0'), /permission denied/);
 assert.equal((await db.query('select plan_version from billing_subscriptions where id=$1',[upgradeSubscription])).rows[0].plan_version,
   'starter-test-v1', 'quote does not activate an upgrade');
 await db.exec('reset role');
 const secondQuote = await upgradeQuote(randomUUID());
 const expiredQuote = await upgradeQuote(randomUUID());
 await db.query(`update billing_paid_upgrade_quotes
   set quoted_at=quoted_at-interval '2 minutes', expires_at=quoted_at-interval '1 minute' where id=$1`,
   [expiredQuote.id]);
 const confirm = (q, {owner='upgrade-owner', total=q.total_paise, providerPlan='plan_Standard', tax=1800}={}) =>
   db.query('select * from confirm_paid_upgrade_quote($1,$2,$3,$4,$5,$6,$7,$8,$9)',
     [q.id,'upgrade-qa',owner,providerPlan,'paid-upgrade-v1',total,'INR','test-tax-v1',tax]).then(r=>r.rows[0]);
 const claimUpgrade = q => db.query('select claim_paid_upgrade_mandate_creation($1,$2,$3) as result',
   [q.id,'upgrade-qa','upgrade-owner']).then(r=>r.rows[0].result);
 const closeUpgrade = q => db.query('select close_unstarted_paid_upgrade($1,$2,$3) as result',
   [q.id,'upgrade-qa','upgrade-owner']).then(r=>r.rows[0].result);
 const openReplacement = () => db.query(`insert into billing_mandate_replacements (
   id,subscription_id,old_provider_subscription_id,provider_plan_id,plan_version,scheduled_start_at,consent_version
 ) values ($1,$2,'sub_S','plan_S','starter-test-v1',$3,'test') returning id`,
   [randomUUID(),upgradeSubscription,upgradePeriod.ends_at]).then(r=>r.rows[0].id);
 await db.exec('set role authenticated');
 await assert.rejects(confirm(paidQuote), /permission denied/);
 await assert.rejects(claimUpgrade(paidQuote), /permission denied/);
 await assert.rejects(closeUpgrade(paidQuote), /permission denied/);
 await db.exec('set role service_role');
 await assert.rejects(confirm(paidQuote,{owner:'other-owner'}), /query returned no rows/);
 await assert.rejects(confirm(paidQuote,{total:paidQuote.total_paise+1}), /paid_upgrade_consent_mismatch/);
 await assert.rejects(confirm(paidQuote,{tax:0}), /paid_upgrade_consent_mismatch/);
 await assert.rejects(confirm(expiredQuote), /paid_upgrade_quote_stale/);
 await db.query("update billing_subscriptions set paid_until=paid_until+interval '1 day' where id=$1",[upgradeSubscription]);
 await assert.rejects(confirm(paidQuote), /paid_upgrade_quote_stale/);
 await db.query('update billing_subscriptions set paid_until=$2 where id=$1',[upgradeSubscription,upgradePeriod.ends_at]);
 const pendingReplacement = await openReplacement();
 await assert.rejects(confirm(paidQuote), /paid_upgrade_quote_stale/);
 await db.query("update billing_mandate_replacements set closed_at=clock_timestamp() where id=$1",[pendingReplacement]);
 const confirmed = await confirm(paidQuote);
 assert.deepEqual(await confirm(paidQuote), confirmed);
 await assert.rejects(confirm(paidQuote,{providerPlan:'plan_Different'}), /paid_upgrade_consent_mismatch/);
 await assert.rejects(confirm(secondQuote), /paid_upgrade_already_in_progress/);
 await assert.rejects(openReplacement(), /paid_upgrade_already_in_progress/);
 assert.equal(await closeUpgrade(paidQuote),'closed');
 assert.equal(await claimUpgrade(paidQuote),'closed');
 await confirm(secondQuote);
 await db.query("update billing_subscriptions set cancel_requested_at=clock_timestamp() where id=$1",[upgradeSubscription]);
 await assert.rejects(claimUpgrade(secondQuote), /paid_upgrade_quote_stale/);
 await db.query('update billing_subscriptions set cancel_requested_at=null where id=$1',[upgradeSubscription]);
 assert.equal(await claimUpgrade(secondQuote),'claimed');
 assert.equal(await claimUpgrade(secondQuote),'already_claimed');
 assert.equal(await closeUpgrade(secondQuote),'reconciliation_required');
 const {rows:[boundTerms]} = await db.query(`select date_trunc('second',q.expires_at) as expires_at,
   date_trunc('second',i.provider_create_claimed_at) as created_at
   from billing_paid_upgrade_quotes q join billing_paid_upgrade_intents i on i.quote_id=q.id
   where q.id=$1`,[secondQuote.id]);
 const bind = ({ mandate='sub_StandardQA', paidCount=0, expiry=boundTerms.expires_at, status='created' }={}) =>
   db.query('select * from bind_paid_upgrade_mandate($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
     [secondQuote.id,'upgrade-qa','upgrade-owner',mandate,'plan_Standard',secondQuote.period_end,
      expiry,boundTerms.created_at,1,paidCount,status]).then(result=>result.rows[0]);
 await assert.rejects(bind({mandate:'sub_S'}), /paid_upgrade_mandate_evidence_mismatch/);
 await assert.rejects(bind({paidCount:1}), /paid_upgrade_mandate_evidence_mismatch/);
 await assert.rejects(bind({status:'authenticated'}), /paid_upgrade_mandate_evidence_mismatch/);
 await assert.rejects(bind({expiry:secondQuote.period_end}), /paid_upgrade_mandate_evidence_mismatch/);
 const boundMandate = await bind();
 assert.equal(boundMandate.provider_subscription_id,'sub_StandardQA');
 assert.deepEqual(await bind(),boundMandate);
 await assert.rejects(bind({mandate:'sub_DuplicateQA'}), /paid_upgrade_mandate_conflict/);
 const active = (await db.query('select plan_version,provider_subscription_id,paid_until from billing_subscriptions where id=$1',
   [upgradeSubscription])).rows[0];
 assert.equal(active.plan_version,'starter-test-v1');
 assert.equal(active.provider_subscription_id,'sub_S');
 assert.equal(active.paid_until.getTime(),upgradePeriod.ends_at.getTime());
 const authorizeUpgrade = ({chargeAt=secondQuote.period_end,paidCount=0,status='authenticated'}={})=>
   db.query('select * from record_paid_upgrade_mandate_authorization($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
     [secondQuote.id,'upgrade-qa','upgrade-owner','sub_StandardQA','plan_Standard',secondQuote.period_end,
      chargeAt,boundTerms.expires_at,boundTerms.created_at,status,paidCount]).then(r=>r.rows[0]);
 await assert.rejects(authorizeUpgrade({chargeAt:boundTerms.expires_at}), /paid_upgrade_authorization_evidence_mismatch/);
 await assert.rejects(authorizeUpgrade({paidCount:1}), /paid_upgrade_authorization_evidence_mismatch/);
 await assert.rejects(authorizeUpgrade({status:'created'}), /paid_upgrade_authorization_evidence_mismatch/);
 await db.query('update billing_subscriptions set renewal_charge_review_required=true where id=$1',[upgradeSubscription]);
 await assert.rejects(authorizeUpgrade(), /paid_upgrade_quote_stale/);
 await db.query('update billing_subscriptions set renewal_charge_review_required=false where id=$1',[upgradeSubscription]);
 await assert.rejects(authorizeUpgrade(), /paid_upgrade_predecessor_hold_order/);
 const hold = async () => (await db.query('select claim_paid_upgrade_predecessor_pause($1,$2,$3) as status',
   [secondQuote.id,'upgrade-qa','upgrade-owner'])).rows[0].status;
 assert.equal(await hold(),'claimed');
 assert.equal(await hold(),'already_claimed');
 const recordPause = due => db.query('select * from record_paid_upgrade_predecessor_pause($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
   [secondQuote.id,'upgrade-qa','upgrade-owner','sub_S','plan_S','paused',secondQuote.period_start,secondQuote.period_end,due,secondQuote.source_payment_id]).then(r=>r.rows[0]);
 await assert.rejects(recordPause(secondQuote.period_end),/paid_upgrade_predecessor_pause_evidence_mismatch/);
 assert.ok((await recordPause(null)).predecessor_pause_verified_at);
 await db.query("update billing_subscriptions set provider_status='paused' where id=$1",[upgradeSubscription]);
 assert.equal((await db.query("select billing_channel_allowed('upgrade-qa','widget') as allowed")).rows[0].allowed,true);
 await db.exec('begin');
 const authLease = randomUUID();
 const claimAuth = () => db.query('select * from claim_paid_upgrade_recovery($1)',[authLease]);
 await db.query('update billing_subscriptions set renewal_charge_review_required=true where id=$1',[upgradeSubscription]);
 assert.equal((await claimAuth()).rows.length,0,'financial review fences authorization polling');
 await db.query('update billing_subscriptions set renewal_charge_review_required=false where id=$1',[upgradeSubscription]);
 await db.exec('set local role service_role');
 assert.equal((await claimAuth()).rows[0].quote_id,secondQuote.id);
 assert.equal((await claimAuth()).rows.length,0,'the worker cannot lease the same quote twice');
 await db.exec('rollback');
 const authorizedUpgrade = await authorizeUpgrade();
 assert.ok(authorizedUpgrade.mandate_authorization_verified_at);
 assert.deepEqual(await authorizeUpgrade(),authorizedUpgrade);
 assert.equal((await db.query('select plan_version from billing_subscriptions where id=$1',[upgradeSubscription])).rows[0].plan_version,'starter-test-v1');

 assert.equal(await closeUpgrade(secondQuote),'reconciliation_required');

 await assert.rejects(openReplacement(), /paid_upgrade_already_in_progress/);
 const ownerArgs=[secondQuote.id,'upgrade-qa','upgrade-owner'];
 const abort=async(args=ownerArgs)=>(await db.query('select * from request_paid_upgrade_abort($1,$2,$3)',args)).rows[0];
 const closed=(status='cancelled',mandate='sub_StandardQA',paid=0)=>db.query(
   'select * from record_paid_upgrade_candidate_closed($1,$2,$3,$4,$5,$6)',[...ownerArgs,mandate,status,paid]);
 const resume=async()=> (await db.query('select claim_paid_upgrade_predecessor_resume($1,$2,$3) as attempt',ownerArgs)).rows[0].attempt;
 const defer=(attempt,seconds)=>db.query('select defer_paid_upgrade_predecessor_resume($1,$2,$3,$4,$5)',[...ownerArgs,attempt,seconds]);
 const finish=(status='active',anchor=secondQuote.period_end)=>db.query(
   'select * from finish_paid_upgrade_abort($1,$2,$3,$4,$5,$6,$7,$8)',[
     ...ownerArgs,'sub_S',status,anchor,secondQuote.period_start,secondQuote.period_end]);
 const claimProration=async (total=secondQuote.total_paise)=>(await db.query(
   'select claim_paid_upgrade_proration($1,$2,$3,$4,$5,$6) as reply',
   [...ownerArgs,'paid-upgrade-payment-v1',total,secondQuote.currency])).rows[0].reply;
 const leaseId=randomUUID();
 const lease=async(id=leaseId)=>(await db.query('select * from claim_paid_upgrade_recovery($1)',[id])).rows[0];
 const finishLease=async(id,result)=>(await db.query('select finish_paid_upgrade_recovery($1,$2,$3) as saved',
   [secondQuote.id,id,result])).rows[0].saved;
 assert.equal(await lease(),undefined);
 await assert.rejects(claimProration(secondQuote.total_paise+1),/paid_upgrade_proration_consent_mismatch/);
 const {claimed,intent:paymentIntent}=await claimProration();
 assert.equal(claimed,true);
 assert.equal((await lease()).quote_id,secondQuote.id);
 assert.equal(await lease(randomUUID()),undefined);
 assert.equal(await finishLease(randomUUID(),'waiting'),false);
 assert.equal(await finishLease(leaseId,'done'),false);
 assert.equal(await finishLease(leaseId,'waiting'),true);
 assert.equal(await lease(),undefined);
 assert.equal((await claimProration()).claimed,false);
 assert.ok(Date.parse(paymentIntent.proration_expires_at)>secondQuote.expires_at.getTime());
 const linkCreated=new Date(Math.floor(Date.parse(paymentIntent.proration_claimed_at)/1000)*1000);
 const ref='tu_'+secondQuote.id.replaceAll('-','');
 const bindProration=(reference=ref)=>db.query('select * from bind_paid_upgrade_proration($1,$2,$3,$4,$5,$6,$7,$8,$9)',[
   ...ownerArgs,'plink_UpgradeQA',reference,secondQuote.total_paise,secondQuote.currency,paymentIntent.proration_expires_at,linkCreated]);
 const closeProration=(paid=0)=>db.query('select * from record_paid_upgrade_proration_closed($1,$2,$3,$4,$5,$6,$7)',[
   ...ownerArgs,'plink_UpgradeQA','cancelled',paid,linkCreated]);
 const capture=(total=secondQuote.total_paise)=>db.query(
   'select * from record_paid_upgrade_proration_capture($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[
     ...ownerArgs,'plink_UpgradeQA','pay_ProrationQA','order_ProrationQA',total,'INR',linkCreated,linkCreated]);
 const holdHandoff=async()=>(await db.query('select * from hold_unapplicable_paid_upgrade($1,$2,$3)',ownerArgs)).rows[0];
 const closeHeld=async(status='cancelled')=>(await db.query(
   'select * from record_held_upgrade_candidate_closed($1,$2,$3,$4,$5,$6)',
   [...ownerArgs,'sub_StandardQA',status,0])).rows[0];
 const receipt=(event,result,id='evt_Original',link='plink_UpgradeQA')=>db.query(
   'select record_paid_upgrade_webhook_receipt($1,$2,$3,$4,$5,$6,$7)',
   [secondQuote.id,upgradeSubscription,link,'a'.repeat(64),event,id,result]);
 await assert.rejects(bindProration('foreign'),/paid_upgrade_payment_link_mismatch/);
 assert.equal((await bindProration()).rows[0].proration_link_id,'plink_UpgradeQA');
 await assert.rejects(closeProration(),/paid_upgrade_proration_closure_unverified/);
 await assert.rejects(capture(secondQuote.total_paise-1),/paid_upgrade_proration_capture_unverified/);
 await assert.rejects(closeHeld(),/paid_upgrade_held_candidate_closure_unverified/);
 await assert.rejects(receipt('payment_link.paid','captured'),/paid_upgrade_webhook_evidence_missing/);

 // Exercise successful application and its errors without losing the same checkout's abort fixture.
 const retire=async ()=>(await db.query('select claim_paid_upgrade_retirement($1,$2,$3) as attempt',ownerArgs)).rows[0].attempt;
 const applyUpgrade=(ended, charge=secondQuote.period_end, features=['widget','whatsapp'])=>db.query(
   'select * from apply_verified_paid_upgrade($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)',[
    ...ownerArgs,'sub_S','plan_S',secondQuote.period_start,ended,'sub_StandardQA',charge,'pay_ProrationQA',
    JSON.stringify(features),30,30000]);
 const expectedCycle=()=>db.query(`select included_allowance,included_used,included_reserved,source_payment_id,period_end
   from ai_usage_cycles where id=$1`,[upgradeCycle.cycle]).then(r=>r.rows[0]);
 const expectUpgradeRejection=async (op,pattern)=>{
   await db.exec('savepoint rejected_paid_switch');
   await assert.rejects(op(),pattern);
   await db.exec('rollback to savepoint rejected_paid_switch');
   await db.exec('release savepoint rejected_paid_switch');
 };
 const adjustmentArgs=[secondQuote.id,'plink_UpgradeQA','order_ProrationQA','pay_ProrationQA',secondQuote.total_paise,'INR',linkCreated,linkCreated];
 const refund=(id,amount,cumulative,args=adjustmentArgs)=>db.query(
   'select record_verified_paid_upgrade_refund($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) as outcome',
   [...args,id,amount,cumulative]).then(r=>r.rows[0].outcome);
 const dispute=(status,deducted)=>db.query(
   'select record_verified_paid_upgrade_dispute($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) as outcome',
   [...adjustmentArgs,'disp_UpgradeQA',status,'chargeback',500,deducted]).then(r=>r.rows[0].outcome);
 const readUpgrade=async()=>(await db.query('select * from billing_paid_upgrade_intents where quote_id=$1',[secondQuote.id])).rows[0];
 await db.exec('begin');
 await expectUpgradeRejection(()=>refund('rfnd_Mismatch',100,100,[
   ...adjustmentArgs.slice(0,4),secondQuote.total_paise-1,...adjustmentArgs.slice(5)
 ]),/paid_upgrade_adjustment_target_mismatch/);
 await expectUpgradeRejection(()=>refund('rfnd_TooMuch',100,99),/paid_upgrade_refund_evidence_mismatch/);
 assert.equal((await readUpgrade()).proration_outcome,null,'invalid refund cannot backfill capture');
 await db.query('select * from record_paid_upgrade_refund_observation($1,$2,$3,$4,$5,$6,$7,$8,$9)',
   [...adjustmentArgs,300]);
 assert.equal((await readUpgrade()).proration_financial_review_reason,'refund');
 assert.equal(Number((await db.query('select count(*) as n from billing_paid_upgrade_refunds')).rows[0].n),0);
 assert.equal(await refund('rfnd_SecondQA',200,300),'recorded');
 assert.equal(await refund('rfnd_FirstQA',100,300),'recorded');
 assert.equal(await refund('rfnd_FirstQA',100,300),'already_recorded');
 await expectUpgradeRejection(()=>refund('rfnd_FirstQA',101,300),/paid_upgrade_refund_identity_conflict/);
 await expectUpgradeRejection(()=>refund('rfnd_ExtraQA',1,300),/paid_upgrade_refund_total_exceeds_evidence/);
 const refunded=await readUpgrade();
 assert.equal(refunded.proration_outcome,'captured','refund delivered first preserves original capture evidence');
 assert.equal(refunded.proration_financial_review_reason,'refund');
 assert.equal(refunded.proration_provider_refunded_paise,300);
 await expectUpgradeRejection(retire,/paid_upgrade_application_requires_review/);
 assert.equal((await holdHandoff()).paid_handoff_hold_reason,'financial_review');
 await db.exec('rollback');

 await db.exec('begin');
 assert.equal(await dispute('won',0),'recorded');
 assert.equal((await readUpgrade()).proration_financial_review_at,null);
 assert.equal(await dispute('open',null),'recorded');
 assert.equal(await dispute('open',null),'already_recorded');
 assert.equal(await dispute('lost',500),'recorded');
 assert.equal(await dispute('open',null),'already_recorded');
 assert.equal((await readUpgrade()).proration_financial_review_reason,'dispute');
 assert.equal(Number((await db.query('select count(*) as n from billing_paid_upgrade_dispute_observations')).rows[0].n),3);
 await expectUpgradeRejection(retire,/paid_upgrade_application_requires_review/);
 await db.exec('rollback');

 await assert.rejects(retire(),/paid_upgrade_application_requires_review/);
 await db.exec('begin');
 const reservationId=randomUUID();
 assert.equal((await db.query("select reserve_wallet_usage($1,'upgrade-qa','widget','fixture',200,100000000) as result",
   [reservationId])).rows[0].result,'allowed');
 const before=await expectedCycle();
 await capture();
 // New verified evidence wakes the job even after an earlier waiting poll.
 assert.equal((await lease()).quote_id,secondQuote.id);
 assert.equal(await finishLease(leaseId,'waiting'),true);
 assert.equal(await retire(),1);
 assert.equal(await retire(),null);
 const ended=new Date(Math.floor(Date.now()/1000)*1000);
 await expectUpgradeRejection(()=>applyUpgrade(ended,boundTerms.expires_at),/paid_upgrade_application_evidence_mismatch/);
 await expectUpgradeRejection(()=>applyUpgrade(ended,secondQuote.period_end,['instagram']),/paid_upgrade_catalog_snapshot_invalid/);
 await db.query("update billing_subscriptions set cancel_requested_at=clock_timestamp() where id=$1",[upgradeSubscription]);
 await expectUpgradeRejection(()=>applyUpgrade(ended),/paid_upgrade_application_requires_review/);
 await db.query("update billing_subscriptions set cancel_requested_at=null, provider_status='cancelled',cancelled_at=clock_timestamp() where id=$1",[upgradeSubscription]);
 const applied=(await applyUpgrade(ended)).rows[0];
 assert.ok(applied.applied_at);
 assert.equal(applied.applied_cycle_id,upgradeCycle.cycle);
 assert.deepEqual((await applyUpgrade(ended)).rows[0],applied);
 const mandateHistory=(id,provider)=>db.query('select * from list_paid_upgrade_mandates($1,$2)',[id,provider]).then(r=>r.rows);
 await expectUpgradeRejection(async()=>{
   await db.exec('set local role authenticated');
   await mandateHistory(upgradeSubscription,null);
 },/permission denied/);
 await db.exec('set local role service_role');
 const [historical]=await mandateHistory(null,'sub_S');
 assert.deepEqual(await mandateHistory(upgradeSubscription,null),[historical]);
 assert.equal(historical.kind,'paid_upgrade_predecessor');
 assert.equal(historical.subscription_id,upgradeSubscription);
 assert.equal(historical.plan_id,'plan_S');
 assert.equal(historical.amount_paise,99900);
 assert.equal(historical.source_payment_id,'pay_UpgradeSource');
 assert.deepEqual(historical.ended_at,ended);
 assert.deepEqual(await mandateHistory(null,'sub_StandardQA'),[],'an activated candidate is now current');
 assert.deepEqual(await mandateHistory(randomUUID(),'sub_S'),[],'ambiguous lookup input must not expose another tenant');
 assert.deepEqual(await mandateHistory(randomUUID(),null),[]);
 await db.exec('reset role');
 const after=await expectedCycle();
 assert.equal(Number(after.included_allowance)-Number(before.included_allowance),Number(secondQuote.included_token_increment));
 assert.equal(after.included_used,before.included_used);
 assert.equal(after.included_reserved,before.included_reserved);
 assert.equal(after.source_payment_id,'pay_UpgradeSource');
 assert.deepEqual(after.period_end,secondQuote.period_end);
 const {rows:[switched]}=await db.query(`select plan_version,provider_subscription_id,provider_status,provider_start_at,
   paid_until,cancelled_at from billing_subscriptions where id=$1`,[upgradeSubscription]);
 assert.equal(switched.plan_version,'standard-test-v1');
 assert.equal(switched.provider_subscription_id,'sub_StandardQA');
 assert.equal(switched.provider_status,'authenticated');
 assert.deepEqual(switched.provider_start_at,secondQuote.period_end);
 assert.deepEqual(switched.paid_until,secondQuote.period_end);
 assert.equal(switched.cancelled_at,null);
 assert.equal((await db.query("select billing_channel_allowed('upgrade-qa','whatsapp') as allowed")).rows[0].allowed,true);
 assert.equal(Number((await db.query('select count(*) as n from billing_subscription_payments where subscription_id=$1',[upgradeSubscription])).rows[0].n),1);
 await db.exec('savepoint automatic_registration');
 const registrationId=randomUUID();
 const claimRegistration=async (owner='upgrade-owner',cap=118000,id=registrationId)=>(await db.query(
   `select claim_wallet_auto_topup_registration($1,'upgrade-qa',$2,10000,50000,'qa-tax-v1',1800,59000,$3,'wallet-auto-topup-v1') as state`,
   [id,owner,cap])).rows[0].state;
 await expectUpgradeRejection(async()=>{
   await db.exec('set local role authenticated');
   await claimRegistration();
 },/permission denied/);
 await expectUpgradeRejection(()=>claimRegistration('another-owner'),{code:'P0002'});
 await expectUpgradeRejection(()=>claimRegistration('upgrade-owner',58000),/cap_below_recharge/);
 await db.query("update billing_subscriptions set paid_until=clock_timestamp()-interval '1 second' where id=$1",[upgradeSubscription]);
 assert.equal(await claimRegistration(),'paid_cycle_required');
 await db.query('update billing_subscriptions set paid_until=$2 where id=$1',[upgradeSubscription,secondQuote.period_end]);
 assert.equal(await claimRegistration(),'claimed');
 assert.equal(await claimRegistration(),'already_claimed');
 const registration=(await db.query('select * from ai_wallet_auto_topup_registrations where consent_id=$1',[registrationId])).rows[0];
 assert.equal(registration.checkout_expires_at-registration.created_at,3600000);
 assert.equal(registration.mandate_expires_at-registration.created_at,90*86400000);
 const registrationBinding=async (cap=59000,order='order_Registration')=>(await db.query(
   `select bind_wallet_auto_topup_registration_link($1,'upgrade-qa','upgrade-owner','inv_Registration',$2,'cust_Registration',$3,$4,$5) as state`,
   [registrationId,order,registration.checkout_expires_at,registration.mandate_expires_at,cap])).rows[0].state;
 await expectUpgradeRejection(()=>registrationBinding(60000),/registration_evidence_mismatch/);
 assert.equal(await registrationBinding(),'bound');
 assert.equal(await registrationBinding(),'already_bound');
 await expectUpgradeRejection(()=>registrationBinding(59000,'order_Other'),/registration_conflict/);
 assert.equal((await db.query("select reserve_wallet_auto_topup_budget($1,'upgrade-qa',$2) as state",[randomUUID(),registrationId]))
   .rows[0].state,'authorization_required','a bound registration link alone does not enable debits');
 await db.query("select disable_wallet_auto_topup($1,'upgrade-qa','upgrade-owner')",[registrationId]);
 assert.equal(await claimRegistration(),'closed');
 assert.equal(await claimRegistration('upgrade-owner',118000,randomUUID()),'earlier_registration_unresolved');
 const cancelRegistration=async (invoice='inv_Registration',brand='upgrade-qa',owner='upgrade-owner')=>(await db.query(
   `select record_wallet_auto_topup_registration_cancellation($1,$2,$3,$4,'order_Registration','cust_Registration',$5) as state`,
   [registrationId,brand,owner,invoice,registration.created_at])).rows[0].state;
 await expectUpgradeRejection(async()=>{
   await db.exec('set local role authenticated');
   await cancelRegistration();
 },/permission denied/);
 await expectUpgradeRejection(()=>cancelRegistration('inv_Other'),/cancellation_evidence_mismatch/);
 await expectUpgradeRejection(()=>cancelRegistration('inv_Registration','other'),/query returned no rows/);
 assert.equal(await cancelRegistration(),'closed');
 assert.equal(await cancelRegistration(),'already_closed');
 assert.equal(await claimRegistration('upgrade-owner',118000,randomUUID()),'claimed','exact provider closure unlocks a replacement before expiry');
 await db.exec('rollback to savepoint automatic_registration; release savepoint automatic_registration');
 await db.exec('savepoint wallet_direct_registration');
 const directId = randomUUID();
 const setupBlock = (owner = 'upgrade-owner') => db.query(
   "select wallet_auto_topup_setup_block('upgrade-qa',$1,null) as blocker", [owner]).then(r=>r.rows[0].blocker);
 assert.equal(await setupBlock(),null);
 assert.equal(await setupBlock('other-owner'),'not_found');
 const directClaim = (id = directId) => db.query(`select claim_wallet_standard_checkout(
   $1,'upgrade-qa','upgrade-owner',10000,50000,'qa-tax-v1',1800,59000,118000,'wallet-auto-topup-v1') state`,[id]).then(r=>r.rows[0].state);
 await expectUpgradeRejection(async()=>{
   await db.exec('set local role authenticated');
   await directClaim();
 },/permission denied/);
 await expectUpgradeRejection(async()=>{
   await db.exec('set local role authenticated');
   await setupBlock();
 },/permission denied/);
 assert.equal(await directClaim(),'claimed');
 assert.equal(await directClaim(),'already_claimed');
 const direct = (await db.query('select * from ai_wallet_auto_topup_registrations where consent_id=$1',[directId])).rows[0];
 assert.equal(direct.checkout_kind,'standard_checkout');
 const directBind = (order = 'order_DirectQA') => db.query(`select bind_wallet_standard_checkout(
   $1,'upgrade-qa','upgrade-owner',$2,'cust_DirectQA',59000,$3) state`,[directId,order,direct.mandate_expires_at]).then(r=>r.rows[0].state);
 assert.equal(await directBind(),'bound');
 assert.equal(await directBind(),'already_bound');
 await expectUpgradeRejection(()=>directBind('order_ForeignQA'),/binding_conflict/);
 const verifyDirect = (order = 'order_DirectQA') => db.query(`select verify_wallet_standard_checkout(
   $1,'upgrade-qa','upgrade-owner',$2,'cust_DirectQA','token_DirectQA','pay_DirectQA',clock_timestamp(),$3) state`,
   [directId,order,direct.mandate_expires_at]).then(r=>r.rows[0].state);
 await expectUpgradeRejection(()=>verifyDirect(),/payment_invalid/);
 assert.equal((await db.query(`select open_wallet_standard_checkout(
   $1,'upgrade-qa','upgrade-owner','order_DirectQA') state`,[directId])).rows[0].state,'open');
 await expectUpgradeRejection(()=>verifyDirect('order_ForeignQA'),/payment_invalid/);
 await db.exec('savepoint direct_late_payment');
 await db.query("select disable_wallet_auto_topup($1,'upgrade-qa','upgrade-owner')",[directId]);
 assert.equal(await verifyDirect(),'review_required');
 assert.deepEqual((await db.query(`select r.late_payment_id,c.verified_at from ai_wallet_auto_topup_registrations r
   join ai_wallet_auto_topup_consents c on c.id=r.consent_id where c.id=$1`,[directId])).rows[0],
   {late_payment_id:'pay_DirectQA',verified_at:null});
 assert.equal(await setupBlock(),'earlier_standard_checkout_unresolved');
 assert.equal(await directClaim(randomUUID()),'earlier_standard_checkout_unresolved');
 const reconcileLate = (status = 'confirmed', token = 'token_DirectQA') => db.query(`select reconcile_late_wallet_mandate(
   $1,'upgrade-qa','upgrade-owner','order_DirectQA','cust_DirectQA','pay_DirectQA',$2,$3) state`,[directId,token,status]).then(r=>r.rows[0].state);
 await expectUpgradeRejection(async()=>{
   await db.exec('set local role authenticated');
   await reconcileLate();
 },/permission denied/);
 assert.equal(await reconcileLate(),'claimed');
 assert.equal(await reconcileLate(),'pending');
 await expectUpgradeRejection(()=>reconcileLate('cancelled','token_Other'),/evidence_mismatch/);
 assert.equal(await reconcileLate('cancelled'),'closed');
 assert.equal(await reconcileLate('cancelled'),'closed');
 assert.equal(await setupBlock(),null);
 assert.equal(await directClaim(randomUUID()),'claimed');
 await db.exec('rollback to savepoint direct_late_payment; release savepoint direct_late_payment');
 const directPaymentTime=(await db.query('select clock_timestamp() observed')).rows[0].observed;
 const directConfirm=()=>db.query(`select verify_wallet_standard_checkout(
   $1,'upgrade-qa','upgrade-owner','order_DirectQA','cust_DirectQA','token_DirectQA','pay_DirectQA',$2,$3) state`,
   [directId,directPaymentTime,direct.mandate_expires_at]).then(r=>r.rows[0].state);
 assert.equal(await directConfirm(),'verified');
 assert.equal(await directConfirm(),'already_verified');
 assert.equal((await expectedCycle()).included_used,after.included_used);
 await db.exec('rollback to savepoint wallet_direct_registration; release savepoint wallet_direct_registration');
 console.log('PASS direct wallet checkout: owner isolation, exact binding, opening, late-payment hold and verified replay');
 await db.exec('savepoint automatic_recharge');
 const topupConsent=randomUUID(), updatedConsent=randomUUID();
 const configureTopup=(consent, cap=118000)=>db.query(`select record_wallet_auto_topup_consent(
    $1,'upgrade-qa','upgrade-owner','INR',10000,50000,'qa-tax-v1',1800,59000,$2,'wallet-auto-topup-v1')`,[consent,cap]);
 const reserveTopup=async (id=randomUUID(), consent=topupConsent, brand='upgrade-qa')=>(await db.query(
    'select reserve_wallet_auto_topup_budget($1,$2,$3) as status',[id,brand,consent])).rows[0].status;
 const releaseTopup=async id=>(await db.query(
    "select release_unsubmitted_wallet_auto_topup_budget($1,'upgrade-qa') as status",[id])).rows[0].status;
 const authorizeTopup=(consent, suffix)=>db.query(`select bind_verified_wallet_auto_topup_authorization(
    $1,'upgrade-qa','upgrade-owner','INR','cust_Topup',$2,$3,59000,clock_timestamp(),clock_timestamp()+interval '30 days')`,
    [consent,'token_Topup$'+suffix,'pay_TopupAuth'+suffix]);
 const disableTopup=consent=>db.query("select disable_wallet_auto_topup($1,'upgrade-qa','upgrade-owner')",[consent]);
 const manualId=randomUUID();
 const manualTopup=()=>db.query(`insert into ai_wallet_recharges
    (id,brand_id,owner_user_id,net_paise,tax_paise,total_paise) values($1,'upgrade-qa','upgrade-owner',10000,1800,11800)`,[manualId]);
 await configureTopup(topupConsent);
 assert.equal(await reserveTopup(),'authorization_required');
 await authorizeTopup(topupConsent,'First');
 await expectUpgradeRejection(async()=>{
   await db.exec('set local role authenticated');
   await reserveTopup();
 },/permission denied/);
 await db.query('update billing_subscriptions set paid_until=null where id=$1',[upgradeSubscription]);
 assert.equal(await reserveTopup(),'paid_cycle_required','a trial cannot reserve an automatic debit');
 await db.query("update billing_subscriptions set paid_until=clock_timestamp()-interval '1 hour' where id=$1",[upgradeSubscription]);
 assert.equal(await reserveTopup(),'paid_cycle_required','even the first hour of grace cannot start an automatic debit');
 await db.query('update billing_subscriptions set paid_until=$2, renewal_charge_review_required=true where id=$1',
   [upgradeSubscription,secondQuote.period_end]);
 assert.equal(await reserveTopup(),'paid_cycle_required','financial review blocks automatic debit');
 await db.query('update billing_subscriptions set renewal_charge_review_required=false where id=$1',[upgradeSubscription]);
 const pendingIncludedCorrection = async () => {
   const slow=randomUUID(), fast=randomUUID();
   await db.exec("savepoint included_correction_topup");
   // Other fixtures keep older holds open. Isolate this pair's overlap evidence.
   await db.query(`update ai_wallet_reservations set funding_held_at=null
     where brand_id='upgrade-qa' and status in ('reserved','unknown')`);
   await db.query("update ai_credit_accounts set available_subpaise=100001000,reserved_subpaise=0 where brand_id='upgrade-qa'");
   await db.query(`update ai_usage_cycles set included_allowance=included_used+included_reserved+100
     where subscription_id=$1 and period_end=$2`,[upgradeSubscription,secondQuote.period_end]);
   for (const [id,channel] of [[slow,'widget'],[fast,'whatsapp']]) {
     const {rows:[reservation]}=await db.query(`select reserve_funded_ai_usage(
       $1,'upgrade-qa',$2,'model',100,100000,199000000) as state`,[id,channel]);
     assert.equal(reservation.state,'allowed');
   }
   const {rows:[charge]}=await db.query('select settle_wallet_usage($1,40) as state',[fast]);
   assert.equal(charge.state,'settled');
   return {
     finish: actual => db.query('select settle_wallet_usage($1,$2) as state',[slow,actual]),
     restore: () => db.exec('rollback to savepoint included_correction_topup; release savepoint included_correction_topup')
   };
 };
 const reserveCorrection=await pendingIncludedCorrection();
 assert.equal(await reserveTopup(),'funding_pending');
 await reserveCorrection.finish(10);
 assert.equal(await reserveTopup(),'threshold_not_reached');
 await reserveCorrection.restore();

 await db.query("update ai_credit_accounts set available_subpaise=1000,reserved_subpaise=150000000 where brand_id='upgrade-qa'");
 assert.equal(await reserveTopup(),'threshold_not_reached','temporary holds are not settled spending');
 await db.query("update ai_credit_accounts set available_subpaise=0,reserved_subpaise=0 where brand_id='upgrade-qa'");
 await db.query("insert into ai_spending_policies(brand_id,daily_cap_subpaise) values('upgrade-qa',0)");
 assert.equal(await reserveTopup(),'spending_cap_reached');
 await db.query("delete from ai_spending_policies where brand_id='upgrade-qa'");
 await manualTopup();
 assert.equal(await reserveTopup(),'recharge_pending');
 await db.query('delete from ai_wallet_recharges where id=$1',[manualId]);
 const debitId=randomUUID(), secondDebitId=randomUUID();
 assert.equal(await reserveTopup(debitId),'reserved');
 assert.equal(await reserveTopup(debitId),'already_reserved');
 await expectUpgradeRejection(manualTopup,/pending_recharge_exists/);
 assert.equal(await reserveTopup(),'recharge_pending');
 assert.equal(await releaseTopup(debitId),'released');
 assert.equal(await releaseTopup(debitId),'already_released');
 assert.equal(await reserveTopup(debitId),'closed');
 assert.equal(await reserveTopup(secondDebitId),'reserved');
 const topupOrder='order_TopupSecond', topupPayment='pay_TopupSecond';
 const bindTopup=async ({
   id=secondDebitId, brand='upgrade-qa', orderId=topupOrder, receipt='wa_'+id.replaceAll('-',''), total=59000
 }={})=>(await db.query('select bind_wallet_auto_topup_order($1,$2,$3,$4,$5,$6) as status',
    [id,brand,orderId,receipt,total,'INR'])).rows[0].status;
 const claimTopup=async (id=secondDebitId, orderId=topupOrder, token='token_Topup$First')=>(await db.query(
   "select claim_wallet_auto_topup_dispatch($1,'upgrade-qa',$2,'cust_Topup',$3) as status",
   [id,orderId,token])).rows[0].status;
 const postTopup=async (paymentId=topupPayment, total=59000)=>(await db.query(
   "select post_verified_wallet_auto_topup_capture($1,'upgrade-qa',$2,$3,$4,'INR') as status",
   [secondDebitId,topupOrder,paymentId,total])).rows[0].status;
 const adjustTopup=async ({
   paymentId=topupPayment, id='rfnd_TopupFirst', kind='refund', amount=1000,
   cumulative=1000, status=null, phase=null, deducted=null
 }={})=>(await db.query(`select record_verified_wallet_auto_topup_adjustment(
   $1,'upgrade-qa',$2,$3,59000,'INR',$4,$5,$6,$7,$8,$9,$10) as status`,
   [secondDebitId,topupOrder,paymentId,id,kind,amount,cumulative,status,phase,deducted])).rows[0].status;
 await expectUpgradeRejection(async()=>{
   await db.exec('set local role authenticated');
   await bindTopup();
 },/permission denied/);
 assert.equal(await claimTopup(),'order_required');
 await expectUpgradeRejection(()=>bindTopup({brand:'other'}),/query returned no rows/);
 await expectUpgradeRejection(()=>bindTopup({receipt:'wrong'}),/order_evidence_mismatch/);
 await expectUpgradeRejection(()=>bindTopup({total:50000}),/order_evidence_mismatch/);
 const noticeClaim=async (brand='upgrade-qa', token='token_Topup$First')=>(await db.query(
   "select status, payment_after::text from claim_wallet_auto_topup_notice($1,$2,'cust_Topup',$3)",
   [secondDebitId,brand,token])).rows[0];
 const recordNotice=async ({receipt='wa_'+secondDebitId.replaceAll('-',''), total=59000,
   paymentAfter, deliveredAt=null, notice='notification_TopupSecond', token='token_Topup$First'}={})=>(await db.query(
   "select record_wallet_auto_topup_notice($1,'upgrade-qa',$2,$3,$4,'INR',$5,$6,$7,$8) as status",
   [secondDebitId,topupOrder,receipt,total,notice,token,paymentAfter,deliveredAt])).rows[0].status;
 await expectUpgradeRejection(async()=>{
   await db.exec('set local role authenticated');
   await noticeClaim();
 },/permission denied/);
 await expectUpgradeRejection(()=>noticeClaim('other'),/query returned no rows/);
 assert.equal((await noticeClaim('upgrade-qa','token_wrong')).status,'authorization_required');
 await db.query("update billing_subscriptions set paid_until=clock_timestamp()+interval '24 hours' where id=$1",[upgradeSubscription]);
 assert.equal((await noticeClaim()).status,'paid_cycle_required');
 await db.query('update billing_subscriptions set paid_until=$2 where id=$1',[upgradeSubscription,secondQuote.period_end]);
 const noticeCorrection=await pendingIncludedCorrection();
 assert.deepEqual(await noticeClaim(),{status:'funding_pending',payment_after:null});
 await noticeCorrection.restore();
 const pdn = await noticeClaim();
 assert.equal(pdn.status,'claimed');
 assert.deepEqual(await noticeClaim(),{status:'reconciliation_required',payment_after:pdn.payment_after});
 await expectUpgradeRejection(()=>recordNotice({paymentAfter:Number(pdn.payment_after)+1}),/notice_evidence_mismatch/);
 await expectUpgradeRejection(()=>recordNotice({paymentAfter:pdn.payment_after,token:'token_wrong'}),/notice_evidence_mismatch/);
 await expectUpgradeRejection(()=>recordNotice({paymentAfter:pdn.payment_after,total:58000}),/notice_evidence_mismatch/);
 assert.equal(await recordNotice({paymentAfter:pdn.payment_after}),'delivery_pending');
 assert.equal(await claimTopup(),'notice_required');
 assert.equal(await bindTopup(),'already_bound');
 await expectUpgradeRejection(()=>bindTopup({orderId:'order_Replacement'}),/order_conflict/);
 await expectUpgradeRejection(()=>postTopup(),/capture_evidence_mismatch/);
 assert.equal(await claimTopup(secondDebitId,topupOrder,'token_Wrong'),'authorization_required');
 await db.query("update billing_subscriptions set paid_until=clock_timestamp()-interval '1 hour' where id=$1",[upgradeSubscription]);
 assert.equal(await claimTopup(),'paid_cycle_required','a reserved debit cannot start during grace');
 await db.query('update billing_subscriptions set paid_until=$2, subscription_refund_review_required=true where id=$1',
   [upgradeSubscription,secondQuote.period_end]);
 assert.equal(await claimTopup(),'paid_cycle_required','review after reservation still blocks dispatch');
 await db.query('update billing_subscriptions set subscription_refund_review_required=false where id=$1',[upgradeSubscription]);
 await db.query("update ai_credit_accounts set available_subpaise=100000001 where brand_id='upgrade-qa'");
 assert.equal(await claimTopup(),'threshold_not_reached');
 await db.query("update ai_credit_accounts set available_subpaise=0 where brand_id='upgrade-qa'");
 await db.query("insert into ai_spending_policies(brand_id,cycle_cap_subpaise) values('upgrade-qa',0)");
 assert.equal(await claimTopup(),'spending_cap_reached');
 await db.query("delete from ai_spending_policies where brand_id='upgrade-qa'");
 await expectUpgradeRejection(()=>recordNotice({paymentAfter:pdn.payment_after,notice:'notification_Changed'}),/notice_evidence_conflict/);
 await expectUpgradeRejection(()=>recordNotice({paymentAfter:pdn.payment_after,deliveredAt:Math.floor(Date.now()/1000)+60}),/notice_evidence_mismatch/);
 const liveDelivery=Math.floor(Date.now()/1000);
 assert.equal(await recordNotice({paymentAfter:pdn.payment_after,deliveredAt:liveDelivery}),'delivered');
 assert.equal(await claimTopup(),'notice_waiting','recent delivery cannot dispatch');

 // Age the recorded provider claim and vary delivery relative to its due time.
 const ago=Math.floor(Date.now()/1000)-26*3600;
 const early=ago+90000;
 await db.query(`update ai_wallet_auto_topup_reservations set
   reserved_at=to_timestamp($2), notice_create_claimed_at=to_timestamp($2), notice_payment_after=$3,
   notice_delivered_at=extract(epoch from clock_timestamp())::bigint - 23*3600 where id=$1`,[secondDebitId,ago,early]);
 assert.equal(await claimTopup(),'notice_waiting','elapsed scheduled time cannot override 24 hours from actual delivery');
 const maturedDelivery=ago+30;
 await db.query(`update ai_wallet_auto_topup_reservations set notice_delivered_at=$2,
   notice_verified_at=clock_timestamp()-interval '1 minute' where id=$1`,[secondDebitId,maturedDelivery]);
 assert.equal(await claimTopup(),'notice_read_required');
 await expectUpgradeRejection(()=>recordNotice({paymentAfter:early,deliveredAt:maturedDelivery+1}),/notice_evidence_conflict/);
 assert.equal(await recordNotice({paymentAfter:early}),'delivery_pending');
 assert.equal(await claimTopup(),'notice_read_required','pending read must not refresh delivered evidence');
 assert.equal(await recordNotice({paymentAfter:early,deliveredAt:maturedDelivery}),'delivered');
 const prepareDispatch=async (id=randomUUID())=>(await db.query(
    "select prepare_wallet_auto_topup_tick('upgrade-qa',$1) as id",[id])).rows[0].id;
 const claimRecurring=async (notice='notification_TopupSecond', delivery=maturedDelivery)=>(await db.query(
   "select claim_wallet_auto_topup_recurring_payment($1,'upgrade-qa',$2,'cust_Topup','token_Topup$First',$3,$4) as status",
   [secondDebitId,topupOrder,notice,delivery])).rows[0].status;
 await expectUpgradeRejection(async()=>{await db.exec('set local role authenticated');await prepareDispatch()},/permission denied/);
 await expectUpgradeRejection(async()=>{await db.exec('set local role service_role');await claimTopup()},/permission denied/);
 assert.equal(await claimRecurring(),'authorization_required','a locally recorded token needs a bound registration');
 await db.query(`insert into ai_wallet_auto_topup_registrations
   (consent_id,created_at,checkout_expires_at,mandate_expires_at,provider_invoice_id,provider_order_id,provider_customer_id,bound_at)
   values($1, now()-interval '2 days', now()-interval '1 day', now()+interval '30 days',
   'inv_RecurringQa','order_RecurringRegistration','cust_Topup',now()-interval '1 day')`,[topupConsent]);
 assert.equal(await prepareDispatch(),secondDebitId,'the scheduler resumes the existing reservation');
 assert.equal(await claimRecurring('notification_Other'),'notice_required');
 assert.equal(await claimRecurring('notification_TopupSecond',maturedDelivery+1),'notice_required');
 await db.query("update billing_subscriptions set paid_until=clock_timestamp()+interval '15 seconds' where id=$1",[upgradeSubscription]);
 assert.equal(await claimRecurring(),'paid_cycle_required');
 await db.query('update billing_subscriptions set paid_until=$2 where id=$1',[upgradeSubscription,secondQuote.period_end]);
 const dispatchCorrection=await pendingIncludedCorrection();
 assert.equal(await claimRecurring(),'funding_pending');
 await dispatchCorrection.finish(100);
 assert.equal(await claimRecurring(),'claimed','a settled debit below threshold can proceed');
 await dispatchCorrection.restore();
 assert.equal(await claimRecurring(),'claimed');
 assert.equal(await prepareDispatch(),null,'the scheduler never sends a prior claim again');
 assert.equal(await claimRecurring(),'reconciliation_required');
 assert.equal((await db.query("select release_wallet_auto_topup_before_dispatch($1,'upgrade-qa','notice_expired') as status",
    [secondDebitId])).rows[0].status,'reconciliation_required','ambiguous dispatch retains gross reservation');

 const recoveryLease=randomUUID(), nextRecoveryLease=randomUUID();
 const claimTopupRecovery=async lease=>(await db.query(
   'select * from claim_wallet_auto_topup_recovery($1)',[lease])).rows;
 const finishTopupRecovery=async (lease,outcome)=>(await db.query(
   'select finish_wallet_auto_topup_recovery($1,$2,$3) as saved',[secondDebitId,lease,outcome])).rows[0].saved;
 await expectUpgradeRejection(async()=>{
   await db.exec('set local role authenticated');
   await claimTopupRecovery(recoveryLease);
 },/permission denied/);
 assert.deepEqual(await claimTopupRecovery(recoveryLease),[],'leave the immediate provider attempt time to finish');
 await db.query(`update ai_wallet_auto_topup_reservations set reserved_at=clock_timestamp()-interval '27 hours',
   provider_order_bound_at=clock_timestamp()-interval '25 hours',
   dispatch_claimed_at=clock_timestamp()-interval '24 hours 1 minute',
   recovery_next_at=clock_timestamp() where id=$1`,[secondDebitId]);
 assert.deepEqual(await claimTopupRecovery(recoveryLease),[{reservation_id:secondDebitId,order_id:topupOrder}]);
 assert.deepEqual(await claimTopupRecovery(nextRecoveryLease),[],'a second worker cannot claim an active read-back');
 assert.equal(await finishTopupRecovery(nextRecoveryLease,'pending'),false);
 assert.equal(await finishTopupRecovery(recoveryLease,'settled'),false,'a job cannot mark an unposted payment settled');
 assert.equal(await finishTopupRecovery(recoveryLease,'pending'),true);
 const getRecovery=async ()=>(await db.query(`select recovery_review_reason,recovery_review_at,recovery_next_at,
   recovery_lease_id from ai_wallet_auto_topup_reservations where id=$1`,[secondDebitId])).rows[0];
 const originalReview=await getRecovery();
 assert.equal(originalReview.recovery_review_reason,'capture_pending_over_24h');
 assert.ok(originalReview.recovery_next_at-originalReview.recovery_review_at>=1799000);
 assert.deepEqual(await claimTopupRecovery(nextRecoveryLease),[]);
 await db.query('update ai_wallet_auto_topup_reservations set recovery_next_at=clock_timestamp() where id=$1',[secondDebitId]);
 assert.equal((await claimTopupRecovery(recoveryLease)).length,1);
 await db.query("update ai_wallet_auto_topup_reservations set recovery_lease_until=clock_timestamp()-interval '1 second' where id=$1",
   [secondDebitId]);
 assert.equal((await claimTopupRecovery(nextRecoveryLease)).length,1,'restart can reclaim an expired read-back lease');
 assert.equal(await finishTopupRecovery(recoveryLease,'pending'),false);
 assert.equal(await releaseTopup(secondDebitId),'reconciliation_required');
 await db.exec('savepoint early_topup_adjustment');
 await expectUpgradeRejection(async()=>{
   await db.exec('set local role authenticated');
   await adjustTopup();
 },/permission denied/);
 assert.equal(await adjustTopup(),'recorded');
 assert.equal(await adjustTopup(),'already_recorded');
 await expectUpgradeRejection(()=>postTopup(),/wallet_review_hold/);
 assert.equal((await db.query("select count(*)::int as n from ai_credit_ledger where reference=$1",
   ['auto-topup:'+secondDebitId])).rows[0].n,0,'the capture hold must roll back a provisional deposit');
 await db.exec('rollback to savepoint early_topup_adjustment; release savepoint early_topup_adjustment');
 await disableTopup(topupConsent);
 assert.equal((await db.query('select released_at from ai_wallet_auto_topup_reservations where id=$1',[secondDebitId])).rows[0].released_at,null);
 await expectUpgradeRejection(manualTopup,/pending_recharge_exists/);
 await expectUpgradeRejection(()=>postTopup(topupPayment,50000),/capture_evidence_mismatch/);
 await db.query("update billing_subscriptions set paid_until=clock_timestamp()-interval '1 hour' where id=$1",[upgradeSubscription]);
 assert.equal(await postTopup(),'posted','a verified in-flight capture funds the wallet after revocation and paid expiry');
 assert.equal(await postTopup(),'already_posted');
 assert.equal(await finishTopupRecovery(nextRecoveryLease,'settled'),true);
 assert.equal((await getRecovery()).recovery_lease_id,null);
 assert.deepEqual(await claimTopupRecovery(recoveryLease),[],'a completed debit leaves the queue');
 await expectUpgradeRejection(()=>postTopup('pay_Different'),/payment_conflict/);
 assert.deepEqual((await db.query("select amount_subpaise::text from ai_credit_ledger where brand_id='upgrade-qa' and reference=$1",
   ['auto-topup:'+secondDebitId])).rows,[{amount_subpaise:'500000000'}]);
 assert.equal((await db.query("select available_subpaise::text from ai_credit_accounts where brand_id='upgrade-qa'"))
   .rows[0].available_subpaise,'500000000');
 await db.query('update billing_subscriptions set paid_until=$2 where id=$1',[upgradeSubscription,secondQuote.period_end]);
 // Simulate later prepaid consumption so the second attempt reaches the cycle cap check.
 await db.query("update ai_credit_accounts set available_subpaise=0 where brand_id='upgrade-qa'");
 await configureTopup(updatedConsent,117999);
 await authorizeTopup(updatedConsent,'Second');
 assert.equal(await reserveTopup(randomUUID(),updatedConsent),'topup_cap_reached','a new consent cannot reset gross cycle spend');
 const finalConsent=randomUUID(), finalDebit=randomUUID();
 await disableTopup(updatedConsent);
 await configureTopup(finalConsent);
 await authorizeTopup(finalConsent,'Third');
 assert.equal(await reserveTopup(finalDebit,finalConsent),'reserved','exact cap has room for one additional debit');
 assert.equal(await bindTopup({id:finalDebit,orderId:'order_TopupThird'}),'bound');
 await disableTopup(finalConsent);
 assert.ok((await db.query('select released_at from ai_wallet_auto_topup_reservations where id=$1',[finalDebit])).rows[0].released_at);
 assert.equal(await claimTopup(finalDebit,'order_TopupThird','token_Topup$Third'),'closed');
 await manualTopup();
 const reverseTopup=async ({brand='upgrade-qa',operator='admin-verified',gross=59000}={})=>(await db.query(
   "select reverse_verified_full_wallet_auto_topup_refund($1,$2,$3,$4,'INR',$5,$6) as status",
   [secondDebitId,brand,topupOrder,topupPayment,gross,operator])).rows[0].status;
 await db.exec('savepoint full_topup_refund');
 assert.equal(await reverseTopup(),'review_required');
 await expectUpgradeRejection(async()=>{
   await db.exec('set local role authenticated');
   await reverseTopup();
 },/permission denied/);
 await expectUpgradeRejection(()=>reverseTopup({brand:'other'}),/query returned no rows/);
 await expectUpgradeRejection(()=>reverseTopup({operator:' '}),/invalid_refund_operator/);
 assert.equal(await adjustTopup(),'recorded');
 assert.equal(await reverseTopup(),'incomplete_processed_refunds');
 await expectUpgradeRejection(()=>reverseTopup({gross:1000}),/reversal_identity_mismatch/);
 const refundRemainder={id:'rfnd_TopupRemainder',amount:58000,cumulative:59000};
 assert.equal(await adjustTopup(refundRemainder),'recorded');
 assert.equal(await reverseTopup(),'insufficient_available_credit');
 await db.query("update ai_credit_accounts set available_subpaise=499999990,reserved_subpaise=10 where brand_id='upgrade-qa'");
 assert.equal(await reverseTopup(),'insufficient_available_credit','committed usage funds cannot be reversed');
 await db.query("update ai_credit_accounts set available_subpaise=500000000,reserved_subpaise=10 where brand_id='upgrade-qa'");
 assert.equal(await reverseTopup(),'reversed');
 assert.equal(await reverseTopup({operator:'admin-retry'}),'already_reversed');
 assert.equal(await adjustTopup(refundRemainder),'already_recorded');
 const reversal=(await db.query(`select operator_user_id,gross_refunded_paise::text,principal_subpaise::text,
   l.amount_subpaise::text,l.entry_type from ai_wallet_auto_topup_refund_reversals r
   join ai_credit_ledger l on l.id=r.reversal_credit_id where r.reservation_id=$1`,[secondDebitId])).rows;
 assert.deepEqual(reversal,[{operator_user_id:'admin-verified',gross_refunded_paise:'59000',principal_subpaise:'500000000',
   amount_subpaise:'-500000000',entry_type:'refund'}]);
 assert.deepEqual((await db.query("select available_subpaise::text,reserved_subpaise::text from ai_credit_accounts where brand_id='upgrade-qa'"))
   .rows,[{available_subpaise:'0',reserved_subpaise:'10'}]);
 const financialResolved=async ()=>(await db.query('select financial_resolved_at from ai_wallet_auto_topup_reservations where id=$1',
   [secondDebitId])).rows[0].financial_resolved_at;
 assert.ok(await financialResolved(),'the original hold cleared only with the reversal');
 assert.equal((await db.query('select total_paise from ai_wallet_auto_topup_reservations where id=$1 and released_at is null and completed_at is not null',
   [secondDebitId])).rows[0].total_paise,59000,'reversal retains the verified cycle debit history');
 await db.query("select post_wallet_credit($1,'upgrade-qa','full-refund-separate-deposit',10000)",[randomUUID()]);
 await db.query('update ai_usage_cycles set included_used=included_allowance-included_reserved where id=$1',[upgradeCycle.cycle]);
 const reserveAfterReversal=async ()=>(await db.query("select reserve_wallet_usage($1,'upgrade-qa','widget','test',10,199000000) as state",
   [randomUUID()])).rows[0].state;
 assert.equal(await reserveAfterReversal(),'allowed','separately funded AI can resume after the hold is resolved');
 assert.equal(await adjustTopup({id:'disp_TopupLate',kind:'dispute',cumulative:null,phase:'chargeback',status:'open'}),'recorded');
 assert.equal(await financialResolved(),null,'an independent adverse event can reopen review');
 await expectUpgradeRejection(reserveAfterReversal,/wallet_review_hold/);
 assert.equal(await reverseTopup(),'already_reversed','reopened review does not reverse credit twice');
 await db.exec('rollback to savepoint full_topup_refund; release savepoint full_topup_refund');
 await db.query('delete from ai_wallet_recharges where id=$1',[manualId]);
 const reviewConsent=randomUUID(), reviewDebit=randomUUID();
 await configureTopup(reviewConsent);
 await authorizeTopup(reviewConsent,'Review');
 assert.equal(await reserveTopup(reviewDebit,reviewConsent),'reserved');
 assert.equal(await bindTopup({id:reviewDebit,orderId:'order_TopupReview'}),'bound');
 const disputeTerms={id:'disp_Topup',kind:'dispute',cumulative:null,phase:'chargeback',status:'open'};
 assert.equal(await adjustTopup(disputeTerms),'recorded');
 assert.equal(await adjustTopup(disputeTerms),'already_recorded');
 assert.equal(await adjustTopup({...disputeTerms,status:'lost',deducted:1000}),'recorded');
 assert.equal(await adjustTopup({...disputeTerms,status:'won',deducted:0}),'recorded');
 assert.equal(await reverseTopup(),'dispute_requires_review');
 assert.equal(await adjustTopup(),'recorded');
 assert.equal(await adjustTopup({id:'rfnd_TopupSecond',amount:500,cumulative:1500}),'recorded');
 assert.equal(await adjustTopup({id:'rfnd_TopupSecond',amount:500,cumulative:1500}),'already_recorded');
 await expectUpgradeRejection(()=>adjustTopup({id:'rfnd_TopupOver',amount:200,cumulative:1500}),/refunds_exceed_evidence/);
 assert.equal(await adjustTopup({paymentId:'pay_Different'}),'different_posted_payment');
 assert.equal(await postTopup(),'already_posted','a review must preserve the credited payment identity');
 await expectUpgradeRejection(()=>claimTopup(reviewDebit,'order_TopupReview','token_Topup$Review'),/wallet_review_hold/);
 assert.equal(await releaseTopup(reviewDebit),'released');
 await expectUpgradeRejection(()=>reserveTopup(randomUUID(),reviewConsent),/wallet_review_hold/);
 await db.query("update ai_credit_accounts set available_subpaise=500000000 where brand_id='upgrade-qa'");
 const fundedTopupUsage=(id)=>(db.query("select reserve_wallet_usage($1,'upgrade-qa','widget','test',10,199000000)",[id]));
 assert.equal((await fundedTopupUsage(randomUUID())).rows[0].reserve_wallet_usage,'allowed','included-only usage remains permitted');
 await db.query('update ai_usage_cycles set included_used=included_allowance-included_reserved where id=$1',[upgradeCycle.cycle]);
 await expectUpgradeRejection(()=>fundedTopupUsage(randomUUID()),/wallet_review_hold/);
 assert.equal((await db.query("select available_subpaise::text from ai_credit_accounts where brand_id='upgrade-qa'"))
   .rows[0].available_subpaise,'500000000','a review does not debit or spend the balance');
 await db.exec('rollback to savepoint automatic_recharge; release savepoint automatic_recharge');

 await db.exec('savepoint low_balance_email');
 await db.query(`update ai_wallet_alert_emails set next_attempt_at=now()+interval '1 day'
   where brand_id='upgrade-qa' and status='queued'`);
 const claimAlert=async (brand='upgrade-qa')=>{
   const lease=randomUUID();
   const {rows:[row]}=await db.query('select * from claim_wallet_alert_email($1,$2)',[brand,lease]);
   return row ? {...row,lease} : null;
 };
 const prepareAlert=async (row,owner='upgrade-owner')=>(await db.query(
   'select prepare_wallet_alert_delivery($1,$2,$3,$4) as outcome',
   [row.alert_id,row.lease,owner,'a'.repeat(64)])).rows[0].outcome;
 const emailJob=async id=>(await db.query(`select status,last_error,attempt_count,lease_id,payload_fingerprint,
   balance_recovered_at is not null as recovered from ai_wallet_alert_emails where alert_id=$1`,[id])).rows[0];
 const balance=principal=>db.query(`update ai_credit_accounts set available_subpaise=$1,reserved_subpaise=0
   where brand_id='upgrade-qa'`,[principal]);
 const alertCorrection=await pendingIncludedCorrection();
 await db.exec('savepoint wallet_alert_owner_change');
 const beforeTransfer=await claimAlert();
 await db.exec(`insert into client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id)
   values('upgrade-successor','upgrade-qa','upgrade-owner')`);
 assert.equal(await prepareAlert(beforeTransfer,'upgrade-owner'),'unavailable');
 await db.query("update ai_wallet_alert_emails set lease_until=now()-interval '1 second' where alert_id=$1",
   [beforeTransfer.alert_id]);
 const afterTransfer=await claimAlert();
 assert.equal(afterTransfer.alert_id,beforeTransfer.alert_id);
 assert.equal(afterTransfer.owner_user_id,'upgrade-successor');
 assert.equal(await prepareAlert(afterTransfer,'upgrade-successor'),'deferred');
 await db.exec('rollback to savepoint wallet_alert_owner_change; release savepoint wallet_alert_owner_change');
 const uncertain=await claimAlert();
 assert.equal(uncertain.kind,'low_prepaid');
 assert.equal(await prepareAlert(uncertain,'unrelated-owner'),'unavailable');
 assert.equal(await prepareAlert(uncertain),'deferred');
 assert.deepEqual(await emailJob(uncertain.alert_id),{
   status:'queued',last_error:null,attempt_count:0,lease_id:null,payload_fingerprint:null,recovered:false
 });
 assert.equal(await claimAlert(),null);
 await alertCorrection.finish(10);
 assert.equal((await emailJob(uncertain.alert_id)).recovered,true);
 // A second crossing before the worker runs must not revive the first email.
 await balance(99999999);
 const latest=await claimAlert();
 assert.equal(latest.kind,'low_prepaid');
 assert.notEqual(latest.alert_id,uncertain.alert_id);
 assert.equal((await emailJob(uncertain.alert_id)).last_error,'wallet_balance_recovered');
 assert.equal((await emailJob(uncertain.alert_id)).status,'expired');
 await balance(100000000);
 assert.equal(await prepareAlert(latest),'skipped','recovery after lease claim wins before preparation');
 assert.equal((await emailJob(latest.alert_id)).payload_fingerprint,null);
 await balance(99999999);
 const attempted=await claimAlert();
 assert.equal(await prepareAlert(attempted),'prepared');
 await balance(100000000);
 await db.query("update ai_wallet_alert_emails set lease_until=now()-interval '1 second' where alert_id=$1",[attempted.alert_id]);
 assert.equal(await claimAlert(),null);
 const review=await emailJob(attempted.alert_id);
 assert.equal(review.status,'needs_review','a prior prepared attempt may already have sent');
 assert.equal(review.last_error,'wallet_balance_recovered');
 assert.equal(review.payload_fingerprint,'a'.repeat(64));

 await balance(99999999);
 const inFlight=await claimAlert();
 assert.equal(await prepareAlert(inFlight),'prepared');
 await balance(100000000);
 assert.equal((await db.query(`select finish_wallet_alert_email($1,$2,'accepted',$3,null) as saved`,
   [inFlight.alert_id,inFlight.lease,randomUUID()])).rows[0].saved,true,'a provider acceptance after the balance recovered stays audited');
 assert.equal((await emailJob(inFlight.alert_id)).status,'accepted');
 await expectUpgradeRejection(async()=>{
   await db.exec('set local role authenticated');
   await prepareAlert(inFlight);
 },/permission denied/);
 await alertCorrection.restore();
 await db.exec('rollback to savepoint low_balance_email; release savepoint low_balance_email');
 console.log('PASS low-wallet email funding deferral, pre-send recovery, recrossing, ambiguous send and accepted evidence');

 console.log('PASS Auto Top-up recovery, late capture, refund/dispute evidence and atomic spending holds');
 await db.exec('savepoint first_upgrade_renewal');
 const nextStart=secondQuote.period_end;
 const nextEnd=new Date(nextStart.getTime()+31*86400*1000);
 const renewalTerms=[upgradeSubscription,'sub_StandardQA','pay_FirstStandardQA','inv_FirstStandardQA',
   249900,'INR',nextStart,nextEnd,ended];
 const applyUpgradeRenewal=async (terms=renewalTerms)=>(await db.query(
   'select apply_subscription_payment_with_usage_cycle($1,$2,$3,$4,$5,$6,$7,$8,$9) as state',terms)).rows[0].state;
 await expectUpgradeRejection(async()=>{
   await db.exec('set local role authenticated');
   await applyUpgradeRenewal();
 },/permission denied/);
 const incorrectMandate=[...renewalTerms];
 incorrectMandate[1]='sub_S';
 await expectUpgradeRejection(()=>applyUpgradeRenewal(incorrectMandate),/subscription_mandate_changed/);
 const wrongAmount=[...renewalTerms];
 wrongAmount[4]=99900;
 await expectUpgradeRejection(()=>applyUpgradeRenewal(wrongAmount),/Invalid invoice/);
 const wrongStart=[...renewalTerms];
 wrongStart[6]=new Date(nextStart.getTime()+1000);
 await expectUpgradeRejection(()=>applyUpgradeRenewal(wrongStart),/Paid periods must be contiguous/);
 await db.query(`insert into ai_usage_cycles(id,brand_id,subscription_id,period_start,period_end,included_allowance)
   values($1,'upgrade-qa',$2,$3,$4,1)`,[randomUUID(),upgradeSubscription,nextStart,nextEnd]);
 await expectUpgradeRejection(applyUpgradeRenewal,/Conflicting cycle/);
 assert.deepEqual((await db.query('select paid_until from billing_subscriptions where id=$1',[upgradeSubscription])).rows[0].paid_until,nextStart);
 assert.equal((await db.query('select 1 from billing_subscription_payments where payment_id=$1',[renewalTerms[2]])).rows.length,0);
 await db.query('delete from ai_usage_cycles where subscription_id=$1 and period_start=$2',[upgradeSubscription,nextStart]);
 await db.exec('set local role service_role');
 assert.equal(await applyUpgradeRenewal(),'paid');
 assert.equal(await applyUpgradeRenewal(),'already_applied');
 await db.exec('reset role');
 const nextCycle=(await db.query(`select included_allowance,included_used,included_reserved,source_payment_id,period_start,period_end
   from ai_usage_cycles where subscription_id=$1 and period_start=$2`,[upgradeSubscription,nextStart])).rows[0];
 assert.deepEqual([Number(nextCycle.included_allowance),Number(nextCycle.included_used),Number(nextCycle.included_reserved)],[3000000,0,0]);
 assert.deepEqual([nextCycle.source_payment_id,nextCycle.period_start,nextCycle.period_end],[renewalTerms[2],nextStart,nextEnd]);
 assert.deepEqual(await expectedCycle(),after,'the prior cycle and its reservations remain intact');
 assert.deepEqual((await db.query('select paid_until from billing_subscriptions where id=$1',[upgradeSubscription])).rows[0].paid_until,nextEnd);
 assert.equal((await db.query('select 1 from billing_subscription_payments where payment_id=$1',[renewalTerms[2]])).rows.length,1);
 // A verified payment posted before the atomic RPC was deployed can recover a missing cycle.
 await db.query('delete from ai_usage_cycles where source_payment_id=$1',[renewalTerms[2]]);
 assert.equal(await applyUpgradeRenewal(),'already_applied');
 assert.equal((await db.query('select 1 from ai_usage_cycles where source_payment_id=$1',[renewalTerms[2]])).rows.length,1);
 await db.exec('rollback to savepoint first_upgrade_renewal; release savepoint first_upgrade_renewal');
 console.log('PASS first upgraded renewal posts the exact invoice and a single fresh allowance atomically');
 assert.equal(await refund('rfnd_AfterApplyQA',100,100),'recorded');
 assert.deepEqual(await expectedCycle(),after,'refund review preserves reserved and consumed allowances');
 assert.equal((await readUpgrade()).proration_financial_review_reason,'refund');
 assert.ok(await openReplacement(),'an applied upgrade releases the plan-change fence');
 const oldDebitRefund=(amount,subscriptionId=upgradeSubscription)=>db.query(
   'select record_unposted_subscription_refund($1,$2,$3,$4,$5,$6,$7,$8,$9) as result',
   [subscriptionId,'sub_S','pay_LateDebit','inv_LateDebit','rfnd_LateDebit',amount,100,'INR',100]
 ).then(r=>r.rows[0].result);
 await expectUpgradeRejection(()=>oldDebitRefund(249900),/unposted_subscription_refund_evidence_mismatch/);
 await expectUpgradeRejection(()=>oldDebitRefund(99900,randomUUID()),/query returned no rows/);
 assert.equal(await oldDebitRefund(99900),'recorded');
 assert.equal(await oldDebitRefund(99900),'already_recorded');
 assert.deepEqual(await expectedCycle(),after);
 const afterOldDebitRefund=(await db.query('select provider_subscription_id,paid_until,subscription_refund_review_required from billing_subscriptions where id=$1',[upgradeSubscription])).rows[0];
 assert.equal(afterOldDebitRefund.provider_subscription_id,'sub_StandardQA');
 assert.deepEqual(afterOldDebitRefund.paid_until,secondQuote.period_end);
 assert.equal(afterOldDebitRefund.subscription_refund_review_required,true);
 await db.exec('rollback');
 console.log('PASS atomic paid upgrade preserves paid-through date, settled usage, reservations and invoice history');
 console.log('PASS proration adjustment targets, refund totals, dispute observations and application fencing');

 await assert.rejects(abort([secondQuote.id,'upgrade-qa','other-owner']),/query returned no rows/);
 await assert.rejects(closed(),/paid_upgrade_candidate_closure_unverified/);
 assert.ok((await abort()).abort_requested_at);
 assert.deepEqual(await abort(),await abort());
 await assert.rejects(claimProration(),/paid_upgrade_payment_ineligible/);
 await assert.rejects(authorizeUpgrade(),/paid_upgrade_quote_stale/);
 await assert.rejects(resume(),/paid_upgrade_predecessor_resume_ineligible/);
 await assert.rejects(closed('authenticated'),/paid_upgrade_candidate_closure_unverified/);
 await assert.rejects(closed('cancelled','sub_S'),/paid_upgrade_candidate_closure_unverified/);
 await assert.rejects(closed('cancelled','sub_StandardQA',1),/paid_upgrade_candidate_closure_unverified/);
 await assert.rejects(closed(),/paid_upgrade_abort_requires_unpaid_checkout/);
 await assert.rejects(closeProration(1),/paid_upgrade_proration_closure_unverified/);
 await db.exec('begin');
 const captureProof=(await capture()).rows[0];
 assert.equal(captureProof.proration_outcome,'captured');
 assert.deepEqual((await capture()).rows[0],captureProof);
 assert.equal((await holdHandoff()).paid_handoff_hold_reason,'paid_abort');
 assert.ok((await closeHeld()).paid_handoff_candidate_closed_at);
 const [closedMandate]=await mandateHistory(null,'sub_StandardQA');
 assert.equal(closedMandate.kind,'paid_upgrade_closed_candidate');
 assert.equal(closedMandate.amount_paise,249900);
 assert.deepEqual(closedMandate.start_at,secondQuote.period_end);
 assert.equal((await closeHeld()).abort_candidate_closed_at,null);
 await receipt('payment_link.paid','captured');
 await receipt('payment_link.paid','captured','evt_DifferentHeader');
 assert.equal((await db.query('select provider_event_id from billing_paid_upgrade_webhook_receipts')).rows[0].provider_event_id,'evt_Original');
 assert.equal((await db.query('select provider_subscription_id from billing_subscriptions where id=$1',[upgradeSubscription])).rows[0].provider_subscription_id,'sub_S');
 await db.exec('rollback');
 await db.exec('begin');
 await receipt('payment_link.partially_paid','partial_review');
 assert.ok((await abort()).proration_partial_review_at);
 assert.equal((await holdHandoff()).paid_handoff_hold_reason,'partial_payment');
 await assert.rejects(closeProration(),/paid_upgrade_partial_receipt_blocks_unpaid_closure/);
 await db.exec('rollback');
 assert.equal((await closeProration()).rows[0].proration_outcome,'cancelled');
 await assert.rejects(receipt('payment_link.paid','unpaid'),/paid_upgrade_webhook_evidence_missing/);
 await assert.rejects(receipt('payment_link.cancelled','unpaid','evt_Original','plink_Foreign'),/paid_upgrade_webhook_evidence_missing/);
 await receipt('payment_link.cancelled','unpaid');
 await assert.rejects(db.query('update billing_paid_upgrade_webhook_receipts set result=\'captured\''),/permission denied/);
 await db.exec('set role authenticated');
 await assert.rejects(db.query('select * from billing_paid_upgrade_webhook_receipts'),/permission denied/);
 await assert.rejects(receipt('payment_link.cancelled','unpaid'),/permission denied/);
 await db.exec('set role service_role');
 await assert.rejects(capture(),/paid_upgrade_proration_capture_conflict/);
 assert.ok((await closed()).rows[0].abort_candidate_closed_at);
 await assert.rejects(finish(),/paid_upgrade_abort_predecessor_unverified/);
 await assert.rejects(openReplacement(),/paid_upgrade_already_in_progress/);
 await db.query("update billing_subscriptions set cancel_requested_at=clock_timestamp() where id=$1",[upgradeSubscription]);
 await assert.rejects(resume(),/paid_upgrade_predecessor_resume_ineligible/);
 await assert.rejects(finish('cancelled',null),/paid_upgrade_abort_predecessor_unverified/);
 await db.query('update billing_subscriptions set cancel_requested_at=null where id=$1',[upgradeSubscription]);
 assert.equal(await resume(),1);
 assert.equal(await resume(),null);
 await defer(2,60);
 assert.equal((await abort()).abort_resume_retry_at,null);
 await assert.rejects(defer(1,1),/invalid_resume_retry/);
 await defer(1,90);
 assert.ok((await abort()).abort_resume_retry_at);
 assert.equal(await resume(),null);
 await assert.rejects(finish('active',boundTerms.expires_at),/paid_upgrade_abort_predecessor_unverified/);
 assert.equal((await finish()).rows[0].abort_predecessor_outcome,'active');
 assert.ok((await finish()).rows[0].closed_aborted_at);
 assert.equal((await db.query('select provider_status from billing_subscriptions where id=$1',[upgradeSubscription])).rows[0].provider_status,'active');
 await confirm(await upgradeQuote(randomUUID()));
 await assert.rejects(db.query('update billing_paid_upgrade_intents set provider_create_claimed_at=null'), /permission denied/);
 await db.exec('reset role');
 console.log('PASS exact paid upgrade consent, mutually exclusive mandates, stale-state checks and durable create claim');
 console.log('PASS upgrade abort evidence, predecessor restoration and atomic retry fencing');
 console.log('PASS proration consent, exact link binding, capture replay and abort exclusion');
 await db.query('update billing_subscriptions set renewal_charge_review_required=true where id=$1', [upgradeSubscription]);
 await assert.rejects(upgradeQuote(randomUUID()), /paid_upgrade_quote_ineligible/);
 console.log('PASS immutable paid upgrade quote, exact proration and tax, replay and owner isolation');
 await db.exec("begin; insert into brands values('downgrade');");
 const downgradeSubscription=randomUUID(),downgradeIntent=randomUUID();
 const oldPeriod=(await db.query(`insert into billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,
   provider_subscription_id,amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,
   trial_started_at,trial_ends_at,access_started_at,provider_start_at,provider_status)
   values($1,'downgrade','downgrade-owner','growth-test-v1','plan_growth','sub_growth',319900,'INR',
   '["widget","whatsapp","instagram"]',30,30000,'test',date_trunc('second',now())-interval '20 days 78 hours',
   date_trunc('second',now())-interval '20 days',date_trunc('second',now())-interval '20 days 78 hours',
   date_trunc('second',now())-interval '20 days','completed')
   returning trial_ends_at+interval '30 days' as paid_until`,[downgradeSubscription])).rows[0].paid_until;
 await db.query(`select apply_verified_subscription_payment($1,'sub_growth','pay_previous_growth','inv_previous_growth',
   319900,'INR',$2::timestamptz-interval '30 days',$2,$2::timestamptz-interval '30 days')`,[downgradeSubscription,oldPeriod]);
 const oldCycle=(await db.query("select record_subscription_usage_cycle($1,'pay_previous_growth') as id",[downgradeSubscription])).rows[0].id;
 await db.query("update ai_usage_cycles set included_used=1234 where id=$1",[oldCycle]);
 const target={id:'starter-test-v1',provider_plan_id:'plan_starter',amount_paise:99900,currency:'INR',features:['widget'],
   max_calls_per_day:30,max_tokens_per_day:30000};
 const createDowngrade=(owner='downgrade-owner',status='completed',plan=target)=>db.query(
   'select create_scheduled_subscription_downgrade($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
   [downgradeSubscription,downgradeIntent,owner,'scheduled-downgrade-autopay-v1','sub_growth',status,oldPeriod,null,null,plan]);
 const expectDowngradeRejection=async (op,pattern)=>{
  await db.exec('savepoint rejected_downgrade');
  await assert.rejects(op(),pattern);
  await db.exec('rollback to savepoint rejected_downgrade');
  await db.exec('release savepoint rejected_downgrade');
 };
 await db.exec('savepoint active_downgrade_fixture');
 await db.query("update billing_subscriptions set provider_status='active' where id=$1",[downgradeSubscription]);
 const startActive=()=>db.query('select create_scheduled_subscription_downgrade($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
  [downgradeSubscription,downgradeIntent,'downgrade-owner','active-downgrade-replace-autopay-v1','sub_growth','active',oldPeriod,null,null,target]);
 await startActive();
 const handoff=(await db.query('select cancel_requested_at,paid_until,plan_version from billing_subscriptions where id=$1',
  [downgradeSubscription])).rows[0];
 assert.ok(handoff.cancel_requested_at);
 assert.equal(handoff.paid_until.getTime(),oldPeriod.getTime());
 assert.equal(handoff.plan_version,'growth-test-v1');
 assert.equal((await db.query("select billing_channel_allowed('downgrade','instagram') as allowed")).rows[0].allowed,true);
 const claim=async (snapshot,owner='downgrade-owner')=>(await db.query('select claim_active_downgrade_creation($1,$2,$3) as status',
  [downgradeIntent,owner,snapshot])).rows[0].status;
 await expectDowngradeRejection(()=>claim(null,'wrong-owner'),/active_downgrade_not_ready/);
 assert.equal(await claim(null),'waiting_for_closure');
 const checked=(await db.query(`update billing_subscriptions set provider_status='cancelled',cancelled_at=clock_timestamp(),
  last_checked_at=clock_timestamp() where id=$1 returning last_checked_at::text`,[downgradeSubscription])).rows[0].last_checked_at;
 assert.equal(await claim(null),'waiting_for_closure');
 await db.exec('savepoint cancel_handoff');
 await db.query("select request_subscription_cancellation('downgrade','downgrade-owner')");
 assert.equal(await claim(checked),'closed');
 await db.exec('rollback to savepoint cancel_handoff');
 assert.equal(await claim(checked),'claimed');
 assert.equal(await claim(checked),'already_claimed');
 assert.equal((await db.query("select billing_channel_allowed('downgrade','instagram') as allowed")).rows[0].allowed,true);
 const handoffSnapshot=(await db.query('select * from billing_mandate_replacements where id=$1',[downgradeIntent])).rows[0];
 assert.ok(handoffSnapshot.previous_cancelled_at);
 assert.ok(handoffSnapshot.downgrade_create_claimed_at);
 await db.exec('rollback to savepoint active_downgrade_fixture');
 await db.exec('release savepoint active_downgrade_fixture');
 await expectDowngradeRejection(()=>createDowngrade('wrong-owner'),/not_ready/);
 await expectDowngradeRejection(()=>createDowngrade('downgrade-owner','active'),/renewal_not_ready/);
 await expectDowngradeRejection(()=>createDowngrade('downgrade-owner','completed',{...target,amount_paise:319900}),/invalid_downgrade_plan/);
 await createDowngrade();
 await expectDowngradeRejection(()=>createDowngrade());
 await db.query("update billing_mandate_replacements set provider_subscription_id='sub_downgrade',provider_status='authenticated' where id=$1",[downgradeIntent]);
 const currentDowngradeSubscription=async()=>(await db.query('select * from billing_subscriptions where id=$1',[downgradeSubscription])).rows[0];
 await expectDowngradeRejection(()=>db.query('select activate_renewal_mandate($1)',[downgradeIntent]),/cannot activate/);
 assert.equal((await currentDowngradeSubscription()).plan_version,'growth-test-v1');
 assert.equal((await db.query("select billing_channel_allowed('downgrade','instagram') as allowed")).rows[0].allowed,true);
 const applyDowngrade=(anchor,amount=99900,provider='sub_downgrade')=>db.query(
   'select apply_scheduled_subscription_downgrade($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
   [downgradeIntent,provider,'pay_Test124','inv_Test124',amount,'INR',anchor,
    new Date(anchor.getTime()+30*86400000),anchor,true]);
 const applyObservedDowngrade=async(anchor,observedAt,amount=99900)=>(await db.query(
   'select apply_observed_scheduled_subscription_downgrade($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) as applied',
   [downgradeIntent,'sub_downgrade','pay_Test124','inv_Test124',amount,'INR',anchor,
    new Date(anchor.getTime()+30*86400000),anchor,true,observedAt])).rows[0].applied;
 await expectDowngradeRejection(()=>applyDowngrade(oldPeriod),/requires_review/);

 await db.exec(`insert into client_workspace_owners (owner_user_id, brand_id, provisioned_by_user_id)
  values ('downgrade-owner', 'downgrade', 'downgrade-owner') on conflict (brand_id) do nothing;
  insert into workspace_team_members (brand_id, user_id, role, status, created_at)
  select 'downgrade', 'retention-member-' || n, 'agent', 'active', now() + n * interval '1 second'
  from generate_series(1,4) n;`);
 const updateOwnerCaps = actor => db.query(
  "select update_workspace_owner_spending_caps('downgrade',$1,25,50,'Asia/Kolkata')->>'brand_id' as brand",
  [actor]);
 await db.exec('savepoint workspace_caps_transfer');
 assert.equal((await updateOwnerCaps('downgrade-owner')).rows[0].brand,'downgrade');
 assert.equal((await updateOwnerCaps('unrelated-account')).rows[0].brand,null);
 await db.exec('savepoint direct_caps_access; set local role authenticated');
 await assert.rejects(updateOwnerCaps('downgrade-owner'), /permission denied/);
 await db.exec('rollback to savepoint direct_caps_access');
 await db.exec("update client_workspace_owners set owner_user_id='successor' where brand_id='downgrade'");
 assert.equal((await updateOwnerCaps('downgrade-owner')).rows[0].brand,null);
 assert.equal((await updateOwnerCaps('successor')).rows[0].brand,'downgrade');
 const reserveOwnerRecharge=actor=>db.query(
  "select reserve_workspace_owner_recharge('downgrade',$1,$2,10000,1800,11800) as reservation",
  [actor,randomUUID()]);
 assert.equal((await reserveOwnerRecharge('downgrade-owner')).rows[0].reservation,null);
 assert.equal((await reserveOwnerRecharge('successor')).rows[0].reservation.outcome,'reserved');
 const existingOwnerRecharge=(await reserveOwnerRecharge('successor')).rows[0].reservation;
 assert.equal(existingOwnerRecharge.outcome,'existing');
 assert.equal(existingOwnerRecharge.recharge.owner_user_id,'successor');

 assert.deepEqual((await db.query("select actor_user_id from ai_spending_policy_audit where brand_id='downgrade' order by actor_user_id"))
  .rows.map(row=>row.actor_user_id),['downgrade-owner','successor']);
 assert.equal((await db.query("select owner_user_id from billing_subscriptions where brand_id='downgrade'"))
  .rows[0].owner_user_id,'downgrade-owner');
 const requestOwnerCancellation=async actor=>(await db.query(
  "select request_workspace_owner_subscription_cancellation('downgrade',$1) as subscription",
  [actor])).rows[0].subscription;
 assert.equal(await requestOwnerCancellation('downgrade-owner'),null);
 assert.equal(await requestOwnerCancellation('other-owner'),null);
 const readTransferSnapshot=async actor=>(await db.query(
  "select workspace_transfer_billing_snapshot('downgrade',$1) as snapshot",[actor])).rows[0].snapshot;
 assert.equal(await readTransferSnapshot('downgrade-owner'),null);
 const priorTransferSnapshot=await readTransferSnapshot('successor');
 assert.match(priorTransferSnapshot.fingerprint,/^[a-f0-9]{64}$/);
 assert.equal((await readTransferSnapshot('successor')).fingerprint,priorTransferSnapshot.fingerprint);
 const cancellation=await requestOwnerCancellation('successor');
 assert.ok(cancellation.cancel_requested_at);
 assert.notEqual((await readTransferSnapshot('successor')).fingerprint,priorTransferSnapshot.fingerprint);
 const successorBlockers=(await db.query(
  "select workspace_transfer_billing_blockers('downgrade','successor') as blockers")).rows[0].blockers;
 assert.ok(successorBlockers.includes('replacement_mandate_unresolved'));
 assert.ok(successorBlockers.includes('checkout_unresolved'));

 assert.equal(cancellation.owner_user_id,'downgrade-owner');
 assert.equal((await requestOwnerCancellation('successor')).cancel_requested_at,cancellation.cancel_requested_at);
 assert.ok((await db.query('select cancel_requested_at from billing_mandate_replacements where id=$1',
  [downgradeIntent])).rows[0].cancel_requested_at);
 await db.exec('rollback to savepoint workspace_caps_transfer; release savepoint workspace_caps_transfer');
 console.log('PASS workspace spending caps follow the current owner and preserve billing attribution');
 assert.equal((await db.query(`select set_workspace_team_downgrade_retention(
  'downgrade','downgrade-owner',$1,array['retention-member-4']) as saved`,[downgradeIntent])).rows[0].saved,true);
 // Move the full fixture boundary into the past to simulate the next cycle.
 const downgradeAnchor=new Date(Math.floor(Date.now()/1000)*1000-3600000);
 await db.query("update billing_subscriptions set paid_until=$2 where id=$1",[downgradeSubscription,downgradeAnchor]);
 await db.query("update billing_mandate_replacements set scheduled_start_at=$2,created_at=$2::timestamptz-interval '10 days' where id=$1",[downgradeIntent,downgradeAnchor]);
 await db.query("update billing_subscription_payments set period_end=$1 where payment_id='pay_previous_growth'",[downgradeAnchor]);
 await db.query("update ai_usage_cycles set period_end=$2 where id=$1",[oldCycle,downgradeAnchor]);
 await db.query("update ai_trial_limits set ends_at=$1 where brand_id='downgrade'",[downgradeAnchor]);
 const observeFailure=async (observedAt,invoice=null,status='pending',provider='sub_downgrade')=>(await db.query(
  'select observe_downgrade_provider_state($1,$2,$3,$4,$5,false) as saved',
  [downgradeIntent,provider,status,observedAt,invoice])).rows[0].saved;
 const graceAllowed=async (channel='instagram')=>(await db.query(
  "select billing_grace_eligible('downgrade',$1) as allowed",[channel])).rows[0].allowed;
 const failureTime=(await db.query("select (clock_timestamp()-interval '1 second')::text as observed")).rows[0].observed;
 const settledObservation=(await db.query("select (clock_timestamp()-interval '500 milliseconds')::text as observed")).rows[0].observed;
 await db.exec('savepoint same_plan_grace');
 await db.query("update billing_subscriptions set provider_status='pending',last_checked_at=clock_timestamp() where id=$1",[downgradeSubscription]);
 assert.equal(await graceAllowed(),false,'a failed scheduler check is not provider grace evidence');
 const retentionForDowngrade=async()=>(await db.query(
  "select workspace_retention_preview('downgrade','downgrade-owner') as retention")).rows[0].retention;
 assert.equal((await retentionForDowngrade()).status,'needs_review');
 const observeSamePlan=async (observedAt,status='pending',provider='sub_growth')=>(await db.query(
  'select record_billing_renewal_observation($1,$2,$3,$4,$5) as saved',
  [downgradeSubscription,provider,downgradeAnchor,status,observedAt])).rows[0].saved;
 assert.equal(await observeSamePlan(new Date(downgradeAnchor.getTime()-1)),false);
 assert.equal(await observeSamePlan(failureTime,'pending','sub_old'),false);
 assert.equal(await observeSamePlan(failureTime),true);
 assert.equal(await graceAllowed('unentitled'),false);
 assert.equal(await graceAllowed(),true);
 assert.equal((await retentionForDowngrade()).status,'grace');
 await db.query('update billing_subscriptions set subscription_refund_review_required=true where id=$1',[downgradeSubscription]);
 assert.equal(await graceAllowed(),false,'financial review must block prepaid grace');
 await db.query("update billing_subscriptions set provider_status='active',subscription_refund_review_required=false where id=$1",[downgradeSubscription]);
 assert.equal(await observeSamePlan(settledObservation,'active'),true);
 await db.query("update billing_subscriptions set provider_status='pending',last_checked_at=clock_timestamp() where id=$1",[downgradeSubscription]);
 assert.equal(await observeSamePlan(failureTime),false,'stale provider evidence cannot overwrite a newer check');
 assert.equal(await graceAllowed(),false);
 await db.exec('rollback to savepoint same_plan_grace');
 await db.exec('release savepoint same_plan_grace');
 assert.equal(await graceAllowed(),false);
 assert.equal(await observeFailure(failureTime,null,'pending','sub_wrong'),false);
 assert.equal(await observeFailure(failureTime,null),true);
 assert.equal(await graceAllowed(),false,'failure status without invoice evidence does not grant grace');
 assert.equal(await observeFailure(settledObservation,'inv_Test124'),true);
 assert.equal(await observeFailure(failureTime,null,'active'),false,'older observation cannot erase newer provider evidence');
 assert.equal(await graceAllowed('unentitled'),false);
 assert.equal(await graceAllowed(),true,'access during grace follows the previous paid plan');

 await db.query("select post_wallet_credit($1,'downgrade','grace-fixture',100)",[randomUUID()]);
 await db.query("select set_ai_spending_caps('downgrade',5,5,'Asia/Kolkata')");
 const prepaidGraceId=randomUUID();
 await db.query("select reserve_funded_ai_usage($1,'downgrade','instagram','model',5,100000,1000000)",[prepaidGraceId]);
 assert.deepEqual((await db.query(`select grace_reservation,included_reserved,credit_reserved_subpaise
  from ai_wallet_reservations where id=$1`,[prepaidGraceId])).rows[0],
  {grace_reservation:true,included_reserved:0,credit_reserved_subpaise:5});
 await db.query('select settle_funded_ai_usage($1,1,1,2)',[prepaidGraceId]);
 assert.equal((await db.query("select reserve_funded_ai_usage($1,'downgrade','widget','model',4,100000,1000000) as state",
  [randomUUID()])).rows[0].state,'daily_spending_cap');
 assert.equal((await db.query('select included_used from ai_usage_cycles where id=$1',[oldCycle])).rows[0].included_used,1234);
 await db.exec('savepoint cancelled_downgrade_grace');
 await db.query("select request_subscription_cancellation('downgrade','downgrade-owner')");
 assert.equal(await graceAllowed(),false,'owner cancellation closes the failed-renewal grace');
 await db.exec('rollback to savepoint cancelled_downgrade_grace');
 await db.exec('savepoint expired_downgrade_grace');
 await db.query("update billing_subscriptions set paid_until=now()-interval '48 hours' where id=$1",[downgradeSubscription]);
 await db.query("update billing_mandate_replacements set scheduled_start_at=now()-interval '48 hours' where id=$1",[downgradeIntent]);
 await db.query("update ai_usage_cycles set period_end=now()-interval '48 hours' where id=$1",[oldCycle]);
 assert.equal(await graceAllowed(),false,'prepaid credit cannot fund AI at the exact end of grace');
 await db.exec('rollback to savepoint expired_downgrade_grace');
 const newObservation=(await db.query("select (clock_timestamp()-interval '300 milliseconds')::text as observed")).rows[0].observed;
 assert.equal(await observeFailure(newObservation,null,'active'),true);
 assert.equal(await graceAllowed(),false,'a recovered state ends prepaid-only grace before payment posting');
 const cancelledObservation=(await db.query("select (clock_timestamp()-interval '150 milliseconds')::text as observed")).rows[0].observed;
 assert.equal(await observeFailure(cancelledObservation,null,'cancelled'),true);
 assert.equal((await db.query('select closed_at from billing_mandate_replacements where id=$1',
  [downgradeIntent])).rows[0].closed_at,null);
 assert.equal(await applyObservedDowngrade(downgradeAnchor,newObservation),false);
 assert.equal(await applyObservedDowngrade(downgradeAnchor,cancelledObservation),false);
 const activeObservation=(await db.query("select clock_timestamp()::text as observed")).rows[0].observed;
 assert.equal(await observeFailure(activeObservation,null,'active'),true);
 assert.equal(await applyObservedDowngrade(downgradeAnchor,newObservation),false);
 assert.equal(await applyObservedDowngrade(downgradeAnchor,null),false);
 assert.equal((await currentDowngradeSubscription()).plan_version,'growth-test-v1');
 await expectDowngradeRejection(()=>applyObservedDowngrade(downgradeAnchor,activeObservation,1),/requires_review/);
 await expectDowngradeRejection(()=>applyDowngrade(downgradeAnchor,1),/requires_review/);
 await expectDowngradeRejection(()=>applyDowngrade(downgradeAnchor,99900,'sub_foreign'),/requires_review/);
 await db.exec('savepoint downgrade_cancel');
 await db.query("select request_subscription_cancellation('downgrade','downgrade-owner')");
 await assert.rejects(applyDowngrade(downgradeAnchor),/requires_review/);
 await db.exec('rollback to savepoint downgrade_cancel');
 await db.exec('savepoint downgrade_refund; set local role service_role');
 const recordDowngradeRefund=()=>db.query(`select record_unposted_subscription_refund(
   $1,'sub_downgrade','pay_Test124','inv_Test124','rfnd_Test124',99900,10,'INR',10) as state`,[downgradeSubscription]);
 assert.equal((await recordDowngradeRefund()).rows[0].state,'recorded');
 assert.equal((await recordDowngradeRefund()).rows[0].state,'already_recorded');
 await assert.rejects(applyDowngrade(downgradeAnchor),/requires_review/);
 await db.exec('rollback to savepoint downgrade_refund');
 await db.exec('savepoint downgrade_client');
 await db.exec('set role authenticated');
 await assert.rejects(applyObservedDowngrade(downgradeAnchor,activeObservation),/permission denied/);
 await db.exec('rollback to savepoint downgrade_client');
 await db.exec('set role service_role');
 assert.equal(await applyObservedDowngrade(downgradeAnchor,activeObservation),true);
 assert.equal(await applyObservedDowngrade(downgradeAnchor,newObservation),true,'an exact posted payment can be replayed');
 await db.exec('reset role');
 assert.deepEqual((await db.query(`select user_id from workspace_team_members
   where brand_id='downgrade' and status='active' order by user_id`)).rows.map(row=>row.user_id),
   ['retention-member-1','retention-member-4']);
 assert.equal((await db.query(`select count(*)::int as n from workspace_team_member_audit
   where brand_id='downgrade' and actor_user_id='system:billing_seat_reconciliation'`)).rows[0].n,2);
 const downgraded=await currentDowngradeSubscription();
 assert.equal(downgraded.plan_version,'starter-test-v1');
 assert.equal(downgraded.amount_paise,99900);
 assert.equal(downgraded.provider_start_at.getTime(),downgradeAnchor.getTime());
 assert.equal((await db.query("select billing_channel_allowed('downgrade','instagram') as allowed")).rows[0].allowed,false);
 assert.deepEqual((await db.query("select included_allowance,included_used from ai_usage_cycles where brand_id='downgrade' order by period_start")).rows,[
   {included_allowance:6000000,included_used:1234},{included_allowance:1000000,included_used:0}
 ]);
 assert.equal((await db.query("select count(*)::int as n from billing_subscription_payments where payment_id='pay_Test124'")).rows[0].n,1);
 await db.exec('rollback');
 console.log('PASS scheduled downgrade consent, predecessor evidence, exact anchor, cancellation, idempotency and allowance');
 const businessId=randomUUID(),firstTrial=randomUUID(),secondTrial=randomUUID();
 await db.exec("insert into brands values ('linked-one'), ('linked-two'), ('linked-three')");
 await db.query('insert into billing_verified_businesses(id) values($1)',[businessId]);
 await db.query("insert into billing_verified_business_workspaces(brand_id,business_id) values ('linked-one',$1), ('linked-two',$1), ('linked-three',$1)",[businessId]);
 const setupLinked=(id,brand,status='created')=>db.query(
  `insert into billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,
    amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,trial_started_at,trial_ends_at,provider_status)
   values($1,$2,$2,'starter-test-v1','plan_fixture','sub_'||$2,99900,'INR','["widget"]',30,30000,'test',
     date_trunc('second',now()),date_trunc('second',now())+interval '78 hours',$3)`,[id,brand,status]);
 const identityLedger=async()=>(await db.query('select * from billing_verified_businesses where id=$1',[businessId])).rows[0];
 await db.exec('set role service_role');
 await assert.rejects(db.query('select * from billing_verified_businesses'),/permission denied/);
 await assert.rejects(db.query('select * from billing_verified_business_workspaces'),/permission denied/);
 await setupLinked(firstTrial,'linked-one');
 await assert.rejects(setupLinked(secondTrial,'linked-two'),/verified_business_trial_checkout_pending/);
 await assert.rejects(db.query('select start_subscription_trial_for_mandate($1,$2)',[firstTrial,'sub_linked-one']));
 await db.exec('reset role');
 assert.equal((await identityLedger()).trial_consumed_at,null);
 await db.query("update billing_subscriptions set provider_status='cancelled',cancelled_at=now() where id=$1",[firstTrial]);
 await setupLinked(secondTrial,'linked-two','authenticated');
 await assert.rejects(db.query('update billing_subscriptions set attempt_no=2 where id=$1',[firstTrial]),/verified_business_trial_checkout_pending/);
 await db.query('select start_subscription_trial_for_mandate($1,$2)',[secondTrial,'sub_linked-two']);
 const consumed=await identityLedger();
 assert.equal(consumed.trial_subscription_id,secondTrial);
 assert.ok(consumed.trial_consumed_at);
 await db.query('select start_subscription_trial_for_mandate($1,$2)',[secondTrial,'sub_linked-two']);
 assert.deepEqual(await identityLedger(),consumed);
 await db.query("update billing_subscriptions set provider_status='cancelled',cancelled_at=now() where id=$1",[secondTrial]);
 await assert.rejects(setupLinked(randomUUID(),'linked-three'),/verified_business_trial_already_used/);
 await db.exec('begin');
 const used=(await db.query(`update billing_subscriptions set
  trial_started_at=trial_started_at-interval '10 minutes',trial_ends_at=trial_ends_at-interval '10 minutes',
  access_started_at=access_started_at-interval '10 minutes',cancel_requested_at=now()
  where id=$1 returning *`,[secondTrial])).rows[0];
 const trialCycleBeforePurchase=(await db.query('select record_subscription_usage_cycle($1) as id',[secondTrial])).rows[0].id;
 const directCheckoutId=randomUUID();
 const directArgs=[secondTrial,directCheckoutId,used.provider_subscription_id,used.provider_status,null,used.cancel_requested_at,used.cancelled_at,'post-trial-consent'];
 await db.exec('savepoint unused_trial');
 await db.query('update billing_subscriptions set access_started_at=null where id=$1',[secondTrial]);
 await assert.rejects(db.query('select create_expired_subscription_reactivation($1,$2,$3,$4,$5,$6,$7,$8)',directArgs),/reactivation_not_ready/);
 await db.exec('rollback to savepoint unused_trial');
 await db.query('select create_expired_subscription_reactivation($1,$2,$3,$4,$5,$6,$7,$8)',directArgs);
 const directCheckout=(await db.query('select * from billing_mandate_replacements where id=$1',[directCheckoutId])).rows[0];
 const purchaseStart=new Date(Math.floor(directCheckout.created_at.getTime()/1000)*1000);
 const purchaseEnd=new Date(purchaseStart.getTime()+30*86400000);
 assert.ok(purchaseStart<used.trial_ends_at);
 await db.query("update billing_mandate_replacements set provider_subscription_id='sub_posttrial',provider_status='authenticated' where id=$1",[directCheckoutId]);
 assert.equal((await db.query('select paid_until from billing_subscriptions where id=$1',[secondTrial])).rows[0].paid_until,null);
 const postTrial=()=>db.query('select apply_expired_subscription_reactivation($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
  [directCheckoutId,'sub_posttrial',purchaseStart,'pay_posttrial','inv_posttrial',99900,'INR',purchaseStart,purchaseEnd,purchaseStart,true]);
 await postTrial();
 await postTrial();
 const directlyPaid=(await db.query('select * from billing_subscriptions where id=$1',[secondTrial])).rows[0];
 assert.equal(directlyPaid.paid_until.getTime(),purchaseEnd.getTime());
 assert.equal(directlyPaid.trial_ends_at.getTime(),used.trial_ends_at.getTime());
 assert.equal(directlyPaid.direct_paid_conversion_at.getTime(),purchaseStart.getTime());
 const shortened=(await db.query('select period_end from ai_usage_cycles where id=$1',[trialCycleBeforePurchase])).rows[0];
 assert.equal(shortened.period_end.getTime(),purchaseStart.getTime());
 assert.equal((await db.query("select count(*)::int as n from ai_usage_cycles where source_payment_id='pay_posttrial'")).rows[0].n,1);
 await db.exec('rollback');
 const id=randomUUID();await db.query(`insert into billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,trial_started_at,trial_ends_at) values($1,'client','owner','starter-test-v1','plan_fixture','sub_fixture',99900,'INR','["widget"]',30,30000,'test',date_trunc('second',now()),date_trunc('second',now())+interval '78 hours')`,[id]);
 await assert.rejects(
  db.query("insert into billing_verified_business_workspaces(brand_id,business_id) values ('client',$1)",[businessId]),
  /verified_business_trial_history_requires_backfill/
 );
 await assert.rejects(db.query("insert into billing_issue_actions(subscription_id,reason,action,operator_user_id,provider_evidence) values($1,'manual_payment_review','acknowledged','admin',$2)",[id,JSON.stringify({subscriptionId:'sub_fixture',status:'active',checkedAt:new Date().toISOString()})]));
 await db.query("insert into billing_issue_actions(subscription_id,reason,action,operator_user_id,provider_evidence) values($1,'manual_payment_review','provider_checked','admin',$2)",[id,JSON.stringify({subscriptionId:'sub_fixture',status:'active',checkedAt:new Date().toISOString()})]);
 assert.equal(publicState((await db.query('select * from billing_subscriptions where id=$1',[id])).rows[0]).accessStartedAt,null);
 await assert.rejects(db.query('select start_subscription_trial($1)',[id]));
 assert.equal((await db.query('select access_started_at from billing_subscriptions where id=$1',[id])).rows[0].access_started_at,null);
 assert.equal((await db.query("select count(*)::int as n from ai_trial_limits where brand_id='client'")).rows[0].n,0);
 await db.query("update billing_subscriptions set provider_status='authenticated' where id=$1",[id]);
 await assert.rejects(db.query('select start_subscription_trial_for_mandate($1,$2)',[id,'sub_replaced']),/subscription_mandate_changed/);
 assert.equal((await db.query('select access_started_at from billing_subscriptions where id=$1',[id])).rows[0].access_started_at,null);
 await db.query('select start_subscription_trial_for_mandate($1,$2)',[id,'sub_fixture']);
 const s=(await db.query('select * from billing_subscriptions where id=$1',[id])).rows[0];
 assert.ok(s.access_started_at,'actual access start must be recorded after authorization');
 assert.ok(publicState(s).accessStartedAt);
 assert.equal(new Date(publicState(s).trialAccessEndsAt).getTime()-new Date(publicState(s).accessStartedAt).getTime(),72*3600000,'AI trial must end exactly 72 hours after authorization');
 assert.equal(publicState(s).firstChargeAt,s.trial_ends_at,'first scheduled debit remains at 78-hour setup anchor');
 assert.equal((await db.query("select extract(epoch from ends_at-starts_at)::int as seconds from ai_trial_limits where brand_id='client'")).rows[0].seconds,72*3600);
 const trialCycle=(await db.query('select record_subscription_usage_cycle($1) as id',[id])).rows[0].id;
 assert.equal((await db.query('select period_end from ai_usage_cycles where id=$1',[trialCycle])).rows[0].period_end.getTime(),Date.parse(publicState(s).trialAccessEndsAt));
 assert.ok(new Date(s.access_started_at)>=new Date(s.trial_started_at));
 await db.query('select start_subscription_trial($1)',[id]);
 assert.equal(new Date((await db.query('select access_started_at from billing_subscriptions where id=$1',[id])).rows[0].access_started_at).getTime(),new Date(s.access_started_at).getTime(),'retries must not rewrite the original access start');
 assert.equal(new Date(s.trial_ends_at)-new Date(s.trial_started_at),78*3600000);
 assert.ok(new Date(s.trial_ends_at)-new Date(s.access_started_at)>=72*3600000,'authorized user must receive at least 72 usable hours');
 assert.equal((await db.query("select billing_channel_allowed('client','instagram') as allowed")).rows[0].allowed,false);
 await db.query('update billing_subscriptions set cancel_requested_at=now(),cancelled_at=now() where id=$1',[id]);
 assert.equal((await db.query("select access_mode from ai_trial_limits where brand_id='client'")).rows[0].access_mode,'trial');
 const start=Math.floor(Date.parse(s.trial_ends_at)/1000),end=start+30*86400;
 const invoice={id:'inv_fixture',subscription_id:'sub_fixture',status:'paid',payment_id:'pay_fixture',order_id:'order_fixture',amount:99900,currency:'INR',billing_start:start,billing_end:end};
 assert.equal(paidPlanInvoiceMissingPeriod(s,{...invoice,billing_start:null}),true,'a plan-sized paid invoice with missing service dates needs operator review');
 assert.equal(paidPlanInvoiceMissingPeriod(s,{...invoice,amount:500,billing_start:null,billing_end:null}),false,'a small authorization invoice must not be treated as a recurring payment');
 const payment={id:'pay_fixture',order_id:'order_fixture',status:'captured',amount:99900,currency:'INR',amount_refunded:0};
 assert.equal(paidInvoiceNeedsReview({...s,cancel_requested_at:new Date(Date.parse(s.trial_ends_at)-1000).toISOString()},invoice,payment),true,'a paid invoice after a trial cancellation needs review even when paid_at is missing');
 assert.equal(paidInvoiceNeedsReview({...s,cancel_requested_at:new Date(Date.parse(s.trial_ends_at)+1000).toISOString()},invoice,payment),false,'a later paid-period cancellation does not invalidate an already verified payment');
 for(const patch of [{amount:1},{status:'authorized'},{order_id:'order_other'},{amount_refunded:1},{amount_refunded:undefined},{amount_refunded:-1},{amount_refunded:'0'}])assert.throws(()=>verifyInvoice(s,invoice,{...payment,...patch}));
 assert.throws(()=>verifyInvoice(s,{...invoice,subscription_id:'sub_other'},payment));
 assert.throws(()=>verifyInvoice(s,{...invoice,billing_start:start-1},payment));
 const verified=verifyInvoice(s,invoice,payment);
 const params=Object.values(verified);
 const apply=(mandate='sub_fixture')=>db.query('select apply_subscription_payment_for_mandate($1,$2,$3,$4,$5,$6,$7,$8) as state',[params[0],mandate,...params.slice(1)]);
 await assert.rejects(apply('sub_replaced'),/subscription_mandate_changed/);
 assert.equal((await db.query('select count(*)::int as n from billing_subscription_payments where subscription_id=$1',[id])).rows[0].n,0);
 await assert.rejects(apply(),'a pre-deadline cancellation must block paid access at the database boundary');
 assert.equal((await db.query('select count(*)::int as n from billing_subscription_payments where subscription_id=$1', [id])).rows[0].n,0);
 await db.query('update billing_subscriptions set cancel_requested_at=null,cancelled_at=null where id=$1',[id]);
 assert.equal((await apply()).rows[0].state,'paid');assert.equal((await apply()).rows[0].state,'already_applied');
 await assert.rejects(db.query('select apply_subscription_payment($1,$2,$3,$4,$5,$6,$7)',[id,'pay_gap','inv_gap',99900,'INR',new Date(end*1000+86400000).toISOString(),new Date(end*1000+31*86400000).toISOString()]),'a later invoice cannot grant an unpaid service gap');
 assert.equal((await db.query('select paid_until from billing_subscriptions where id=$1',[id])).rows[0].paid_until.getTime(),end*1000);
 assert.equal((await db.query('select apply_subscription_payment($1,$2,$3,$4,$5,$6,$7) as state',[id,'pay_next','inv_next',99900,'INR',new Date(end*1000).toISOString(),new Date(end*1000+30*86400000).toISOString()])).rows[0].state,'paid');
 // The first two payments model historical records created before the timestamp guard.
 await db.exec(fs.readFileSync('supabase/migrations/20261220151802_verify_scheduled_first_subscription_charge_time.sql','utf8'));
 await db.exec('begin');
 const renewalStart=new Date((end+30*86400)*1000);
 const renewalEnd=new Date((end+60*86400)*1000);
 const cancelTime=new Date(Math.floor(Date.now()/1000)*1000-3600000+500);
 await db.query(`update billing_subscriptions set trial_started_at=trial_started_at-interval '120 days',
  trial_ends_at=trial_ends_at-interval '120 days', access_started_at=access_started_at-interval '120 days',
  cancel_requested_at=$2 where id=$1`,[id,cancelTime]);
 const reviewCharge=(providerPaidAt, paymentId='pay_third', invoiceId='inv_third', periodStart=renewalStart, periodEnd=renewalEnd)=>
  db.query('select apply_verified_subscription_payment($1,$2,$3,$4,$5,$6,$7,$8,$9) as state',
   [id,'sub_fixture',paymentId,invoiceId,99900,'INR',periodStart,periodEnd,providerPaidAt]);
 for(const providerPaidAt of [null,cancelTime,new Date(cancelTime.getTime()-500)]){
  assert.equal((await reviewCharge(providerPaidAt)).rows[0].state,'renewal_review_required');
 }
 const paidState=(await db.query('select paid_until,review_required,renewal_charge_review_required from billing_subscriptions where id=$1',[id])).rows[0];
 assert.equal(paidState.paid_until.getTime(),renewalStart.getTime());
 assert.equal(paidState.renewal_charge_review_required,true);
 assert.equal(paidState.review_required,false);
 assert.deepEqual((await db.query(`select source,reason,current_provider_subscription_id,observed_provider_subscription_id,
  reported_invoice_id,reported_payment_id from billing_renewal_charge_review_events where subscription_id=$1`,[id])).rows,
 [{source:'renewal_after_cancellation',reason:'charge_after_cancellation',current_provider_subscription_id:'sub_fixture',
   observed_provider_subscription_id:'sub_fixture',reported_invoice_id:'inv_third',reported_payment_id:'pay_third'}]);
 assert.equal((await reviewCharge(null,'pay_next','inv_next',new Date(end*1000),renewalStart)).rows[0].state,'already_applied');
 const paidBeforeCancel=new Date(cancelTime.getTime()-1500);
 assert.equal((await reviewCharge(paidBeforeCancel)).rows[0].state,'paid');
 const appliedRenewal=(await db.query("select provider_paid_at from billing_subscription_payments where payment_id='pay_third'")).rows[0];
 assert.equal(appliedRenewal.provider_paid_at.getTime(),paidBeforeCancel.getTime());
 await db.exec('rollback');
 assert.equal((await db.query('select count(*)::int as n from billing_subscription_payments where subscription_id=$1', [id])).rows[0].n,2);
 assert.deepEqual((await db.query('select distinct provider_subscription_id from billing_subscription_payments where subscription_id=$1',[id])).rows.map(row=>row.provider_subscription_id),['sub_fixture']);
 await db.query("update billing_subscriptions set provider_status='completed' where id=$1",[id]);
 await db.exec('begin; set local role service_role');
 const recordRefund=(refund='rfnd_fixture',invoice='inv_fixture',amount=100,observed=100)=>
  db.query('select record_verified_subscription_refund($1,$2,$3,$4,$5,$6) as status',
   [refund,'pay_fixture',invoice,amount,'INR',observed]);
 assert.equal((await recordRefund()).rows[0].status,'recorded');
 assert.equal((await recordRefund()).rows[0].status,'already_recorded');
 const refundState=(await db.query('select paid_until,review_required,subscription_refund_review_required from billing_subscriptions where id=$1',[id])).rows[0];
 assert.equal(refundState.subscription_refund_review_required,true);
 assert.equal(refundState.review_required,false);
 assert.equal(refundState.paid_until.getTime(),(end+30*86400)*1000);
 assert.equal((await db.query('select count(*)::int as n from billing_subscription_refund_events')).rows[0].n,1);
 await db.exec('savepoint excessive_refund');
 await assert.rejects(recordRefund('rfnd_excess'),'two refund records cannot exceed provider cumulative evidence');
 await db.exec('rollback to savepoint excessive_refund');
 await db.exec('savepoint invalid_invoice');
 await assert.rejects(recordRefund('rfnd_other','inv_next'),/subscription_refund_evidence_mismatch/);
 await db.exec('rollback to savepoint invalid_invoice');
 await assert.rejects(db.query('select create_renewal_mandate_intent($1,$2,$3)',[id,randomUUID(),'renewal-consent']),/subscription_refund_requires_review/);
 await db.exec('rollback');
 await db.exec('begin; set local role service_role');
 const unposted=(payment='pay_early',invoiceId='inv_early')=>db.query(`select record_unposted_subscription_refund(
   $1,'sub_fixture',$2,$3,'rfnd_early',99900,100,'INR',100) as state`,[id,payment,invoiceId]);
 assert.equal((await unposted('pay_fixture','inv_fixture')).rows[0].state,'payment_already_posted');
 assert.equal((await unposted()).rows[0].state,'recorded');
 assert.equal((await unposted()).rows[0].state,'already_recorded');
 assert.equal((await db.query('select count(*)::int as n from billing_unposted_subscription_refunds')).rows[0].n,1);
 await db.exec('savepoint blocked_capture');
 const startAfterExisting=new Date((end+30*86400)*1000);
 const endAfterExisting=new Date((end+60*86400)*1000);
 await assert.rejects(db.query(`select apply_verified_subscription_payment($1,'sub_fixture','pay_early','inv_early',99900,'INR',$2,$3,now())`,
   [id,startAfterExisting,endAfterExisting]),/subscription_payment_refund_pending_review/);
 await db.exec('rollback to savepoint blocked_capture');
 assert.equal((await db.query('select paid_until from billing_subscriptions where id=$1',[id])).rows[0].paid_until.getTime(),startAfterExisting.getTime());
 assert.equal((await db.query("select count(*)::int as n from billing_subscription_payments where payment_id='pay_early'")).rows[0].n,0);
 await db.exec('rollback');
 const renewalId=randomUUID();
 await db.query('select create_renewal_mandate_intent($1,$2,$3)',[id,renewalId,'renewal-consent']);
 await assert.rejects(db.query('select create_renewal_mandate_intent($1,$2,$3)',[id,randomUUID(),'duplicate']),'only one pending mandate can exist');
 await db.query("update billing_mandate_replacements set provider_subscription_id='sub_renewal',provider_status='authenticated' where id=$1",[renewalId]);
 const requestCancel=(owner='owner')=>db.query("select request_subscription_cancellation('client',$1) as subscription",[owner]);
 await db.exec('set role authenticated');
 await assert.rejects(requestCancel());
 await db.exec('reset role');
 await db.exec('begin; set local role service_role');
 assert.equal((await requestCancel('other-owner')).rows[0].subscription,null);
 const cancelled=(await requestCancel()).rows[0].subscription;
 assert.ok(cancelled.cancel_requested_at);
 assert.equal(Date.parse(cancelled.paid_until),(end+30*86400)*1000);
 assert.equal((await requestCancel()).rows[0].subscription.cancel_requested_at,cancelled.cancel_requested_at);
 const cancelledIntent=(await db.query('select cancel_requested_at from billing_mandate_replacements where id=$1',[renewalId])).rows[0];
 assert.equal(cancelledIntent.cancel_requested_at.getTime(),Date.parse(cancelled.cancel_requested_at));
 await assert.rejects(db.query('select activate_renewal_mandate($1)',[renewalId]),'a cancellation request must prevent renewal activation');
 await db.exec('rollback');
 await db.query('select activate_renewal_mandate($1)',[renewalId]);
 await db.query('select activate_renewal_mandate($1)',[renewalId]);
 const renewed=(await db.query('select provider_subscription_id,provider_start_at,paid_until,trial_ends_at from billing_subscriptions where id=$1',[id])).rows[0];
 assert.equal(renewed.provider_subscription_id,'sub_renewal');
 assert.equal(new Date(renewed.provider_start_at).getTime(),new Date(renewed.paid_until).getTime());
 assert.equal(new Date(renewed.trial_ends_at).getTime(),new Date(s.trial_ends_at).getTime(),'renewal must not restart trial');
 assert.deepEqual((await db.query('select distinct provider_subscription_id from billing_subscription_payments where subscription_id=$1',[id])).rows.map(row=>row.provider_subscription_id),['sub_fixture'],'old payments must retain original mandate');
 await db.exec('begin');
 const closedPaid=(await db.query(`update billing_subscriptions
  set provider_status='cancelled',cancel_requested_at=trial_ends_at+interval '1 minute',cancelled_at=now()
  where id=$1 returning *`,[id])).rows[0];
 const paidResumeId=randomUUID();
 const createPaidResume=(expectedStatus='cancelled')=>db.query('select create_verified_renewal_mandate_intent($1,$2,$3,$4,$5,$6,$7,$8)',
  [id,paidResumeId,'renewal-consent','sub_renewal',expectedStatus,closedPaid.paid_until,closedPaid.cancel_requested_at,closedPaid.cancelled_at]);
 await db.exec('savepoint stale_status');
 await assert.rejects(createPaidResume('completed'),/renewal_not_ready/);
 await db.exec('rollback to savepoint stale_status');
 await createPaidResume();
 await db.query("update billing_mandate_replacements set provider_status='authenticated',provider_subscription_id='sub_resumed' where id=$1",[paidResumeId]);
 await db.exec('savepoint cancel_resume');
 await requestCancel();
 await assert.rejects(db.query('select activate_renewal_mandate($1)',[paidResumeId]),/cannot activate/);
 await db.exec('rollback to savepoint cancel_resume');
 await db.query('select activate_renewal_mandate($1)',[paidResumeId]);
 const resumedPaid=(await db.query('select * from billing_subscriptions where id=$1',[id])).rows[0];
 assert.equal(resumedPaid.provider_subscription_id,'sub_resumed');
 assert.equal(resumedPaid.cancelled_at,null);
 assert.equal(resumedPaid.cancel_requested_at,null);
 assert.equal(resumedPaid.paid_until.getTime(),closedPaid.paid_until.getTime());
 assert.equal(resumedPaid.trial_ends_at.getTime(),closedPaid.trial_ends_at.getTime());
 const priorCancellation=(await db.query('select previous_cancelled_at from billing_mandate_replacements where id=$1',[paidResumeId])).rows[0];
 assert.equal(priorCancellation.previous_cancelled_at.getTime(),closedPaid.cancelled_at.getTime());
 await db.exec('rollback');
 await db.exec('begin');
 const priorPaid=await db.query(`update billing_subscriptions set provider_status='cancelled',
  trial_started_at=trial_started_at-interval '100 days',trial_ends_at=trial_ends_at-interval '100 days',
  access_started_at=access_started_at-interval '100 days',paid_until=now()-interval '5 days',
  cancelled_at=now()-interval '6 days',cancel_requested_at=now()-interval '6 days' where id=$1 returning *`,[id]);
 const expired=priorPaid.rows[0], reactivationId=randomUUID();
 // Age the recorded paid periods with the fixture's paid-through date so they
 // cannot accidentally overlap the new checkout's current provider boundary.
 const paidAge=[id,renewed.paid_until,expired.paid_until];
 await db.query(`update billing_subscription_payments set
   period_start=period_start-($2::timestamptz-$3::timestamptz),
   period_end=period_end-($2::timestamptz-$3::timestamptz),
   provider_paid_at=provider_paid_at-($2::timestamptz-$3::timestamptz)
   where subscription_id=$1`,paidAge);
 await db.query(`update ai_usage_cycles set
   period_start=period_start-($2::timestamptz-$3::timestamptz),
   period_end=period_end-($2::timestamptz-$3::timestamptz)
   where subscription_id=$1 and cycle_kind='paid'`,paidAge);
 await db.query("update ai_trial_limits set starts_at=$1::timestamptz-interval '30 days',ends_at=$1 where brand_id='client'",[expired.paid_until]);
 const createReactivation=()=>db.query('select create_expired_reactivation_with_plan($1,$2,$3,$4,$5,$6,$7,$8,$9)',
  [id,reactivationId,expired.provider_subscription_id,expired.provider_status,expired.paid_until,expired.cancel_requested_at,expired.cancelled_at,'reactivation-consent',
   JSON.stringify({id:'standard-test-v1',provider_plan_id:'plan_standard',amount_paise:249900,currency:'INR',
    features:['widget','whatsapp'],max_calls_per_day:30,max_tokens_per_day:30000})]);
 await createReactivation();
 await db.query("update billing_mandate_replacements set provider_subscription_id='sub_reactivated',provider_status='authenticated' where id=$1",[reactivationId]);
 const checkout=(await db.query('select * from billing_mandate_replacements where id=$1',[reactivationId])).rows[0];
 assert.equal(checkout.scheduled_start_at,null);
 assert.equal(checkout.previous_amount_paise,99900);
 assert.equal(checkout.previous_provider_plan_id,'plan_fixture');
 assert.equal(checkout.reactivation_plan.amount_paise,249900);
 assert.equal(checkout.previous_paid_until.getTime(),expired.paid_until.getTime());
 assert.equal((await db.query("select billing_channel_allowed('client','widget') as allowed")).rows[0].allowed,false);
 const anchor=new Date(Math.floor(checkout.created_at.getTime()/1000)*1000);
 const newEnd=new Date(anchor.getTime()+30*86400000);
 const applyReactivation=(amount=249900,periodStart=anchor)=>db.query(
  'select apply_expired_subscription_reactivation($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
  [reactivationId,'sub_reactivated',anchor,'pay_reactivation','inv_reactivation',amount,'INR',periodStart,newEnd,anchor,true]);
 await db.exec('savepoint invalid_reactivation');
 await assert.rejects(applyReactivation(1),/Invalid invoice/);
 await db.exec('rollback to savepoint invalid_reactivation');
 assert.equal((await db.query('select provider_subscription_id from billing_subscriptions where id=$1',[id])).rows[0].provider_subscription_id,'sub_renewal');
 await db.exec('savepoint cancel_reactivation');
 await requestCancel();
 await assert.rejects(applyReactivation(),/reactivation_payment_requires_review/);
 await db.exec('rollback to savepoint cancel_reactivation');
 await applyReactivation();
 await applyReactivation();
 const reactivated=(await db.query('select * from billing_subscriptions where id=$1',[id])).rows[0];
 assert.equal(reactivated.provider_subscription_id,'sub_reactivated');
 assert.equal(reactivated.plan_version,'standard-test-v1');
 assert.equal(reactivated.amount_paise,249900);
 assert.equal(reactivated.provider_start_at.getTime(),anchor.getTime());
 assert.equal(reactivated.paid_until.getTime(),newEnd.getTime());
 assert.equal(reactivated.access_started_at.getTime(),expired.access_started_at.getTime());
 const cycles=(await db.query("select included_allowance from ai_usage_cycles where source_payment_id='pay_reactivation'")).rows;
 assert.equal(cycles.length,1);
 assert.equal(Number(cycles[0].included_allowance),3000000);
 assert.equal((await db.query("select billing_channel_allowed('client','whatsapp') as allowed")).rows[0].allowed,true);
 assert.equal((await db.query("select billing_channel_allowed('client','widget') as allowed")).rows[0].allowed,true);
 await db.exec('rollback');
 await db.query('update billing_subscriptions set cancel_requested_at=now() where id=$1',[id]);
 assert.equal((await db.query('select review_required from billing_subscriptions where id=$1',[id])).rows[0].review_required,true);
 assert.equal((await db.query("select billing_channel_allowed('client','widget') as allowed")).rows[0].allowed,false);
 await db.query("insert into billing_issue_actions(subscription_id,reason,action,operator_user_id) values($1,'manual_payment_review','acknowledged','operator')",[id]);
 assert.equal((await db.query('select count(*)::int as n from billing_issue_actions')).rows[0].n,2);
 await assert.rejects(db.query("insert into billing_issue_actions(subscription_id,reason,action,operator_user_id) values($1,'manual_payment_review','resolved','operator')",[id]));
 await assert.rejects(db.query(`insert into billing_subscriptions select gen_random_uuid(),'other',owner_user_id,plan_version,provider_plan_id,null,amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,trial_started_at,trial_ends_at,consent_version,consent_at,provider_status,cancel_requested_at,cancelled_at,review_required,paid_until,last_checked_at from billing_subscriptions where id=$1`,[id]));
 await db.exec('set role authenticated');await assert.rejects(db.query('select * from billing_subscriptions'));await assert.rejects(db.query('select * from billing_issue_actions'));await assert.rejects(db.query('select * from billing_subscription_attempt_archive'));await assert.rejects(db.query('select restart_subscription_setup($1,$2,$3)',[id,'sub_fixture','test']));await assert.rejects(apply());await db.exec('reset role');
 const lateId=randomUUID();
 await db.query(`insert into billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,trial_started_at,trial_ends_at,provider_status) values($1,'late','late-owner','starter-test-v1','plan_fixture','sub_late',99900,'INR','["widget"]',30,30000,'test',date_trunc('second',now())-interval '7 hours',date_trunc('second',now())+interval '71 hours','authenticated')`,[lateId]);
 await assert.rejects(db.query('select start_subscription_trial($1)',[lateId]),'late authorization must never grant a shortened trial');
 assert.equal((await db.query("select count(*)::int as n from ai_trial_limits where brand_id='late'")).rows[0].n,0);
 const lateTrialEnd=(await db.query('select trial_ends_at from billing_subscriptions where id=$1',[lateId])).rows[0].trial_ends_at;
 await assert.rejects(db.query("update billing_subscriptions set paid_until=trial_ends_at+interval '30 days' where id=$1",[lateId]),'direct paid access update must require full recorded trial');
 await assert.rejects(db.query('select apply_subscription_payment($1,$2,$3,$4,$5,$6,$7)',[lateId,'pay_late','inv_late',99900,'INR',lateTrialEnd,new Date(Date.parse(lateTrialEnd)+30*86400000).toISOString()]),'database must reject paid access when the full trial never opened');
 await db.query("update billing_subscriptions set provider_status='cancelled',retry_required=true,cancel_requested_at=now(),cancelled_at=now() where id=$1",[lateId]);
 await db.query('select restart_subscription_setup($1,$2,$3)',[lateId,'sub_late','new-consent']);
 const replacement=(await db.query('select * from billing_subscriptions where id=$1',[lateId])).rows[0];
 assert.equal(replacement.provider_subscription_id,null);
 assert.equal(replacement.attempt_no,2);
 assert.equal(new Date(replacement.trial_ends_at)-new Date(replacement.trial_started_at),78*3600000);
 assert.equal(new Date(replacement.provider_start_at).getTime(),new Date(replacement.trial_ends_at).getTime(),'retry must move provider start with the new trial window');
 assert.equal((await db.query("select count(*)::int as n from billing_subscription_attempt_archive where provider_subscription_id='sub_late'")).rows[0].n,1);
 await assert.rejects(db.query('select restart_subscription_setup($1,$2,$3)',[lateId,'sub_late','new-consent']),'same mandate must not restart twice');
 const retentionId=randomUUID();
 await db.exec("insert into brands values('retention-qa')");
 await db.query(`insert into billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,
  provider_subscription_id,amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,
  trial_started_at,trial_ends_at,provider_status) values($1,'retention-qa','retention-owner','starter-test-v1',
  'plan_fixture','sub_retentionqa',99900,'INR','["widget"]',30,30000,'test',date_trunc('second',now()),
  date_trunc('second',now())+interval '78 hours','authenticated')`,[retentionId]);
 await db.query('select start_subscription_trial($1)',[retentionId]);
 const retentionOf=async(owner='retention-owner')=>(await db.query(
  "select workspace_retention_preview('retention-qa',$1) as data",[owner])).rows[0].data;
 const channelAllowed=async()=>(await db.query("select billing_channel_allowed('retention-qa','widget') as allowed")).rows[0].allowed;
 assert.equal(await retentionOf(),null);
 assert.equal(await channelAllowed(),true);
 await db.query("update billing_subscriptions set provider_status='cancelled',cancelled_at=clock_timestamp() where id=$1",[retentionId]);
 assert.equal(await channelAllowed(),false,'provider revocation ends trial before its original expiry');
 assert.equal((await db.query("select enabled from ai_trial_limits where brand_id='retention-qa'")).rows[0].enabled,false);
 const retained=await retentionOf();
 assert.equal(retained.status,'retained');
 assert.equal(Date.parse(retained.retainUntil)-Date.parse(retained.accessEndedAt),90*86400000);
 assert.equal(await retentionOf('other-owner'),null);
 await db.query("update ai_trial_limits set enabled=true,ends_at=now()+interval '1 hour' where brand_id='retention-qa'");
 assert.equal(await channelAllowed(),false,'previously revoked trial cannot use a stale enabled access row');
 await db.exec('begin');
 await db.exec(fs.readFileSync('scripts/test-scheduled-first-subscription-charge.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261207121826_subscription_webhook_receipts.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261220163845_correlate_subscription_charge_receipts.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-subscription-charge-webhook-receipts.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261220165623_fence_same_plan_renewal_closure.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-same-plan-renewal-closure.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261220175500_allocate_single_plan_paid_cycle_credits.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-single-plan-paid-cycle.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261217155022_require_verified_business_for_new_trial_attempts.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261220181500_bind_scoped_credit_trial_checkout.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-single-plan-credit-trial.sql','utf8'));
 for(const name of ['20261220173500_bind_manual_recharge_credit_units.sql',
   '20261220175000_reserve_and_settle_purchased_credit_units.sql',
   '20261220180000_project_customer_credit_balance_and_usage.sql',
   '20261220200000_attribute_credit_usage_to_chat_operations.sql',
   '0008_add_return_requests_table.sql','0009_add_conversation_states_table.sql',
   '20260715201603_add_brand_scoped_leads.sql']) {
   await db.exec(fs.readFileSync(`supabase/migrations/${name}`,'utf8'));
 }
 // The surrounding test transaction rolls the inbox operation column back.
 // Exercise the independent Meta projection against the actual migrated column.
 await db.exec('savepoint regional_meta_fixture');
 await db.exec(fs.readFileSync('supabase/migrations/20261221164324_resolve_regional_meta_execution_evidence.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-regional-meta-execution-evidence.sql','utf8'));
 console.log('PASS regional Meta connection, worker lease, takeover and revocation evidence');
 await db.exec('rollback to savepoint regional_meta_fixture');
 await db.exec(fs.readFileSync('supabase/migrations/20261221021542_share_reconciled_credit_usage_in_analytics.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221025913_optimize_credit_conversation_report.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221030748_resolve_funded_chat_replays_before_limits.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221033000_add_daily_channel_credit_history.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-credit-conversation-analytics.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-daily-channel-credit-history.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261220210000_read_credit_cycle_spending.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261220220000_read_credit_billing_history.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-credit-cycle-spending.sql','utf8'));
 for(const name of ['20261217202834_record_wallet_alert_delivery_evidence.sql',
   '20261220040135_bind_wallet_alert_provider_receipts.sql','20261220223000_credit_wallet_notifications.sql']) {
   await db.exec(fs.readFileSync(`supabase/migrations/${name}`,'utf8'));
 }
 await db.exec(fs.readFileSync('supabase/migrations/20261220230000_credit_subscription_lifecycle_notifications.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-credit-paid-daily-safety.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-credit-notifications.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-credit-subscription-notices.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221012959_audit_staging_verified_business_binding.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-staging-verified-business-binding.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261219012000_platform_workspace_read_restrictions.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261219201207_scoped_platform_wallet_ledger.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221013949_report_scoped_purchased_credit_reconciliation.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221020217_show_workspace_purchased_credit_review_hold.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221050007_reconcile_platform_purchased_credit_reservations.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-platform-purchased-credit-ledger.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261220020821_bind_workspace_member_email_callbacks.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221015459_hold_conflicting_email_delivery_receipts.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-workspace-email-receipt-conflicts.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261219015745_workspace_invitation_read_overrides.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261219021144_explain_invitation_plan_change.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261220172000_record_invitation_email_delivery.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221064632_recheck_workspace_invitation_deadline_after_acceptance.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-workspace-invitation-acceptance-deadline.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-workspace-team-entitlement-compatibility.sql','utf8').replace(/^\\set ON_ERROR_STOP on\r?\n/, ''));
 await db.exec('rollback');
 await db.exec(fs.readFileSync('supabase/migrations/20261221134500_bind_reviewed_workspace_billing_country.sql','utf8'));
 await db.exec('begin');
 await db.exec(fs.readFileSync('scripts/test-reviewed-workspace-billing-country.sql','utf8'));
 await db.exec('rollback');
 console.log('PASS reviewed workspace billing country, eligible currency, exact replay and billing history protection');
 await db.exec(fs.readFileSync('supabase/migrations/20261221135000_postpaid_consent_and_exposure.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221144156_enforce_regional_postpaid_tariffs.sql','utf8'));
 const {rows:[postpaidPrivileges]}=await db.query(`select
  has_function_privilege('service_role','public.reserve_postpaid_usage(uuid,text,uuid,text,text,bigint)','execute') as service_reserves,
  has_function_privilege('authenticated','public.reserve_postpaid_usage(uuid,text,uuid,text,text,bigint)','execute') as customer_reserves,
  has_table_privilege('service_role','public.ai_postpaid_consents','insert') as service_writes_consent,
  (select count(*)::int from public.ai_postpaid_consents) as provisioned_consents`);
 assert.deepEqual(postpaidPrivileges, {service_reserves:true,customer_reserves:false,service_writes_consent:false,provisioned_consents:0});
 await db.exec('begin');
 await db.exec(fs.readFileSync('scripts/test-postpaid-verified-lifecycle.sql','utf8'));
 await db.exec('rollback');
 console.log('PASS dormant postpaid schema is additive, starts empty and grants reservations only to the trusted service');
 console.log('PASS verified billing cycle authorizes exact postpaid exposure, revocation and isolated settlement');
 await db.exec(fs.readFileSync('supabase/migrations/20261221135500_resolve_reviewed_workspace_billing_market.sql','utf8'));
 await db.exec('begin');
 const [marketSetup,marketAssertions]=fs.readFileSync('scripts/test-reviewed-workspace-billing-market.sql','utf8')
  .split('\nset role service_role;');
 // Give the stable resolver a new statement timestamp after the bindings are written.
 await db.exec(marketSetup);
 await db.exec('set role service_role;'+marketAssertions);
 await db.exec('rollback');
 console.log('PASS reviewed billing market, currency history, owner scope, retired policy and service-only projection');
 await db.exec(fs.readFileSync('supabase/migrations/20261221142000_reserve_reviewed_regional_credit_contract.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221142500_expire_reviewed_regional_test_plan_evidence.sql','utf8'));
 assertRegionalContractCatalogParity((await db.query(catalogQuery)).rows);
 await db.exec('begin');
 const [contractSetup,contractAssertions]=fs.readFileSync('scripts/test-reviewed-regional-credit-contract.sql','utf8')
  .split('\ndo $unattested$');
 await db.exec(contractSetup);
 await db.exec('do $unattested$'+contractAssertions);
 await db.exec(fs.readFileSync('supabase/migrations/20261221164318_save_regional_paid_usage_cap_policy.sql','utf8'));
 await db.exec('savepoint regional_paid_usage_cap_fixture');
 await db.exec(fs.readFileSync('scripts/test-regional-paid-usage-cap-policy.sql','utf8'));
 await db.exec('rollback to savepoint regional_paid_usage_cap_fixture');
 await db.exec(fs.readFileSync('supabase/migrations/20261221144144_regional_prepaid_capture_posting.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221144737_ingest_verified_regional_capture.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221145232_record_signed_regional_adjustments.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-regional-prepaid-capture-posting.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221145646_issue_reviewed_regional_recharge_quotes.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-regional-prepaid-quotes.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221150223_accept_and_bind_regional_prepaid_quotes.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-regional-prepaid-quote-acceptance.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221150727_claim_regional_prepaid_provider_order.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-regional-prepaid-order-claims.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221151245_gate_regional_prepaid_checkout_access.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-regional-prepaid-checkout-eligibility.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221151805_fence_regional_prepaid_capture_window.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-regional-prepaid-capture-window.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221152323_record_regional_original_currency_paid_cycles.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221153437_provision_reviewed_regional_mandates.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221160031_reserve_regional_mandate_consent.sql','utf8'));
 await db.exec('savepoint regional_mandate_consent_fixture');
 await db.exec(fs.readFileSync('scripts/test-regional-mandate-consent.sql','utf8'));
 await db.exec('rollback to savepoint regional_mandate_consent_fixture');
 await db.exec(fs.readFileSync('supabase/migrations/20261221160645_claim_regional_mandate_setup.sql','utf8'));
 await db.exec('savepoint regional_mandate_setup_claim_fixture');
 const [setupClaimWorkspace,setupClaimAssertions]=fs.readFileSync('scripts/test-regional-mandate-setup-claim.sql','utf8')
  .split('\ndo $setup_claim$');
 await db.exec(setupClaimWorkspace);
 await db.exec('do $setup_claim$'+setupClaimAssertions);
 await db.exec('rollback to savepoint regional_mandate_setup_claim_fixture');
 await db.exec(fs.readFileSync('supabase/migrations/20261222110000_version_inr_mandate_timing.sql','utf8'));
 await db.exec('savepoint regional_provisioning_fixture');
 await db.exec(fs.readFileSync('scripts/test-reviewed-regional-mandate-provisioning.sql','utf8'));
 await db.exec('rollback to savepoint regional_provisioning_fixture');
 await db.exec(fs.readFileSync('scripts/test-regional-original-currency-paid-cycles.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221152928_ingest_regional_signed_subscription_charges.sql','utf8'));
 await db.exec('savepoint inr_mandate_timing_fixture');
 const [inrWorkspace,inrTimingAssertions]=fs.readFileSync('scripts/test-inr-mandate-timing.sql','utf8')
  .split('do $india_timing$');
 await db.exec(inrWorkspace);
 await db.exec('do $india_timing$'+inrTimingAssertions);
 console.log('PASS INR 72-hour consent, six-hour authorization, same-attempt binding and legacy timing preservation');
 await db.exec('rollback to savepoint inr_mandate_timing_fixture');
 await db.exec(fs.readFileSync('scripts/test-regional-signed-subscription-charge.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221154046_route_regional_subscription_charge_deliveries.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-regional-subscription-dual-delivery.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221154310_record_regional_verified_grace.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221154712_ingest_regional_renewal_lifecycle.sql','utf8'));
 await db.exec('savepoint regional_grace_fixture');
 await db.exec(fs.readFileSync('scripts/test-regional-verified-grace.sql','utf8'));
 await db.exec('rollback to savepoint regional_grace_fixture');
 await db.exec(fs.readFileSync('supabase/migrations/20261221154815_list_regional_prepaid_reviews.sql','utf8'));
 await db.exec('savepoint regional_prepaid_review_fixture');
 await db.exec(fs.readFileSync('scripts/test-regional-prepaid-reviews.sql','utf8'));
 await db.exec('rollback to savepoint regional_prepaid_review_fixture');
 console.log('PASS bounded regional recharge review, local evidence classification and scoped platform authority');
 for (const name of [
  '20261220125647_reconcile_razorpay_test_settlements.sql',
  '20261220130605_index_razorpay_test_settlement_replays.sql',
  '20261220131437_scoped_razorpay_test_settlement_reporting.sql',
  '20261221154941_read_regional_prepaid_settlement_evidence.sql'
 ]) await db.exec(fs.readFileSync(`supabase/migrations/${name}`,'utf8'));
 await db.exec(fs.readFileSync('scripts/test-regional-prepaid-settlement-evidence.sql','utf8'));
 console.log('PASS regional settlement exact original-currency evidence, report scope, pending and cross-day review');
 await db.exec(fs.readFileSync('supabase/migrations/20261221155427_route_regional_renewal_lifecycle_deliveries.sql','utf8'));
 await db.exec('savepoint regional_renewal_dual_delivery_fixture');
 await db.exec(fs.readFileSync('scripts/test-regional-renewal-dual-delivery.sql','utf8'));
 await db.exec('rollback to savepoint regional_renewal_dual_delivery_fixture');
 await db.exec(fs.readFileSync('supabase/migrations/20261221155629_lock_regional_prepaid_funding_lot.sql','utf8'));
 await db.exec('savepoint regional_funding_lot_fixture');
 await db.exec(fs.readFileSync('scripts/test-regional-prepaid-funding-lot.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221160224_journal_regional_prepaid_allocations.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-regional-prepaid-allocations.sql','utf8'));
 console.log('PASS regional prepaid journal, usage and lot ceilings, terminal evidence and replay');
 await db.exec(fs.readFileSync('supabase/migrations/20261221172956_read_owner_regional_prepaid_balance.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221173218_expose_staged_owner_regional_prepaid_balance.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-owner-regional-prepaid-balance.sql','utf8'));
 console.log('PASS exact INR and USD owner prepaid balances preserve held, consumed and blocked amounts');
 await db.exec('rollback to savepoint regional_funding_lot_fixture');
 console.log('PASS private regional lot principal, signed window and adjustment eligibility');
 await db.exec(fs.readFileSync('supabase/migrations/20261221160307_correct_reviewed_workspace_billing_country.sql','utf8'));
 await db.exec('savepoint country_correction_fixture');
 const [correctionSetup,correctionResolve]=fs.readFileSync('scripts/test-reviewed-billing-country-correction.sql','utf8')
  .split('do $resolved$');
 await db.exec(correctionSetup);
 await db.exec('do $resolved$'+correctionResolve);
 await db.exec('rollback to savepoint country_correction_fixture');
 console.log('PASS private pre-contract billing country correction, historical evidence, exact replay and scope');
 await db.exec(fs.readFileSync('supabase/migrations/20261221161501_read_regional_prepaid_reconciliation_evidence.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221162009_post_reviewed_regional_prepaid_capture.sql','utf8'));
 await db.exec('savepoint regional_prepaid_rehearsal_fixture');
 await db.exec(fs.readFileSync('scripts/test-regional-prepaid-reconciliation-evidence.sql','utf8'));
 await db.exec(fs.readFileSync('scripts/test-reviewed-regional-prepaid-posting.sql','utf8'));
 console.log('PASS operator posting and exact replay with current authority, key and signed evidence under lock');
 await db.exec('rollback to savepoint regional_prepaid_rehearsal_fixture');
 console.log('PASS private regional recharge rehearsal and signed checkout evidence fences without posting');
 await db.exec(fs.readFileSync('supabase/migrations/20261221163336_read_owner_regional_payment_evidence.sql','utf8'));
 await db.exec('savepoint regional_payment_evidence_fixture');
 await db.exec(fs.readFileSync('scripts/test-owner-regional-payment-evidence.sql','utf8'));
 await db.exec('rollback to savepoint regional_payment_evidence_fixture');
 console.log('PASS owner-only regional payment history preserves signed original amount and tax without provider identifiers');
 await db.exec(fs.readFileSync('supabase/migrations/20261221163345_resolve_signed_regional_ai_grace.sql','utf8'));
 await db.exec('savepoint signed_regional_ai_grace_fixture');
 await db.exec(fs.readFileSync('scripts/test-signed-regional-ai-grace.sql','utf8'));
 await db.exec('rollback to savepoint signed_regional_ai_grace_fixture');
 console.log('PASS signed regional AI grace evidence, entitlement, cutoff and unresolved renewal fences');
 await db.exec(fs.readFileSync('supabase/migrations/20261221165346_resolve_regional_paid_daily_safety.sql','utf8'));
 await db.exec('savepoint regional_daily_safety_fixture');
 await db.exec(fs.readFileSync('scripts/test-regional-paid-daily-safety.sql','utf8'));
 await db.exec('rollback to savepoint regional_daily_safety_fixture');
 const {creditSubscriptionPlan}=require('../services/creditBillingCatalog.service');
 const {rows:[regionalSafety]}=await db.query(`select teviq_billing_private.resolve_regional_paid_daily_safety(
   'qa-regional-contract-global','USD','a49c516f-f5ad-4126-8649-63f883716a02','pay_SignedRegional') as ceiling`);
 assert.equal(regionalSafety.ceiling?.maxCallsPerDay,creditSubscriptionPlan.max_calls_per_day);
 assert.equal(regionalSafety.ceiling?.maxTokensPerDay,creditSubscriptionPlan.max_tokens_per_day);
 console.log('PASS signed regional paid daily safety, catalog parity, exact scope and stricter explicit limits');
 await db.exec(fs.readFileSync('supabase/migrations/20261221172356_resolve_regional_paid_included_allowance.sql','utf8'));
 await db.exec('savepoint paid_regional_included_fixture');
 await db.exec(fs.readFileSync('scripts/test-regional-paid-included-allowance.sql','utf8'));
 await db.exec('rollback to savepoint paid_regional_included_fixture');
 console.log('PASS signed active regional included principal, original currency, legacy isolation and prepaid-only grace');
 // Recreate the historical operation column rolled back by the legacy fixture.
 await db.exec("alter table public.channel_message_inbox add column reply_operation_id uuid default gen_random_uuid()");
 await db.exec(fs.readFileSync('supabase/migrations/20261221164324_resolve_regional_meta_execution_evidence.sql','utf8'));
 // The lot fixture rolled back the real allocation migration along with its data.
 await db.exec(fs.readFileSync('supabase/migrations/20261221160224_journal_regional_prepaid_allocations.sql','utf8'));
 await db.exec(fs.readFileSync('supabase/migrations/20261221165612_admit_regional_meta_prepaid_grace.sql','utf8'));

 await db.exec(fs.readFileSync('supabase/migrations/20261221170306_manage_owner_regional_spending_caps.sql','utf8'));
 await db.exec('savepoint owner_regional_spending_caps_fixture');
 await db.exec(fs.readFileSync('scripts/test-owner-regional-spending-caps.sql','utf8'));
 await db.exec('rollback to savepoint owner_regional_spending_caps_fixture');
 console.log('PASS owner regional cap settings, exact amounts, stale form denial and replay');

 for (const name of [
  '20261217184200_record_funded_groq_provider_receipts.sql',
  '20261221170220_reserve_groq_cross_rail_identities.sql',
  '20261221170905_record_regional_sealed_groq_receipts.sql',
  '20261221172125_fence_regional_groq_dispatch_day_rollover.sql'
 ]) await db.exec(fs.readFileSync(`supabase/migrations/${name}`,'utf8'));
 await db.exec(fs.readFileSync('scripts/test-regional-meta-grace-admission.sql','utf8'));
 console.log('PASS atomic regional Meta prepaid grace, cross-channel caps and recover-only replay');
 await db.exec(fs.readFileSync('scripts/test-regional-sealed-groq-receipt.sql','utf8'));
 console.log('PASS sealed regional dispatch, immutable Groq receipt, global identity collision and preserved holds');
 await db.exec('create extension if not exists btree_gist');
 for (const name of [
   '20261220123624_funded_groq_cost_evidence.sql',
   '20261220124431_scoped_groq_list_cost_estimate.sql',
   '20261221172914_admit_regional_meta_paid_included.sql',
   '20261221173002_settle_regional_paid_included_receipts.sql',
   '20261221175517_admit_regional_active_paid_included_and_prepaid.sql',
   '20261221175610_settle_regional_paid_split_usage.sql',
   '20261226152000_unified_regional_trials.sql',
   '20261226171000_workspace_notification_center.sql',
   '20261226183000_notify_regional_trial_lifecycle.sql',
   '20261226185000_carry_verified_regional_trial_credits.sql',
   '20261226192000_remove_fixed_regional_customer_daily_quotas.sql',
 ]) await db.exec(fs.readFileSync('supabase/migrations/'+name,'utf8'));
 for (const trialState of ['active','suspended','withdrawn']) {
   await db.exec('savepoint regional_trial_carry_fixture');
   await db.exec(fs.readFileSync('scripts/test-regional-trial-carry.sql','utf8'));
   if (trialState === 'suspended') await db.exec("set local teviq.fixture_suspend_trial_carry = 'on'");
   if (trialState === 'withdrawn') await db.exec("set local teviq.fixture_withdraw_trial_carry = 'on'");
   await db.exec(inrWorkspace);
   await db.exec('do $india_timing$'+inrTimingAssertions);
   await db.exec(trialState === 'active'
     ? 'select pg_temp.assert_regional_trial_carry()'
     : 'select pg_temp.assert_ineligible_trial_did_not_carry()');
   await db.exec('rollback to savepoint regional_trial_carry_fixture');
   await db.exec('release savepoint regional_trial_carry_fixture');
 }
 console.log('PASS verified trial carry-forward, conservative holds, expiry and separate paid funding attribution');
 await db.exec(fs.readFileSync('supabase/migrations/20261227160855_fence_inr_funded_trial_activation_window.sql','utf8'));
 await db.exec('savepoint funded_trial_activation_window_fixture');
 await db.exec(inrWorkspace);
 await db.exec('do $india_timing$'+inrTimingAssertions);
 await db.exec('rollback to savepoint funded_trial_activation_window_fixture');
 console.log('PASS the funded INR trial starts on activation, rolls back late access and retains its approved caps and debit');
 const [prepaidPricingSetup,prepaidPricingAcceptance]=fs.readFileSync('scripts/test-inr-prepaid-recharge-199.sql','utf8')
  .split('-- After installing the new tariff');
 await db.exec(fs.readFileSync('supabase/migrations/20261221173218_expose_staged_owner_regional_prepaid_balance.sql','utf8'));
 await db.exec(prepaidPricingSetup);
 await db.exec(fs.readFileSync('supabase/migrations/20261227170610_version_inr_prepaid_recharge_199.sql','utf8'));
 await db.exec(prepaidPricingAcceptance);
 console.log('PASS ₹199 INR recharge quote, signed capture and replay with original ₹200 terms and spendable mixed lots');
 await db.exec('rollback');
 console.log('PASS regional contract catalog parity, attestation, first claim, tenant replay and immutable scope');
 console.log('PASS regional prepaid posting, original currencies, same-payment exclusion and adjustment fencing');
 console.log('PASS the first scheduled trial debit requires a provider timestamp at or after the agreed boundary');
 console.log('PASS charging receipt database constraints, historical compatibility, replay and role isolation');
 console.log('PASS same-plan replacement closure preserves paid dates and holds exact charge evidence for review');
 console.log('PASS single-plan paid activation and renewal allocate exactly 1,000 credits per verified invoice');
 console.log('PASS scoped paid daily safety allows full included usage and preserves prepaid and provider admission guards');
 console.log('PASS isolated credit trial eligibility, immutable allowance, exact schedule and replay-safe allocation');
 console.log('PASS audited QA business binding, exact replay, historical safeguards and lifetime eligibility');
 console.log('PASS scoped purchased credit reconciliation, reservation holds, settlements, review and audit access');
 console.log('PASS same-time provider receipt conflicts are unresolved for wallet and member email deliveries');
 console.log('PASS workspace invitation and paid entitlement deadlines roll back late acceptance writes');
 console.log('PASS currency-bound paid Team entitlement compatibility, unmatched histories and invitation rollback');
 console.log('PASS credit usage attribution, replay, message counts, 30-minute sessions and workspace isolation');
 console.log('PASS credit cycle spending reconciles paid and grace windows, verified refunds and workspace isolation');
 console.log('PASS credit billing history separates verified payments, refunds and pending orders with stable pagination');
 console.log('PASS credit notifications preserve threshold, exhaustion, opt-out and verified recharge evidence');
 console.log('PASS credit subscription notices bind trial timing, failed and verified payments, renewal and cancellation');
 console.log('PASS retention window starts at verified access end, owner scope and immediate provider revocation');
 console.log('PASS full authorized trial, mandate archive, plan channels, cancellation/payment race and role isolation');
}finally{await db.close();}})().catch(e=>{console.error(e);process.exitCode=1});
