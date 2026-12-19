const {isWorkspaceTeamMode}=require('../middleware/workspacePermission.middleware');

function readOwnerSubscription(db,{brandId,userId},columns){
 if(!isWorkspaceTeamMode()){
  return db.from('billing_subscriptions').select(columns)
   .eq('brand_id',brandId).eq('owner_user_id',userId).maybeSingle();
 }
 return db.from('billing_subscriptions')
  .select(`${columns},workspace:brands!billing_subscriptions_brand_id_fkey!inner(is_active,claim:client_workspace_owners!client_workspace_owners_brand_id_fkey!inner(owner_user_id))`)
  .eq('brand_id',brandId).eq('workspace.is_active',true).eq('workspace.claim.owner_user_id',userId).maybeSingle();
}

async function assertCurrentBillingOwner(db,{brandId,userId}){
 if(!isWorkspaceTeamMode())return;
 const {data,error}=await db.rpc('workspace_team_role',{p_brand_id:brandId,p_user_id:userId});
 if(error)throw error;
 if(data!=='owner')throw new Error('workspace_access_denied');
}

module.exports={readOwnerSubscription,assertCurrentBillingOwner};
