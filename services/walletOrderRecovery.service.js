const wallet = require('./walletRecharge.service');

async function recover({rechargeId, orderId, operatorUserId, requirePlatformOwner}, deps = wallet.dependencies()) {
  if (!wallet.enabled()) throw new Error('wallet_recharge_unavailable');
  if (!/^[0-9a-f-]{36}$/i.test(rechargeId || '') ||
      !/^order_[A-Za-z0-9]+$/.test(orderId || '') ||
      typeof operatorUserId !== 'string' || !operatorUserId.trim())
    throw new Error('invalid_recovery_request');
  const {db, gateway} = deps;
  const {data: row, error} = await db.from('ai_wallet_recharges').select('*')
    .eq('id', rechargeId).maybeSingle();
  if (error) throw error;
  if (!row || !wallet.enabledForBrand(row.brand_id)) throw new Error('recharge_not_found');
  if (row.review_required) throw new Error('recharge_requires_review');
  if (row.status !== 'intent' &&
      !(row.status === 'order_created' && row.provider_order_id === orderId))
    throw new Error('recharge_recovery_conflict');
  const remote = await gateway.order(orderId);
  if (remote.id !== orderId || remote.receipt !== row.id ||
      remote.amount !== row.total_paise || remote.currency !== row.currency ||
      !['created','attempted','paid'].includes(remote.status))
    throw new Error('provider_order_mismatch');
  const operation = requirePlatformOwner ? 'attach_verified_wallet_order_as_platform_owner' : 'attach_verified_wallet_order';
  const attached = await db.rpc(operation, {
    p_recharge: row.id, p_order: remote.id, p_amount: remote.amount,
    p_currency: remote.currency, p_operator: operatorUserId,
    p_provider_status: remote.status
  });
  if (attached.error) throw attached.error;
  if (attached.data === 'platform_owner_required') throw new Error(attached.data);
  // A paid provider order may already have a captured payment; use the same
  // verified, idempotent posting path as the customer status and webhook.
  if (remote.status === 'paid') {
    await wallet.refresh({brandId: row.brand_id, userId: row.owner_user_id,
      rechargeId: row.id, platformOperatorUserId: requirePlatformOwner ? operatorUserId : undefined}, deps);
  }
  const latest = await db.from('ai_wallet_recharges').select('id,status,provider_order_id,review_required')
    .eq('id', row.id).single();
  if (latest.error) throw latest.error;
  return {recharge: latest.data, attached: attached.data};
}

async function recoverByReceipt({rechargeId,operatorUserId,requirePlatformOwner},deps=wallet.dependencies()){
  if (!wallet.enabled()) throw new Error('wallet_recharge_unavailable');
  if (!/^[0-9a-f-]{36}$/i.test(rechargeId || '') ||
      typeof operatorUserId !== 'string' || !operatorUserId.trim())
    throw new Error('invalid_recovery_request');
  const {data:row,error}=await deps.db.from('ai_wallet_recharges').select('*')
    .eq('id',rechargeId).maybeSingle();
  if(error)throw error;
  if(!row||!wallet.enabledForBrand(row.brand_id))throw new Error('recharge_not_found');
  if(row.review_required)throw new Error('recharge_requires_review');
  if(row.status!=='intent'||row.provider_order_id)throw new Error('recharge_recovery_conflict');
  const orders=await deps.gateway.findOrdersByReceipt(row.id);
  if(orders.length===0)throw new Error('provider_order_not_found');
  if(orders.length!==1)throw new Error('multiple_provider_orders_require_review');
  return recover({rechargeId,orderId:orders[0].id,operatorUserId,requirePlatformOwner},deps);
}

module.exports = {recover,recoverByReceipt};
