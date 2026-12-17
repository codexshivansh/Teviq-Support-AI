const assert = require('node:assert/strict');
process.env.NODE_ENV = 'staging';
process.env.SUPABASE_URL = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'fixture';
process.env.RAZORPAY_KEY_SECRET = 'fixture';
process.env.WALLET_RECHARGE_TEST_BRAND = 'brand-a';
process.env.BILLING_TEST_ENABLED = 'true';
process.env.WALLET_RECHARGE_TEST_ENABLED = 'true';
process.env.RAZORPAY_KEY_ID = 'rzp_test_fixture';
const {recover,recoverByReceipt} = require('../services/walletOrderRecovery.service');
const id = 'aaaabbbb-cccc-dddd-eeee-ffffffffffff';
let attached = 0;
let remote = {id:'order_fixture',receipt:id,amount:11800,currency:'INR',status:'created'};
let row = {id,brand_id:'brand-a',owner_user_id:'owner-a',status:'intent',
  provider_order_id:null,total_paise:11800,currency:'INR',review_required:false};
const db = {
  from(table) {
    assert.equal(table,'ai_wallet_recharges');
    const filters=[];
    const query={select(){return this;},eq(k,v){filters.push([k,v]);return this;},
      maybeSingle(){return this;},single(){return this;},
      then(resolve){return Promise.resolve({data:filters.every(([k,v])=>row[k]===v)?row:null,error:null}).then(resolve);}};
    return query;
  },
  async rpc(name,args) {
    assert.equal(name,'attach_verified_wallet_order');
    assert.equal(args.p_operator,'admin-a');
    attached++;
    row={...row,status:'order_created',provider_order_id:args.p_order};
    return {data:'attached',error:null};
  }
};
let foundOrders=[];
const deps={db,gateway:{order:async()=>remote,findOrdersByReceipt:async receipt=>{
  assert.equal(receipt,id);return foundOrders;
}}};
(async()=>{
  const input={rechargeId:id,orderId:'order_fixture',operatorUserId:'admin-a'};
  await assert.rejects(recover({...input,orderId:'invalid'},deps),/invalid_recovery_request/);
  remote={...remote,receipt:'another-recharge'};
  await assert.rejects(recover(input,deps),/provider_order_mismatch/);
  assert.equal(attached,0);
  remote={...remote,receipt:id,amount:10000};
  await assert.rejects(recover(input,deps),/provider_order_mismatch/);
  assert.equal(attached,0);
  remote={...remote,amount:11800};
  const recovered=await recover(input,deps);
  assert.equal(recovered.recharge.status,'order_created');
  assert.equal(attached,1);
  row={...row,status:'intent',provider_order_id:null};
  await assert.rejects(recoverByReceipt({rechargeId:id,operatorUserId:'admin-a'},deps),
    /provider_order_not_found/);
  assert.equal(row.status,'intent');
  foundOrders=[remote,{...remote,id:'order_duplicate'}];
  await assert.rejects(recoverByReceipt({rechargeId:id,operatorUserId:'admin-a'},deps),
    /multiple_provider_orders_require_review/);
  assert.equal(row.status,'intent');
  foundOrders=[remote];
  const discovered=await recoverByReceipt({rechargeId:id,operatorUserId:'admin-a'},deps);
  assert.equal(discovered.recharge.provider_order_id,'order_fixture');
  assert.equal(attached,2);
  console.log('PASS wallet recovery service: rejects invalid receipt/amount before audited attach');
})().catch(error=>{console.error(error);process.exitCode=1});
