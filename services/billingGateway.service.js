const { verifyCapturedPayment } = require('./billingVerification.service');
const { fetchRefundsForPayment } = require('./razorpayRefundEvidence.service');

function createBillingGateway({ keyId, keySecret, fetchImpl = fetch }) {
  // This release intentionally supports test credentials only.
  if (!/^rzp_test_/.test(keyId || '') || !keySecret) throw new Error('billing_test_credentials_required');
  async function request(path, body, method = body ? 'POST' : 'GET') {
    const response = await fetchImpl(`https://api.razorpay.com/v1/${path}`, {
      method,
      headers: { Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error('payment_provider_unavailable');
    return response.json();
  }
  return {
    keyId,
    async cancelTrialSubscription(subscriptionId) {
      if (!/^sub_[a-zA-Z0-9]+$/.test(subscriptionId || '')) throw new Error('invalid_subscription_id');
      const current = await request(`subscriptions/${subscriptionId}`);
      if (current.status === 'cancelled') return { status: 'cancelled' };
      // Do not silently treat an already-charged subscription as a free-trial cancellation.
      if (current.paid_count > 0 || !['created', 'authenticated'].includes(current.status)) {
        throw new Error('subscription_requires_billing_review');
      }
      const result = await request(`subscriptions/${subscriptionId}/cancel`, { cancel_at_cycle_end: false });
      if (result.status !== 'cancelled') throw new Error('cancellation_pending');
      return { status: 'cancelled' };
    },
    createOrder: ({ id, amount_paise, currency }) => request('orders', { amount: amount_paise, currency, receipt: id, partial_payment: false }),
    createRegionalPrepaidOrder({ workspaceId, quoteId, currency, totalMinor, priceVersion }) {
      if (!/^[A-Za-z0-9_-]{1,200}$/.test(workspaceId || '') || workspaceId === 'teviq' ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(quoteId || '') ||
          !['INR', 'USD'].includes(currency) || !Number.isSafeInteger(totalMinor) || totalMinor <= 0 ||
          !/^[a-z0-9-]{1,80}$/.test(priceVersion || '')) throw new Error('invalid_regional_prepaid_order');
      return request('orders', {
        receipt: quoteId, currency, amount: totalMinor, partial_payment: false,
        notes: { teviq_workspace_id: workspaceId, teviq_credit_price_version: priceVersion }
      });
    },
    createWalletAutoTopupNoticeOrder({ receipt, total, token, paymentAfter }) {
      if (!/^wa_[a-f0-9]{32}$/.test(receipt || '') || !/^token_[A-Za-z0-9$]+$/.test(token || '') ||
          !Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(paymentAfter) || paymentAfter <= 0) {
        throw new Error('invalid_wallet_auto_topup_notice_order');
      }
      return request('orders', {
        amount: total, currency: 'INR', payment_capture: true, receipt,
        notification: { token_id: token, payment_after: paymentAfter }
      });
    },
    createWalletAutoTopupPayment({ orderId, customerId, token, total, email, contact }) {
      if (!/^order_[A-Za-z0-9]+$/.test(orderId || '') || !/^cust_[A-Za-z0-9]+$/.test(customerId || '') ||
          !/^token_[A-Za-z0-9$]+$/.test(token || '') || !Number.isSafeInteger(total) || total <= 0 ||
          typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
          typeof contact !== 'string' || !/^[6-9][0-9]{9}$/.test(contact)) {
        throw new Error('invalid_wallet_auto_topup_payment');
      }
      return request('payments/create/recurring', {
        email, contact, amount: total, currency: 'INR', order_id: orderId, customer_id: customerId, token,
        recurring: true, method: 'upi', description: 'Teviq prepaid wallet Auto Top-up'
      });
    },
    createRegistrationLink: payload => request('subscription_registration/auth_links', payload),
    createWalletMandateCustomer: ({ name, email, contact, reference }) => request('customers', {
      name, email, contact, fail_existing: '0', notes: { teviq_wallet_customer: reference }
    }),
    walletMandateCustomer(customerId) {
      if (!/^cust_[A-Za-z0-9]+$/.test(customerId || '')) throw new Error('invalid_wallet_mandate_identity');
      return request(`customers/${customerId}`);
    },
    createWalletMandateOrder: ({ customerId, receipt, mandateTerms, notes }) => request('orders', {
      amount: 100, currency: 'INR', customer_id: customerId, method: 'upi', receipt, token: mandateTerms, notes
    }),
    invoice: (invoiceId) => {
      if (!/^inv_[a-zA-Z0-9]+$/.test(invoiceId || '')) throw new Error('invalid_invoice_id');
      return request(`invoices/${invoiceId}`);
    },
    cancelWalletRegistrationInvoice(invoiceId) {
      if (!/^inv_[a-zA-Z0-9]+$/.test(invoiceId || '')) throw new Error('invalid_invoice_id');
      return request(`invoices/${invoiceId}/cancel`, {});
    },
    cancelWalletMandate(customerId, tokenId) {
      if (!/^cust_[A-Za-z0-9]+$/.test(customerId || '') || !/^token_[A-Za-z0-9$]+$/.test(tokenId || '')) {
        throw new Error('invalid_wallet_mandate_identity');
      }
      return request(`customers/${customerId}/tokens/${encodeURIComponent(tokenId)}/cancel`, undefined, 'PUT');
    },
    customerTokens: async (customerId) => {
      if (!/^cust_[a-zA-Z0-9]+$/.test(customerId || '')) throw new Error('invalid_customer_id');
      const result = await request(`customers/${customerId}/tokens`);
      if (!Array.isArray(result?.items) || !Number.isSafeInteger(result.count) || result.count !== result.items.length) {
        throw new Error('incomplete_mandate_token_evidence');
      }
      return result.items;
    },
    order: (orderId) => {
      if (!/^order_[a-zA-Z0-9]+$/.test(orderId || '')) throw new Error('invalid_order_id');
      return request(`orders/${orderId}`);
    },
    payment: (paymentId) => {
      if (!/^pay_[a-zA-Z0-9]+$/.test(paymentId || '')) throw new Error('invalid_payment_id');
      return request(`payments/${paymentId}`);
    },
    refundsForPayment: paymentId => fetchRefundsForPayment(request, paymentId),
    async disputesForPayment(paymentId) {
      if (!/^pay_[A-Za-z0-9]+$/.test(paymentId || '')) throw new Error('invalid_payment_id');
      const matches = [];
      const ids = new Set();
      for (let skip = 0; skip <= 500; skip += 100) {
        const page = await request(`disputes?count=100&skip=${skip}`);
        if (page?.entity !== 'collection' || !Array.isArray(page.items) ||
            ![page.items.length, String(page.items.length)].includes(page.count) ||
            typeof page.has_more !== 'boolean' || page.items.length > 100 ||
            (page.has_more && page.items.length !== 100) || ids.size + page.items.length > 500) {
          throw new Error('incomplete_dispute_evidence');
        }
        for (const dispute of page.items) {
          if (dispute?.entity !== 'dispute' || !/^disp_[A-Za-z0-9]+$/.test(dispute.id || '') ||
              !/^pay_[A-Za-z0-9]+$/.test(dispute.payment_id || '') || ids.has(dispute.id)) {
            throw new Error('incomplete_dispute_evidence');
          }
          ids.add(dispute.id);
          if (dispute.payment_id === paymentId) matches.push(dispute);
        }
        if (!page.has_more) return matches;
      }
      throw new Error('incomplete_dispute_evidence');
    },
    findOrdersByReceipt: async (receipt) => {
      if (!/^(?:[0-9a-f-]{36}|w[ar]_[0-9a-f]{32})$/i.test(receipt || '')) throw new Error('invalid_receipt');
      const matches = [];
      for (let skip = 0; skip <= 1000; skip += 100) {
        const page = await request(`orders?receipt=${encodeURIComponent(receipt)}&count=100&skip=${skip}`);
        if (!Array.isArray(page.items) || !Number.isSafeInteger(page.count) ||
            page.count !== page.items.length || page.items.length > 100)
          throw new Error('incomplete_order_evidence');
        for (const order of page.items) {
          if (order.receipt === receipt) matches.push(order);
        }
        if (page.items.length < 100) return matches;
        if (skip === 1000) throw new Error('order_search_truncated');
      }
      throw new Error('order_search_truncated');
    },
    paymentsForOrder: async (orderId) => {
      if (!/^order_[a-zA-Z0-9]+$/.test(orderId || '')) throw new Error('invalid_order_id');
      const result = await request(`orders/${orderId}/payments`);
      if (!Array.isArray(result.items) || !Number.isSafeInteger(result.count) ||
          result.count !== result.items.length) throw new Error('incomplete_payment_evidence');
      return result.items;
    },
    async reconcile(order, activate) {
      const result = await request(`orders/${encodeURIComponent(order.provider_order_id)}/payments`);
      if (!Array.isArray(result.items)) throw new Error('invalid_payment_provider_response');
      const payment = result.items.find(item => item.status === 'captured');
      if (!payment) return { status: 'pending' };
      verifyCapturedPayment(order, payment);
      if (payment.amount_refunded > 0) throw new Error('refunded_payment_requires_review');
      // Atomic database activation makes webhook/browser retries safe.
      const status = await activate(order, payment);
      return { status };
    }
  };
}
module.exports = { createBillingGateway };
