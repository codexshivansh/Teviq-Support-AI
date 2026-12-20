const datePattern = /^20[0-9]{2}-[0-9]{2}-[0-9]{2}$/;
const referencePattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const actorPattern = /^user_[A-Za-z0-9]+$/;
const amountPattern = /^(0|[1-9][0-9]{0,17})$/;
const aggregateAmountPattern = /^(0|[1-9][0-9]{0,33})$/;
const moneyFields = ["subtotalMinor", "taxMinor", "appliedCreditsMinor", "totalMinor"];
const requestFields = [
  "accountRef", "invoiceRef", "currency", "issuedOn", "periodFrom", "periodThrough",
  ...moneyFields, "documentRef", "documentSha256", "expectedRevision"
];
const dayMs = 86400000;
const supportedCurrency = currency => currency === "USD" || currency === "INR";

function day(value) {
  if (typeof value !== "string" || !datePattern.test(value)) return null;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? date.getTime() : null;
}

function validAmounts(row, pattern) {
  return moneyFields.every(field => typeof row[field] === "string" && pattern.test(row[field])) &&
    BigInt(row.subtotalMinor) + BigInt(row.taxMinor) - BigInt(row.appliedCreditsMinor) === BigInt(row.totalMinor);
}

function invoiceFields(raw, today) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { accountRef, invoiceRef, currency, issuedOn, periodFrom, periodThrough, subtotalMinor,
    taxMinor, appliedCreditsMinor, totalMinor, documentRef, documentSha256 } = raw;
  const issued = day(issuedOn);
  const start = day(periodFrom);
  const end = day(periodThrough);
  if (![accountRef, invoiceRef, documentRef].every(ref => typeof ref === "string" && referencePattern.test(ref)) ||
      typeof documentSha256 !== "string" || !digestPattern.test(documentSha256) || !supportedCurrency(currency) ||
      issued === null || start === null || end === null || issued > today || issued < start ||
      end < start || end - start > 366 * dayMs || !validAmounts(raw, amountPattern)) return null;
  return { accountRef, invoiceRef, currency, issuedOn, periodFrom, periodThrough, subtotalMinor,
    taxMinor, appliedCreditsMinor, totalMinor, documentRef, documentSha256 };
}

function readPayload(payload, from, through, today) {
  if (payload?.basis !== "operator_reviewed_account_invoices" || payload.from !== from || payload.through !== through ||
      !Number.isSafeInteger(payload.totalInvoices) || payload.totalInvoices < 0 ||
      !Array.isArray(payload.invoices) || payload.invoices.length !== Math.min(25, payload.totalInvoices) ||
      !Array.isArray(payload.currencies) || payload.currencies.length > 2) return null;

  const totals = new Map();
  let counted = 0;
  for (const row of payload.currencies) {
    if (!row || !supportedCurrency(row.currency) || totals.has(row.currency) ||
        !Number.isSafeInteger(row.invoices) || row.invoices < 1 || !validAmounts(row, aggregateAmountPattern)) return null;
    const { currency, invoices, subtotalMinor, taxMinor, appliedCreditsMinor, totalMinor } = row;
    totals.set(currency, { currency, invoices, subtotalMinor, taxMinor, appliedCreditsMinor, totalMinor });
    counted += invoices;
  }
  if (counted !== payload.totalInvoices) return null;

  const ids = new Set();
  const invoices = [];
  for (const row of payload.invoices) {
    const normalized = invoiceFields(row, today);
    if (!normalized || row.issuedOn < from || row.issuedOn > through || !totals.has(row.currency) ||
        typeof row.invoiceId !== "string" || !uuidPattern.test(row.invoiceId) || ids.has(row.invoiceId) ||
        !Number.isSafeInteger(row.revision) || row.revision < 1 ||
        typeof row.reviewedBy !== "string" || !actorPattern.test(row.reviewedBy) ||
        typeof row.reviewedAt !== "string" || !Number.isFinite(Date.parse(row.reviewedAt))) return null;
    ids.add(row.invoiceId);
    invoices.push({ ...normalized, invoiceId: row.invoiceId, revision: row.revision,
      reviewedBy: row.reviewedBy, reviewedAt: row.reviewedAt });
  }
  return { basis: payload.basis, from, through, totalInvoices: counted, currencies: [...totals.values()], invoices };
}


const brandPattern = /^[A-Za-z0-9_-]{1,200}$/;
const allocationAmountFields = ["subtotalMinor", "taxMinor", "creditsMinor"];
const allocationRequestFields = ["invoiceRevision", "expectedAllocationRevision", "archiveRef", "archiveSha256", "lines"];
const allocationConflictStatuses = new Set([
  "invoice_revision_conflict", "allocation_revision_conflict", "invoice_budget_exceeded", "archive_conflict"
]);

function isInteger(value, minimum) {
  return Number.isSafeInteger(value) && value >= minimum && value <= 2147483646;
}

function allocationAmounts(row, pattern, withTotal) {
  if (!row) return null;
  const fields = withTotal ? [...allocationAmountFields, "totalMinor"] : allocationAmountFields;
  if (fields.some(field => typeof row[field] !== "string" || !pattern.test(row[field]))) return null;
  const { subtotalMinor, taxMinor, creditsMinor, totalMinor } = row;
  const total = BigInt(subtotalMinor) + BigInt(taxMinor) - BigInt(creditsMinor);
  if (total < 0n || (withTotal ? total !== BigInt(totalMinor) :
    !amountPattern.test(total.toString()) || subtotalMinor === "0" && taxMinor === "0")) return null;
  return withTotal ? { subtotalMinor, taxMinor, creditsMinor, totalMinor } : { subtotalMinor, taxMinor, creditsMinor };
}

function allocationLines(rows, strict = false) {
  if (!Array.isArray(rows) || rows.length > 100) return null;
  const identities = new Set();
  const lines = [];
  for (const row of rows) {
    const amounts = allocationAmounts(row, amountPattern, false);
    if (!amounts || typeof row.brandId !== "string" || !brandPattern.test(row.brandId) ||
        typeof row.projectRef !== "string" || !referencePattern.test(row.projectRef) ||
        (strict && Object.keys(row).length !== 5)) return null;
    const key = row.brandId + ":" + row.projectRef;
    if (identities.has(key)) return null;
    identities.add(key);
    lines.push({ brandId: row.brandId, projectRef: row.projectRef, ...amounts });
  }
  return lines;
}

function allocationReport(data, invoiceId) {
  if (data?.invoiceId !== invoiceId || !isInteger(data.invoiceRevision, 1) ||
      !isInteger(data.allocationRevision, 0) || !supportedCurrency(data.currency)) return null;
  const lines = allocationLines(data.lines);
  const unallocated = allocationAmounts(data.unallocated, amountPattern, true);
  if (!lines || !unallocated ||
      (lines.length ? typeof data.scopeExpiresAt !== "string" || !Number.isFinite(Date.parse(data.scopeExpiresAt)) :
        data.scopeExpiresAt !== null)) return null;
  const { archiveRef, archiveSha256, reviewedAt, reviewedBy } = data;
  if (data.allocationRevision === 0) {
    if (lines.length || [archiveRef, archiveSha256, reviewedAt, reviewedBy].some(value => value !== null)) return null;
  } else if (typeof archiveRef !== "string" || !referencePattern.test(archiveRef) ||
      typeof archiveSha256 !== "string" || !digestPattern.test(archiveSha256) ||
      typeof reviewedBy !== "string" || !actorPattern.test(reviewedBy) ||
      typeof reviewedAt !== "string" || !Number.isFinite(Date.parse(reviewedAt))) return null;
  return { invoiceId, invoiceRevision: data.invoiceRevision, allocationRevision: data.allocationRevision,
    currency: data.currency, scopeExpiresAt: data.scopeExpiresAt, archiveRef, archiveSha256, reviewedAt, reviewedBy, lines, unallocated };
}

function workspaceCostReport(data, brandId, from, through) {
  if (data?.basis !== "reviewed_invoice_allocation" || data.brandId !== brandId || data.from !== from || data.through !== through ||
      typeof data.scopeExpiresAt !== "string" || !Number.isFinite(Date.parse(data.scopeExpiresAt)) ||
      !Array.isArray(data.currencies) || data.currencies.length > 2) return null;
  const seen = new Set();
  const currencies = [];
  for (const row of data.currencies) {
    const amounts = allocationAmounts(row, aggregateAmountPattern, true);
    if (!amounts || !supportedCurrency(row.currency) || seen.has(row.currency) ||
        !Number.isSafeInteger(row.invoices) || row.invoices < 1) return null;
    seen.add(row.currency);
    currencies.push({ currency: row.currency, invoices: row.invoices, ...amounts });
  }
  return { basis: data.basis, brandId, from, through, scopeExpiresAt: data.scopeExpiresAt, currencies };
}

function createGroqBillingEvidenceHandlers({ env, connect }) {
  const unavailable = res => res.status(503).json({ error: "platform_access_unavailable" });
  const denied = res => res.status(403).json({ error: "platform_owner_required" });
  const todayUtc = () => Math.floor(Date.now() / dayMs) * dayMs;
  const iso = time => new Date(time).toISOString().slice(0, 10);

  async function read(req, res) {
    if (req.platformTeamRole !== "platform_owner") return denied(res);
    const today = todayUtc();
    const from = req.query.from ?? iso(today - 29 * dayMs);
    const through = req.query.through ?? iso(today);
    const start = day(from);
    const end = day(through);
    if (start === null || end === null || end > today || end < start || end - start > 92 * dayMs) {
      return res.status(400).json({ error: "invalid_groq_billing_evidence_period" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("read_platform_groq_billing_evidence", {
        p_actor: req.auth.userId, p_from: from, p_through: through
      });
      if (error) return unavailable(res);
      if (data === null) return denied(res);
      const payload = readPayload(data, from, through, today);
      if (!payload) return unavailable(res);
      const role = await db.rpc("platform_team_role", { p_user_id: req.auth.userId });
      if (role.error) return unavailable(res);
      if (role.data !== "platform_owner") return denied(res);
      return res.json(payload);
    } catch {
      return unavailable(res);
    }
  }

  async function record(req, res) {
    // The router requires the existing fresh owner MFA gate on this handler.
    const normalized = invoiceFields(req.body, todayUtc());
    const expectedRevision = req.body?.expectedRevision ?? null;
    if (!normalized || Object.keys(req.body).some(field => !requestFields.includes(field)) ||
        (expectedRevision !== null && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 ||
          expectedRevision > 2147483646))) {
      return res.status(400).json({ error: "invalid_groq_billing_invoice" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("record_platform_groq_billing_invoice", {
        p_actor: req.auth.userId, p_account_ref: normalized.accountRef, p_invoice_ref: normalized.invoiceRef,
        p_currency: normalized.currency, p_issued_on: normalized.issuedOn, p_period_from: normalized.periodFrom,
        p_period_through: normalized.periodThrough, p_subtotal_minor: normalized.subtotalMinor,
        p_tax_minor: normalized.taxMinor, p_applied_credits_minor: normalized.appliedCreditsMinor,
        p_total_minor: normalized.totalMinor, p_document_ref: normalized.documentRef,
        p_document_sha256: normalized.documentSha256, p_expected_revision: expectedRevision
      });
      if (error) return unavailable(res);
      if (data === null) return denied(res);
      if (data?.status === "revision_conflict" || data?.status === "evidence_conflict") {
        return res.status(409).json({ error: "groq_billing_" + data.status });
      }
      if (!["recorded", "replayed"].includes(data?.status) || !Number.isSafeInteger(data?.revision) ||
          data.revision < 1 || typeof data.invoiceId !== "string" || !uuidPattern.test(data.invoiceId)) {
        return unavailable(res);
      }
      return res.status(data.status === "recorded" ? 201 : 200)
        .json({ status: data.status, invoiceId: data.invoiceId, revision: data.revision });
    } catch {
      return unavailable(res);
    }
  }

  async function deliverRoleChecked(req, res, db, payload) {
    const { data, error } = await db.rpc("platform_team_role", { p_user_id: req.auth.userId });
    if (error) return unavailable(res);
    if (data !== req.platformTeamRole || (payload.scopeExpiresAt && Date.parse(payload.scopeExpiresAt) <= Date.now())) {
      return res.status(403).json({ error: "platform_access_denied" });
    }
    return res.json(payload);
  }

  async function readAllocation(req, res) {
    if (req.platformTeamRole !== "platform_owner") return denied(res);
    const { invoiceId } = req.params;
    if (!uuidPattern.test(invoiceId)) return res.status(400).json({ error: "invalid_groq_invoice_id" });
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("read_groq_workspace_allocation_review", { p_actor: req.auth.userId, p_invoice: invoiceId });
      if (error) return unavailable(res);
      if (data === null) return res.status(403).json({ error: "platform_access_denied" });
      if (data?.status === "invoice_unavailable") return res.status(404).json({ error: "groq_invoice_unavailable" });
      const payload = allocationReport(data, invoiceId);
      if (!payload) return unavailable(res);
      return await deliverRoleChecked(req, res, db, payload);
    } catch {
      return unavailable(res);
    }
  }

  async function recordAllocation(req, res) {
    const { invoiceId } = req.params;
    if (!uuidPattern.test(invoiceId)) return res.status(400).json({ error: "invalid_groq_invoice_id" });
    const { invoiceRevision, expectedAllocationRevision, archiveRef, archiveSha256, lines: rawLines } = req.body ?? {};
    const lines = allocationLines(rawLines, true);
    if (!lines || !isInteger(invoiceRevision, 1) || !isInteger(expectedAllocationRevision, 0) ||
        typeof archiveRef !== "string" || !referencePattern.test(archiveRef) ||
        typeof archiveSha256 !== "string" || !digestPattern.test(archiveSha256) ||
        Object.keys(req.body).some(field => !allocationRequestFields.includes(field))) {
      return res.status(400).json({ error: "invalid_groq_allocation" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("record_groq_workspace_allocation", {
        p_actor: req.auth.userId, p_invoice: invoiceId, p_invoice_revision: invoiceRevision,
        p_expected_allocation_revision: expectedAllocationRevision, p_archive: archiveRef, p_sha256: archiveSha256, p_lines: lines
      });
      if (error) return unavailable(res);
      if (data === null) return res.status(403).json({ error: "platform_access_denied" });
      if (allocationConflictStatuses.has(data?.status)) return res.status(409).json({ error: "groq_" + data.status });
      if (data?.status === "empty_allocation") return res.status(400).json({ error: "invalid_groq_allocation" });
      if (data?.status === "invoice_unavailable") return res.status(404).json({ error: "groq_invoice_unavailable" });
      if (!["recorded", "replayed"].includes(data?.status) || !isInteger(data.allocationRevision, 1)) return unavailable(res);
      return res.status(data.status === "recorded" ? 201 : 200).json({
        status: data.status, invoiceId, invoiceRevision, allocationRevision: data.allocationRevision
      });
    } catch {
      return unavailable(res);
    }
  }

  async function readWorkspaceCost(req, res) {
    if (!["platform_owner", "cofounder_admin"].includes(req.platformTeamRole)) {
      return res.status(403).json({ error: "platform_access_denied" });
    }
    const { brandId } = req.params;
    if (!brandPattern.test(brandId)) return res.status(400).json({ error: "invalid_workspace_id" });
    const today = todayUtc();
    const from = req.query.from ?? iso(today - 29 * dayMs);
    const through = req.query.through ?? iso(today);
    const start = day(from);
    const end = day(through);
    if (start === null || end === null || end > today || end < start || end - start > 92 * dayMs) {
      return res.status(400).json({ error: "invalid_groq_billing_evidence_period" });
    }
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc("read_workspace_groq_billed_cost", {
        p_actor: req.auth.userId, p_brand: brandId, p_from: from, p_through: through
      });
      if (error) return unavailable(res);
      if (data === null) return res.status(403).json({ error: "platform_access_denied" });
      const payload = workspaceCostReport(data, brandId, from, through);
      if (!payload) return unavailable(res);
      return await deliverRoleChecked(req, res, db, payload);
    } catch {
      return unavailable(res);
    }
  }

  return { read, record, readAllocation, recordAllocation, readWorkspaceCost };
}

module.exports = { createGroqBillingEvidenceHandlers };
