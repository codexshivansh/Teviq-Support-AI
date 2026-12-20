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
let platformOwner = true;
const platformWrites = [];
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
    assert.equal(args.p_operator,'admin-a');
    if(name.endsWith('_as_platform_owner')){
      platformWrites.push(name);
      if(!platformOwner)return {data:'platform_owner_required',error:null};
      if(name==='close_uncredited_wallet_recharge_refund_as_platform_owner'){
        assert.equal(args.p_refund_ids,null);
        row={...row,review_required:true,review_reason:'uncredited_refund_pending'};
        return {data:'incomplete_processed_refunds',error:null};
      }
    }
    assert.ok(['attach_verified_wallet_order','attach_verified_wallet_order_as_platform_owner'].includes(name));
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

  const platformInput={...input,requirePlatformOwner:true};
  row={...row,status:'intent',provider_order_id:null};
  deps.gateway.order=async()=>{
    platformOwner=false;
    return remote;
  };
  await assert.rejects(recoverByReceipt(platformInput,deps),/platform_owner_required/);
  assert.equal(row.status,'intent');
  assert.equal(attached,2);
  assert.deepEqual(platformWrites.splice(0),['attach_verified_wallet_order_as_platform_owner']);

  remote={...remote,status:'paid',attempts:1,amount_paid:11800,amount_due:0};
  const captured={id:'pay_fixture',order_id:remote.id,status:'captured',captured:true,
    amount:11800,currency:'INR',amount_refunded:0,refund_status:null};
  deps.gateway.order=async()=>remote;
  deps.gateway.paymentsForOrder=async()=>[captured];
  deps.gateway.payment=async()=>{
    platformOwner=false;
    return captured;
  };
  platformOwner=true;
  await assert.rejects(recover(platformInput,deps),/platform_owner_required/);
  assert.equal(row.status,'order_created');
  assert.deepEqual(platformWrites.splice(0),[
    'attach_verified_wallet_order_as_platform_owner','post_verified_wallet_recharge_as_platform_owner'
  ]);

  deps.gateway.payment=async()=>{
    platformOwner=false;
    return {...captured,amount:10000};
  };
  platformOwner=true;
  await assert.rejects(recover(platformInput,deps),/platform_owner_required/);
  assert.equal(row.review_required,false);
  assert.deepEqual(platformWrites.splice(0),[
    'attach_verified_wallet_order_as_platform_owner','mark_wallet_recharge_recovery_review_as_platform_owner'
  ]);

  deps.gateway.payment=async()=>({...captured,status:'refunded',refund_status:'full',amount_refunded:11800});
  deps.gateway.refundsForPayment=async()=>{
    platformOwner=false;
    return [{id:'rfnd_fixture',status:'processed',payment_id:captured.id,amount:11800,currency:'INR'}];
  };
  platformOwner=true;
  await assert.rejects(recover(platformInput,deps),/platform_owner_required/);
  assert.equal(row.status,'order_created');
  assert.equal(row.review_reason,'uncredited_refund_pending');
  assert.deepEqual(platformWrites.splice(0),[
    'attach_verified_wallet_order_as_platform_owner','close_uncredited_wallet_recharge_refund_as_platform_owner',
    'close_uncredited_wallet_recharge_refund_as_platform_owner'
  ]);
  console.log('PASS wallet recovery service: verified order evidence, guarded writes and revocation during provider reads');
})().catch(error=>{console.error(error);process.exitCode=1});
