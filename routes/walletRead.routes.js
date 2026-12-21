const router=require('express').Router();
const rateLimit=require('express-rate-limit');
const {requireWorkspacePermission}=require('../middleware/workspacePermission.middleware');
const requireBillingOwner=requireWorkspacePermission('billing.owner');
const wallet=require('../services/walletRead.service');
const analytics=require('../services/walletAnalytics.service');
const {readCreditInvoice}=require('../services/creditInvoiceRead.service');
const {readCreditPaymentMethod,readCreditDebitSchedule,prepareCreditCardChange}=require('../services/creditPaymentMethod.service');
router.use((req,res,next)=>{
 if(!wallet.enabled())return res.status(503).json({message:'Wallet summary is unavailable.'});
 if(!req.auth?.userId||req.auth.sessionType==='demo')return res.sendStatus(403);
 next();
});
router.use(rateLimit({windowMs:60000,limit:60,standardHeaders:true,legacyHeaders:false}));
router.get('/:brandId/summary',requireBillingOwner,async(req,res)=>{
 try{return res.json({wallet:await wallet.summary({brandId:req.params.brandId,
  userId:req.auth.userId})});}
 catch(error){
  if(error.message==='workspace_access_denied')return res.status(403).json({error:'workspace_access_denied'});
  if(error.message==='subscription_not_found')return res.sendStatus(404);
  return res.status(503).json({message:'Could not load wallet summary.'});
 }
});
router.get('/:brandId/analytics',requireBillingOwner,async(req,res)=>{
 try{return res.json({analytics:await analytics.analytics({brandId:req.params.brandId,
  userId:req.auth.userId,from:req.query.from,to:req.query.to})});}
 catch(error){
  if(error.message==='workspace_access_denied')return res.status(403).json({error:'workspace_access_denied'});
  if(error.message==='subscription_not_found')return res.sendStatus(404);
  if(error.message==='invalid_date_range')return res.status(400).json({message:'Choose a valid range of up to 93 days.'});
  return res.status(503).json({message:'Usage analytics are unavailable. Try a shorter range.'});
 }
});
const requireCreditRead=(req,res,next)=>{
 res.set('Cache-Control','private, no-store');
 if(!wallet.creditReadEnabled())return res.status(503).json({message:'Credit details are unavailable.'});
 next();
};
router.get('/:brandId/credit-balance',requireCreditRead,requireBillingOwner,async(req,res)=>{
 try{return res.json({balance:await wallet.creditBalance({brandId:req.params.brandId,userId:req.auth.userId})});}
 catch(error){
  if(error.message==='workspace_access_denied')return res.status(403).json({error:'workspace_access_denied'});
  if(error.message==='subscription_not_found')return res.sendStatus(404);
  return res.status(503).json({message:'Could not load credit balance.'});
 }
});
router.get('/:brandId/credit-usage',requireCreditRead,requireBillingOwner,async(req,res)=>{
 try{return res.json({usage:await wallet.creditUsage({brandId:req.params.brandId,userId:req.auth.userId,
  from:req.query.from,to:req.query.to})});}
 catch(error){
  if(error.message==='workspace_access_denied')return res.status(403).json({error:'workspace_access_denied'});
  if(error.message==='subscription_not_found')return res.sendStatus(404);
  if(error.message==='invalid_date_range')return res.status(400).json({message:'Choose a valid range of up to 93 days.'});
  return res.status(503).json({message:'Credit usage is unavailable.'});
 }
});
router.get('/:brandId/credit-spending',requireCreditRead,requireBillingOwner,async(req,res)=>{
 try{return res.json({spending:await wallet.creditSpending({brandId:req.params.brandId,userId:req.auth.userId})});}
 catch(error){
  if(error.message==='workspace_access_denied')return res.status(403).json({error:'workspace_access_denied'});
  if(error.message==='subscription_not_found')return res.sendStatus(404);
  return res.status(503).json({message:'Billing spending is unavailable.'});
 }
});
router.get('/:brandId/credit-history',requireCreditRead,requireBillingOwner,async(req,res)=>{
 try{return res.json(await wallet.creditBillingHistory({brandId:req.params.brandId,userId:req.auth.userId,cursor:req.query.cursor}));}
 catch(error){
  if(error.message==='workspace_access_denied')return res.status(403).json({error:'workspace_access_denied'});
  if(error.message==='subscription_not_found')return res.sendStatus(404);
  if(error.message==='invalid_history_cursor')return res.status(400).json({error:'invalid_history_cursor'});
  return res.status(503).json({message:'Credit billing history is unavailable.'});
 }
});
router.get('/:brandId/credit-history/invoices/:invoiceId',requireCreditRead,requireBillingOwner,async(req,res)=>{
 try{return res.json(await readCreditInvoice({brandId:req.params.brandId,userId:req.auth.userId},req.params.invoiceId));}
 catch(error){
  if(error.message==='workspace_access_denied')return res.status(403).json({error:'workspace_access_denied'});
  if(error.message==='invalid_invoice'||error.message==='invoice_not_available')return res.sendStatus(404);
  if(error.message==='invoice_details_changed')return res.status(409).json({error:'invoice_details_changed'});
  return res.status(503).json({message:'Could not verify this invoice. Try again shortly.'});
 }
});
function creditNotificationRoute(operation){
 return async(req,res)=>{
  try{return res.json({notifications:await operation({
   brandId:req.params.brandId,userId:req.auth.userId,usage:req.body?.usage,payments:req.body?.payments
  })});}
  catch(error){
   if(error.message==='workspace_access_denied')return res.status(403).json({error:'workspace_access_denied'});
   if(error.message==='subscription_not_found')return res.sendStatus(404);
   if(error.message==='invalid_credit_notification_preferences')return res.sendStatus(400);
   return res.status(503).json({message:'Credit notifications are unavailable.'});
  }
 };
}
router.get('/:brandId/credit-notifications',requireCreditRead,requireBillingOwner,creditNotificationRoute(wallet.creditNotifications));
router.put('/:brandId/credit-notifications',requireCreditRead,requireBillingOwner,creditNotificationRoute(wallet.updateCreditNotifications));
function creditPaymentMethodRoute(operation){
 return async(req,res)=>{
  try{return res.json(await operation({brandId:req.params.brandId,userId:req.auth.userId}));}
  catch(error){
   if(error.message==='workspace_access_denied')return res.status(403).json({error:'workspace_access_denied'});
   if(error.message==='subscription_not_found')return res.sendStatus(404);
   if(error.message==='card_change_unavailable'||error.message==='payment_method_details_changed')
    return res.status(409).json({error:error.message});
   return res.status(503).json({message:'Could not verify the subscription payment method.'});
  }
 };
}
router.get('/:brandId/credit-payment-method',requireCreditRead,requireBillingOwner,creditPaymentMethodRoute(readCreditPaymentMethod));
router.get('/:brandId/credit-debit-schedule',requireCreditRead,requireBillingOwner,creditPaymentMethodRoute(readCreditDebitSchedule));
router.post('/:brandId/credit-payment-method/card-checkout',requireCreditRead,requireBillingOwner,
 creditPaymentMethodRoute(prepareCreditCardChange));
module.exports=router;
