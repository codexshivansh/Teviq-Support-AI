const pageSize = 20;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const utcTimestampPattern = /^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.([0-9]{1,6}))?(?:Z|\+00:00)$/;
const tokenStringPattern = /^(0|[1-9][0-9]{0,37})$/;
const priceVersionByCurrency = new Map([['INR', 'credit-recharge-inr-v2'], ['USD', 'credit-recharge-usd-v1']]);
const channels = new Set(['widget', 'whatsapp', 'instagram']);
const fundingModes = new Set(['prepaid_grace', 'paid_included', 'paid_included_prepaid']);
const statuses = new Set(['reserved', 'unknown']);
const holdFields = ['includedTokensHeld', 'prepaidTokensHeld', 'prepaidSubminorHeld', 'adjustedPrepaidTokensHeld'];

function timestampKey(value) {
  const match = typeof value === 'string' && utcTimestampPattern.exec(value);
  if (!match) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 19) !== match[1]) return null;
  // Retain all six PostgreSQL fractional digits when sorting or paging.
  return match[1] + (match[2] ?? '').padEnd(6, '0');
}

function parseRegionalReviewCursor(value, brandId) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,400}$/.test(value)) return null;
  const buffer = Buffer.from(value, 'base64url');
  if (buffer.toString('base64url') !== value) return null;
  const fields = buffer.toString('utf8').split('|');
  const [workspace, createdAt, id] = fields;
  if (fields.length !== 3 || workspace !== brandId || !timestampKey(createdAt) || !uuidPattern.test(id)) return null;
  return { createdAt, id };
}

function projectHoldFields(row, fields) {
  if (fields.some(field => typeof row[field] !== 'string' || !tokenStringPattern.test(row[field]))) {
    throw new Error('Invalid regional funding amounts');
  }
  return Object.fromEntries(fields.map(field => [field, row[field]]));
}

function projectRegionalReview(data, brandId, after) {
  if (!Array.isArray(data?.items) || data.items.length > pageSize + 1 ||
      !Array.isArray(data.totalsByCurrency) || data.totalsByCurrency.length > priceVersionByCurrency.size) {
    throw new Error('Invalid regional funded usage review');
  }
  const totals = new Set();
  const totalsByCurrency = data.totalsByCurrency.map(row => {
    const currency = row?.currency;
    if (!priceVersionByCurrency.has(currency) || totals.has(currency) || row.holdCount === '0') {
      throw new Error('Invalid regional funded usage totals');
    }
    totals.add(currency);
    return { currency, ...projectHoldFields(row, ['holdCount', ...holdFields]) };
  });
  let previous = after && timestampKey(after.createdAt) + after.id;
  const seen = new Set();
  const items = data.items.map(row => {
    const { id, createdAt, channel, fundingMode, status, currency, usagePriceVersion, maximumTokens,
      recordedTokens, outcomeUnknown, overCeiling, adjustmentBlocksReturn } = row || {};
    const timestamp = timestampKey(createdAt);
    const key = timestamp + id;
    if (typeof id !== 'string' || !uuidPattern.test(id) || !timestamp || seen.has(id) ||
        (previous && key <= previous) || !channels.has(channel) || !fundingModes.has(fundingMode) ||
        !statuses.has(status) || !totals.has(currency) || usagePriceVersion !== priceVersionByCurrency.get(currency) ||
        !Number.isSafeInteger(maximumTokens) || maximumTokens <= 0 ||
        (recordedTokens !== null && (!Number.isSafeInteger(recordedTokens) || recordedTokens < 0)) ||
        [outcomeUnknown, overCeiling, adjustmentBlocksReturn].some(value => typeof value !== 'boolean')) {
      throw new Error('Invalid regional funded usage row');
    }
    previous = key;
    seen.add(id);
    return { id, createdAt, channel, fundingMode, status, currency, usagePriceVersion, maximumTokens,
      ...projectHoldFields(row, holdFields), recordedTokens, outcomeUnknown, overCeiling, adjustmentBlocksReturn };
  }).slice(0, pageSize);
  const last = items.at(-1);
  const next = data.items.length > pageSize
    ? Buffer.from(`${brandId}|${last.createdAt}|${last.id}`).toString('base64url')
    : null;
  return { items, totalsByCurrency, next };
}

async function regionalReviewRpc(db, actor, brandId, after, checkOnly) {
  const { data, error } = await db.rpc('read_platform_regional_funded_usage_review', {
    p_actor: actor, p_brand: brandId, p_after_at: after?.createdAt ?? null,
    p_after_id: after?.id ?? null, p_check_only: checkOnly
  });
  if (error) throw error;
  return data;
}

async function readRegionalFundedUsageReview(db, actor, brandId, after) {
  const data = await regionalReviewRpc(db, actor, brandId, after, false);
  return data === null ? null : projectRegionalReview(data, brandId, after);
}

async function revalidateRegionalFundedUsageReview(db, actor, brandId) {
  const expiresAt = await regionalReviewRpc(db, actor, brandId, null, true);
  if (expiresAt === null) return false;
  if (!timestampKey(expiresAt)) throw new Error('Invalid regional funded usage authority');
  return Date.parse(expiresAt) > Date.now();
}

module.exports = { parseRegionalReviewCursor, readRegionalFundedUsageReview, revalidateRegionalFundedUsageReview };
