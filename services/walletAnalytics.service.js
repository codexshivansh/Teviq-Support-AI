const {createClient}=require('@supabase/supabase-js');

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
 const owner=await db.from('billing_subscriptions').select('id')
  .eq('brand_id',brandId).eq('owner_user_id',userId).maybeSingle();
 if(owner.error)throw owner.error;
 if(!owner.data)throw new Error('subscription_not_found');
 const channels={widget:0n,whatsapp:0n,instagram:0n,unattributed:0n};
 const byDay=new Map();
 let total=0n,completedRequests=0,pendingRequests=0;
 const pageSize=1000;
 const snapshotAt=new Date().toISOString();
 for(let offset=0;offset<100000;offset+=pageSize){
  const {data,error}=await db.from('ai_usage_events')
   .select('id,usage_day,channel,status,total_tokens')
   .eq('brand_id',brandId).gte('usage_day',from).lte('usage_day',to)
   .lte('created_at',snapshotAt)
   .order('usage_day',{ascending:true}).order('id',{ascending:true})
   .range(offset,offset+pageSize-1);
  if(error)throw error;
  for(const row of data||[]){
   if(row.status!=='completed'){
    pendingRequests+=1;
    continue;
   }
   if(!Number.isSafeInteger(row.total_tokens)||row.total_tokens<0)
    throw new Error('invalid_usage_record');
   const amount=BigInt(row.total_tokens);
   const channel=Object.hasOwn(channels,row.channel)?row.channel:'unattributed';
   channels[channel]+=amount;
   byDay.set(row.usage_day,(byDay.get(row.usage_day)||0n)+amount);
   total+=amount;
   completedRequests+=1;
  }
  if((data||[]).length<pageSize)return {
   from,to,totalTokens:total.toString(),completedRequests,pendingRequests,
   channels:Object.fromEntries(Object.entries(channels).map(([key,value])=>[key,value.toString()])),
   daily:[...byDay].map(([day,tokens])=>({day,tokens:tokens.toString()}))
  };
 }
 throw new Error('analytics_range_too_large');
}
module.exports={enabled,dates,analytics,dependencies};
