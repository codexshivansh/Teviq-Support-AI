function getSupabaseConfig() {
  const url = String(process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";

  if (!url || !serviceRoleKey) {
    const error = new Error("Supabase chat_logs store is not configured.");
    error.statusCode = 503;
    error.code = "supabase_not_configured";
    throw error;
  }

  return { url, serviceRoleKey };
}

function getHeaders(extra = {}) {
  const { serviceRoleKey } = getSupabaseConfig();
  return {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    "Content-Type": "application/json",
    ...extra
  };
}

function getRestUrl(path) {
  const { url } = getSupabaseConfig();
  return `${url}/rest/v1/chat_logs${path}`;
}

async function request(path, options = {}) {
  const response = await fetch(getRestUrl(path), {
    ...options,
    signal: options.signal || AbortSignal.timeout(8000),
    headers: getHeaders(options.headers)
  });
  const text = await response.text();
  const data = text ? JSON.parse(text) : null;

  if (!response.ok) {
    const error = new Error(data?.message || `Supabase chat_logs request failed with ${response.status}`);
    error.statusCode = response.status;
    error.data = data;
    throw error;
  }

  return data;
}

async function appendChatLog(entry) {
  await request(entry.id ? "?on_conflict=id" : "", {
    method: "POST",
    ...(entry.id ? { headers: { Prefer: "resolution=ignore-duplicates" } } : {}),
    body: JSON.stringify({
      ...(entry.id ? { id: entry.id } : {}),
      brand_id: entry.brandId,
      customer_id: entry.customerId,
      message: entry.message,
      detected_intent: entry.detectedIntent,
      escalated: Boolean(entry.escalated),
      source: entry.source,
      reply: entry.reply,
      knowledge_confidence: entry.knowledgeConfidence,
      knowledge_citations: entry.knowledgeCitations || [],
      is_fallback: Boolean(entry.isFallback),
      response_time_ms: entry.responseTimeMs ?? null,
      // Defaults to 'widget' so existing call sites that don't pass channel
      // (or haven't been updated yet) keep writing what they always wrote.
      channel: entry.channel || "widget",
      provider_message_id: entry.providerMessageId || null,
      ...(entry.actorUserId ? { actor_user_id: entry.actorUserId } : {})
    })
  });
}

module.exports = { appendChatLog };
