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

  return { read, record };
}

module.exports = { createGroqBillingEvidenceHandlers };
