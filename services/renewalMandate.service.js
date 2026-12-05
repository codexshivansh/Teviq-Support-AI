const {randomUUID}=require('node:crypto');
const billing=require('./subscriptionBilling.service');
const CONSENT='renewal-autopay-2026-11-21-v1';
const ID=/^sub_[a-zA-Z0-9]+$/;

function publicState(intent){
 if(!intent)return null;
 return {id:intent.id,providerSubscriptionId:intent.provider_subscription_id||null,
  planId:intent.plan_version,scheduledStartAt:intent.scheduled_start_at,
  authorizationDeadlineAt:new Date(Date.parse(intent.scheduled_start_at)-72*3600000).toISOString(),
  status:intent.provider_status,authorized:!!intent.activated_at,closed:!!intent.closed_at,
  cancelRequested:!!intent.cancel_requested_at};
}
async function openIntent(db,subscriptionId){
 return billing.result(db.from('billing_mandate_replacements').select('*')
  .eq('subscription_id',subscriptionId).is('activated_at',null).is('closed_at',null).maybeSingle());
}
async function start({brandId,userId,consentVersion},deps=billing.dependencies()){
 if(consentVersion!==CONSENT)throw new Error('renewal_consent_required');
 const {db,gateway}=deps;
 let s=await billing.result(db.from('billing_subscriptions').select('*')
  .eq('brand_id',brandId).eq('owner_user_id',userId).single());
 const existing=await openIntent(db,s.id);
 if(existing){
  if(existing.cancel_requested_at)throw new Error('renewal_cancellation_pending');
  if(Date.now()>=Date.parse(existing.scheduled_start_at)-72*3600000)
   throw new Error('renewal_authorization_expired');
  if(s.review_required||s.cancel_requested_at||s.cancelled_at||s.provider_subscription_id!==existing.old_provider_subscription_id)
   throw new Error('renewal_not_ready');
  return existing;
 }
 if(s.review_required||s.cancel_requested_at||s.cancelled_at||!s.access_started_at||
  !s.paid_until||Date.parse(s.paid_until)<=Date.now()+72*3600000||s.provider_status!=='completed')
  throw new Error('renewal_not_ready');
 // Reconcile final old-mandate invoices before fixing the new billing start.
 s=await billing.reconcile(s,deps);
 if(s.review_required||s.provider_status!=='completed')throw new Error('renewal_not_ready');
 const remote=await gateway.get(s.provider_subscription_id);
 if(remote.id!==s.provider_subscription_id||remote.plan_id!==s.provider_plan_id||
  remote.quantity!==1||remote.status!=='completed'||
  remote.start_at*1000!==Date.parse(s.provider_start_at||s.trial_ends_at))
  throw new Error('old_mandate_requires_review');
 const id=randomUUID();
 await billing.result(db.rpc('create_renewal_mandate_intent',{p_id:s.id,p_replacement:id,p_consent:CONSENT}));
 let intent=await billing.result(db.from('billing_mandate_replacements').select('*').eq('id',id).single());
 // The database intent precedes the provider call. A timeout is recovered by
 // its unique note; this route never repeats a create for the same intent.
 const created=await gateway.createRenewal(intent);
 if(!ID.test(created.id||'')||created.plan_id!==intent.provider_plan_id||
  created.start_at*1000!==Date.parse(intent.scheduled_start_at))
  throw new Error('renewal_creation_requires_review');
 intent=await billing.result(db.from('billing_mandate_replacements')
  .update({provider_subscription_id:created.id,provider_status:created.status})
  .eq('id',id).is('provider_subscription_id',null).select().single());
 return intent;
}
async function refresh({brandId,userId},deps=billing.dependencies()){
 const {db,gateway}=deps;
 const s=await billing.result(db.from('billing_subscriptions').select('*')
  .eq('brand_id',brandId).eq('owner_user_id',userId).single());
 let intent=await openIntent(db,s.id);
 if(!intent)return null;
 if(!intent.provider_subscription_id){
  const recovered=await gateway.recoverRenewal(intent.id);
  if(!recovered)throw new Error('renewal_creation_requires_review');
  if(!ID.test(recovered.id||'')||recovered.plan_id!==intent.provider_plan_id||
   recovered.start_at*1000!==Date.parse(intent.scheduled_start_at))
   throw new Error('renewal_mismatch');
  intent=await billing.result(db.from('billing_mandate_replacements')
   .update({provider_subscription_id:recovered.id,provider_status:recovered.status})
   .eq('id',intent.id).is('provider_subscription_id',null).select().single());
 }
 let remote=await gateway.get(intent.provider_subscription_id);
 if(remote.id!==intent.provider_subscription_id||remote.plan_id!==intent.provider_plan_id||
  remote.quantity!==1||remote.start_at*1000!==Date.parse(intent.scheduled_start_at))
  throw new Error('renewal_mismatch');
 if(intent.cancel_requested_at){
  if(!['cancelled','expired','completed'].includes(remote.status)){
   if(['active','pending','halted'].includes(remote.status))
    await billing.result(db.from('billing_subscriptions').update({review_required:true}).eq('id',s.id));
   await gateway.cancel(intent.provider_subscription_id);
   remote=await gateway.get(intent.provider_subscription_id);
  }
  if(remote.id!==intent.provider_subscription_id||remote.plan_id!==intent.provider_plan_id||
   remote.quantity!==1||remote.start_at*1000!==Date.parse(intent.scheduled_start_at)||
   !['cancelled','expired','completed'].includes(remote.status))
   throw new Error('renewal_cancellation_pending');
  if(remote.status==='completed')
   await billing.result(db.from('billing_subscriptions').update({review_required:true}).eq('id',s.id));
  return billing.result(db.from('billing_mandate_replacements')
   .update({provider_status:remote.status,closed_at:new Date().toISOString()})
   .eq('id',intent.id).select().single());
 }
 if(['active','pending','halted','completed'].includes(remote.status)){
  // A charge-capable replacement before the verified switch needs a visible
  // financial review, not only a failing webhook or background request.
  await billing.result(db.from('billing_subscriptions').update({review_required:true}).eq('id',s.id));
  await billing.result(db.from('billing_mandate_replacements').update({provider_status:remote.status}).eq('id',intent.id));
  throw new Error('renewal_payment_requires_review');
 }
 const patch={provider_status:remote.status};
 if(['cancelled','expired'].includes(remote.status))patch.closed_at=new Date().toISOString();
 intent=await billing.result(db.from('billing_mandate_replacements').update(patch).eq('id',intent.id).select().single());
 if(remote.status==='authenticated'){
  await billing.result(db.rpc('activate_renewal_mandate',{p_replacement:intent.id}));
  intent=await billing.result(db.from('billing_mandate_replacements').select('*').eq('id',intent.id).single());
 }
 return intent;
}
async function cancelPending({brandId,userId},deps=billing.dependencies()){
 const {db}=deps;
 const s=await billing.result(db.from('billing_subscriptions').select('*')
  .eq('brand_id',brandId).eq('owner_user_id',userId).single());
 const intent=await openIntent(db,s.id);
 if(!intent)return null;
 if(!intent.cancel_requested_at)await billing.result(db.from('billing_mandate_replacements')
  .update({cancel_requested_at:new Date().toISOString()}).eq('id',intent.id).is('cancel_requested_at',null));
 return refresh({brandId,userId},deps);
}
module.exports={CONSENT,publicState,openIntent,start,refresh,cancelPending};
