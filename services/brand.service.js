const { DEFAULT_APPEARANCE } = require("./widgetAppearance");
const REQUIRED_FIELDS = [
  "id",
  "brand_name",
  "brand_category",
  "support_language",
  "is_active"
];

// Fallback only — used when a brand has no quick_replies set (null or []).
// Keep unconfigured brands aligned with the dashboard and widget defaults.
const DEFAULT_QUICK_REPLIES = [
  { label: "Explore products or services", message: "Explore products or services" },
  { label: "Pricing and plans", message: "Pricing and plans" },
  { label: "Shipping and delivery", message: "Shipping and delivery" },
  { label: "Talk to support", message: "Talk to human" }
];

function isSafeBrandId(brandId) {
  return /^[a-z0-9-]+$/.test(String(brandId || ""));
}

function getSupabaseConfig() {
  const url = String(process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";

  if (!url || !serviceRoleKey) {
    return null;
  }

  return { url, serviceRoleKey };
}

function getHeaders(extra = {}) {
  const config = getSupabaseConfig();
  if (!config) return null;

  return {
    apikey: config.serviceRoleKey,
    Authorization: `Bearer ${config.serviceRoleKey}`,
    "Content-Type": "application/json",
    ...extra
  };
}

function getTableUrl(path = "") {
  const config = getSupabaseConfig();
  if (!config) return "";
  return `${config.url}/rest/v1/brands${path}`;
}

async function requestSupabase(path, options = {}) {
  const headers = getHeaders(options.headers);
  if (!headers) {
    const error = new Error("Supabase brand storage is not configured.");
    error.statusCode = 503;
    error.code = "supabase_not_configured";
    throw error;
  }

  const response = await fetch(getTableUrl(path), {
    ...options,
    signal: options.signal || AbortSignal.timeout(8000),
    headers
  });
  
  let data = null;
  try {
    const text = await response.text();
    data = text ? JSON.parse(text) : null;
  } catch (parseError) {
    const error = new Error(`Failed to parse Supabase brands response: ${parseError.message}`);
    error.statusCode = 502;
    error.supabaseStatus = response.status;
    error.originalError = parseError;
    console.error(`[Supabase Parse Error] Brands on ${path}:`, parseError.message);
    throw error;
  }

  if (!response.ok) {
    const error = new Error(data?.message || `Supabase brands request failed with ${response.status}`);
    error.statusCode = response.status;
    error.supabaseStatus = response.status;
    error.data = data;
    console.error(`[Supabase Error] ${response.status} Brands on ${path}:`, data);
    throw error;
  }

  return { data, ok: true, status: response.status };
}

async function callSupabaseSafely(operationLabel, path, options) {
  try {
    return await requestSupabase(path, options);
  } catch (error) {
    console.error(`[Brand operation failed] ${operationLabel}:`, error.message);
    // Ensure statusCode is always set
    if (!error.statusCode) {
      error.statusCode = 503;
    }
    throw error;
  }
}

function publicSuggestions(row) {
  const replies = Array.isArray(row.quick_replies) && row.quick_replies.length
    ? row.quick_replies : DEFAULT_QUICK_REPLIES;
  if (row.id !== 'teviq') return replies;
  return replies.map(item => item?.message === 'Shipping and delivery'
    ? { label: 'Book a free demo', message: 'Can I book a free demo?' } : item);
}

function normalizeBrand(row) {
  if (!row) return null;
  if (!row.id || !row.brand_name) return null;

  return {
    brandId: row.id,
    brandName: row.brand_name,
    brandCategory: row.brand_category || "",
    supportLanguage: row.support_language || "en",
    aiReplyTone: row.ai_reply_tone || "default",
    isActive: Boolean(row.is_active),
    widgetConfig: {
      appearance: { ...DEFAULT_APPEARANCE, ...(row.widget_appearance || {}), showBranding: true },
      widgetTitle: row.welcome_title || "Support",
      welcomeTitle: row.welcome_title || "Welcome!",
      welcomeBody:
        row.welcome_body || "Ask me about our products, services, pricing, or anything else you’re curious about.",
      inputPlaceholder: row.input_placeholder || "Type your question here...",
      themeColor: row.theme_color || "#4F46E5",
      position: row.position || "bottom-right",
      quickReplies: publicSuggestions(row)
    },
    integrations: {
      shopify: row.shopify_store_url ? { storeUrl: row.shopify_store_url } : null
    },
    contact: {
      phone: row.contact_phone || null,
      email: row.contact_email || null
    },
    businessHours: row.business_hours || null,
    escalationWhatsapp: row.escalation_whatsapp || null,
    createdAt: row.created_at,
    // Sales/objection-handling data (salesObjection.service.js). Defaults
    // mirror the column defaults from the migration that added them.
    codAvailable: Boolean(row.cod_available),
    returnPolicyDays: row.return_policy_days ?? 7,
    discountCode: row.discount_code || null,
    sizeGuideUrl: row.size_guide_url || null,
    deliveryDaysMin: row.delivery_days_min ?? 3,
    deliveryDaysMax: row.delivery_days_max ?? 7,
    // B2B objection-handling data (b2bObjection.service.js).
    // MIGRATION REQUIRED: ALTER TABLE brands ADD COLUMN IF NOT EXISTS demo_link TEXT;
    demoLink: row.demo_link ?? null
  };
}

function validateBrandRow(row) {
  const missingFields = REQUIRED_FIELDS.filter(
    (field) => row[field] == null || (typeof row[field] === "string" && !row[field].trim())
  );
  if (missingFields.length > 0) {
    return {
      ok: false,
      errors: [`Missing required fields: ${missingFields.join(", ")}`]
    };
  }

  return { ok: true };
}

async function brandExists(brandId) {
  if (!isSafeBrandId(brandId)) return false;

  try {
    const encodedId = encodeURIComponent(brandId);
    const { data } = await callSupabaseSafely(
      `Brand exists check for "${brandId}"`,
      `?id=eq.${encodedId}&select=id`
    );
    return Array.isArray(data) && data.length > 0;
  } catch {
    return false;
  }
}

async function getBrandById(brandId) {
  if (!isSafeBrandId(brandId)) {
    const error = new Error(`Invalid brand ID format: ${brandId}`);
    error.statusCode = 400;
    throw error;
  }

  const encodedId = encodeURIComponent(brandId);
  const { data } = await callSupabaseSafely(
    `Brand lookup for "${brandId}"`,
    `?id=eq.${encodedId}&limit=1`
  );

  const brand = Array.isArray(data) ? data[0] : data;
  return normalizeBrand(brand) || null;
}

async function createBrand(payload) {
  const { ok, errors } = validateBrandRow(payload);
  if (!ok) {
    const error = new Error(`Validation failed: ${errors.join("; ")}`);
    error.statusCode = 400;
    throw error;
  }

  const { data } = await callSupabaseSafely("Brand creation", "", {
    method: "POST",
    body: JSON.stringify(payload)
  });

  return normalizeBrand(Array.isArray(data) ? data[0] : data);
}

async function createClientWorkspace(payload, ownerUserId) {
  const { ok, errors } = validateBrandRow(payload);
  if (!ok || !ownerUserId) {
    const error = new Error(`Invalid workspace setup${errors?.length ? `: ${errors.join('; ')}` : ''}`);
    error.statusCode = 400;
    throw error;
  }
  const config = getSupabaseConfig();
  if (!config) {
    const error = new Error('Workspace storage is not configured.');
    error.statusCode = 503;
    throw error;
  }
  const response = await fetch(`${config.url}/rest/v1/rpc/create_client_workspace`, {
    method: 'POST',
    headers: getHeaders(),
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({
      p_owner_user_id: ownerUserId,
      p_brand_id: payload.id,
      p_brand_name: payload.brand_name,
      p_brand_category: payload.brand_category,
      p_support_language: payload.support_language,
      p_escalation_whatsapp: payload.escalation_whatsapp || null
    })
  });
  if (!response.ok) {
    const error = new Error(response.status === 404
      ? 'Workspace setup is temporarily unavailable.'
      : response.status === 409 ? 'This account or brand already has a workspace.' : 'Could not create workspace. Please retry.');
    error.statusCode = response.status === 404 ? 503 : response.status;
    throw error;
  }
  return normalizeBrand(payload);
}

async function getClientWorkspaceForOwner(ownerUserId) {
  if (!ownerUserId) return null;
  const config = getSupabaseConfig();
  if (!config) {
    const error = new Error('Workspace storage is not configured.');
    error.statusCode = 503;
    throw error;
  }
  const response = await fetch(`${config.url}/rest/v1/client_workspace_owners?owner_user_id=eq.${encodeURIComponent(ownerUserId)}&select=brand_id&order=created_at.asc,brand_id.asc&limit=1`, {
    headers: getHeaders(),
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) {
    const error = new Error('Could not verify existing workspace. Please retry.');
    error.statusCode = 503;
    throw error;
  }
  const claims = await response.json();
  return Array.isArray(claims) && claims[0]?.brand_id ? claims[0].brand_id : null;
}

async function updateBrand(brandId, updates) {
  if (!isSafeBrandId(brandId)) {
    const error = new Error(`Invalid brand ID format: ${brandId}`);
    error.statusCode = 400;
    throw error;
  }

  const allowedFields = [
    "brand_name",
    "brand_category",
    "support_language",
    "escalation_whatsapp",
    "shopify_store_url",
    "shopify_token_encrypted",
    "welcome_title",
    "welcome_body",
    "quick_replies",
    "input_placeholder",
    "contact_phone",
    "contact_email",
    "business_hours",
    "theme_color",
    "widget_appearance",
    "is_active"
  ];
  const payload = {};

  allowedFields.forEach((field) => {
    if (updates[field] !== undefined) {
      payload[field] = updates[field];
    }
  });

  const encodedId = encodeURIComponent(brandId);
  const { data } = await callSupabaseSafely(`Brand update for "${brandId}"`, `?id=eq.${encodedId}`, {
    method: "PATCH",
    headers: {
      Prefer: "return=representation"
    },
    body: JSON.stringify(payload)
  });

  return normalizeBrand(Array.isArray(data) ? data[0] : data);
}

async function updateWorkspaceBrandSettings(brandId, actorId, patch) {
  const { createClient } = require("@supabase/supabase-js");
  const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  const { data, error } = await db.rpc("update_workspace_brand_settings", {
    p_brand_id: brandId, p_actor: actorId, p_patch: patch
  });
  if (error) throw error;
  return data ? normalizeBrand(data) : null;
}

async function deleteBrand(brandId) {
  if (!isSafeBrandId(brandId)) return false;

  const encodedId = encodeURIComponent(brandId);
  await callSupabaseSafely(`Brand deletion for "${brandId}"`, `?id=eq.${encodedId}`, {
    method: "DELETE"
  });

  return true;
}

async function getPublicBrandConfig(brandId) {
  const brand = await getBrandById(brandId);
  if (!brand || !brand.isActive) return null;
  const widgetConfig = brand.widgetConfig || {};

  return {
    brandName: brand.brandName,
    widgetTitle: widgetConfig.widgetTitle,
    welcomeTitle: widgetConfig.welcomeTitle,
    welcomeBody: widgetConfig.welcomeBody,
    inputPlaceholder: widgetConfig.inputPlaceholder,
    themeColor: widgetConfig.themeColor,
    appearance: widgetConfig.appearance,
    position: widgetConfig.position,
    quickReplies: widgetConfig.quickReplies || [],
    // Public support details only; never expose internal escalation contacts.
    supportContact: {
      phone: brand.contact?.phone || null,
      email: brand.contact?.email || null,
      hours: brand.businessHours || null
    }
  };
}

async function listBrands() {
  const { data } = await callSupabaseSafely("Brand list", "?select=*&order=created_at.asc");
  return (Array.isArray(data) ? data : []).map(normalizeBrand).filter(Boolean);
}

module.exports = {
  REQUIRED_FIELDS,
  brandExists,
  createBrand,
  createClientWorkspace,
  getClientWorkspaceForOwner,
  deleteBrand,
  getBrandById,
  getPublicBrandConfig,
  isSafeBrandId,
  listBrands,
  normalizeBrand,
  updateBrand,
  updateWorkspaceBrandSettings,
  validateBrand: validateBrandRow
};
