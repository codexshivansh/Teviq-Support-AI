const {readOwnerSubscription,assertCurrentBillingOwner}=require('./subscriptionOwnerRead.service');
const billing=require('./subscriptionBilling.service');
const {creditSubscriptionPlan}=require('./creditBillingCatalog.service');

async function readCreditInvoice(owner,invoiceId,{db,gateway}=billing.dependencies()){
 if(!/^inv_[A-Za-z0-9]{1,100}$/.test(invoiceId))throw new Error('invalid_invoice');
 const readSubscription=()=>billing.result(readOwnerSubscription(db,owner,'id,plan_version,currency'));
 const readPayment=subscriptionId=>billing.result(db.from('billing_subscription_payments')
  .select('invoice_id,payment_id,provider_subscription_id,amount_paise,period_start,period_end')
  .eq('subscription_id',subscriptionId).eq('invoice_id',invoiceId).maybeSingle());
 const subscription=await readSubscription();
 await assertCurrentBillingOwner(db,owner);
 if(subscription?.plan_version!==creditSubscriptionPlan.id)throw new Error('invoice_not_available');
 const payment=await readPayment(subscription.id);
 await assertCurrentBillingOwner(db,owner);
 if(!payment?.provider_subscription_id)throw new Error('invoice_not_available');

 let invoice,providerError;
 try{invoice=await gateway.invoice(payment.invoice_id);}
 catch(error){providerError=error;}

 const current=await readSubscription();
 if(!current)throw new Error('workspace_access_denied');
 if(current.id!==subscription.id||current.plan_version!==subscription.plan_version||
  current.currency!==subscription.currency)throw new Error('invoice_details_changed');
 const currentPayment=await readPayment(current.id);
 await assertCurrentBillingOwner(db,owner);
 if(!currentPayment||Object.keys(payment).some(key=>payment[key]!==currentPayment[key])){
  throw new Error('invoice_details_changed');
 }
 if(providerError){
  if(providerError.httpStatus===404)throw new Error('invoice_not_available');
  throw providerError;
 }
 const url=billing.verifiedInvoiceUrl(payment,invoice,payment.provider_subscription_id,subscription.currency);
 if(!url)throw new Error('invoice_not_available');
 return {url};
}
module.exports={readCreditInvoice};
