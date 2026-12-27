const {formatCustomerCredits}=require('../services/customerCreditPresentation');
const router=require('express').Router();
const {createClient}=require('@supabase/supabase-js');
const rateLimit=require('express-rate-limit');
const {isWorkspaceTeamMode,requireWorkspacePermission}=require('../middleware/workspacePermission.middleware');
const {readOwnerSubscription,assertCurrentBillingOwner}=require('../services/subscriptionOwnerRead.service');
const service=require('../services/subscriptionBilling.service');
const renewal=require('../services/renewalMandate.service');
const {quotePlanChange,projectedIncludedUsage}=require('../services/planChangeQuote.service');
const {creditOfferEnabled,creditSubscriptionPlan,creditSubscriptionTargeted,creditTrialOffer,unitsPerCredit,isIndiaQaContractPreparation}=require('../services/creditBillingCatalog.service');
const {isRegionalCreditContractTestTarget,reserveOwnerRegionalCreditContract}=require('../services/regionalCreditContract.service');
const {isRegionalPrepaidQuoteTarget,isRegionalPrepaidOrderCreationTarget,prepareRegionalPrepaidOrder,isRegionalPrepaidCheckoutTarget,readRegionalPrepaidCheckout,isRegionalPrepaidCheckoutWindowTarget,scopedInrPrepaidCheckoutCapability,authorizeRegionalPrepaidCheckout}=require('../services/regionalPrepaidOrderBinding.service');
const {createBillingGateway}=require('../services/billingGateway.service');
const {createSubscriptionGateway}=require('../services/subscriptionGateway.service');
const {isInrMandateSetupEnabled,setupInrMandate}=require('../services/inrMandateSetup.service');
const {isScopedInrPrepaidTarget,scopedInrPackageVersion,matchesScopedInrQuote,matchesScopedInrReviewedQuote}=require('../services/regionalPrepaidScope.service');

const regionalCheckoutRateLimit=rateLimit({windowMs:60000,limit:30,standardHeaders:true,legacyHeaders:false});

function regionalContractAccess(req,res,next){
 if(!service.enabled()&&(!isIndiaQaContractPreparation(process.env)||
   !isRegionalCreditContractTestTarget(req.params.brandId)||
   !process.env.CLERK_SECRET_KEY?.startsWith('sk_test_'))){
  return res.status(503).json({message:'Subscription checkout is not available.'});
 }
 if(!req.auth?.userId||req.auth.sessionType!=='clerk')return res.sendStatus(403);
 return next();
}

function regionalContractDependencies(){
 if(service.enabled())return service.dependencies();
 const {SUPABASE_URL,SUPABASE_SERVICE_ROLE_KEY,RAZORPAY_KEY_ID,RAZORPAY_KEY_SECRET}=process.env;
 return {
  db:createClient(SUPABASE_URL,SUPABASE_SERVICE_ROLE_KEY),
  get gateway(){
   const gateway=createSubscriptionGateway({keyId:RAZORPAY_KEY_ID,keySecret:RAZORPAY_KEY_SECRET});
   return {keyId:gateway.keyId,plan:gateway.plan};
  }
 };
}
const regionalContractOwner=[regionalContractAccess,regionalCheckoutRateLimit,requireWorkspacePermission('billing.owner')];

function regionalPrepaidAccess(req,res,next){
 if(!service.enabled()){
  if(!isScopedInrPrepaidTarget(req.params.brandId)){
   return res.status(503).json({message:'Subscription checkout is not available.'});
  }
  return regionalContractAccess(req,res,next);
 }
 if(!req.auth?.userId||req.auth.sessionType==='demo')return res.sendStatus(403);
 return next();
}
const regionalPrepaidOwner=[regionalPrepaidAccess,regionalCheckoutRateLimit,requireWorkspacePermission('billing.owner')];

function ownerBillingRead(read, failureMessage, failureStatus=503){
 return async(req,res)=>{
  res.set('Cache-Control',isWorkspaceTeamMode()?'private, no-store':'no-store');
  const owner={brandId:req.params.brandId,userId:req.auth.userId};
  try{
   const deps=service.dependencies();
   const payload=await read(deps,owner,req);
   await assertCurrentBillingOwner(deps.db,owner);
   if(payload===null)return res.sendStatus(404);
   return res.json(payload);
  }catch(error){
   if(error.message==='workspace_access_denied')return res.status(403).json({error:'workspace_access_denied'});
   return res.status(failureStatus).json({message:failureMessage});
  }
 };
}

router.get('/:brandId/access',requireWorkspacePermission('subscription.entitlements'),async(req,res)=>{
 if(req.auth?.sessionType==='demo')return res.json({mode:'demo',features:null});
 if(!req.auth?.userId)return res.sendStatus(403);
 if(!service.enabled())return res.json({mode:'manual',features:null});
 try{
  const {db}=service.dependencies();
  const subscription=await service.result(db.from('billing_subscriptions').select('id').eq('brand_id',req.params.brandId).maybeSingle());
  if(!subscription){
   const claim=await service.result(db.from('client_workspace_owners').select('brand_id').eq('brand_id',req.params.brandId).maybeSingle());
   return res.json({mode:claim?'setup':'manual',features:null});
  }
  const channels=['widget','whatsapp','instagram'];
  const results=await Promise.all(channels.map(async channel=>{const {data,error}=await db.rpc('billing_channel_allowed',{p_brand:req.params.brandId,p_channel:channel});if(error)throw error;return [channel,data===true];}));
  return res.json({mode:'subscription-test',features:Object.fromEntries(results)});
 }catch{return res.status(503).json({message:'Could not verify plan access.'});}
});
function scopedRegionalOwnerRead(req,_res,next){
 if(service.enabled()||!isIndiaQaContractPreparation(process.env)||
   !isRegionalCreditContractTestTarget(req.params.brandId))return next('route');
 return next();
}

// These owner reads also support the reviewed workspace with legacy billing off.
router.get('/:brandId/owner-access',scopedRegionalOwnerRead,regionalContractOwner,(_req,res)=>{
 res.set('Cache-Control','private, no-store');
 return res.json({billingMode:'regional-inr-qa'});
});
router.post('/:brandId/regional-checkout/reservation',regionalContractOwner,async(req,res)=>{
 res.set('Cache-Control','private, no-store');
 const brandId=req.params.brandId;
 if(!isWorkspaceTeamMode()||!isRegionalCreditContractTestTarget(brandId))return res.sendStatus(404);
 const {body}=req;
 if(!body||Object.keys(body).length!==1||!Object.hasOwn(body,'requestId')){
  return res.status(400).json({error:'invalid_regional_contract_request'});
 }
 try{
  const owner={brandId,userId:req.auth.userId};
  const deps=regionalContractDependencies();
  const status=await reserveOwnerRegionalCreditContract({...owner,requestId:body.requestId},deps);
  await assertCurrentBillingOwner(deps.db,owner);
  if(status==='reserved'||status==='already_reserved')return res.json({status,checkoutAvailable:false});
  if(status==='workspace_contract_conflict'||status==='request_conflict'||status==='billing_history_requires_review'){
   return res.status(409).json({error:status});
  }
  if(status==='reviewed_market_unavailable')return res.status(403).json({error:status});
 }catch(error){
  if(error?.message==='invalid_regional_contract_request')return res.status(400).json({error:error.message});
  if(error?.message==='workspace_access_denied')return res.status(403).json({error:error.message});
 }
 return res.status(503).json({error:'regional_contract_reservation_unconfirmed',retryWithSameRequestId:true});
});
function regionalMandateConsentTarget(brandId) {
 return isWorkspaceTeamMode() && isRegionalCreditContractTestTarget(brandId) && creditOfferEnabled(process.env) &&
  process.env.REGIONAL_MANDATE_CONSENT_TEST_ENABLED==='true';
}
router.get('/:brandId/regional-checkout/mandate-consent',regionalContractOwner,async(req,res)=>{
 res.set('Cache-Control','private, no-store');
 const owner={brandId:req.params.brandId,userId:req.auth.userId};
 if(!regionalMandateConsentTarget(owner.brandId))return res.sendStatus(404);
 try{
  const {db}=regionalContractDependencies();
  const consent=await service.result(db.rpc('read_regional_mandate_consent_status',{p_brand:owner.brandId,p_actor:owner.userId}));
  await assertCurrentBillingOwner(db,owner);
  if(consent===null)return res.sendStatus(404);
  if(!consent?.terms||typeof consent.accepted!=='boolean')throw new Error('invalid_regional_mandate_consent_status');
  const setupAvailable=consent.accepted&&consent.terms.consentVersion==='regional-mandate-inr-72h-v2'&&
    isInrMandateSetupEnabled(owner.brandId);
  return res.json({terms:consent.terms,accepted:consent.accepted,checkoutAvailable:false,
    ...(setupAvailable?{setupAvailable:true}:{})});
 }catch(error){
  if(error?.message==='workspace_access_denied')return res.status(403).json({error:error.message});
  return res.status(503).json({error:'regional_mandate_consent_unavailable'});
 }
});
router.post('/:brandId/regional-checkout/mandate-consent',regionalContractOwner,async(req,res)=>{
 res.set('Cache-Control','private, no-store');
 const owner={brandId:req.params.brandId,userId:req.auth.userId};
 if(!regionalMandateConsentTarget(owner.brandId))return res.sendStatus(404);
 const terms=req.body?.terms;
 if(!req.body||Object.keys(req.body).length!==1||!['regional-mandate-v1','regional-mandate-inr-72h-v2'].includes(terms?.consentVersion)||
   typeof terms.reviewId!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(terms.reviewId)){
  return res.status(400).json({error:'invalid_regional_mandate_consent'});
 }
 try{
  const {db}=regionalContractDependencies();
  const status=await service.result(db.rpc('accept_reviewed_regional_mandate_consent',{
   p_brand:owner.brandId,p_actor:owner.userId,p_terms:terms
  }));
  await assertCurrentBillingOwner(db,owner);
  if(status==='accepted'||status==='already_accepted'){
   const setupAvailable=terms.consentVersion==='regional-mandate-inr-72h-v2'&&isInrMandateSetupEnabled(owner.brandId);
   return res.json({status,checkoutAvailable:false,...(setupAvailable?{setupAvailable:true}:{})});
  }
  if(status==='consent_unavailable'||status==='consent_mismatch')return res.status(409).json({error:status});
 }catch(error){
  if(error?.message==='workspace_access_denied')return res.status(403).json({error:error.message});
 }
 return res.status(503).json({error:'regional_mandate_consent_unconfirmed'});
});
router.post('/:brandId/regional-checkout/mandate-setup',regionalContractOwner,async(req,res)=>{
 res.set('Cache-Control','private, no-store');
 const brandId=req.params.brandId;
 if(!isInrMandateSetupEnabled(brandId))return res.sendStatus(404);
 const {body}=req;
 if(!body||Object.keys(body).length!==2||typeof body.requestId!=='string'||typeof body.reviewId!=='string'){
  return res.status(400).json({error:'invalid_regional_mandate_setup'});
 }
 try{
  const {db}=regionalContractDependencies();
  const gateway=createSubscriptionGateway({keyId:process.env.RAZORPAY_KEY_ID,keySecret:process.env.RAZORPAY_KEY_SECRET});
  const result=await setupInrMandate({brandId,userId:req.auth.userId,requestId:body.requestId,reviewId:body.reviewId},{db,gateway});
  if(result.status==='ready')return res.json({...result,checkoutAvailable:true});
  if(result.status==='invalid_request')return res.status(400).json({error:'invalid_regional_mandate_setup'});
  if(result.status==='setup_unavailable')return res.status(409).json({error:'regional_mandate_setup_unavailable'});
 }catch(error){
  if(error?.message==='workspace_access_denied')return res.status(403).json({error:error.message});
 }
 return res.status(503).json({error:'regional_mandate_setup_unconfirmed',retryWithSameRequestId:true});
});
router.post('/:brandId/regional-recharge/quote',regionalPrepaidOwner,async(req,res)=>{
 res.set('Cache-Control','private, no-store');
 const brandId=req.params.brandId;
 if(!isWorkspaceTeamMode()||!isRegionalPrepaidQuoteTarget(brandId))return res.sendStatus(404);
 const {body}=req;
 const scopedInr=isScopedInrPrepaidTarget(brandId);
 if(!body||Object.keys(body).length!==2||typeof body.requestId!=='string'||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(body.requestId)||
    typeof body.packageVersion!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(body.packageVersion)){
  return res.status(400).json({error:'invalid_regional_recharge_quote_request'});
 }
 if(scopedInr&&body.packageVersion!==scopedInrPackageVersion())return res.status(409).json({error:'package_unavailable'});
 try{
  const owner={brandId,userId:req.auth.userId};
  const {db}=regionalContractDependencies();
  const result=await service.result(db.rpc('issue_reviewed_regional_prepaid_quote',{
   p_brand:brandId,p_actor:owner.userId,p_id:body.requestId,p_package:body.packageVersion
  }));
  await assertCurrentBillingOwner(db,owner);
  if(result?.status==='quoted'&&result.quote?.quoteId===body.requestId.toLowerCase()){
   if(scopedInr&&!matchesScopedInrQuote(result.quote))return res.status(409).json({error:'package_unavailable'});
   return res.json({quote:result.quote,checkoutAvailable:false});
  }
  if(result?.status==='workspace_unavailable')return res.status(403).json({error:result.status});
  if(['package_unavailable','quote_conflict','quote_expired'].includes(result?.status)){
   return res.status(409).json({error:result.status});
  }
 }catch(error){
  if(error?.message==='workspace_access_denied')return res.status(403).json({error:error.message});
 }
 return res.status(503).json({error:'regional_recharge_quote_unavailable',retryWithSameRequestId:true});
});
router.post('/:brandId/regional-recharge/quote/accept',regionalPrepaidOwner,async(req,res)=>{
 res.set('Cache-Control','private, no-store');
 const brandId=req.params.brandId;
 if(!isWorkspaceTeamMode()||!isRegionalPrepaidQuoteTarget(brandId))return res.sendStatus(404);
 const {body}=req;
 const quote=body?.quote;
 if(!body||Object.keys(body).length!==2||body.consentVersion!=='regional-prepaid-v1'||
    typeof quote?.quoteId!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(quote.quoteId)){
  return res.status(400).json({error:'invalid_regional_recharge_consent'});
 }
 if(isScopedInrPrepaidTarget(brandId)&&!matchesScopedInrReviewedQuote(quote)){
  return res.status(409).json({error:'consent_mismatch'});
 }
 try{
  const owner={brandId,userId:req.auth.userId};
  const {db}=regionalContractDependencies();
  const status=await service.result(db.rpc('accept_reviewed_regional_prepaid_quote',{
   p_brand:brandId,p_actor:owner.userId,p_id:quote.quoteId,p_consent:body.consentVersion,p_terms:quote
  }));
  await assertCurrentBillingOwner(db,owner);
  if(status==='accepted'||status==='already_accepted')return res.json({status,checkoutAvailable:false});
  if(status==='quote_unavailable'||status==='consent_mismatch')return res.status(409).json({error:status});
 }catch(error){
  if(error?.message==='workspace_access_denied')return res.status(403).json({error:error.message});
 }
 return res.status(503).json({error:'regional_recharge_consent_unconfirmed',retryWithSameRequestId:true});
});
router.post('/:brandId/regional-recharge/order',regionalPrepaidOwner,async(req,res)=>{
 res.set('Cache-Control','private, no-store');
 const brandId=req.params.brandId;
 if(!isWorkspaceTeamMode()||!isRegionalPrepaidOrderCreationTarget(brandId))return res.sendStatus(404);
 const {body}=req;
 if(!body||Object.keys(body).length!==1||typeof body.requestId!=='string'||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(body.requestId)){
  return res.status(400).json({error:'invalid_regional_recharge_order_request'});
 }
 try{
  const owner={brandId,userId:req.auth.userId};
  const {db}=regionalContractDependencies();
  const gateway=createBillingGateway({keyId:process.env.RAZORPAY_KEY_ID,keySecret:process.env.RAZORPAY_KEY_SECRET});
  const status=await prepareRegionalPrepaidOrder({...owner,requestId:body.requestId},{db,gateway});
  await assertCurrentBillingOwner(db,owner);
  if(status==='bound'||status==='already_bound')return res.json({status,checkoutAvailable:false});
  if(status!=='order_recovery_pending')return res.status(409).json({error:status});
 }catch(error){
  if(error?.message==='workspace_access_denied')return res.status(403).json({error:error.message});
 }
 return res.status(503).json({error:'regional_recharge_order_unconfirmed',retryWithSameRequestId:true});
});
router.get('/:brandId/regional-recharge/:quoteId/checkout-eligibility',regionalPrepaidOwner,async(req,res)=>{
 res.set('Cache-Control','private, no-store');
 const {brandId,quoteId}=req.params;
 if(!isWorkspaceTeamMode()||!isRegionalPrepaidCheckoutTarget(brandId))return res.sendStatus(404);
 if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(quoteId))return res.sendStatus(400);
 try{
  const owner={brandId,userId:req.auth.userId};
  const {db}=regionalContractDependencies();
  const gateway=createBillingGateway({keyId:process.env.RAZORPAY_KEY_ID,keySecret:process.env.RAZORPAY_KEY_SECRET});
  const checkout=await readRegionalPrepaidCheckout({...owner,requestId:quoteId},{db,gateway});
  await assertCurrentBillingOwner(db,owner);
  if(!checkout)return res.status(409).json({error:'regional_recharge_checkout_ineligible'});
  // Keep the order ID private until late capture and hosted checkout have passed acceptance.
  return res.json({accessMode:checkout.accessMode,checkoutBefore:checkout.checkoutBefore,checkoutAvailable:false});
 }catch(error){
  if(error?.message==='workspace_access_denied')return res.status(403).json({error:error.message});
  return res.status(503).json({error:'regional_recharge_checkout_eligibility_unavailable'});
 }
});
router.post('/:brandId/regional-recharge/:quoteId/checkout-window',regionalPrepaidOwner,async(req,res)=>{
 res.set('Cache-Control','private, no-store');
 const {brandId,quoteId}=req.params;
 if(!isWorkspaceTeamMode()||!isRegionalPrepaidCheckoutWindowTarget(brandId))return res.sendStatus(404);
 if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(quoteId))return res.sendStatus(400);
 try{
  const owner={brandId,userId:req.auth.userId};
  const {db}=regionalContractDependencies();
  const gateway=createBillingGateway({keyId:process.env.RAZORPAY_KEY_ID,keySecret:process.env.RAZORPAY_KEY_SECRET});
  const window=await authorizeRegionalPrepaidCheckout({...owner,requestId:quoteId},{db,gateway});
  await assertCurrentBillingOwner(db,owner);
  if(!window)return res.status(409).json({error:'regional_recharge_checkout_ineligible'});
  if(window.checkoutAvailable===true&&scopedInrPrepaidCheckoutCapability(brandId))return res.json(window);
  return res.json({accessMode:window.accessMode,checkoutBefore:window.checkoutBefore,checkoutAvailable:false});
 }catch(error){
  if(error?.message==='workspace_access_denied')return res.status(403).json({error:error.message});
  return res.status(503).json({error:'regional_recharge_checkout_window_unavailable'});
 }
});
const regionalPrepaidTokenFields = [
 'postedTokens', 'availableTokens', 'heldTokens', 'consumedTokens', 'adjustmentBlockedTokens', 'reviewBlockedTokens'
];
const regionalPrepaidVersions = {
 INR: ['credit-subscription-inr-v2', 'credit-recharge-inr-v2'],
 USD: ['credit-subscription-usd-v1', 'credit-recharge-usd-v1']
};
router.get('/:brandId/regional-prepaid-balance', regionalPrepaidOwner, async (req,res) => {
 res.set('Cache-Control','private, no-store');
 const owner={brandId:req.params.brandId,userId:req.auth.userId};
 const env=process.env;
 if(!isWorkspaceTeamMode()||!creditOfferEnabled(env)||!isRegionalCreditContractTestTarget(owner.brandId,env)||
   env.REGIONAL_PREPAID_BALANCE_TEST_ENABLED!=='true')return res.sendStatus(404);
 if(Object.keys(req.query).length)return res.sendStatus(400);
 try{
  const db=createClient(env.SUPABASE_URL,env.SUPABASE_SERVICE_ROLE_KEY);
  const data=await service.result(db.rpc('read_owner_regional_prepaid_balance',{
   p_brand:owner.brandId,p_actor:owner.userId
  }));
  await assertCurrentBillingOwner(db,owner);
  if(data===null)return res.sendStatus(404);
  const {contractRequestId,currency,commercialVersion,usagePriceVersion}=data;
  const versions=Object.hasOwn(regionalPrepaidVersions,currency) ? regionalPrepaidVersions[currency] : [];
  if(!regionalCapId(contractRequestId)||commercialVersion!==versions[0]||usagePriceVersion!==versions[1]||
    versions.length===0||regionalPrepaidTokenFields.some(field=>typeof data[field]!=='string'||!/^(0|[1-9][0-9]*)$/.test(data[field]))||
    regionalPrepaidTokenFields.slice(1).reduce((sum,field)=>sum+BigInt(data[field]),0n)!==BigInt(data.postedTokens)){
   throw new Error('invalid_regional_prepaid_balance');
  }
  const amounts=Object.fromEntries(regionalPrepaidTokenFields.map(field=>[
   field.replace(/Tokens$/, 'Credits'),formatCustomerCredits(data[field])
  ]));
  const checkout=currency==='INR'?scopedInrPrepaidCheckoutCapability(owner.brandId,env):null;
  return res.json({balance:{contractRequestId,currency,commercialVersion,usagePriceVersion,...amounts},...(checkout?{checkout}:{})});
 }catch(error){
  if(error.message==='workspace_access_denied')return res.status(403).json({error:error.message});
  return res.status(503).json({error:'regional_prepaid_balance_unavailable'});
 }
});
router.get('/:brandId/regional-payment-evidence',scopedRegionalOwnerRead,regionalContractOwner,readOwnerRegionalPaymentEvidence);
router.use((req,res,next)=>{if(!service.enabled())return res.status(503).json({message:'Subscription checkout is not available.'});if(!req.auth?.userId||req.auth.sessionType==='demo')return res.sendStatus(403);next();});
router.use(rateLimit({windowMs:60000,limit:30,standardHeaders:true,legacyHeaders:false}));
router.get('/plans',(req,res)=>res.json({plans:require('../services/billingCatalog.service').customerPlans,consentVersion:service.CONSENT}));
router.use('/:brandId',requireWorkspacePermission('billing.owner'));
router.get('/:brandId/plans',ownerBillingRead(async({db},owner)=>{
 const targeted=creditSubscriptionTargeted(owner.brandId);
 const existing=targeted?await service.result(readOwnerSubscription(db,owner,'*')):null;
 if(!targeted||(existing&&existing.plan_version!==creditSubscriptionPlan.id)){
  return {plans:require('../services/billingCatalog.service').customerPlans,consentVersion:service.CONSENT};
 }
 const offer=creditTrialOffer(owner.brandId);
 if(!offer)return {plans:[],consentVersion:null,checkoutAvailability:'unavailable'};
 if(existing&&!existing.credit_trial_units)return {plans:[],consentVersion:null,checkoutAvailability:'unavailable'};
 return {plans:[{
  id:offer.version,name:offer.name,amount_paise:offer.amountMinor,features:offer.channels,
  monthlyCredits:offer.monthlyCredits,trialCredits:existing?existing.credit_trial_units/unitsPerCredit:offer.trialCredits
 }],consentVersion:service.CONSENT};
},'Could not load billing plans. Retry shortly.'));
router.get('/:brandId/owner-access',(_req,res)=>{
 if(!isWorkspaceTeamMode())return res.sendStatus(404);
 return res.status(204).end();
});
const regionalCapFields = ['requestId', 'contractRequestId', 'expectedPolicyRequestId',
 'dailyCapSubminor', 'cycleCapSubminor', 'businessTimezone'];
const regionalCapId = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const exactRegionalCap = value => value === null || (typeof value === 'string' &&
 /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n);

async function ownerRegionalSpendingCaps(req,res){
 res.set('Cache-Control','private, no-store');
 const owner={brandId:req.params.brandId,userId:req.auth.userId};
 const env=process.env;
 if(!isWorkspaceTeamMode()||!creditOfferEnabled(env)||!isRegionalCreditContractTestTarget(owner.brandId,env)||
   env.REGIONAL_PAID_CAP_SETTINGS_TEST_ENABLED!=='true')return res.sendStatus(404);
 if(Object.keys(req.query).length)return res.sendStatus(400);
 const saving=req.method==='PUT';
 const terms=req.body;
 if(saving&&(!terms||Object.keys(terms).length!==regionalCapFields.length||!regionalCapFields.every(field=>Object.hasOwn(terms,field))||
   !regionalCapId(terms.requestId)||!regionalCapId(terms.contractRequestId)||
   !(terms.expectedPolicyRequestId===null||regionalCapId(terms.expectedPolicyRequestId))||
   !exactRegionalCap(terms.dailyCapSubminor)||!exactRegionalCap(terms.cycleCapSubminor)||
   typeof terms.businessTimezone!=='string'||!terms.businessTimezone||terms.businessTimezone.length>64)){
  return res.status(400).json({error:'invalid_regional_cap_settings'});
 }
 try{
  const db=createClient(env.SUPABASE_URL,env.SUPABASE_SERVICE_ROLE_KEY);
  const identity={p_brand:owner.brandId,p_actor:owner.userId};
  const data=await service.result(saving
   ? db.rpc('save_owner_regional_spending_caps',{...identity,p_request:terms.requestId,p_contract:terms.contractRequestId,
     p_expected_policy:terms.expectedPolicyRequestId,p_daily:terms.dailyCapSubminor,p_cycle:terms.cycleCapSubminor,
     p_timezone:terms.businessTimezone})
   : db.rpc('read_owner_regional_spending_caps',identity));
  await assertCurrentBillingOwner(db,owner);
  if(!saving)return data===null?res.sendStatus(404):res.json({policy:data});
  if(data==='invalid_policy')return res.status(400).json({error:data});
  if(['policy_changed','policy_conflict','policy_unavailable'].includes(data))return res.status(409).json({error:data});
  if(data==='recorded'||data==='already_recorded')return res.json({status:data});
 }catch(error){
  if(error?.message==='workspace_access_denied')return res.status(403).json({error:error.message});
 }
 return saving?res.status(503).json({error:'regional_cap_save_unconfirmed',retryWithSameRequestId:true})
  :res.status(503).json({error:'regional_cap_settings_unavailable'});
}
router.get('/:brandId/regional-spending-caps',ownerRegionalSpendingCaps);
router.put('/:brandId/regional-spending-caps',ownerRegionalSpendingCaps);
router.get('/:brandId/regional-payment-evidence',readOwnerRegionalPaymentEvidence);
async function readOwnerRegionalPaymentEvidence(req,res){
 res.set('Cache-Control','private, no-store');
 const {brandId}=req.params;
 const env=process.env;
 const scopedInr=!service.enabled();
 if(!isWorkspaceTeamMode()||!creditOfferEnabled(env)||env.REGIONAL_PAID_HISTORY_TEST_ENABLED!=='true'||
   brandId==='teviq'||env.REGIONAL_PAID_HISTORY_TEST_BRAND!==brandId)return res.sendStatus(404);
 if(Object.keys(req.query).length)return res.sendStatus(400);
 try{
  const db=createClient(env.SUPABASE_URL,env.SUPABASE_SERVICE_ROLE_KEY);
  const owner={brandId,userId:req.auth.userId};
  const history=await service.result(db.rpc('read_owner_regional_payment_evidence',{p_brand:brandId,p_actor:owner.userId}));
  await assertCurrentBillingOwner(db,owner);
  if(history===null)return res.status(403).json({error:'workspace_access_denied'});
  if(!Array.isArray(history?.payments)||history.payments.length>25||typeof history.hasOlderPayments!=='boolean'||
    (history.hasOlderPayments&&history.payments.length!==25))throw new Error('invalid_regional_payment_evidence');

  const payments=history.payments.map(row=>{
   const {currency,netMinor,taxMinor,totalMinor,periodStart,periodEnd,paidAt}=row;
   const [start,end,paid]=[periodStart,periodEnd,paidAt].map(Date.parse);
   if(!['INR','USD'].includes(currency)||(scopedInr&&currency!=='INR')||![netMinor,taxMinor,totalMinor].every(Number.isSafeInteger)||
     netMinor<=0||taxMinor<0||totalMinor!==netMinor+taxMinor||
     ![periodStart,periodEnd,paidAt].every(value=>typeof value==='string')||
     !(start<=paid&&paid<end))throw new Error('invalid_regional_payment_evidence');
   return {currency,netMinor,taxMinor,totalMinor,periodStart,periodEnd,paidAt};
  });
  return res.json({payments,hasOlderPayments:history.hasOlderPayments});
 }catch(error){
  if(error.message==='workspace_access_denied')return res.status(403).json({error:error.message});
  return res.status(503).json({error:'regional_payment_evidence_unavailable'});
 }
}
router.use('/:brandId/paid-upgrade',require('./paidUpgrade.routes'));
router.get('/:brandId/retention',async(req,res)=>{
 const teamMode=isWorkspaceTeamMode();
 res.set('Cache-Control',teamMode?'private, no-store':'no-store');
 if(process.env.NODE_ENV!=='staging'||process.env.SUPABASE_URL!=='https://eqhuiejxacgjmgrbubgw.supabase.co')return res.sendStatus(404);
 try{
  const {db}=service.dependencies();
  if(teamMode){
   const preview=await service.result(db.rpc('read_workspace_retention_for_owner',{
    p_brand:req.params.brandId,p_actor:req.auth.userId
   }));
   if(preview===null)return res.status(403).json({error:'workspace_access_denied'});
   if(!Object.hasOwn(preview||{},'retention'))throw new Error('Invalid retention preview.');
   return res.json({retention:preview.retention});
  }
  const retention=await service.result(db.rpc('workspace_retention_preview',{
   p_brand:req.params.brandId,p_owner:req.auth.userId
  }));
  return res.json({retention});
 }catch{return res.status(503).json({message:'Could not load the workspace retention status.'});}
});
router.get('/:brandId',ownerBillingRead(async({db},owner)=>{
  const s=await service.result(readOwnerSubscription(db,owner,'*'));
  const trialEligibility=owner.brandId==='teviq' || s?.access_started_at || s?.paid_until ? null
   : await service.trialEligibility(db,owner,creditSubscriptionTargeted(owner.brandId)&&(!s||s.plan_version===creditSubscriptionPlan.id));
  return {subscription:s?service.publicState(s):null,trialEligibility};
},'Could not load billing. Retry shortly.'));
router.get('/:brandId/renewal',ownerBillingRead(async({db},owner)=>{
 const s=await service.result(readOwnerSubscription(db,owner,'id'));
 return {
  renewal:s?renewal.publicState(await renewal.openIntent(db,s.id)):null,
  consentVersion:renewal.CONSENT,
  downgradeConsentVersion:renewal.downgradeEnabled()?renewal.DOWNGRADE_CONSENT:null,
  activeDowngradeConsentVersion:renewal.activeDowngradeEnabled()?renewal.ACTIVE_DOWNGRADE_CONSENT:null,
  reactivationConsentVersion:renewal.reactivationEnabled()?renewal.REACTIVATION_CONSENT:null
 };
},'Could not load renewal status.'));
router.get('/:brandId/renewal/recovery',ownerBillingRead(async(deps,owner)=>{
  const checkoutUrl=await service.renewalRecoveryLink(owner,deps) || await renewal.downgradeRecoveryLink(owner,deps);
  return {checkoutUrl};
},'Could not verify a Razorpay recovery link. Refresh billing status or contact support.'));
router.post('/:brandId/renewal',async(req,res)=>{try{
 const deps=service.dependencies();
 const owner={brandId:req.params.brandId,userId:req.auth.userId};
 const intent=await renewal.start({...owner,consentVersion:req.body?.consentVersion,targetPlanId:req.body?.targetPlanId,
  expectedPaidUntil:req.body?.expectedPaidUntil},deps);
 await assertCurrentBillingOwner(deps.db,owner);
 res.json({renewal:renewal.publicState(intent),keyId:deps.gateway.keyId});
}catch(error){
 if(error.message==='workspace_access_denied')return res.status(403).json({error:'workspace_access_denied'});
 if(error.message==='downgrade_billing_date_changed')return res.status(409).json({
  error:error.message,message:'Review the current billing date and confirm the lower plan again.'
 });
 res.status(409).json({message:error.message==='renewal_authorization_expired'
 ? 'The mandate authorization window has closed. Refresh renewal status; do not authorize the expired mandate.'
 : error.message==='old_mandate_has_unresolved_invoice'
 ? 'The previous mandate has a payment still being reconciled. Refresh billing status before starting a new mandate.'
 : error.message==='reactivation_plan_already_selected'
 ? 'A checkout is already open for another plan. Cancel that checkout before choosing a different plan.'
 : 'Renewal setup needs a verified billing history and a closed old mandate. Refresh status or contact support.'});}});
router.post('/:brandId/renewal/refresh',async(req,res)=>{try{
 const intent=await renewal.refresh({brandId:req.params.brandId,userId:req.auth.userId},service.dependencies());
 res.json({renewal:renewal.publicState(intent)});
}catch(error){
 if(error.message==='workspace_access_denied')return res.status(403).json({error:'workspace_access_denied'});
 return res.status(503).json({message:'Renewal verification is pending; do not start another mandate.'});
}});
router.get('/:brandId/plan-change-quote',ownerBillingRead(async({db},owner,req)=>{
  const s=await service.result(readOwnerSubscription(db,owner,'*'));
  if(!s)return null;
  if(s.plan_version===creditSubscriptionPlan.id)throw new Error('plan_change_unavailable');
  const target=require('../services/billingCatalog.service').plans.find(plan=>plan.id===req.query.targetPlanId);
  const period=target && target.id!==s.plan_version && s.paid_until
   ? await service.result(db.from('billing_subscription_payments').select('payment_id,period_start,period_end,amount_paise')
      .eq('subscription_id',s.id).eq('period_end',s.paid_until).maybeSingle())
   : null;
  const quote=quotePlanChange(s,req.query.targetPlanId,Date.now(),period);
  const usage=quote.proration && process.env.AI_FUNDED_USAGE_ENABLED==='true' && process.env.AI_WALLET_FOUNDATION_ENABLED==='true'
   ? await projectedIncludedUsage(db,s,period,quote.proration.includedTokenIncrement)
   : null;
  return {brandId:s.brand_id,quote,usage,checkoutAvailable:false,message:'This is a base-price estimate only. Taxes, payment fees and the final payable amount require confirmation before a plan change can be offered.'};
},'A plan-change estimate is unavailable for this subscription.',409));
router.get('/:brandId/spending-caps',ownerBillingRead(async({db},owner)=>{
  const subscription=await service.result(readOwnerSubscription(db,owner,'id'));
  if(!subscription)return null;
  const policy=await service.result(db.from('ai_spending_policies')
   .select('daily_cap_subpaise::text,cycle_cap_subpaise::text,business_timezone,updated_at')
   .eq('brand_id',owner.brandId).maybeSingle());
  if(!policy)return {spendingCaps:{daily_cap_subpaise:null,cycle_cap_subpaise:null,
   business_timezone:'Asia/Kolkata',updated_at:null}};
  const {daily_cap_subpaise,cycle_cap_subpaise}=policy;
  const exactCap=value=>value!==null&&Number.isSafeInteger(Number(value))?Number(value):value;
  return {spendingCaps:{...policy,daily_cap_subpaise:exactCap(daily_cap_subpaise),
   cycle_cap_subpaise:exactCap(cycle_cap_subpaise)}};
},'Could not load spending caps.'));
router.put('/:brandId/spending-caps',async(req,res)=>{
 res.set('Cache-Control',isWorkspaceTeamMode()?'private, no-store':'no-store');
 const body=req.body||{};
 const validCap=value=>value===null||(Number.isSafeInteger(value)&&value>=0);
 let validTimezone=false;
 if(typeof body.businessTimezone==='string'&&body.businessTimezone.length<=64){
  try{new Intl.DateTimeFormat('en',{timeZone:body.businessTimezone});validTimezone=true;}
  catch{/* Invalid customer timezone. */}
 }
 if(!validCap(body.dailyCapSubpaise)||!validCap(body.cycleCapSubpaise)||
   !validTimezone)return res.sendStatus(400);
 try{
  const {db}=service.dependencies();
  const args={
   p_brand:req.params.brandId,p_actor:req.auth.userId,p_daily:body.dailyCapSubpaise,
   p_cycle:body.cycleCapSubpaise,p_timezone:body.businessTimezone
  };
  if(isWorkspaceTeamMode()){
   const policy=await service.result(db.rpc('update_workspace_owner_spending_caps',args));
   await assertCurrentBillingOwner(db,{brandId:args.p_brand,userId:args.p_actor});
   if(!policy?.brand_id)return res.sendStatus(404);
   const {daily_cap_subpaise,cycle_cap_subpaise,business_timezone,updated_at}=policy;
   return res.json({spendingCaps:{daily_cap_subpaise,cycle_cap_subpaise,business_timezone,updated_at}});
  }
  const owner=await service.result(db.from('billing_subscriptions').select('id')
   .eq('brand_id',req.params.brandId).eq('owner_user_id',req.auth.userId).maybeSingle());
  if(!owner)return res.sendStatus(404);
  await service.result(db.rpc('update_ai_spending_caps',args));
  const policy=await service.result(db.from('ai_spending_policies')
   .select('daily_cap_subpaise,cycle_cap_subpaise,business_timezone,updated_at')
   .eq('brand_id',req.params.brandId).single());
  return res.json({spendingCaps:policy});
 }catch(error){
  if(error.message==='workspace_access_denied')return res.status(403).json({error:'workspace_access_denied'});
  return res.status(503).json({message:'Could not save spending caps.'});
 }
});
router.get('/:brandId/payments',async(req,res)=>{
 const teamMode=isWorkspaceTeamMode();
 res.set('Cache-Control',teamMode?'private, no-store':'no-store');
 try{
  const {db,gateway}=service.dependencies();
  const owner={brandId:req.params.brandId,userId:req.auth.userId};
  const readSubscription=()=>service.result(readOwnerSubscription(db,owner,'id,currency'));
  const s=await readSubscription();
  if(!s){
   await assertCurrentBillingOwner(db,owner);
   return res.json({payments:[]});
  }
  const rows=await service.result(db.from('billing_subscription_payments').select('payment_id,invoice_id,provider_subscription_id,amount_paise,period_start,period_end,created_at').eq('subscription_id',s.id).order('created_at',{ascending:false}).limit(50));
  const mandateIds=[...new Set((rows||[]).map(row=>row.provider_subscription_id).filter(Boolean))];
  const invoiceById=new Map();
  for(let offset=0;offset<mandateIds.length;offset+=4){
   await Promise.all(mandateIds.slice(offset,offset+4).map(async mandateId=>{
    try{
     const response=await gateway.invoices(mandateId);
     if(response.complete===true && Array.isArray(response.items))for(const invoice of response.items)invoiceById.set(`${mandateId}:${invoice.id}`,invoice);
    }catch{/* Keep verified payment history available when a provider lookup fails. */}
   }));
  }
  if(teamMode){
   const current=await readSubscription();
   if(!current)return res.status(403).json({error:'workspace_access_denied'});
   if(current.id!==s.id||current.currency!==s.currency){
    return res.status(409).json({message:'Billing details changed. Refresh to load verified payments.'});
   }
  }
  return res.json({payments:(rows||[]).map(row=>({invoiceId:row.invoice_id,amount:row.amount_paise,currency:s.currency,periodStart:row.period_start,periodEnd:row.period_end,verifiedAt:row.created_at,invoiceUrl:service.verifiedInvoiceUrl(row,invoiceById.get(`${row.provider_subscription_id}:${row.invoice_id}`),row.provider_subscription_id,s.currency)}))});
 }catch(error){
  if(error.message==='workspace_access_denied')return res.status(403).json({error:'workspace_access_denied'});
  return res.status(503).json({message:'Could not load verified payments. Retry shortly.'});
 }
});
const trialCheckoutErrors={
 verified_business_trial_required:'Verify this business before starting a free trial. Contact Teviq support for verification.',
 verified_business_trial_already_used:'This business has already used its free trial. Contact Teviq support for paid setup.',
 verified_business_trial_checkout_pending:'A trial checkout is already open for this business. Close it before starting another.',
 trial_eligibility_unavailable:'Teviq could not verify trial eligibility for this workspace.',
 credit_subscription_unavailable:'The Teviq test subscription is unavailable for this workspace.',
 credit_trial_terms_changed:'The trial allowance changed. Refresh billing and review the current terms.'
};
for(const action of ['start','restart']){
 router.post(action==='start'?'/:brandId':'/:brandId/restart',async(req,res)=>{
  try{
   const deps=service.dependencies();
   const s=await service[action]({brandId:req.params.brandId,userId:req.auth.userId,
    planId:req.body?.planId,consentVersion:req.body?.consentVersion,expectedTrialCredits:req.body?.expectedTrialCredits},deps);
   res.json({subscription:service.publicState(s),keyId:deps.gateway.keyId});
  }catch(error){
   if(error.message==='workspace_access_denied')return res.status(403).json({error:'workspace_access_denied'});
   if(Object.hasOwn(trialCheckoutErrors,error?.message)){
    return res.status(409).json({error:error.message,message:trialCheckoutErrors[error.message]});
   }
   return res.status(409).json({message: action==='restart'
    ? 'The old mandate must be confirmed closed and free of recurring charges before a new authorization can begin. Refresh billing status or contact support.'
    : 'Subscription setup could not finish. Check billing status before trying again; contact support if it remains pending.'});
  }
 });
}
for(const action of ['refresh','cancel'])router.post(`/:brandId/${action}`,async(req,res)=>{
 try{
 const deps=service.dependencies();
 const brandId=req.params.brandId,userId=req.auth.userId;
 const owner={brandId,userId};
 const teamMode=isWorkspaceTeamMode();
 const readSubscription=()=>readOwnerSubscription(deps.db,owner,'*');
 const requestCancellation=()=>teamMode
  ? deps.db.rpc('request_workspace_owner_subscription_cancellation',{p_brand:brandId,p_actor:userId})
  : deps.db.rpc('request_subscription_cancellation',{p_brand:brandId,p_owner:userId});
 let s=await service.result(action==='cancel'?requestCancellation():readSubscription());
 await assertCurrentBillingOwner(deps.db,owner);
 if(!s)return res.sendStatus(404);
 if(s.cancel_requested_at){
  let refreshed;
  if(teamMode){
   const replacement=await renewal.openIntent(deps.db,s.id);
   if(replacement)refreshed=await renewal.refreshProviderReplacement({
    subscriptionId:s.id,replacementId:replacement.id
   },deps);
  }else{
   refreshed=await renewal.refresh(owner,deps);
  }
  if(refreshed?.activated_at){
   s=await service.result(readSubscription());
   await assertCurrentBillingOwner(deps.db,owner);
   if(!s)return res.sendStatus(404);
  }
 }
 s=await service.reconcile(s,deps);
 await assertCurrentBillingOwner(deps.db,owner);
 return res.json({subscription:service.publicState(s)});
 }catch(error){
  if(error.message==='workspace_access_denied')return res.status(403).json({error:'workspace_access_denied'});
  return res.status(503).json({message:action==='cancel'?'Cancellation request recorded if received. Confirmation is still pending; refresh status or contact support before the charge deadline.':'Verification pending. Retry status; do not start another payment.'});
 }
});
module.exports=router;
