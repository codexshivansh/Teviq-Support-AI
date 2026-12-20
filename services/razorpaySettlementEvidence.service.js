const pageSize = 1000;
const dayLimit = 10000;
const isoDate = /^20[0-9]{2}-[0-9]{2}-[0-9]{2}$/;
const transactionId = /^[A-Za-z0-9]{2,16}_[A-Za-z0-9]{1,100}$/;
const paymentId = /^pay_[A-Za-z0-9]{1,100}$/;
const refundId = /^rfnd_[A-Za-z0-9]{1,100}$/;
const settlementId = /^setl_[A-Za-z0-9]{1,100}$/;
const orderId = /^order_[A-Za-z0-9]{1,100}$/;
const currencyCode = /^[A-Z]{3}$/;
const kindPattern = /^[a-z][a-z0-9_]{0,39}$/;
const lastProviderEpoch = 4102444800; // 2100-01-01T00:00:00Z

function settlementReportDay(day, now = new Date()) {
  if (typeof day !== 'string' || !isoDate.test(day)) throw new Error('invalid_settlement_report_day');
  const parsed = new Date(day + 'T00:00:00Z');
  const todayInIndia = new Date(now.getTime() + 330 * 60000).toISOString().slice(0, 10);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day || day >= todayInIndia) {
    throw new Error('invalid_settlement_report_day');
  }
  return day;
}

function normalizeSettlementEntry(row) {
  const isMoney = value => Number.isSafeInteger(value) && value >= 0;
  const isEpoch = value => Number.isSafeInteger(value) && value > 0 && value < lastProviderEpoch;
  if (!row || typeof row !== 'object' || typeof row.entity_id !== 'string' || !transactionId.test(row.entity_id) ||
      typeof row.type !== 'string' || !kindPattern.test(row.type) ||
      (row.type === 'payment' && !paymentId.test(row.entity_id)) ||
      (row.type === 'refund' && !refundId.test(row.entity_id)) ||
      typeof row.currency !== 'string' || !currencyCode.test(row.currency) ||
      ![row.amount, row.credit, row.debit, row.fee, row.tax].every(isMoney) ||
      typeof row.on_hold !== 'boolean' || typeof row.settled !== 'boolean' || !isEpoch(row.created_at) ||
      (row.payment_id != null && (typeof row.payment_id !== 'string' || !paymentId.test(row.payment_id))) ||
      (row.order_id != null && (typeof row.order_id !== 'string' || !orderId.test(row.order_id))) ||
      (row.settlement_id != null && (typeof row.settlement_id !== 'string' || !settlementId.test(row.settlement_id))) ||
      (row.settled_at != null && (!isEpoch(row.settled_at) || row.settled_at < row.created_at)) ||
      (row.settled && (row.settlement_id == null || row.settled_at == null))) {
    throw new Error('invalid_settlement_recon_entry');
  }
  return {
    entryType: row.type, entityId: row.entity_id, currency: row.currency,
    amountMinor: String(row.amount), creditMinor: String(row.credit), debitMinor: String(row.debit),
    feeMinor: String(row.fee), taxMinor: String(row.tax), onHold: row.on_hold, settled: row.settled,
    createdAt: row.created_at, settledAt: row.settled_at ?? null, settlementId: row.settlement_id ?? null,
    paymentId: row.payment_id ?? null, orderId: row.order_id ?? null
  };
}

async function fetchRazorpaySettlementReport(request, reportDay) {
  const [year, month, day] = settlementReportDay(reportDay).split('-');
  async function fetchAll() {
    const entries = new Map();
    for (let skip = 0; skip <= dayLimit; skip += pageSize) {
      const query = new URLSearchParams({ year, month, day, count: String(pageSize), skip: String(skip) });
      const page = await request('settlements/recon/combined?' + query);
      if (page?.entity !== 'collection' || !Array.isArray(page.items) || !Number.isSafeInteger(page.count) ||
          page.count !== page.items.length || page.count > pageSize || skip + page.count > dayLimit) {
        throw new Error('incomplete_settlement_recon_report');
      }
      for (const evidence of page.items) {
        const entry = normalizeSettlementEntry(evidence);
        const key = [entry.entryType, entry.entityId, entry.settlementId ?? ''].join('/');
        if (entries.has(key)) throw new Error('duplicate_settlement_recon_entry');
        entries.set(key, entry);
      }
      if (page.count < pageSize) return [...entries.keys()].sort().map(key => entries.get(key));
    }
    throw new Error('incomplete_settlement_recon_report');
  }
  const entries = await fetchAll();
  // Razorpay offset pages have no common snapshot ID. Reject observed movement
  // across multi-page reads even when each individual page appears valid.
  if (entries.length >= pageSize && JSON.stringify(entries) !== JSON.stringify(await fetchAll())) {
    throw new Error('unstable_settlement_recon_report');
  }
  return entries;
}

module.exports = { settlementReportDay, fetchRazorpaySettlementReport };
