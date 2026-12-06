async function markProcessedRefundForReview(event,db){
 if(event?.event!=='refund.processed'||event.payload?.refund?.entity?.status!=='processed')
  return false;
 const paymentId=event.payload.refund.entity.payment_id;
 if(!/^pay_[A-Za-z0-9]+$/.test(paymentId||''))throw new Error('invalid_refund_payment');
 const {data:recharge,error}=await db.from('ai_wallet_recharges').select('id')
  .eq('provider_payment_id',paymentId).eq('status','paid').maybeSingle();
 if(error)throw error;
 if(!recharge)return false;
 const {error:updateError}=await db.from('ai_wallet_recharges').update({review_required:true,
  review_reason:'processed_refund_webhook',updated_at:new Date().toISOString()})
  .eq('id',recharge.id);
 if(updateError)throw updateError;
 return true;
}
module.exports={markProcessedRefundForReview};
