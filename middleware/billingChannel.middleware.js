const {createClient}=require('@supabase/supabase-js');
const {isWorkspaceTeamMode}=require('./workspacePermission.middleware');
const { isIndiaQaMetaManualReply, indiaQaMetaManualReplyEnabled } = require('../services/workspaceManualReply.service');
function requireBillingChannel(channel,{manualReply=false}={}){return async(req,res,next)=>{
 const brand=req.params.brandId||req.body?.brandId;
 if (manualReply && isIndiaQaMetaManualReply(brand)) {
  if (!indiaQaMetaManualReplyEnabled(brand)) return res.status(503).json({message:'Could not verify plan access.'});
  return next(); // The scoped reservation and dispatch RPCs verify current signed paid access.
 }
 // No production schema dependency until billing rollout is enabled.
 const teamReply=manualReply&&isWorkspaceTeamMode();
 if(!teamReply&&(process.env.BILLING_TEST_ENABLED!=='true'||process.env.NODE_ENV==='production'))return next();
 try{const db=createClient(process.env.SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY);
 if(!brand)return res.sendStatus(400);
 const {data,error}=teamReply
  ?await db.rpc('workspace_team_manual_reply_channel_allowed',{p_brand_id:brand,p_channel:channel})
  :await db.rpc('billing_channel_allowed',{p_brand:brand,p_channel:channel});
 if(error)return res.status(503).json({message:'Could not verify plan access.'});
 if(data!==true)return res.status(403).json({message:'This channel is not included in your plan.'});
 return next();}catch{return res.status(503).json({message:'Could not verify plan access.'});}
};}
module.exports={requireBillingChannel};
