const SELECT='id,brand_id,net_paise,tax_paise,total_paise,currency,status,review_required,review_reason,provider_order_id,provider_payment_id,created_at,updated_at,paid_at,refund_reversed_at';
async function result(query){const {data,error}=await query;if(error)throw error;return data;}
function rechargeSummary(row, reason) {
 return {rechargeId:row.id,brandId:row.brand_id,
  netPaise:String(row.net_paise),taxPaise:String(row.tax_paise),
  totalPaise:String(row.total_paise),currency:row.currency,
  status:row.status,reviewRequired:row.review_required,
  reason:row.review_required?row.review_reason:reason,
  providerOrderId:row.provider_order_id,providerPaymentId:row.provider_payment_id,
  createdAt:row.created_at,updatedAt:row.updated_at,paidAt:row.paid_at,refundReversedAt:row.refund_reversed_at};
}
async function listWalletRechargeIssues(db,now=Date.now(),limit=100){
 const intentCutoff=new Date(now-5*60000).toISOString();
 const openCutoff=new Date(now-24*3600000).toISOString();
 const [reviewed,intents,open]=await Promise.all([
  result(db.from('ai_wallet_recharges').select(SELECT).eq('review_required',true)
   .order('updated_at',{ascending:false}).limit(limit+1)),
  result(db.from('ai_wallet_recharges').select(SELECT).eq('status','intent')
   .lt('created_at',intentCutoff).order('created_at',{ascending:true}).limit(limit+1)),
  result(db.from('ai_wallet_recharges').select(SELECT).eq('status','order_created')
   .lt('updated_at',openCutoff).order('updated_at',{ascending:true}).limit(limit+1))
 ]);
 const byId=new Map();
 for(const row of [...reviewed,...intents,...open]){
  byId.set(row.id,rechargeSummary(row,row.status==='intent'?'provider_order_creation_unresolved':'payment_pending_over_24h'));
 }
 const issues=[...byId.values()].sort((a,b)=>Date.parse(a.createdAt)-Date.parse(b.createdAt));
 return {issues:issues.slice(0,limit),truncated:issues.length>limit||
  [reviewed,intents,open].some(rows=>rows.length>limit)};
}
async function findWalletRecharge(db, brandId, reference) {
 const column = reference.startsWith('pay_') ? 'provider_payment_id' : 'id';
 const row = await result(db.from('ai_wallet_recharges').select(SELECT).eq('brand_id',brandId)
  .eq(column,reference).maybeSingle());
 return row ? rechargeSummary(row,null) : null;
}
async function listWalletRefundEvidence(db,rechargeId,limit=50){
 const rows=await result(db.from('ai_wallet_refund_events')
  .select('provider_refund_id,provider_payment_id,amount_paise,currency,recorded_at')
  .eq('recharge_id',rechargeId).order('recorded_at',{ascending:false})
  .order('provider_refund_id',{ascending:true}).limit(limit+1));
 return {refunds:rows.slice(0,limit).map(row=>({refundId:row.provider_refund_id,
  paymentId:row.provider_payment_id,amountPaise:String(row.amount_paise),currency:row.currency,recordedAt:row.recorded_at})),
  truncated:rows.length>limit};
}
module.exports={listWalletRechargeIssues,listWalletRefundEvidence,findWalletRecharge};
