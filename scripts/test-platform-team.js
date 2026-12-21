const express = require("express");
const { once } = require("node:events");
const { createPlatformTeamRouter } = require("../routes/platformTeam.routes");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { requirePlatformTeam, requirePlatformBillingAuthority } = require("../middleware/platformTeam.middleware");

async function main() {
  const env = {
    NODE_ENV: "test",
    PLATFORM_TEAM_STAGING_ENABLED: "true",
    AI_FUNDED_USAGE_ENABLED: "true",
    AI_WALLET_FOUNDATION_ENABLED: "true",
    CLERK_SECRET_KEY: "sk_test_fixture",
    SUPABASE_URL: "http://127.0.0.1:54321",
    SUPABASE_SERVICE_ROLE_KEY: "fixture",
    ISOLATED_TEST_DASHBOARD_URL: "https://staging.example"
  };
  const claims = { sub: "actor", sid: "session", azp: env.ISOLATED_TEST_DASHBOARD_URL, fva: [0, 0] };
  let role = "technical_admin";
  let status = "active";
  let sessionReads = 0;
  const middleware = requirePlatformTeam({
    env,
    connect: () => ({
      rpc(name, args) {
        assert.equal(name, "platform_team_role");
        assert.deepEqual(args, { p_user_id: "actor" });
        return { data: role };
      }
    }),
    loadSession: async (id) => {
      sessionReads++;
      return { id, userId: "actor", status };
    }
  });

  async function invoke(claimOverrides = {}) {
    const req = { auth: { userId: "actor", sessionId: "session", sessionType: "clerk",
      claims: { ...claims, ...claimOverrides } } };
    const res = {
      set() {},
      status(code) { this.code = code; return this; },
      json(body) { this.body = body; }
    };
    await middleware(req, res, () => { res.code = 200; });
    return { code: res.code, role: req.platformTeamRole, error: res.body?.error };
  }

  assert.deepEqual(await invoke(), { code: 200, role: "technical_admin", error: undefined });
  assert.equal((await invoke({ fva: [0, -1] })).error, "platform_mfa_required");
  assert.equal((await invoke({ azp: "https://other.example" })).code, 403);
  assert.equal((await invoke({ act: { sub: "other" } })).code, 403);
  assert.equal(sessionReads, 1);
  for (const invalidRole of [null, "workspace_owner", { role: "platform_owner" }]) {
    role = invalidRole;
    assert.deepEqual(await invoke(), { code: 403, role: undefined, error: "platform_access_denied" });
  }
  assert.equal(sessionReads, 1);
  role = "technical_admin";
  status = "revoked";
  assert.equal((await invoke()).code, 403);
  env.NODE_ENV = "production";
  assert.equal((await invoke()).code, 404);

  env.NODE_ENV = "test";
  const checkBilling = requirePlatformBillingAuthority({
    env,
    connect: () => ({ rpc: async () => ({ data: role }) }),
    loadSession: async id => ({ id, userId: "actor", status }),
    legacyAccess: (_req, res) => res.status(202).json({})
  });
  async function invokeBilling(method, ages = [0, 0]) {
    const req = { method, auth: { userId: "actor", sessionType: "clerk", sessionId: "session",
      claims: { ...claims, fva: ages, iat: Math.floor(Date.now() / 1000) } } };
    const res = {
      set() {},
      status(code) { this.code = code; return this; },
      json(body) { this.body = body; }
    };
    await checkBilling(req, res, () => { res.code = 200; });
    return [res.code, res.body?.error];
  }
  status = "active";
  for (const candidate of ["support_staff", "operations_manager", "technical_admin", "cofounder_admin"]) {
    role = candidate;
    assert.deepEqual(await invokeBilling("GET"), [403, "platform_owner_required"]);
  }
  role = "platform_owner";
  assert.deepEqual(await invokeBilling("GET", [20, 20]), [200, undefined]);
  assert.deepEqual(await invokeBilling("POST", [20, 20]), [403, "platform_reverification_required"]);
  assert.deepEqual(await invokeBilling("POST"), [200, undefined]);
  status = "revoked";
  assert.deepEqual(await invokeBilling("GET"), [403, "platform_access_denied"]);
  env.PLATFORM_TEAM_STAGING_ENABLED = "false";
  assert.deepEqual(await invokeBilling("GET"), [202, undefined]);
  env.PLATFORM_TEAM_STAGING_ENABLED = "true";

  const app = express();
  app.use(express.json());
  let httpRole = "support_staff";
  let age = 0;
  const refundId = "19dfe492-4554-465f-85fb-e2c5c711b8ce";
  const refundGrantId = "20dfe492-4554-465f-85fb-e2c5c711b8ce";
  const refundExpiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
  const futureScopeExpiry = new Date(Date.now() + 60 * 60_000).toISOString();
  let refundAllowed = false;
  let refundTargetMissing = false;
  let addressStatus = "verified";
  let retryStatus = "queued";
  let mfaReads = 0;
  let removeDuringMfaRead = false;
  let targetMemberStatus = "active";
  const refreshedExpiry = "2030-01-01T02:00:00.123456+00:00";
  let verifiedWorkspaceGrants = [{ brandId: "assigned", expiresAt: refreshedExpiry, privateLabel: "fixture-secret" }];
  let permissionOptions = { restricted: ["onboarding"], eligible: ["onboarding", "subscription_support", "support_activity"] };
  app.use((req, _res, next) => {
    req.auth = { userId: "actor", sessionId: "session", sessionType: "clerk", claims: { ...claims, fva: [age, age], iat: Math.floor(Date.now() / 1000) } };
    next();
  });
  const actorLookups = [];
  const emptyGroqCost = {
    currency: "USD", basis: "groq_on_demand_list", totalRequests: 0, pricedRequests: 0, rangedRequests: 0,
    unpricedRequests: 0, zeroTokenRequests: 0, lowerPicoUsd: null, upperPicoUsd: null
  };
  const groqListCost = { ...emptyGroqCost, totalRequests: 5, pricedRequests: 2, rangedRequests: 1,
    unpricedRequests: 2, zeroTokenRequests: 1, lowerPicoUsd: "90071992547409931", upperPicoUsd: "90071992547409932" };
  const indiaToday = Math.floor((Date.now() + 330 * 60000) / 86400000) * 86400000;
  const settlementRow = { currency: "INR", matchedEntries: 2, creditMinor: "900719925474099301",
    debitMinor: "1050", feeMinor: "2900", taxMinor: "522" };
  const settlementWindow = { mode: "test", from: new Date(indiaToday - 30 * 86400000).toISOString().slice(0, 10),
    through: new Date(indiaToday - 86400000).toISOString().slice(0, 10) };
  const emptySettlement = { ...settlementWindow, subscriptions: [], prepaidWallet: [] };
  const razorpaySettlement = { ...emptySettlement, subscriptions: [settlementRow] };
  const financePortfolio = {
    groqListCost, razorpaySettlement,
    currency: "INR", asOf: new Date().toISOString(), scopeExpiresAt: new Date(Date.now() + 600000).toISOString(),
    scopedWorkspaces: 3, paidWorkspaces: 2, renewableWorkspaces: 1, mrrPaise: "199900", arrPaise: "2398800",
    chargesPaise: "99900", refundsPaise: "120000", netPostedPaise: "-20100"
  };
  let portfolioResponse = { ...financePortfolio, workspaceIds: ["fixture-secret"],
    groqListCost: { ...groqListCost, providerReceipt: "fixture-secret" },
    razorpaySettlement: { ...razorpaySettlement, subscriptions: [{ ...settlementRow, providerId: "fixture-secret" }] } };

  const invoiceDate = new Date().toISOString().slice(0, 10);
  const reviewedInvoice = {
    accountRef: "qa-groq-account", invoiceRef: "invoice-25", currency: "USD", issuedOn: invoiceDate,
    periodFrom: invoiceDate, periodThrough: invoiceDate, subtotalMinor: "90071992547409932",
    taxMinor: "3", appliedCreditsMinor: "4", totalMinor: "90071992547409931",
    documentRef: "finance-archive-25", documentSha256: "a".repeat(64)
  };
  const invoiceId = "612ff868-7467-4f6e-9ae0-000000000031";
  const invoiceResponse = {
    basis: "operator_reviewed_account_invoices", from: invoiceDate, through: invoiceDate, totalInvoices: 1,
    currencies: [{ currency: "USD", invoices: 1, subtotalMinor: reviewedInvoice.subtotalMinor,
      taxMinor: "3", appliedCreditsMinor: "4", totalMinor: reviewedInvoice.totalMinor }],
    invoices: [{ ...reviewedInvoice, invoiceId, revision: 1, reviewedBy: "user_QaBillingReviewer",
      reviewedAt: new Date().toISOString() }]
  };
  let invoiceRead = { ...invoiceResponse, privateAccountData: "fixture-secret",
    invoices: invoiceResponse.invoices.map(invoice => ({ ...invoice, rawFile: "fixture-secret" })) };
  let invoiceWrite = { invoiceId, revision: 1, status: "recorded", rawFile: "fixture-secret" };
  let removeDuringInvoiceRead = false;
  const inviteExpiry = new Date(Date.now() + 3600000).toISOString();
  const delegationId = "e9bc277b-6a24-4b45-81a7-2ee8456af848";
  const grantShape = { id: delegationId, role: "support_staff", expiresAt: inviteExpiry, grantedBy: "user_QaOwner",
    grantedAt: new Date().toISOString(), revokedAt: null, revokedBy: null, reason: null };
  let delegatedPermissions = [];

  const allocationLine = { brandId: "assigned", projectRef: "qa-project", subtotalMinor: "90071992547409932",
    taxMinor: "3", creditsMinor: "4" };
  const allocationSource = { archiveRef: "qa-cost-archive", archiveSha256: "b".repeat(64) };
  const allocationRequest = { invoiceRevision: 1, expectedAllocationRevision: 0, ...allocationSource, lines: [allocationLine] };
  const grantExpiry = new Date(Date.now() + 600000).toISOString();
  const allocationReview = { invoiceId, invoiceRevision: 1, allocationRevision: 1, currency: "USD",
    scopeExpiresAt: grantExpiry, ...allocationSource, reviewedBy: "user_QaReviewer", reviewedAt: new Date().toISOString(),
    lines: [allocationLine], unallocated: { subtotalMinor: "0", taxMinor: "0", creditsMinor: "0", totalMinor: "0" } };
  const { subtotalMinor, taxMinor, creditsMinor } = allocationLine;
  const workspaceCost = { basis: "reviewed_invoice_allocation", brandId: "assigned", from: invoiceDate, through: invoiceDate,
    scopeExpiresAt: grantExpiry, currencies: [{ currency: "USD", invoices: 1, subtotalMinor, taxMinor, creditsMinor, totalMinor: "90071992547409931" }] };
  let allocationStatus = "recorded";
  let workspaceCostAllowed = true;
  let demoteWhileReadingCost = false;

  const reviewTimestamp = "2026-12-19T08:15:20.123456+00:00";
  const reviewId = index => `612ff868-7467-4f6e-9ae0-${String(index).padStart(12, "0")}`;
  app.use(createPlatformTeamRouter({
    env,
    getClerkUser: async id => {
      if (id === "user_target") {
        mfaReads++;
        if (removeDuringMfaRead) targetMemberStatus = "removed";
        return { id, twoFactorEnabled: true, emailAddresses: [{ emailAddress: "private@example.invalid" }] };
      }
      return { id, emailAddresses: [
        { emailAddress: " Invitee@example.invalid ", verification: { status: addressStatus } }
      ] };
    },
    loadSession: async id => ({ id, userId: "actor", status: "active" }),
    connect: () => ({ rpc(name, args) {
      actorLookups.push({ name, args });
      if (name === "refresh_platform_workspace_grant_expiry") {
        return { abortSignal: () => ({ data: verifiedWorkspaceGrants }) };
      }
      if (name === "list_platform_workspace_read_restrictions") return { data: permissionOptions };
      if (name === "set_platform_workspace_read_restriction") return { data: args.p_permission === "onboarding" };
      if (name === "retry_platform_workspace_reply") {
        return { data: args.p_brand_id === "assigned" ? retryStatus : "denied" };
      }
      if (name === "platform_workspace_assistant_settings") {
        if (args.p_brand_id !== "assigned") return { data: null };
        if (args.p_expected_version !== undefined && args.p_expected_version !== 3) {
          return { data: { status: "conflict" } };
        }
        return { data: { status: "ok", brandId: "assigned", replyTone: args.p_reply_tone || "default",
          salesLanguage: args.p_sales_language || "English", version: args.p_expected_version === undefined ? 3 : 4,
          providerSecret: "fixture-secret" } };
      }
      if (name === "read_platform_groq_billing_evidence") {
        if (removeDuringInvoiceRead) httpRole = "cofounder_admin";
        return { data: invoiceRead };
      }
      if (name === "record_platform_groq_billing_invoice") return { data: invoiceWrite };
      if (name === "record_groq_workspace_allocation") return { data: { status: allocationStatus, allocationRevision: 1 } };
      if (name === "read_groq_workspace_allocation_review") return { data: { ...allocationReview, rawDocument: "fixture-secret",
        lines: [{ ...allocationLine, rawProviderLine: "fixture-secret" }] } };
      if (name === "read_workspace_groq_billed_cost") {
        if (demoteWhileReadingCost) httpRole = "support_staff";
        return { data: workspaceCostAllowed && args.p_brand === "assigned" ? { ...workspaceCost, foreign: "fixture-secret" } : null };
      }

      if (name === "read_platform_wallet_refund_delegation") return { data: {
        eligible: true, delegationId: null, expiresAt: refundExpiresAt, grantedAt: null, grantedBy: null,
        originalProviderReference: "fixture-private"
      } };
      if (name === "set_platform_wallet_refund_delegation") {
        refundAllowed = args.p_allowed;
        return { data: true };
      }
      if (name === "read_scoped_wallet_refund_target") return { data: !refundAllowed ? null :
        refundTargetMissing ? { status: "not_found" } : {
          delegationId: refundGrantId, expiresAt: refundExpiresAt, rechargeId: refundId, brandId: "assigned",
          totalPaise: "11800", currency: "INR", refundReversed: true, reviewRequired: false,
          providerPaymentId: "pay_PrivateFixture", providerOrderId: "order_PrivateFixture"
        }
      };
      if (name === "read_platform_subscription_portfolio") return { data: portfolioResponse };
      if (name === "read_platform_subscription_financial_summary") {
        return { data: args.p_brand_id === "assigned" ? {
          brandId: "assigned", currency: "INR", chargesPaise: "123400", refundsPaise: "200",
          netPostedPaise: "123200", invoiceId: "fixture-secret"
        } : args.p_brand_id === "inconsistent" ? {
          brandId: "inconsistent", currency: "INR", chargesPaise: "123400", refundsPaise: "200",
          netPostedPaise: "1"
        } : null };
      }
      if (name === "read_platform_wallet_ledger") {
        if (args.p_brand_id === "credit-ledger-unreconciled") {
          return { data: null, error: { message: "inconsistent_purchased_credit_ledger" } };
        }
        if (!["assigned", "inconsistent", "credit-ledger", "credit-ledger-invalid", "credit-ledger-expired", "credit-ledger-wrong-review"]
          .includes(args.p_brand_id)) return { data: null };
        const credit = args.p_brand_id.startsWith("credit-ledger") ? {
          scopeExpiresAt: args.p_brand_id === "credit-ledger-expired" ? "2000-01-01T00:00:00Z" : futureScopeExpiry,
          purchasedCredit: {
            purchasedUnits: "9007199254740999", refundedUnits: "1",
            usedUnits: args.p_brand_id === "credit-ledger-invalid" ? "1" : "2",
            availableUnits: "9007199254740993", reviewUnits: "2", heldUnits: "1",
            purchaseFundingUnderReview: args.p_brand_id !== "credit-ledger-wrong-review", rawReceipt: "fixture-secret"
          }
        } : {};
        return { data: { brandId: args.p_brand_id, currency: "INR", availableSubpaise: "9007199254740993",
          reservedSubpaise: args.p_brand_id === "inconsistent" ? "-1" : "233001",
          depositsSubpaise: "10009007199254740995", usageSubpaise: "-260009", refundsSubpaise: "-81001",
          correctionsSubpaise: "55006", reference: "fixture-secret", ...credit } };
      }
      if (name === "read_platform_funded_usage_review") {
        if (args.p_brand_id === "inconsistent") return { data: [{ id: "bad" }] };
        if (args.p_brand_id !== "assigned") return { data: null };
        const row = index => ({
          id: reviewId(index), createdAt: reviewTimestamp, channel: "instagram", status: "unknown",
          maximumTokens: 3880, includedTokensHeld: 2880, prepaidSubpaiseHeld: "9007199254740993",
          receipt: index === 21 ? {
            requestId: "rq_fixture", completionId: null, httpStatus: 200, recordedTokens: 180, raw: "fixture-secret"
          } : null,
          model: "fixture-secret"
        });
        return { data: args.p_after_id ? [row(21)] : Array.from({ length: 21 }, (_, index) => row(index + 1)) };
      }
      if (name === "read_platform_workspace_setup_status") {
        return { data: args.p_brand_id === "assigned" ? {
          brandId: "assigned", name: "Assigned", scopeExpiresAt: "2030-01-01T00:00:00Z",
          websiteInstallationConfirmed: true, whatsappConnected: false, instagramConnected: true,
          shopifyStatus: "error",
          shopDomain: "fixture-secret",
          inboxReview: { whatsapp: false, instagram: true, hidden: "fixture-secret" },
          subscriptionSupport: "review_required",
          supportActivity: { conversations: 4, humanReplies: 2, escalatedTurns: 1, hidden: "fixture-secret" },
          onboarding: { playgroundConfirmed: true, liveMessageConfirmed: false, hidden: "fixture-secret" },
          providerCredential: "fixture-secret"
        } : null };
      }
      if (name === "read_platform_invitation_permissions") return { data: delegatedPermissions };
      if (name === "grant_platform_invitation_delegation") return { data: delegationId };
      if (name === "list_platform_invitation_delegations") return { data: [{ ...grantShape, secret: "fixture-secret" }] };
      if (name === "revoke_platform_invitation_delegation") return { data: args.p_member === "user_QaCofounder" };
      if (name === "reserve_platform_team_invitation") return { data: "0520c8fb-208d-4460-a204-53179f9c67a3" };
      if (name === "list_platform_team_invitations") return { data: [{ invitationId: args.p_after, status: "pending" }] };
      if (name === "accept_platform_team_invitation" || name === "revoke_platform_team_invitation") return { data: true };
      if (name === "grant_platform_team_workspace_scope") return { data: "0520c8fb-208d-4460-a204-53179f9c67a3" };
      if (name === "revoke_platform_team_workspace_scope") return { data: true };
      if (name === "update_platform_team_member") return { data: true };
      if (name === "request_platform_team_owner_transfer") {
        return { data: "0520c8fb-208d-4460-a204-53179f9c67a3" };
      }
      if (name === "accept_platform_team_owner_transfer") return { data: true };
      if (name === "list_platform_team_owner_transfers") return { data: [{ direction: "incoming" }] };
      if (name === "list_platform_workspace_grants") {
        return { data: httpRole === "platform_owner" ? [{ scopeId: args.p_after }] : null };
      }
      if (name === "list_platform_team_audit") {
        return { data: [{ action: "workspace.scope.revoked" }] };
      }
      if (name === "read_platform_team_member_counts") {
        return { data: httpRole === "platform_owner" ? { active: 55, suspended: 2, removed: 1 } : null };
      }
      if (name === "filter_platform_team_members") {
        if (["user_target", "user_missing"].includes(args.p_user_prefix)) {
          assert.deepEqual(args, { p_actor: "actor", p_after_user: null, p_role: null,
            p_status: null, p_user_prefix: args.p_user_prefix });
          return { data: args.p_user_prefix === "user_target"
            ? [{ userId: "user_target", status: targetMemberStatus }]
            : [{ userId: "user_missingSuffix", status: "active" }] };
        }
        assert.equal(args.p_role, "support_staff");
        assert.equal(args.p_status, "active");
        assert.equal(args.p_user_prefix, "user_");
        assert.equal(args.p_after_user, "user_prior");
        return { data: httpRole === "platform_owner"
          ? Array.from({ length: 51 }, (_, index) => ({ userId: `user_${index}` }))
          : null };
      }
      if (name === "list_platform_team_members") return { data: httpRole === "platform_owner" ? [] : null };
      return { data: name === "platform_team_role"
        ? httpRole : [{ brandId: "assigned", name: "Assigned" }] };
    } })
  }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const originalWalletEnv = { ...env };
    Object.assign(env, { NODE_ENV: "staging", SUPABASE_URL: "https://eqhuiejxacgjmgrbubgw.supabase.co",
      ISOLATED_TEST_SUPABASE_URL: "https://eqhuiejxacgjmgrbubgw.supabase.co",
      PRODUCTION_SUPABASE_URL: "https://apiqffvbwumuwgiutexr.supabase.co", BILLING_TEST_ENABLED: "true",
      WALLET_RECHARGE_TEST_ENABLED: "true", WALLET_RECHARGE_TEST_BRAND: "assigned",
      RAZORPAY_KEY_ID: "rzp_test_fixture", RAZORPAY_KEY_SECRET: "fixture" });
    const refundBase = `${base}/workspaces/assigned`;
    const refundScopeId = "66cbceaa-d106-466c-9172-eb3f8bd93843";
    const refundGrant = `${base}/workspace-scopes/${refundScopeId}/wallet-refund-delegation`;
    const setRefundGrant = allowed => fetch(refundGrant, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ allowed })
    });
    const refundLookup = `${refundBase}/wallet-refunds/lookup?reference=${refundId}`;
    const reconcile = body => fetch(`${refundBase}/wallet-refunds/${refundId}/reconcile`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {})
    });
    assert.equal((await fetch(refundGrant)).status, 403);
    assert.equal((await fetch(refundLookup)).status, 403);
    httpRole = "cofounder_admin";
    assert.equal((await setRefundGrant(true)).status, 403);
    assert.equal((await fetch(refundLookup)).status, 403);
    httpRole = "platform_owner";
    assert.deepEqual(await (await fetch(refundGrant)).json(), {
      eligible: true, granted: false, expiresAt: refundExpiresAt, grantedBy: null, grantedAt: null
    });
    age = 20;
    assert.equal((await setRefundGrant(true)).status, 403);
    age = 0;
    assert.equal((await setRefundGrant(true)).status, 204);
    assert.deepEqual(actorLookups.at(-1), { name: "set_platform_wallet_refund_delegation",
      args: { p_actor: "actor", p_scope: refundScopeId, p_brand: "assigned", p_allowed: true } });
    httpRole = "cofounder_admin";
    const refund = await fetch(refundLookup);
    assert.equal(refund.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await refund.json(), { rechargeId: refundId, totalPaise: "11800", currency: "INR",
      refundReversed: true, reviewRequired: false, expiresAt: refundExpiresAt });
    assert.equal((await fetch(refundLookup.replace("/assigned/", "/foreign/"))).status, 404);
    refundTargetMissing = true;
    assert.equal((await fetch(refundLookup)).status, 404);
    refundTargetMissing = false;
    assert.equal((await reconcile({ actor: "spoofed" })).status, 400);
    age = 20;
    assert.equal((await reconcile()).status, 403);
    age = 0;
    assert.deepEqual(await (await reconcile()).json(), { status: "already_reversed" });
    assert.deepEqual(actorLookups.at(-1), { name: "read_scoped_wallet_refund_target",
      args: { p_actor: "actor", p_brand: "assigned", p_reference: null, p_delegation: refundGrantId } });
    httpRole = "platform_owner";
    assert.equal((await setRefundGrant(false)).status, 204);
    httpRole = "cofounder_admin";
    assert.equal((await reconcile()).status, 403);
    for (const key of Object.keys(env)) if (!(key in originalWalletEnv)) delete env[key];
    Object.assign(env, originalWalletEnv);
    httpRole = "support_staff";
    const retry = (brand = "assigned", event = "11", confirmed = true) =>
      fetch(`${base}/workspaces/${brand}/delivery-review/${event}/retry`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ actor: "spoofed", reason: " Confirmed missing in provider history. ", confirmedNotDelivered: confirmed })
      });
    assert.equal((await retry()).status, 403);
    httpRole = "platform_owner";
    age = 10;
    assert.equal((await retry()).status, 403);
    age = 0;
    assert.equal((await retry("assigned", "9223372036854775808")).status, 400);
    assert.equal((await retry("assigned", "11", false)).status, 400);
    assert.equal((await retry("unassigned")).status, 403);
    const accepted = await retry();
    assert.equal(accepted.status, 202);
    assert.deepEqual(await accepted.json(), { status: "queued" });
    assert.deepEqual(actorLookups.at(-1), { name: "retry_platform_workspace_reply", args: {
      p_actor: "actor", p_brand_id: "assigned", p_event_id: "11", p_reason: "Confirmed missing in provider history."
    } });
    retryStatus = "state_changed";
    assert.equal((await retry()).status, 409);
    httpRole = "support_staff";
    const memberMfa = id => fetch(`${base}/members/${id}/mfa`);
    assert.equal((await memberMfa("user_target")).status, 403);
    assert.equal(mfaReads, 0);
    httpRole = "platform_owner";
    assert.equal((await memberMfa("user_missing")).status, 403);
    age = 10;
    assert.equal((await memberMfa("user_target")).status, 403);
    assert.equal(mfaReads, 0);
    age = 0;
    env.CLERK_SECRET_KEY = "sk_live_fixture";
    assert.equal((await memberMfa("user_target")).status, 503);
    assert.equal(mfaReads, 0);
    env.CLERK_SECRET_KEY = "sk_test_fixture";
    const mfa = await memberMfa("user_target");
    assert.equal(mfa.status, 200);
    assert.equal(mfa.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await mfa.json(), { enrolled: true });
    removeDuringMfaRead = true;
    assert.equal((await memberMfa("user_target")).status, 403);
    assert.equal(mfaReads, 2);
    httpRole = "support_staff";
    const permissionScopeId = "0520c8fb-208d-4460-a204-53179f9c67a3";
    const permissions = `${base}/workspace-scopes/${permissionScopeId}/permissions`;
    const update = (permission, restricted) => fetch(`${permissions}/${permission}`, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ restricted, userId: "spoofed" })
    });
    assert.equal((await fetch(permissions)).status, 403);
    assert.equal((await update("onboarding", true)).status, 403);
    httpRole = "platform_owner";
    const optionsResponse = await fetch(permissions);
    assert.equal(optionsResponse.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await optionsResponse.json(), permissionOptions);
    assert.deepEqual(actorLookups.at(-1), {
      name: "list_platform_workspace_read_restrictions",
      args: { p_actor: "actor", p_scope_id: permissionScopeId }
    });
    permissionOptions = null;
    assert.equal((await fetch(permissions)).status, 403);
    permissionOptions = { restricted: [], eligible: ["refunds"] };
    assert.equal((await fetch(permissions)).status, 503);
    age = 10;
    assert.equal((await update("onboarding", true)).status, 403);
    age = 0;
    assert.equal((await update("refunds", false)).status, 400);
    assert.equal((await update("onboarding", "true")).status, 400);
    assert.equal((await update("inbox_review", true)).status, 403);
    assert.equal((await update("onboarding", false)).status, 204);
    assert.deepEqual(actorLookups.at(-1), {
      name: "set_platform_workspace_read_restriction",
      args: { p_actor: "actor", p_scope_id: permissionScopeId, p_permission: "onboarding", p_restricted: false }
    });
    httpRole = "support_staff";
    const response = await fetch(`${base}/workspaces?after=prior&userId=spoofed`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await response.json(), { workspaces: [{ brandId: "assigned", name: "Assigned" }], next: null });
    assert.deepEqual(actorLookups.at(-1), {
      name: "list_platform_team_workspace_scopes",
      args: { p_user_id: "actor", p_after_brand: "prior" }
    });
    assert.equal((await fetch(`${base}/workspaces?after=a&after=b`)).status, 400);
    const validateDirectory = brandIds => fetch(`${base}/workspaces/revalidate`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brandIds, actor: "spoofed" })
    });
    const validated = await validateDirectory(["assigned", "another-workspace", "assigned"]);
    assert.equal(validated.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await validated.json(), {
      brandIds: ["assigned"], grants: [{ brandId: "assigned", expiresAt: refreshedExpiry }]
    });
    assert.deepEqual(actorLookups.at(-1), {
      name: "refresh_platform_workspace_grant_expiry",
      args: { p_actor: "actor", p_brand_ids: ["assigned", "another-workspace"] }
    });
    for (const malformed of [[], "assigned", ["bad/value"], Array(51).fill("assigned")]) {
      assert.equal((await validateDirectory(malformed)).status, 400);
    }
    for (const invalid of [
      [{ brandId: "unexpected", expiresAt: refreshedExpiry }],
      [{ brandId: "assigned", expiresAt: "invalid" }],
      Array(2).fill({ brandId: "assigned", expiresAt: refreshedExpiry })
    ]) {
      verifiedWorkspaceGrants = invalid;
      assert.equal((await validateDirectory(["assigned", "another-workspace"])).status, 503);
    }
    verifiedWorkspaceGrants = null;
    assert.equal((await validateDirectory(["assigned"])).status, 403);
    const setup = await fetch(`${base}/workspaces/assigned/setup?actor=spoofed`);
    assert.equal(setup.status, 200);
    assert.equal(setup.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await setup.json(), {
      brandId: "assigned", name: "Assigned", scopeExpiresAt: "2030-01-01T00:00:00Z",
      websiteInstallationConfirmed: true, whatsappConnected: false, instagramConnected: true
    });
    assert.deepEqual(actorLookups.at(-1), {
      name: "read_platform_workspace_setup_status", args: { p_actor: "actor", p_brand_id: "assigned" }
    });
    assert.equal((await fetch(`${base}/workspaces/unassigned/setup`)).status, 403);
    httpRole = "technical_admin";
    const diagnostics = await (await fetch(`${base}/workspaces/assigned/setup`)).json();
    assert.equal(diagnostics.shopifyStatus, "error");
    assert.deepEqual(diagnostics.inboxReview, { whatsapp: false, instagram: true });
    assert.equal(JSON.stringify(diagnostics).includes("fixture-secret"), false);
    assert.equal(diagnostics.onboarding, undefined);
    assert.equal(diagnostics.subscriptionSupport, undefined);
    assert.equal(diagnostics.supportActivity, undefined);
    httpRole = "operations_manager";
    const operations = await (await fetch(`${base}/workspaces/assigned/setup`)).json();
    assert.deepEqual(operations.onboarding, { playgroundConfirmed: true, liveMessageConfirmed: false });
    assert.equal(operations.shopifyStatus, undefined);
    assert.equal(operations.inboxReview, undefined);
    assert.equal(operations.subscriptionSupport, "review_required");
    assert.deepEqual(operations.supportActivity, { conversations: 4, humanReplies: 2, escalatedTurns: 1 });
    assert.equal(JSON.stringify(operations).includes("fixture-secret"), false);
    for (const role of ["technical_admin", "operations_manager", "support_staff"]) {
      httpRole = role;
      const count = actorLookups.filter(call => call.name === "read_platform_subscription_financial_summary").length;
      assert.equal((await fetch(`${base}/workspaces/assigned/subscription-finance`)).status, 403);
      assert.equal(actorLookups.filter(call => call.name === "read_platform_subscription_financial_summary").length, count);
    }
    for (const role of ["platform_owner", "cofounder_admin"]) {
      httpRole = role;
      const finance = await fetch(`${base}/workspaces/assigned/subscription-finance?actor=spoofed`);
      assert.equal(finance.status, 200);
      assert.equal(finance.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(await finance.json(), {
        brandId: "assigned", currency: "INR", chargesPaise: "123400",
        refundsPaise: "200", netPostedPaise: "123200"
      });
      assert.deepEqual(actorLookups.at(-1), {
        name: "read_platform_subscription_financial_summary", args: { p_actor: "actor", p_brand_id: "assigned" }
      });
    }
    assert.equal((await fetch(`${base}/workspaces/unassigned/subscription-finance`)).status, 403);
    assert.equal((await fetch(`${base}/workspaces/inconsistent/subscription-finance`)).status, 503);
    const portfolioUrl = `${base}/subscription-portfolio`;
    for (const role of ["technical_admin", "operations_manager", "support_staff"]) {
      httpRole = role;
      const count = actorLookups.length;
      assert.equal((await fetch(portfolioUrl)).status, 403);
      assert.ok(actorLookups.slice(count).every(call => call.name !== "read_platform_subscription_portfolio"));
    }
    for (const role of ["platform_owner", "cofounder_admin"]) {
      httpRole = role;
      const portfolio = await fetch(portfolioUrl + "?actor=spoofed&brandId=unassigned");
      assert.equal(portfolio.status, 200);
      assert.equal(portfolio.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(await portfolio.json(), financePortfolio);
      assert.deepEqual(actorLookups.at(-1), {
        name: "read_platform_subscription_portfolio", args: { p_actor: "actor" }
      });
    }
    age = -1;
    assert.equal((await fetch(portfolioUrl)).status, 403);
    age = 0;
    for (const change of [{ arrPaise: "9" }, { netPostedPaise: "20100" }, { paidWorkspaces: 4 },
      { currency: "USD" }, { scopeExpiresAt: financePortfolio.asOf }]) {
      portfolioResponse = { ...financePortfolio, ...change };
      assert.equal((await fetch(portfolioUrl)).status, 503);
    }
    for (const invalidCost of [null, { ...groqListCost, currency: "INR" },
      { ...groqListCost, totalRequests: 4 }, { ...groqListCost, pricedRequests: 1.5 },
      { ...groqListCost, lowerPicoUsd: "90071992547409933" }, { ...groqListCost, rangedRequests: 0 },
      { ...emptyGroqCost, lowerPicoUsd: "0" }]) {
      portfolioResponse = { ...financePortfolio, groqListCost: invalidCost };
      assert.equal((await fetch(portfolioUrl)).status, 503);
    }
    for (const malformed of [null, { ...razorpaySettlement, mode: "live" },
      { ...razorpaySettlement, through: "2000-01-01" },
      { ...razorpaySettlement, subscriptions: [settlementRow, settlementRow] },
      { ...razorpaySettlement, subscriptions: [{ ...settlementRow, matchedEntries: 0 }] },
      { ...razorpaySettlement, subscriptions: [{ ...settlementRow, creditMinor: -1 }] },
      { ...razorpaySettlement, subscriptions: [{ ...settlementRow, currency: "EUR" }] },
      { ...razorpaySettlement, prepaidWallet: [settlementRow] }]) {
      portfolioResponse = { ...financePortfolio, razorpaySettlement: malformed };
      assert.equal((await fetch(portfolioUrl)).status, 503);
    }
    httpRole = "platform_owner";
    portfolioResponse = { ...financePortfolio, razorpaySettlement: { ...razorpaySettlement, prepaidWallet: [settlementRow] } };
    assert.deepEqual(await (await fetch(portfolioUrl)).json(), portfolioResponse);
    portfolioResponse = { ...financePortfolio, asOf: "2000-01-01T00:00:00Z", scopeExpiresAt: "2000-01-02T00:00:00Z" };
    assert.equal((await fetch(portfolioUrl)).status, 403);
    portfolioResponse = { ...financePortfolio, scopedWorkspaces: 0, paidWorkspaces: 0, renewableWorkspaces: 0,
      scopeExpiresAt: null, mrrPaise: "0", arrPaise: "0", chargesPaise: "0", refundsPaise: "0",
      netPostedPaise: "0", groqListCost: emptyGroqCost, razorpaySettlement: emptySettlement };
    assert.deepEqual(await (await fetch(portfolioUrl)).json(), portfolioResponse);
    portfolioResponse = null;
    assert.equal((await fetch(portfolioUrl)).status, 403);
    const walletLedgerUrl = `${base}/workspaces/assigned/wallet-ledger`;
    for (const role of ["cofounder_admin", "technical_admin", "operations_manager", "support_staff"]) {
      httpRole = role;
      const count = actorLookups.length;
      assert.equal((await fetch(walletLedgerUrl)).status, 403);
      assert.equal(actorLookups.slice(count).some(call => call.name === "read_platform_wallet_ledger"), false);
    }
    httpRole = "platform_owner";
    const walletLedger = await fetch(walletLedgerUrl + "?actor=spoofed");
    assert.equal(walletLedger.status, 200);
    assert.equal(walletLedger.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await walletLedger.json(), {
      brandId: "assigned", currency: "INR", availableSubpaise: "9007199254740993",
      reservedSubpaise: "233001", depositsSubpaise: "10009007199254740995", usageSubpaise: "-260009",
      refundsSubpaise: "-81001", correctionsSubpaise: "55006"
    });
    assert.deepEqual(actorLookups.at(-1), {
      name: "read_platform_wallet_ledger", args: { p_actor: "actor", p_brand_id: "assigned" }
    });
    assert.equal((await fetch(`${base}/workspaces/unassigned/wallet-ledger`)).status, 403);
    assert.equal((await fetch(`${base}/workspaces/inconsistent/wallet-ledger`)).status, 503);
    const creditLedger = await fetch(`${base}/workspaces/credit-ledger/wallet-ledger`);
    assert.equal(creditLedger.status, 200);
    assert.equal(creditLedger.headers.get("cache-control"), "private, no-store");
    const creditLedgerBody = await creditLedger.json();
    assert.equal(creditLedgerBody.scopeExpiresAt, futureScopeExpiry);
    assert.deepEqual(creditLedgerBody.purchasedCredit, {
      purchasedUnits: "9007199254740999", refundedUnits: "1", usedUnits: "2",
      availableUnits: "9007199254740993", reviewUnits: "2", heldUnits: "1", purchaseFundingUnderReview: true
    });
    assert.equal((await fetch(`${base}/workspaces/credit-ledger-invalid/wallet-ledger`)).status, 503);
    const unreconciledLedger = await fetch(`${base}/workspaces/credit-ledger-unreconciled/wallet-ledger`);
    assert.equal(unreconciledLedger.status, 503);
    assert.deepEqual(await unreconciledLedger.json(), { error: "platform_access_unavailable" });
    assert.equal((await fetch(`${base}/workspaces/credit-ledger-expired/wallet-ledger`)).status, 403);
    assert.equal((await fetch(`${base}/workspaces/credit-ledger-wrong-review/wallet-ledger`)).status, 503);
    const fundedReviewUrl = `${base}/workspaces/assigned/funded-usage-review`;
    for (const role of ["cofounder_admin", "technical_admin", "operations_manager", "support_staff"]) {
      httpRole = role;
      const count = actorLookups.length;
      assert.equal((await fetch(fundedReviewUrl)).status, 403);
      assert.ok(actorLookups.slice(count).every(call => call.name !== "read_platform_funded_usage_review"));
    }
    httpRole = "platform_owner";
    env.AI_FUNDED_USAGE_ENABLED = "false";
    assert.equal((await fetch(fundedReviewUrl)).status, 404);
    env.AI_FUNDED_USAGE_ENABLED = "true";
    assert.equal((await fetch(fundedReviewUrl + "?after=bad&after=bad")).status, 400);
    assert.equal((await fetch(`${base}/workspaces/unassigned/funded-usage-review`)).status, 403);
    assert.equal((await fetch(`${base}/workspaces/inconsistent/funded-usage-review`)).status, 503);
    const firstReview = await fetch(fundedReviewUrl + "?actor=spoofed");
    assert.equal(firstReview.status, 200);
    assert.equal(firstReview.headers.get("cache-control"), "private, no-store");
    const firstReviewPage = await firstReview.json();
    assert.equal(firstReviewPage.reservations.length, 20);
    assert.equal(firstReviewPage.reservations[0].prepaidSubpaiseHeld, "9007199254740993");
    assert.equal(firstReviewPage.reservations[0].receipt, null);
    assert.equal(Buffer.from(firstReviewPage.next, "base64url").toString(), `${reviewTimestamp}|${reviewId(20)}`);
    const secondReview = await fetch(fundedReviewUrl + "?" + new URLSearchParams({ after: firstReviewPage.next }));
    assert.equal(secondReview.status, 200);
    const secondReviewPage = await secondReview.json();
    assert.deepEqual(secondReviewPage, { next: null, reservations: [{
      id: reviewId(21), createdAt: reviewTimestamp, channel: "instagram", status: "unknown", maximumTokens: 3880,
      includedTokensHeld: 2880, prepaidSubpaiseHeld: "9007199254740993",
      receipt: { requestId: "rq_fixture", completionId: null, httpStatus: 200, recordedTokens: 180 }
    }] });
    assert.deepEqual(actorLookups.at(-1), {
      name: "read_platform_funded_usage_review",
      args: { p_actor: "actor", p_brand_id: "assigned", p_after_at: reviewTimestamp, p_after_id: reviewId(20) }
    });
    const assistantUrl = `${base}/workspaces/assigned/assistant-settings`;
    const updateAssistant = (input, url = assistantUrl) => fetch(url, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(input)
    });
    for (const role of ["operations_manager", "support_staff"]) {
      httpRole = role;
      assert.equal((await fetch(assistantUrl)).status, 403);
      assert.equal((await updateAssistant({ version: 3, replyTone: "formal" })).status, 403);
    }
    for (const role of ["platform_owner", "technical_admin", "cofounder_admin"]) {
      httpRole = role;
      const settings = await fetch(assistantUrl);
      assert.equal(settings.status, 200);
      assert.equal(settings.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(await settings.json(), {
        brandId: "assigned", replyTone: "default", salesLanguage: "English", version: 3
      });
    }
    age = 15;
    assert.equal((await updateAssistant({ version: 3, replyTone: "formal" })).status, 403);
    age = 0;
    assert.equal((await updateAssistant({ version: 3, replyTone: "custom prompt" })).status, 400);
    assert.equal((await updateAssistant({ version: 3, replyTone: "formal", actor: "spoofed" })).status, 400);
    assert.equal((await updateAssistant({ version: 3, salesLanguage: "unlisted" })).status, 400);
    assert.equal((await updateAssistant({ version: 2, replyTone: "formal" })).status, 409);
    const changed = await updateAssistant({ version: 3, salesLanguage: "Hindi" }, assistantUrl + "?actor=spoofed");
    assert.equal(changed.status, 200);
    assert.deepEqual(await changed.json(), {
      brandId: "assigned", replyTone: "default", salesLanguage: "Hindi", version: 4
    });
    assert.deepEqual(actorLookups.at(-1), { name: "platform_workspace_assistant_settings", args: {
      p_actor: "actor", p_brand_id: "assigned", p_expected_version: 3, p_reply_tone: null, p_sales_language: "Hindi"
    } });
    assert.equal((await updateAssistant({ version: 3, replyTone: "formal" },
      `${base}/workspaces/unassigned/assistant-settings`)).status, 403);
    httpRole = "support_staff";
    const grant = () => fetch(`${base}/workspace-scopes`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ memberId: "operator", brandId: "assigned", expiresAt: "2030-01-01T00:00:00.000Z",
        evidenceReference: "ticket", actor: "spoofed" })
    });
    assert.equal((await grant()).status, 403);
    assert.equal((await fetch(`${base}/workspace-scopes`)).status, 403);
    assert.equal((await fetch(`${base}/audit`)).status, 403);
    const inviteRequest = (path, payload, method = "POST") => fetch(`${base}/invitations${path}`, {
      method, headers: { "content-type": "application/json" }, body: JSON.stringify(payload)
    });
    const invite = () => inviteRequest("", { email: "Invitee@example.invalid", role: "support_staff", actor: "spoofed" });
    assert.equal((await invite()).status, 403);
    assert.equal((await fetch(`${base}/invitations`)).status, 403);
    httpRole = "platform_owner";
    age = 20;
    assert.equal((await invite()).status, 403);
    age = 0;
    const invitation = await invite();
    assert.equal(invitation.status, 201);
    assert.equal(invitation.headers.get("cache-control"), "private, no-store");
    const { invitationId, token } = await invitation.json();
    const credentialHash = createHash("sha256").update(token).digest("hex");
    assert.deepEqual(actorLookups.at(-1), {
      name: "reserve_platform_team_invitation",
      args: { p_actor: "actor", p_email: "invitee@example.invalid", p_role: "support_staff",
        p_replaces: null, p_credential_hash: credentialHash }
    });
    assert.equal((await fetch(`${base}/invitations?after=bad`)).status, 400);
    const invitations = await fetch(`${base}/invitations?after=${invitationId}&actor=spoofed`);
    assert.equal(invitations.status, 200);
    assert.equal(invitations.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await invitations.json(), { invitations: [{ invitationId, status: "pending" }], next: null });
    assert.deepEqual(actorLookups.at(-1), {
      name: "list_platform_team_invitations", args: { p_actor: "actor", p_after: invitationId }
    });
    const resent = await inviteRequest(`/${invitationId}/resend`, { role: "platform_owner" });
    assert.equal(resent.status, 201);
    assert.notEqual((await resent.json()).token, token);
    assert.equal(actorLookups.at(-1).args.p_replaces, invitationId);
    assert.equal(actorLookups.at(-1).args.p_role, null);
    assert.equal((await inviteRequest(`/${invitationId}`, undefined, "DELETE")).status, 204);
    const delegationPath = base + "/members/user_QaCofounder/invitation-delegations";
    const grantInvitation = (payload = { role: "support_staff", expiresAt: inviteExpiry }) => fetch(delegationPath, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload)
    });
    const grantRead = await fetch(delegationPath);
    assert.equal(grantRead.status, 200);
    assert.deepEqual(await grantRead.json(), { delegations: [grantShape], next: null });
    assert.equal((await grantInvitation({ role: "cofounder_admin", expiresAt: inviteExpiry })).status, 400);
    assert.equal((await grantInvitation({ role: "support_staff", expiresAt: inviteExpiry, actor: "spoofed" })).status, 400);
    age = 20;
    assert.equal((await grantInvitation()).status, 403);
    age = 0;
    const granted = await grantInvitation();
    assert.equal(granted.status, 201);
    assert.deepEqual(await granted.json(), { delegationId });
    assert.deepEqual(actorLookups.at(-1), { name: "grant_platform_invitation_delegation",
      args: { p_actor: "actor", p_member: "user_QaCofounder", p_role: "support_staff", p_expires: inviteExpiry } });

    httpRole = "cofounder_admin";
    assert.equal((await grantInvitation()).status, 403);
    assert.equal((await fetch(delegationPath)).status, 403);
    assert.equal((await invite()).status, 403);
    assert.equal((await fetch(`${base}/invitations`)).status, 403);
    delegatedPermissions = [{ role: "support_staff", expiresAt: inviteExpiry, source: "fixture-secret" }];
    const permitted = await fetch(`${base}/invitation-permissions`);
    assert.equal(permitted.status, 200);
    assert.match(permitted.headers.get("cache-control"), /no-store/);
    assert.deepEqual(await permitted.json(), { permissions: [{ role: "support_staff", expiresAt: inviteExpiry }] });
    assert.equal((await inviteRequest("", { email: "Invitee@example.invalid", role: "technical_admin" })).status, 403);
    assert.equal((await invite()).status, 201);
    assert.equal((await fetch(delegationPath + "/" + delegationId, { method: "DELETE" })).status, 403);
    httpRole = "platform_owner";
    assert.equal((await fetch(delegationPath + "/" + delegationId, { method: "DELETE" })).status, 204);
    assert.equal(actorLookups.at(-1).args.p_delegation, delegationId);
    httpRole = null;
    addressStatus = "unverified";
    assert.equal((await inviteRequest("/accept", { token, email: "spoofed" })).status, 403);
    addressStatus = "verified";
    assert.equal((await inviteRequest("/accept", { token, email: "spoofed" })).status, 204);
    assert.deepEqual(actorLookups.at(-1), {
      name: "accept_platform_team_invitation",
      args: { p_user: "actor", p_verified_emails: ["invitee@example.invalid"], p_credential_hash: credentialHash }
    });
    httpRole = "platform_owner";
    assert.equal((await fetch(`${base}/audit?beforeAt=2026-12-18T12:00:00Z`)).status, 400);
    const beforeAt = "2026-12-18T12:00:00.123456Z";
    const beforeId = "00000000-0000-0000-0000-000000000001";
    const audit = await fetch(`${base}/audit?beforeAt=${beforeAt}&beforeId=${beforeId}&actor=spoofed`);
    assert.equal(audit.status, 200);
    assert.equal(audit.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await audit.json(), { events: [{ action: "workspace.scope.revoked" }], next: null });
    assert.deepEqual(actorLookups.at(-1), {
      name: "list_platform_team_audit",
      args: { p_actor: "actor", p_before_at: beforeAt, p_before_id: beforeId }
    });
    assert.equal((await fetch(`${base}/workspace-scopes?after=invalid`)).status, 400);
    const cursor = "00000000-0000-0000-0000-000000000001";
    const grantPage = await fetch(`${base}/workspace-scopes?after=${cursor}&actor=spoofed`);
    assert.equal(grantPage.status, 200);
    assert.match(grantPage.headers.get("cache-control"), /no-store/);
    assert.deepEqual(await grantPage.json(), { grants: [{ scopeId: cursor }], next: null });
    assert.deepEqual(actorLookups.at(-1), {
      name: "list_platform_workspace_grants",
      args: { p_actor: "actor", p_after: cursor }
    });
    age = 20;
    assert.equal((await grant()).status, 403);
    age = 0;
    const created = await grant();
    assert.equal(created.status, 201);
    const { scopeId } = await created.json();
    assert.equal(actorLookups.at(-1).args.p_actor, "actor");
    assert.equal((await fetch(`${base}/workspace-scopes/${scopeId}`, { method: "DELETE" })).status, 204);
    const updateMember = (body) => fetch(`${base}/members/operator`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    assert.equal((await updateMember({ role: "platform_owner" })).status, 400);
    assert.equal((await updateMember({ status: "suspended" })).status, 204);
    assert.deepEqual(actorLookups.at(-1), {
      name: "update_platform_team_member",
      args: { p_actor: "actor", p_member: "operator", p_role: null, p_status: "suspended" }
    });
    assert.deepEqual(await (await fetch(`${base}/members`)).json(), { members: [], next: null });
    const counts = await fetch(`${base}/member-counts?userId=spoofed`);
    assert.equal(counts.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await counts.json(), { active: 55, suspended: 2, removed: 1 });
    const filter = "role=support_staff&status=active&userPrefix=user_&after=user_prior";
    const filtered = await (await fetch(`${base}/members?${filter}`)).json();
    assert.equal(filtered.members.length, 50);
    assert.equal(filtered.next, "user_49");
    assert.equal((await fetch(`${base}/members?userPrefix=%25`)).status, 400);
    assert.equal((await fetch(`${base}/members?status=active&status=removed`)).status, 400);
    const requested = await fetch(`${base}/owner-transfers`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ recipientId: "operator", actor: "spoofed" })
    });
    assert.equal(requested.status, 201);
    assert.equal(actorLookups.at(-1).args.p_actor, "actor");
    const { transferId } = await requested.json();
    assert.deepEqual(await (await fetch(`${base}/owner-transfers?userId=spoofed`)).json(),
      { transfers: [{ direction: "incoming" }] });
    assert.deepEqual(actorLookups.at(-1).args, { p_actor: "actor" });
    httpRole = "technical_admin";
    age = 20;
    const accept = () => fetch(`${base}/owner-transfers/${transferId}/accept`, { method: "POST" });
    assert.equal((await accept()).status, 403);
    age = 0;
    assert.equal((await accept()).status, 204);
    httpRole = "support_staff";
    assert.equal((await updateMember({ status: "active" })).status, 403);
    assert.equal((await fetch(`${base}/members`)).status, 403);
    assert.equal((await fetch(`${base}/members?${filter}`)).status, 403);
    assert.equal((await fetch(`${base}/member-counts`)).status, 403);
    const invoicePath = base + "/groq-billing-evidence";
    const invoiceRange = invoicePath + "?from=" + invoiceDate + "&through=" + invoiceDate;
    const recordInvoice = (payload = reviewedInvoice) => fetch(invoicePath, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload)
    });
    httpRole = "cofounder_admin";
    assert.equal((await fetch(invoiceRange)).status, 403);
    assert.equal((await recordInvoice()).status, 403);
    httpRole = "platform_owner";
    age = 20;
    assert.equal((await recordInvoice()).status, 403);
    age = 0;
    const evidenceResponse = await fetch(invoiceRange);
    assert.equal(evidenceResponse.status, 200);
    assert.match(evidenceResponse.headers.get("cache-control"), /no-store/);
    assert.deepEqual(await evidenceResponse.json(), invoiceResponse);
    assert.deepEqual(actorLookups.findLast(call => call.name === "read_platform_groq_billing_evidence").args,
      { p_actor: "actor", p_from: invoiceDate, p_through: invoiceDate });
    assert.equal((await fetch(invoicePath + "?from=2026-02-30")).status, 400);
    assert.equal((await fetch(invoiceRange + "&from=" + invoiceDate)).status, 400);
    assert.equal((await recordInvoice({ ...reviewedInvoice, actor: "spoofed" })).status, 400);
    assert.equal((await recordInvoice({ ...reviewedInvoice, subtotalMinor: 100 })).status, 400);
    assert.equal((await recordInvoice({ ...reviewedInvoice, totalMinor: "90071992547409932" })).status, 400);
    const save = await recordInvoice();
    assert.equal(save.status, 201);
    assert.deepEqual(await save.json(), { invoiceId, revision: 1, status: "recorded" });
    const call = actorLookups.findLast(entry => entry.name === "record_platform_groq_billing_invoice");
    assert.equal(call.args.p_actor, "actor");
    assert.equal(call.args.p_total_minor, reviewedInvoice.totalMinor);
    assert.equal(call.args.p_expected_revision, null);
    invoiceWrite = { ...invoiceWrite, status: "replayed" };
    assert.equal((await recordInvoice({ ...reviewedInvoice, expectedRevision: 1 })).status, 200);
    invoiceWrite = { status: "revision_conflict" };
    assert.equal((await recordInvoice({ ...reviewedInvoice, expectedRevision: 1 })).status, 409);
    invoiceRead = { ...invoiceRead, totalInvoices: 2 };
    assert.equal((await fetch(invoiceRange)).status, 503);
    invoiceRead = invoiceResponse;
    removeDuringInvoiceRead = true;
    assert.equal((await fetch(invoiceRange)).status, 403);

    const allocationPath = invoicePath + "/" + invoiceId + "/workspace-allocations";
    const scopeCostPath = name => `${base}/workspaces/${name}/groq-billed-cost?from=${invoiceDate}&through=${invoiceDate}`;
    const recordAllocation = (body = allocationRequest) => fetch(allocationPath, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
    });
    assert.equal((await fetch(allocationPath)).status, 403);
    assert.equal((await recordAllocation()).status, 403);
    const scopedCosts = await fetch(scopeCostPath("assigned"));
    assert.equal(scopedCosts.status, 200);
    assert.match(scopedCosts.headers.get("cache-control"), /no-store/);
    assert.deepEqual(await scopedCosts.json(), workspaceCost);
    assert.equal((await fetch(scopeCostPath("foreign"))).status, 403);
    workspaceCostAllowed = false;
    assert.equal((await fetch(scopeCostPath("assigned"))).status, 403);
    workspaceCostAllowed = true;
    demoteWhileReadingCost = true;
    assert.equal((await fetch(scopeCostPath("assigned"))).status, 403);
    httpRole = "platform_owner";
    age = 20;
    assert.equal((await recordAllocation()).status, 403);
    age = 0;
    const readAllocation = await fetch(allocationPath);
    assert.equal(readAllocation.status, 200);
    assert.deepEqual(await readAllocation.json(), allocationReview);
    assert.equal((await recordAllocation({ ...allocationRequest, actor: "spoofed" })).status, 400);
    assert.equal((await recordAllocation({ ...allocationRequest, lines: [allocationLine, allocationLine] })).status, 400);
    assert.equal((await recordAllocation({ ...allocationRequest, lines: [{ ...allocationLine, creditsMinor: "999999999999999999" }] })).status, 400);
    const savedAllocation = await recordAllocation();
    assert.equal(savedAllocation.status, 201);
    assert.deepEqual(await savedAllocation.json(), { status: "recorded", invoiceId, invoiceRevision: 1, allocationRevision: 1 });
    assert.deepEqual(actorLookups.findLast(entry => entry.name === "record_groq_workspace_allocation").args,
      { p_actor: "actor", p_invoice: invoiceId, p_invoice_revision: 1, p_expected_allocation_revision: 0,
        p_archive: allocationSource.archiveRef, p_sha256: allocationSource.archiveSha256, p_lines: [allocationLine] });
    allocationStatus = "replayed";
    assert.equal((await recordAllocation()).status, 200);
    allocationStatus = "invoice_revision_conflict";
    assert.equal((await recordAllocation()).status, 409);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }

}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
