const { brandExists, createClientWorkspace, getClientWorkspaceForOwner, getBrandById, updateBrand } = require("../services/brand.service");
const { getClerkClient, getMetadataBrandId, getUserPublicMetadata } = require("../services/clerkMetadata.service");
const { encryptValue } = require("../services/shopifyCredentials.service");
const shopifyIntegrationService = require("../integrations/shopify/shopifyIntegration.service");
const shopifyConnectionStore = require("../integrations/shopify/shopifyConnection.store");
const { normalizeShopDomain } = require("../integrations/shopify/shopifyOAuth.service");
const { randomUUID } = require("node:crypto");
const { SUPPORT_LANGUAGES } = require("../services/assistantSettings");

const SHOPIFY_ADMIN_API_VERSION = process.env.SHOPIFY_ADMIN_API_VERSION || "2026-07";

const BRAND_CATEGORIES = new Set([
  "Fashion",
  "Beauty",
  "Electronics",
  "Home & Living",
  "Sports",
  "Other"
]);

function normalizeText(value) {
  return String(value || "").trim();
}

function slugifyBrandName(brandName) {
  return normalizeText(brandName)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
}

function newWorkspaceId(brandName) {
  const slug = slugifyBrandName(brandName).slice(0, 47).replace(/-+$/g, "");
  return slug ? `${slug}-${randomUUID().replace(/-/g, "").slice(0, 12)}` : "";
}

function ensureClerkSession(req, res) {
  if (!req.auth?.userId || req.auth.sessionType === "demo") {
    res.status(403).json({
      error: "clerk_session_required",
      message: "A real Clerk session is required for onboarding."
    });
    return false;
  }

  return true;
}

async function ensureBrandAccess(req, res, brandId) {
  const publicMetadata = await getUserPublicMetadata(req.auth.userId);
  const isAdmin = publicMetadata.role === "teviq_admin";
  const assignedBrandId = getMetadataBrandId(publicMetadata);

  if (!isAdmin && assignedBrandId !== brandId) {
    res.status(403).json({
      error: "brand_access_denied",
      message: "You do not have access to this brand workspace."
    });
    return null;
  }

  return publicMetadata;
}

async function updateUserPublicMetadata(userId, updates) {
  const clerkClient = getClerkClient();
  const user = await clerkClient.users.getUser(userId);
  const publicMetadata = {
    ...(user.publicMetadata || {}),
    ...updates
  };

  const updatedUser = await clerkClient.users.updateUserMetadata(userId, {
    publicMetadata
  });

  return updatedUser.publicMetadata || publicMetadata;
}

function normalizeShopifyStoreUrl(value) {
  return normalizeShopDomain(value);
}

async function validateShopifyCredentials({ storeHost, adminAccessToken }) {
  const endpoint = `https://${storeHost}/admin/api/${SHOPIFY_ADMIN_API_VERSION}/graphql.json`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Access-Token": adminAccessToken
    },
    body: JSON.stringify({
      query: `query TeviqConnectionTest {
        shop {
          name
          myshopifyDomain
          primaryDomain {
            url
          }
        }
      }`
    })
  });

  const data = await response.json().catch(() => null);
  if (!response.ok || data?.errors?.length) {
    const detail = data?.errors?.[0]?.message || `Shopify returned HTTP ${response.status}`;
    const error = new Error(`Could not validate Shopify credentials. ${detail}`);
    error.statusCode = 400;
    error.code = "shopify_connection_failed";
    throw error;
  }

  return data?.data?.shop || {};
}

async function saveShopifyConnection({ brandId, storeHost, adminAccessToken, shop }) {
  const now = new Date().toISOString();
  const encryptedToken = encryptValue(adminAccessToken);
  const encryptedTokenJson = JSON.stringify(encryptedToken);

  await updateBrand(brandId, {
    shopify_store_url: storeHost,
    shopify_token_encrypted: encryptedTokenJson
  });
  await shopifyConnectionStore.upsertConnection({
    brand_id: brandId,
    shop_domain: storeHost,
    shop_name: shop.name || storeHost,
    primary_domain_url: shop.primaryDomain?.url || "",
    access_token_encrypted: encryptedTokenJson,
    refresh_token_encrypted: null,
    access_token_expires_at: null,
    refresh_token_expires_at: null,
    scopes: [],
    status: "active",
    connected_at: now,
    updated_at: now,
    last_synced_at: now,
    last_sync_status: "success",
    last_sync_error: null,
    product_count: 0,
    order_count: 0,
    categories: []
  });

  return {
    brandId,
    provider: "shopify",
    storeHost,
    shopName: shop.name || storeHost,
    myshopifyDomain: shop.myshopifyDomain || storeHost,
    primaryDomainUrl: shop.primaryDomain?.url || "",
    connectedAt: now
  };
}

async function getStoredShopifyConnection(brandId) {
  const status = await shopifyIntegrationService.getStatus(brandId);
  if (!status.connected) return null;

  return {
    brandId,
    provider: status.provider,
    storeHost: status.storeHost || "",
    shopName: status.shopName || status.storeHost || "Shopify store",
    primaryDomainUrl: status.primaryDomainUrl || "",
    connectedAt: status.connectedAt || null,
    updatedAt: status.updatedAt || null,
    mode: status.mode
  };
}

async function recoverClaimedWorkspace(req, res, claimedBrandId) {
  const claimedBrand = await getBrandById(claimedBrandId);
  if (!claimedBrand || claimedBrand.isActive === false) {
    return res.status(503).json({
      error: "workspace_recovery_pending",
      message: "Your workspace needs recovery. Contact Teviq support before trying again."
    });
  }
  const publicMetadata = await updateUserPublicMetadata(req.auth.userId, {
    brand_name: claimedBrand.brandName,
    brand_category: claimedBrand.brandCategory,
    support_language: claimedBrand.supportLanguage,
    escalation_whatsapp: claimedBrand.escalationWhatsapp || "",
    brandId: claimedBrandId
  });
  return res.json({ ok: true, recovered: true, publicMetadata });
}

async function saveBrandSetup(req, res, next) {
  try {
    if (!ensureClerkSession(req, res)) return;

    const existingMetadata = await getUserPublicMetadata(req.auth.userId);
    if (existingMetadata.role === "teviq_admin" || getMetadataBrandId(existingMetadata)) {
      return res.status(409).json({
        error: "workspace_already_assigned",
        message: "This account already has a workspace. Open it from the dashboard or contact Teviq support."
      });
    }

    const claimedBrandId = await getClientWorkspaceForOwner(req.auth.userId);
    if (claimedBrandId) return await recoverClaimedWorkspace(req, res, claimedBrandId);

    const brandName = normalizeText(req.body?.brandName);
    const brandCategory = normalizeText(req.body?.brandCategory);
    const supportLanguage = normalizeText(req.body?.supportLanguage);
    const escalationWhatsapp = normalizeText(req.body?.escalationWhatsapp);

    if (!brandName) {
      return res.status(400).json({
        error: "missing_brand_name",
        message: "Brand name is required."
      });
    }

    if (!BRAND_CATEGORIES.has(brandCategory)) {
      return res.status(400).json({
        error: "invalid_brand_category",
        message: "Select a valid brand category."
      });
    }

    if (!SUPPORT_LANGUAGES.has(supportLanguage)) {
      return res.status(400).json({
        error: "invalid_support_language",
        message: "Select a valid support language."
      });
    }

    const brandId = newWorkspaceId(brandName);
    if (!brandId) {
      return res.status(400).json({
        error: "invalid_brand_name",
        message: "Brand name must include letters or numbers."
      });
    }

    try {
      await createClientWorkspace({
        id: brandId,
        brand_name: brandName,
        brand_category: brandCategory,
        support_language: supportLanguage,
        escalation_whatsapp: escalationWhatsapp,
        is_active: true
      }, req.auth.userId);
    } catch (error) {
      if (error.statusCode !== 409) throw error;
      const concurrentClaim = await getClientWorkspaceForOwner(req.auth.userId);
      if (!concurrentClaim) throw error;
      return await recoverClaimedWorkspace(req, res, concurrentClaim);
    }

    // If Clerk times out after accepting this update, keep the atomic claim.
    // A retry above recovers the same workspace instead of deleting it.
    const publicMetadata = await updateUserPublicMetadata(req.auth.userId, {
        brand_name: brandName,
        brand_category: brandCategory,
        support_language: supportLanguage,
        escalation_whatsapp: escalationWhatsapp,
        brandId
    });

    return res.json({ ok: true, publicMetadata });
  } catch (error) {
    next(error);
  }
}

async function completeOnboarding(req, res, next) {
  try {
    if (!ensureClerkSession(req, res)) return;

    const existingMetadata = await getUserPublicMetadata(req.auth.userId);
    const brandId = getMetadataBrandId(existingMetadata);
    if (!brandId || !(await brandExists(brandId))) {
      return res.status(409).json({
        error: "workspace_setup_required",
        message: "Create your brand workspace before completing onboarding."
      });
    }

    const publicMetadata = await updateUserPublicMetadata(req.auth.userId, {
      onboarding_complete: true
    });

    return res.json({
      ok: true,
      publicMetadata
    });
  } catch (error) {
    next(error);
  }
}

async function getShopifyConnectionStatus(req, res, next) {
  try {
    if (!ensureClerkSession(req, res)) return;

    const brandId = normalizeText(req.query?.brandId);
    if (!brandId || !/^[a-z0-9-]+$/.test(brandId)) {
      return res.status(400).json({
        error: "invalid_brand_id",
        message: "A valid brandId is required."
      });
    }

    const metadata = await ensureBrandAccess(req, res, brandId);
    if (!metadata) return;

    const connection = await getStoredShopifyConnection(brandId);
    return res.json({
      ok: true,
      connected: Boolean(connection),
      connection
    });
  } catch (error) {
    next(error);
  }
}

async function testShopifyConnection(req, res, next) {
  try {
    if (!ensureClerkSession(req, res)) return;

    const brandId = normalizeText(req.body?.brandId);
    const storeHost = normalizeShopifyStoreUrl(req.body?.storeUrl);
    const adminAccessToken = normalizeText(req.body?.adminAccessToken);

    if (!brandId || !/^[a-z0-9-]+$/.test(brandId)) {
      return res.status(400).json({
        error: "invalid_brand_id",
        message: "A valid brandId is required."
      });
    }

    const metadata = await ensureBrandAccess(req, res, brandId);
    if (!metadata) return;

    if (!storeHost) {
      return res.status(400).json({
        error: "invalid_store_url",
        message: "Enter a valid Shopify store URL."
      });
    }

    if (!adminAccessToken) {
      return res.status(400).json({
        error: "missing_admin_access_token",
        message: "Admin API Access Token is required."
      });
    }

    const shop = await validateShopifyCredentials({ storeHost, adminAccessToken });
    const connection = await saveShopifyConnection({
      brandId,
      storeHost,
      adminAccessToken,
      shop
    });

    return res.json({
      ok: true,
      connected: true,
      connection
    });
  } catch (error) {
    next(error);
  }
}

module.exports = {
  BRAND_CATEGORIES: Array.from(BRAND_CATEGORIES),
  SUPPORT_LANGUAGES: Array.from(SUPPORT_LANGUAGES),
  completeOnboarding,
  getShopifyConnectionStatus,
  saveBrandSetup,
  slugifyBrandName,
  testShopifyConnection
};
