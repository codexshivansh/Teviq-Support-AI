const assert=require('node:assert/strict');
const {inspectCurrentMandate}=require('../services/billingFinancialEvidence.service');
(async()=>{
 const subscription={provider_subscription_id:'sub_current',currency:'INR',amount_paise:99900};
 const invoice={id:'inv_one',subscription_id:'sub_current',status:'paid',payment_id:'pay_one',order_id:'order_one',amount:99900,currency:'INR',billing_start:1764547200,billing_end:1767225600};
 const payment={id:'pay_one',order_id:'order_one',amount:99900,currency:'INR',status:'captured',amount_refunded:0,email:'private@example.test',contact:'private'};
 const row={invoice_id:'inv_one',payment_id:'pay_one',amount_paise:99900,provider_subscription_id:'sub_current',period_start:'2025-12-01T00:00:00Z',period_end:'2026-01-01T00:00:00Z'};
 let items=[invoice],fetched=payment,complete=true;
 const gateway={invoices:async()=>({items,complete}),payment:async()=>fetched};
 const inspect=(ledger=[row])=>inspectCurrentMandate({subscription,gateway,ledger});
 let evidence=await inspect();
 assert.equal(evidence.paidInvoices[0].ledgerStatus,'matches');
 assert.equal(evidence.resolutionVerified,false);
 assert.equal(JSON.stringify(evidence).includes('private'),false);
 assert.equal((await inspect([])).paidInvoices[0].ledgerStatus,'not_recorded');
 items=[{...invoice,amount:500,billing_start:undefined,billing_end:undefined}];
 fetched={...payment,amount:500};
 assert.equal((await inspect([])).paidInvoices[0].ledgerStatus,'outside_recurring_ledger');
 items=[{...items[0],billing_start:invoice.billing_start}];
 assert.equal((await inspect([])).paidInvoices[0].ledgerStatus,'not_recorded');
 items=[invoice];
 fetched=payment;
 assert.equal((await inspect([{...row,amount_paise:1}])).paidInvoices[0].ledgerStatus,'mismatch');
 assert.deepEqual((await inspect([{...row,amount_paise:1,period_end:row.period_start}])).paidInvoices[0].ledgerDifferences,['amount','period']);
 items=[{...invoice,billing_start:undefined}];
 assert.equal((await inspect()).paidInvoices[0].ledgerStatus,'mismatch');
 items=[invoice];
 for(const amount of [100,99900]){
  fetched={...payment,amount_refunded:amount,status:amount===99900?'refunded':'captured'};
  assert.equal((await inspect()).paidInvoices[0].refundedPaise,amount);
 }
 for(const patch of [{id:'pay_other'},{order_id:'order_other'},{currency:'USD'},{amount:1},{amount_refunded:-1},{amount_refunded:100000},{amount_refunded:undefined},{status:'authorized'}]){
  fetched={...payment,...patch};await assert.rejects(inspect(),/Payment evidence/);
 }
 fetched=payment;complete=false;await assert.rejects(inspect(),/completely inspected/);complete=true;
 items=[invoice,invoice];await assert.rejects(inspect(),/identity/);
 items=[invoice,{...invoice,id:'inv_two'}];await assert.rejects(inspect(),/duplicate payment/);
 items=[{...invoice,subscription_id:'sub_foreign'}];await assert.rejects(inspect(),/identity/);
 items=[{...invoice,status:'issued'}];assert.deepEqual((await inspect()).nonPaidLedgerInvoiceIds,['inv_one']);
 items=[
  {...invoice,status:'cancelled',amount_paid:0,short_url:'private'},
  {...invoice,id:'inv_two',status:'partially_paid',amount_paid:50},
  {...invoice,id:'inv_three',status:'private-status',amount_paid:0,currency:'USD'}
 ];
 evidence=await inspect([]);
 assert.deepEqual(evidence.nonPaidInvoices,[
  {invoiceId:'inv_one',status:'cancelled',reportedPaidPaise:0,currency:'INR'},
  {invoiceId:'inv_two',status:'partially_paid',reportedPaidPaise:50,currency:'INR'},
  {invoiceId:'inv_three',status:'unknown',reportedPaidPaise:null,currency:null}
 ]);
 assert.equal(evidence.resolutionVerified,false);
 assert.equal(JSON.stringify(evidence).includes('private'),false);
 items=[];assert.deepEqual((await inspect()).missingProviderInvoiceIds,['inv_one']);
 await assert.rejects(inspect(Array(101).fill(row)),/review limit/);
 items=Array(101).fill(invoice);await assert.rejects(inspect(),/review limit/);
 console.log('PASS financial inspection: ledger differences, refund amounts, identity, incomplete history and private-data exclusion');
})().catch(error=>{console.error(error);process.exitCode=1});
