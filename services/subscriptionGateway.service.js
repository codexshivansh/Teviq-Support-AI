const { fetchRazorpaySettlementReport } = require('./razorpaySettlementEvidence.service');
const { fetchRefundsForPayment } = require('./razorpayRefundEvidence.service');

function createSubscriptionGateway({keyId,keySecret,fetchImpl=fetch}) {
 if (!/^rzp_test_/.test(keyId||'') || !keySecret) throw new Error('test_credentials_required');
 async function request(path, body, options = {}) {
  const response=await fetchImpl(`https://api.razorpay.com/v1/${path}`,{method:body?'POST':'GET',headers:{Authorization:`Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(12000),...options});
  if(!response.ok) {
   const error=new Error('gateway_unavailable');
   error.httpStatus=response.status;
   if(response.status===429) {
    const retryAfter=response.headers?.get('retry-after')?.trim();
    const seconds=retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter)
     : Math.ceil((Date.parse(retryAfter)-Date.now())/1000);
    error.retryAfterSeconds=Number.isSafeInteger(seconds) ? Math.min(2147483647,Math.max(60,seconds)) : 60;
   }
   throw error;
  }
  return response.json();
 }
 const sid=id=>{if(!/^sub_[a-zA-Z0-9]+$/.test(id||''))throw new Error('invalid_subscription');return id;};
 const paymentLinkId=id=>{if(!/^plink_[A-Za-z0-9]+$/.test(id||''))throw new Error('invalid_payment_link');return id;};
 return {keyId,
  async recurringMethods(){
   const response=await fetchImpl('https://api.razorpay.com/v1/methods',{method:'GET',redirect:'error',
    headers:{Authorization:`Basic ${Buffer.from(`${keyId}:`).toString('base64')}`},
    signal:AbortSignal.timeout(8000)});
   if(!response.ok)throw new Error('payment_methods_unavailable');
   return response.json();
  },
  settlementReport: day => fetchRazorpaySettlementReport(request,day),
  plan:id=>request(`plans/${encodeURIComponent(id)}`),
  listPlans:skip=>{
   if(!Number.isSafeInteger(skip)||skip<0||skip>=1000)throw new Error('invalid_plan_offset');
   return request(`plans?count=100&skip=${skip}`);
  },
  createMonthlyPlan({name,amount,currency}){
   if(typeof name!=='string'||!name.trim()||!Number.isSafeInteger(amount)||amount<=0||currency!=='INR')
    throw new Error('invalid_plan_terms');
   return request('plans',{period:'monthly',interval:1,item:{name,amount,currency}});
  },
  listWebhooks:()=>request('webhooks?count=100'),
  create:s=>request('subscriptions',{plan_id:s.provider_plan_id,quantity:1,total_count:12,customer_notify:true,start_at:Math.floor(Date.parse(s.trial_ends_at)/1000),expire_by:Math.floor(Date.parse(s.trial_ends_at)/1000)-72*3600,notes:{teviq_subscription_id:s.id,teviq_attempt_no:String(s.attempt_no||1)}}),
  createInrMandateSetup({providerPlanId, brandId, requestId, startAt, expireBy}) {
   if (!/^plan_[A-Za-z0-9]+$/.test(providerPlanId||'') ||
       !Number.isSafeInteger(startAt) || !Number.isSafeInteger(expireBy) || startAt-expireBy!==66*3600 ||
       expireBy<=Math.floor(Date.now()/1000)) throw new Error('regional_mandate_setup_terms_invalid');
   return request('subscriptions',{
    plan_id:providerPlanId,quantity:1,total_count:12,customer_notify:false,
    start_at:startAt,expire_by:expireBy,
    notes:{teviq_workspace_id:brandId,teviq_mandate_setup_request_id:requestId}
   },{redirect:'error'});
  },
  async recoverInrMandateSetupId({providerPlanId, brandId, requestId}) {
   if (!/^plan_[A-Za-z0-9]+$/.test(providerPlanId || '')) throw new Error('invalid_plan');
   const limit = 100;
   const query = new URLSearchParams({plan_id:providerPlanId,count:String(limit)});
   const page = await request(`subscriptions?${query}`, undefined, {redirect:'error'});
   // A full page requires operator review. Offset pagination can shift during concurrent writes.
   if (page?.entity !== 'collection' || !Array.isArray(page.items) || page.count !== page.items.length ||
       page.items.length >= limit || page.items.some(item => item?.entity !== 'subscription' || item.plan_id !== providerPlanId)) {
    return null;
   }
   const matches = page.items.filter(item => item.notes?.teviq_mandate_setup_request_id === requestId);
   if (matches.length !== 1 || matches[0].notes.teviq_workspace_id !== brandId) return null;
   return sid(matches[0].id);
  },
  createRenewal:r=>request('subscriptions',{plan_id:r.provider_plan_id,quantity:1,total_count:12,customer_notify:true,start_at:Math.floor(Date.parse(r.scheduled_start_at)/1000),expire_by:Math.floor(Date.parse(r.scheduled_start_at)/1000)-72*3600,notes:{teviq_replacement_id:r.id,teviq_subscription_id:r.subscription_id}}),
  createReactivation:r=>request('subscriptions',{
   plan_id:r.provider_plan_id,quantity:1,total_count:12,customer_notify:true,
   expire_by:Math.floor(Date.parse(r.reactivation_checkout_expires_at)/1000),
   notes:{teviq_replacement_id:r.id,teviq_subscription_id:r.subscription_id}
  }),
  createPaidUpgradeMandate({quoteId,subscriptionId,providerPlanId,startAt,expireBy}) {
   if (!/^plan_[A-Za-z0-9]+$/.test(providerPlanId||'') ||
       !Number.isSafeInteger(startAt) || !Number.isSafeInteger(expireBy) ||
       expireBy<=Math.floor(Date.now()/1000) || startAt<=expireBy) {
    throw new Error('paid_upgrade_mandate_terms_invalid');
   }
   return request('subscriptions',{
    plan_id:providerPlanId,quantity:1,total_count:12,customer_notify:false,
    start_at:startAt,expire_by:expireBy,
    notes:{teviq_upgrade_quote_id:quoteId,teviq_subscription_id:subscriptionId}
   });
  },
  async recoverPaidUpgradeMandate(quoteId) {
   const seen=new Set();
   let match=null;
   for(let skip=0;skip<1000;skip+=100) {
    const page=await request(`subscriptions?count=100&skip=${skip}`);
    if(!Array.isArray(page.items)||page.items.length>100)throw new Error('upgrade_mandate_lookup_incomplete');
    for(const item of page.items) {
     const id=sid(item?.id);
     if(seen.has(id))throw new Error('upgrade_mandate_lookup_incomplete');
     seen.add(id);
     if(item.notes?.teviq_upgrade_quote_id!==quoteId)continue;
     if(match)throw new Error('duplicate_upgrade_mandates_require_review');
     match=item;
    }
    if(page.items.length<100)return match;
   }
   throw new Error('upgrade_mandate_lookup_incomplete');
  },
  async recoverRenewal(replacementId) {
   const matches=[];
   for(let skip=0;skip<1000;skip+=100){
    const page=await request(`subscriptions?count=100&skip=${skip}`);
    if(!Array.isArray(page.items))throw new Error('invalid_subscription_list');
    matches.push(...page.items.filter(item=>item.notes?.teviq_replacement_id===replacementId));
    if(page.items.length<100){if(matches.length>1)throw new Error('duplicate_replacements_require_review');return matches[0]||null;}
   }
   throw new Error('replacement_recovery_requires_review');
  },
  async recover(localId,attemptNo=1) {
   const matches=[];
   for(let skip=0;skip<1000;skip+=100){
    const page=await request(`subscriptions?count=100&skip=${skip}`);
    if(!Array.isArray(page.items))throw new Error('invalid_subscription_list');
    matches.push(...page.items.filter(item=>item.notes?.teviq_subscription_id===localId &&
      (item.notes?.teviq_attempt_no===String(attemptNo) || (attemptNo===1 && item.notes?.teviq_attempt_no==null))));
    if(page.items.length<100){if(matches.length>1)throw new Error('duplicate_subscriptions_require_review');return matches[0]||null;}
   }
   throw new Error('subscription_recovery_requires_review');
  },
  get:id=>request(`subscriptions/${sid(id)}`),
  cancel:id=>request(`subscriptions/${sid(id)}/cancel`,{cancel_at_cycle_end:false}),
  pauseSubscription:id=>request(`subscriptions/${sid(id)}/pause`,{pause_at:'now'}),
  resumeSubscription:id=>request(`subscriptions/${sid(id)}/resume`,{resume_at:'now'}),
  createPaidUpgradePaymentLink({quoteId,subscriptionId,reference,amount,currency,expiresAt}) {
   return request('payment_links',{
    amount,currency,reference_id:reference,expire_by:expiresAt,description:'Teviq plan upgrade',
    accept_partial:false,notify:{sms:false,email:false},reminder_enable:false,
    notes:{teviq_upgrade_quote_id:quoteId,teviq_subscription_id:subscriptionId}
   });
  },
  async recoverPaidUpgradePaymentLink(reference) {
   if(!/^tu_[a-f0-9]{32}$/.test(reference||''))throw new Error('invalid_payment_link_reference');
   const result=await request(`payment_links?reference_id=${reference}`);
   if(!Array.isArray(result.payment_links) || result.payment_links.some(link=>link?.reference_id!==reference)) {
    throw new Error('paid_upgrade_payment_lookup_incomplete');
   }
   if(result.payment_links.length>1)throw new Error('duplicate_upgrade_payment_links_require_review');
   return result.payment_links[0] || null;
  },
  paymentLink:id=>request(`payment_links/${paymentLinkId(id)}`),
  cancelPaymentLink:id=>request(`payment_links/${paymentLinkId(id)}/cancel`,{}),
  async invoices(id) {
   const subscriptionId=sid(id), items=[], seen=new Set();
   // Bound provider work; never return a partial history as complete.
   for(let skip=0;skip<1000;skip+=100){
    const page=await request(`invoices?subscription_id=${subscriptionId}&count=100&skip=${skip}`);
    if(!Array.isArray(page.items)||page.items.length>100)throw new Error('invoice_list_requires_review');
    for(const item of page.items){
     if(!item || !/^inv_[a-zA-Z0-9]+$/.test(item.id||'') || item.subscription_id!==subscriptionId || seen.has(item.id))throw new Error('invoice_list_requires_review');
     seen.add(item.id);items.push(item);
    }
    if(page.items.length<100)return {items,complete:true};
   }
   throw new Error('invoice_list_requires_review');
  },
  invoice:id=>request(`invoices/${encodeURIComponent(id)}`),
  order:id=>request(`orders/${encodeURIComponent(id)}`),
  dispute:id=>request(`disputes/${encodeURIComponent(id)}`),
  payment:id=>request(`payments/${encodeURIComponent(id)}`),
  paymentWithCard(id){
   if(!/^pay_[A-Za-z0-9]+$/.test(id||''))throw new Error('invalid_payment');
   return request(`payments/${id}?expand%5B%5D=card`);
  },
  refundsForPayment:paymentId=>fetchRefundsForPayment(request,paymentId),
  refund:(paymentId,refundId)=>request(`payments/${encodeURIComponent(paymentId)}/refunds/${encodeURIComponent(refundId)}`)
 };
}
module.exports={createSubscriptionGateway};
