const {readOwnerSubscription,assertCurrentBillingOwner}=require('./subscriptionOwnerRead.service');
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
 const owner=await readOwnerSubscription(db,{brandId,userId},'id');
 if(owner.error)throw owner.error;
 if(!owner.data)throw new Error('subscription_not_found');
 const channels={widget:0n,whatsapp:0n,instagram:0n,unattributed:0n};
 const byDay=new Map();
 let total=0n,completedRequests=0,pendingRequests=0;
 let included=0n,prepaid=0n,unclassified=0n,creditSpent=0n;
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
  const completed=(data||[]).filter(row=>row.status==='completed');
  const funding=new Map();
  for(let index=0;index<completed.length;index+=100){
   const ids=completed.slice(index,index+100).map(row=>row.id);
   const result=await db.from('ai_wallet_reservations')
    .select('id,status,actual_tokens,included_tokens_used,prepaid_tokens_used,credit_spent_subpaise::text')
    .eq('brand_id',brandId).in('id',ids);
   if(result.error)throw result.error;
   for(const row of result.data||[])funding.set(row.id,row);
  }
  for(const row of data||[]){
   if(row.status!=='completed'){
    pendingRequests+=1;
    continue;
   }
   if(!Number.isSafeInteger(row.total_tokens)||row.total_tokens<0)
    throw new Error('invalid_usage_record');
   const amount=BigInt(row.total_tokens);
   const reservation=funding.get(row.id);
   if(reservation){
    if(reservation.status!=='settled'||reservation.actual_tokens!==row.total_tokens)
     throw new Error('inconsistent_funded_usage');
    if(reservation.included_tokens_used===null &&
       reservation.prepaid_tokens_used===null && reservation.credit_spent_subpaise===null){
     unclassified+=amount;
    }else{
     if(reservation.included_tokens_used===null||reservation.prepaid_tokens_used===null||
        reservation.credit_spent_subpaise===null)throw new Error('inconsistent_funded_usage');
     const usedIncluded=BigInt(reservation.included_tokens_used);
     const usedPrepaid=BigInt(reservation.prepaid_tokens_used);
     if(typeof reservation.credit_spent_subpaise!=='string'||
        !/^\d+$/.test(reservation.credit_spent_subpaise))throw new Error('inconsistent_funded_usage');
     const spent=BigInt(reservation.credit_spent_subpaise);
     if(usedIncluded<0n||usedPrepaid<0n||spent<0n||usedIncluded+usedPrepaid!==amount)
      throw new Error('inconsistent_funded_usage');
     included+=usedIncluded;prepaid+=usedPrepaid;creditSpent+=spent;
    }
   }else unclassified+=amount;
   const channel=Object.hasOwn(channels,row.channel)?row.channel:'unattributed';
   channels[channel]+=amount;
   byDay.set(row.usage_day,(byDay.get(row.usage_day)||0n)+amount);
   total+=amount;
   completedRequests+=1;
  }
  if((data||[]).length>=pageSize)continue;
  await assertCurrentBillingOwner(db,{brandId,userId});
  return {
   from,to,totalTokens:total.toString(),completedRequests,pendingRequests,
   funding:{includedTokens:included.toString(),prepaidTokens:prepaid.toString(),
    unclassifiedTokens:unclassified.toString(),creditSpentSubpaise:creditSpent.toString()},
   channels:Object.fromEntries(Object.entries(channels).map(([key,value])=>[key,value.toString()])),
   daily:[...byDay].map(([day,tokens])=>({day,tokens:tokens.toString()}))
  };
 }
 throw new Error('analytics_range_too_large');
}
module.exports={enabled,dates,analytics,dependencies};
