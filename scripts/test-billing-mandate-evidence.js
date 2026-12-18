const assert=require('node:assert/strict');
const {inspectSubscriptionMandates,verifyTransferMandateClosure}=require('../services/billingFinancialEvidence.service');
(async()=>{
 const start='2026-11-01T00:00:00Z',next='2026-12-01T00:00:00Z';
 const subscription={id:'local',provider_subscription_id:'sub_current',provider_plan_id:'plan_one',trial_ends_at:start,provider_start_at:next,currency:'INR'};
 const tables={billing_subscription_attempt_archive:[{provider_subscription_id:'sub_attempt',trial_ends_at:'2026-10-01T00:00:00Z'}],
  billing_mandate_replacements:[{old_provider_subscription_id:'sub_old',provider_subscription_id:'sub_current',provider_plan_id:'plan_one',scheduled_start_at:next,activated_at:next}],
  billing_subscription_payments:[],billing_subscription_refund_events:[]};
 const db={rpc(name,args){
  assert.equal(name,'list_paid_upgrade_mandates');
  assert.equal(args.p_subscription,'local');
  return Promise.resolve({data:[],error:null});
 },from(table){return {select(){return this;},eq(key,value){assert.equal(key,'subscription_id');assert.equal(value,'local');return this;},
  in(key,values){assert.equal(table,'billing_subscription_refund_events');assert.equal(key,'payment_id');assert.deepEqual(values,['pay_old']);return this;},
  order(){return this;},limit(){return Promise.resolve({data:tables[table],error:null});}};}};
 const result=async query=>{const response=await query;if(response.error)throw response.error;return response.data;};
 const dates={sub_current:next,sub_old:start,sub_attempt:'2026-10-01T00:00:00Z'};
 const inspected=[];
 const gateway={get:async id=>({id,plan_id:'plan_one',quantity:1,start_at:Date.parse(dates[id])/1000,status:id==='sub_current'?'authenticated':'completed'}),
  invoices:async id=>{inspected.push(id);return {items:id==='sub_old'?[{id:'inv_old',subscription_id:id,status:'paid',payment_id:'pay_old',order_id:'order_old',amount:99900,currency:'INR'}]:[],complete:true};},
  payment:async()=>({id:'pay_old',order_id:'order_old',amount:99900,currency:'INR',status:'refunded',amount_refunded:99900})};
 const inspect=()=>inspectSubscriptionMandates({subscription,gateway,db,result});
 const report=await inspect();
 assert.equal(report.scope,'recorded_subscription_mandates');assert.equal(report.mandates.length,3);
 assert.deepEqual(new Set(inspected),new Set(['sub_old','sub_attempt','sub_current']));
 assert.equal(report.mandates.find(item=>item.subscriptionId==='sub_old').paidInvoices[0].refundedPaise,99900);
 assert.equal(report.resolutionVerified,false);
 const terminalGateway={...gateway,keyId:'rzp_test_fixture',
  get:async id=>({...await gateway.get(id),status:'completed'}),
  invoices:async()=>({items:[],complete:true})};
 const verifyTransfer=(changes={})=>verifyTransferMandateClosure({
  subscription:{...subscription,provider_status:'completed',amount_paise:99900},db,result,
  gateway:{...terminalGateway,...changes}
 });
 assert.equal(await verifyTransfer(),true);
 assert.equal(await verifyTransfer({keyId:'rzp_live_fixture'}),false);
 assert.equal(await verifyTransfer({get:async id=>({...await terminalGateway.get(id),
  status:id==='sub_attempt'?'active':'completed'})}),false);
 assert.equal(await verifyTransfer({invoices:async id=>({complete:true,items:id==='sub_old'
  ? [{id:'inv_pending',subscription_id:id,status:'issued',amount:500,amount_paid:0}] : []})}),false);
 await assert.rejects(verifyTransfer({invoices:async()=>({items:[],complete:false})}),/completely inspected/);

 tables.billing_mandate_replacements.push({old_provider_subscription_id:'sub_current',provider_subscription_id:null});
 await assert.rejects(inspect(),/identity recovery/);tables.billing_mandate_replacements.pop();
 tables.billing_subscription_payments.push({invoice_id:'inv_unknown',provider_subscription_id:'sub_unknown'});
 await assert.rejects(inspect(),/unverified/);tables.billing_subscription_payments.pop();
 tables.billing_subscription_attempt_archive.push({provider_subscription_id:'sub_current',trial_ends_at:start});
 await assert.rejects(inspect(),/conflicting/);tables.billing_subscription_attempt_archive.pop();
 const get=gateway.get;gateway.get=async id=>({...await get(id),plan_id:'plan_wrong'});
 await assert.rejects(inspect(),/did not match/);gateway.get=get;
 const invoices=gateway.invoices;gateway.invoices=async id=>id==='sub_old'?{items:[],complete:false}:invoices(id);
 await assert.rejects(inspect(),/completely inspected/);gateway.invoices=invoices;
 gateway.invoices=async id=>({items:id==='sub_attempt'?[]:[{id:`inv_${id.replace('sub_','')}`,subscription_id:id,status:'paid',payment_id:'pay_old',order_id:'order_old',amount:99900,currency:'INR'}],complete:true});
 await assert.rejects(inspect(),/reused across mandates/);
 gateway.invoices=async id=>({items:Array.from({length:id==='sub_current'?100:1},(_,n)=>({id:`inv_${n}`,subscription_id:id,status:'draft'})),complete:true});
 await assert.rejects(inspect(),/Combined invoice history/);
 gateway.invoices=invoices;
 tables.billing_subscription_payments=[{invoice_id:'inv_old',payment_id:'pay_old',amount_paise:99900,
  provider_subscription_id:'sub_old',period_start:start,period_end:next}];
 gateway.invoices=async id=>{const page=await invoices(id);return {...page,items:page.items.map(invoice=>({...invoice,
  billing_start:Date.parse(start)/1000,billing_end:Date.parse(next)/1000}))};};
 const readRefundAudit=async()=> (await inspect()).mandates.find(item=>item.subscriptionId==='sub_old').paidInvoices[0].refundAudit;
 assert.deepEqual(await readRefundAudit(),{recordedPaise:0,events:[],status:'provider_ahead'});
 const firstRefund={provider_refund_id:'rfnd_first',payment_id:'pay_old',amount_paise:100,currency:'INR',recorded_at:next};
 tables.billing_subscription_refund_events=[firstRefund,{...firstRefund,provider_refund_id:'rfnd_rest',amount_paise:99800}];
 assert.deepEqual(await readRefundAudit(),{recordedPaise:99900,events:[
  {refundId:'rfnd_first',amountPaise:100,recordedAt:next},{refundId:'rfnd_rest',amountPaise:99800,recordedAt:next}],status:'matches'});
 gateway.payment=async()=>({id:'pay_old',order_id:'order_old',invoice_id:'inv_old',amount:99900,currency:'INR',status:'captured',amount_refunded:0});
 assert.equal((await readRefundAudit()).status,'ledger_ahead');
 tables.billing_subscription_refund_events=[{...firstRefund,payment_id:'pay_other_workspace'}];
 await assert.rejects(inspect(),/invalid payment evidence/);
 tables.billing_subscription_refund_events=Array(201).fill(firstRefund);
 await assert.rejects(inspect(),/Recorded refunds exceed the review limit/);
 tables.billing_subscription_attempt_archive=Array(21).fill({});await assert.rejects(inspect(),/review limit/);
 console.log('PASS whole recorded mandate inspection, historical refund, unresolved identity, foreign ledger and incomplete history');
})().catch(error=>{console.error(error);process.exitCode=1});
