const router=require('express').Router();
const rateLimit=require('express-rate-limit');
const {requireBrandAccess}=require('../middleware/brandAccess.middleware');
const wallet=require('../services/walletRead.service');
router.use((req,res,next)=>{
 if(!wallet.enabled())return res.status(503).json({message:'Wallet summary is unavailable.'});
 if(!req.auth?.userId||req.auth.sessionType==='demo')return res.sendStatus(403);
 next();
});
router.use(rateLimit({windowMs:60000,limit:60,standardHeaders:true,legacyHeaders:false}));
router.get('/:brandId/summary',requireBrandAccess,async(req,res)=>{
 try{return res.json({wallet:await wallet.summary({brandId:req.params.brandId,
  userId:req.auth.userId})});}
 catch(error){
  if(error.message==='subscription_not_found')return res.sendStatus(404);
  return res.status(503).json({message:'Could not load wallet summary.'});
 }
});
module.exports=router;
