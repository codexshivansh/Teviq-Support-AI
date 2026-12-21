const router=require('express').Router();
const rateLimit=require('express-rate-limit');
const {requireWorkspacePermission,isWorkspaceTeamMode}=require('../middleware/workspacePermission.middleware');
const {assertCurrentBillingOwner}=require('../services/subscriptionOwnerRead.service');
const wallet=require('../services/walletRecharge.service');
const {unitsPerCredit}=require('../services/creditBillingCatalog.service');

function creditTerms(row){
 return row.credit_units==null?{}:{credits:row.credit_units/unitsPerCredit,priceVersion:row.credit_price_version};
}
function creditCheckout(row){
 return {recharge:{id:row.id,status:row.status,...creditTerms(row),netPaise:row.net_paise,taxPaise:row.tax_paise,
  totalPaise:row.total_paise,currency:row.currency,orderId:row.provider_order_id},keyId:process.env.RAZORPAY_KEY_ID};
}

router.use('/:brandId',(req,res,next)=>{
 if(!req.auth?.userId||req.auth.sessionType==='demo')return res.sendStatus(403);
 if(!wallet.enabledForBrand(req.params.brandId))return res.status(503).json({message:'Wallet recharge is unavailable.'});
 res.set('Cache-Control','private, no-store');
 next();
});
router.use(rateLimit({windowMs:60000,limit:20,standardHeaders:true,legacyHeaders:false}));
router.use('/:brandId',requireWorkspacePermission('billing.owner'));
router.get('/:brandId/quote',async(req,res)=>{
 if(!/^\d+$/.test(req.query.netPaise||''))return res.status(400).json({message:'Enter a valid recharge amount.'});
 try{
  const {db}=wallet.dependencies();
  const owner={brandId:req.params.brandId,userId:req.auth.userId};
  const subscription=await wallet.quoteSubscription(db,owner.brandId,owner.userId);
  if(!subscription)return res.sendStatus(404);
  await wallet.ensureRechargeEligible(db,subscription,owner.brandId);
  const quote=wallet.quote(Number(req.query.netPaise));
  await assertCurrentBillingOwner(db,owner);
  return res.json({quote});
 }catch(error){
  if(error.message==='workspace_access_denied')return res.status(403).json({error:'workspace_access_denied'});
  return res.status(error.message==='minimum_recharge_100_rupees'?400:503)
   .json({message:'Recharge quote is unavailable.'});
 }
});
router.post('/:brandId/recharges',async(req,res)=>{
 try{
  const row=await wallet.create({brandId:req.params.brandId,userId:req.auth.userId,
   netPaise:req.body?.netPaise,expectedTotalPaise:req.body?.expectedTotalPaise,
   expectedTaxBps:req.body?.expectedTaxBps});
  return res.json({recharge:{id:row.id,
   status:row.status,netPaise:row.net_paise,taxPaise:row.tax_paise,
   totalPaise:row.total_paise,currency:row.currency,orderId:row.provider_order_id},
   keyId:process.env.RAZORPAY_KEY_ID});
 }catch(error){
  if(error.message==='recharge_quote_changed')return res.status(409).json({
   code:'recharge_quote_changed',message:'Get a new recharge total and review it before continuing.'
  });
  const status=['minimum_recharge_100_rupees','invalid_recharge_amount'].includes(error.message)?400:
   ['pending_recharge_exists','recharge_creation_requires_review'].includes(error.message)?409:503;
  return res.status(status).json({message:status===409?'A recharge is already pending. Check its status before paying again.':'Recharge setup is unavailable.'});
 }
});
router.post('/:brandId/credit-recharges',async(req,res)=>{
 const owner={brandId:req.params.brandId,userId:req.auth.userId};
 if(!wallet.creditRechargeEnabled(owner.brandId)||!isWorkspaceTeamMode()){
  return res.status(503).json({message:'Credit recharge is unavailable.'});
 }
 try{
  const deps=wallet.dependencies();
  const row=await wallet.createCreditRecharge({...owner,credits:req.body?.credits,
   expectedPriceVersion:req.body?.expectedPriceVersion,expectedTotalPaise:req.body?.expectedTotalPaise,
   expectedTaxBps:req.body?.expectedTaxBps},deps);
  await assertCurrentBillingOwner(deps.db,owner);
  return res.json(creditCheckout(row));
 }catch(error){
  if(['workspace_access_denied','workspace_not_owned'].includes(error.message))return res.sendStatus(403);
  if(error.message==='invalid_credit_quantity')return res.status(400).json({message:'Enter a valid credit quantity.'});
  if(error.message==='recharge_quote_changed')return res.status(409).json({
   code:'recharge_quote_changed',message:'Get a new recharge total and review it before continuing.'
  });
  if(['pending_recharge_exists','recharge_creation_requires_review','recharge_checkout_unavailable','recharge_not_found'].includes(error.message)){
   return res.status(409).json({message:'Check the recharge status before trying again.'});
  }
  return res.status(503).json({message:'Credit recharge is unavailable.'});
 }
});
router.get('/:brandId/credit-recharges/:rechargeId/checkout',async(req,res)=>{
 const {brandId,rechargeId}=req.params;
 if(!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(rechargeId))return res.sendStatus(400);
 try{
  const row=await wallet.resumeCreditRecharge({brandId,rechargeId,userId:req.auth.userId});
  return res.json(creditCheckout(row));
 }catch(error){
  if(error.message==='workspace_access_denied')return res.sendStatus(403);
  if(error.message==='recharge_not_found')return res.sendStatus(404);
  if(error.message==='recharge_checkout_unavailable')return res.status(409).json({message:'Check the recharge status before paying.'});
  return res.status(503).json({message:'Credit checkout is unavailable.'});
 }
});
router.get('/:brandId/recharges/:rechargeId',async(req,res)=>{
 if(!/^[0-9a-f-]{36}$/i.test(req.params.rechargeId))return res.sendStatus(400);
 try{
  const deps=wallet.dependencies();
  const target={brandId:req.params.brandId,userId:req.auth.userId,rechargeId:req.params.rechargeId};
  let row;
  if(isWorkspaceTeamMode()){
   row=await wallet.refreshForWorkspaceOwner(target,deps);
   await assertCurrentBillingOwner(deps.db,target);
  }else{
   const subscription=await wallet.ownerSubscription(deps.db,target.brandId,target.userId);
   if(!subscription)return res.sendStatus(404);
   row=await wallet.refresh(target,deps);
  }
  return res.json({recharge:{id:row.id,status:row.status,...creditTerms(row),netPaise:row.net_paise,
   taxPaise:row.tax_paise,totalPaise:row.total_paise,currency:row.currency,
   paidAt:row.paid_at||null,refundedAt:row.refund_reversed_at||row.uncredited_refunded_at||null,
   refundedBeforeCredit:row.status==='refunded'}});
 }catch(error){
  if(error.message==='workspace_access_denied')return res.status(403).json({error:'workspace_access_denied'});
  if(error.message==='recharge_not_found')return res.sendStatus(404);
  return res.status(503).json({message:'Payment verification is pending. Do not pay again.'});
 }
});
module.exports=router;
