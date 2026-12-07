const assert=require('node:assert/strict');
const {createBillingGateway}=require('../services/billingGateway.service');
const receipt='aaaabbbb-cccc-dddd-eeee-ffffffffffff';
let calls=0;
const gateway=createBillingGateway({keyId:'rzp_test_fixture',keySecret:'fixture',
 fetchImpl:async url=>{
  calls++;
  const parsed=new URL(url);
  assert.equal(parsed.pathname,'/v1/orders');
  assert.equal(parsed.searchParams.get('receipt'),receipt);
  assert.equal(parsed.searchParams.get('count'),'100');
  return {ok:true,json:async()=>({count:2,items:[
   {id:'order_partial',receipt:`prefix-${receipt}`},
   {id:'order_exact',receipt}
  ]})};
 }});
(async()=>{
 await assert.rejects(gateway.findOrdersByReceipt('bad'),/invalid_receipt/);
 const matches=await gateway.findOrdersByReceipt(receipt);
 assert.deepEqual(matches,[{id:'order_exact',receipt}]);
 assert.equal(calls,1);
 const truncated=createBillingGateway({keyId:'rzp_test_fixture',keySecret:'fixture',
  fetchImpl:async()=>({ok:true,json:async()=>({count:100,items:Array.from({length:100},()=>
   ({id:'order_other',receipt:'other'}))})})});
 await assert.rejects(truncated.findOrdersByReceipt(receipt),/order_search_truncated/);
 console.log('PASS provider order search: exact receipt, bounded pagination and fail-closed truncation');
})().catch(error=>{console.error(error);process.exitCode=1});
