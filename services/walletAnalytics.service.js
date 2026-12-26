const {assertCurrentBillingOwner}=require('./subscriptionOwnerRead.service');
const {isWorkspaceTeamMode}=require('../middleware/workspacePermission.middleware');
const {createClient}=require('@supabase/supabase-js');
const {customerWalletAnalytics}=require('./customerCreditPresentation');

function enabled(){return process.env.BILLING_TEST_ENABLED==='true'&&process.env.NODE_ENV!=='production';}
function dependencies(){
 if(!enabled())throw new Error('wallet_analytics_unavailable');
 return {db:createClient(process.env.SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY)};
}
function dates(from,to){
 if(!/^\d{4}-\d{2}-\d{2}$/.test(from||'')||!/^\d{4}-\d{2}-\d{2}$/.test(to||''))
  throw new Error('invalid_date_range');
 const start=Date.parse(`${from}T00:00:00Z`);
 const end=Date.parse(`${to}T00:00:00Z`);
 if(!Number.isFinite(start)||!Number.isFinite(end)||
    new Date(start).toISOString().slice(0,10)!==from||
    new Date(end).toISOString().slice(0,10)!==to||
    end<start||end-start>92*86400000)throw new Error('invalid_date_range');
 return {from,to};
}
async function analytics({brandId,userId,from,to},deps=dependencies()){
 dates(from,to);
 const {db}=deps;
 const {data,error}=await db.rpc('read_wallet_usage_analytics',{
  p_brand:brandId,p_actor:userId,p_from:from,p_to:to,p_team_scope:isWorkspaceTeamMode()
 });
 if(error)throw error;
 await assertCurrentBillingOwner(db,{brandId,userId});
 if(!data)throw new Error('subscription_not_found');
 return customerWalletAnalytics(data);
}
module.exports={enabled,dates,analytics,dependencies};
