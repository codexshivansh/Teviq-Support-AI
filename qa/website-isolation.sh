#!/usr/bin/env bash
set -Eeuo pipefail

candidate=e1b162df6a29377bc8ab55fb8c7d964a421ebe37
repo=https://github.com/codexshivansh/Teviq-Support-AI.git
node_image=docker.io/library/node@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
postgres_image=docker.io/library/postgres@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325
rest_image=docker.io/postgrest/postgrest@sha256:5f4ce744539bbba786b4e24dbbd95bdb2a956dcf568c5374995a0ff4a68f5bd2

work="$(mktemp -d "${QA_WORK_ROOT:-${TMPDIR:-/tmp}}/teviq-website.XXXXXX")"
prefix="teviq-website-qa-$(basename "$work" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9')"
private="$prefix-private"
outside="$prefix-outside"
db="$prefix-db"
rest="$prefix-rest"
proxy="$prefix-proxy"
app="$prefix-app"
app_image="$prefix-candidate:local"
docker_args=()
if [[ -n "${QA_DOCKER_CONTEXT:-}" ]]; then docker_args=(--context "$QA_DOCKER_CONTEXT"); fi
d() { docker "${docker_args[@]}" "$@"; }

cleanup() {
  status=$?
  if (( status != 0 )); then
    d logs --tail 24 "$app" 2>/dev/null || true
    d logs --tail 12 "$rest" 2>/dev/null || true
  fi
  d rm -fv "$app" "$proxy" "$rest" "$db" >/dev/null 2>&1 || true
  d network rm "$private" "$outside" >/dev/null 2>&1 || true
  d image rm "$app_image" >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT

for image in "$node_image" "$postgres_image" "$rest_image"; do d pull "$image" >/dev/null; done
git init -q "$work/candidate"
GIT_TERMINAL_PROMPT=0 git -C "$work/candidate" -c credential.helper= fetch --no-tags --depth=1 "$repo" "$candidate"
git -C "$work/candidate" checkout -q --detach FETCH_HEAD
test "$(git -C "$work/candidate" rev-parse HEAD)" = "$candidate"
printf '%s\n' '.git' >"$work/candidate/.dockerignore"

# Dependency installation has network access and only public source, no provider credentials.
d build --pull=false --tag "$app_image" --file - "$work/candidate" <<DOCKERFILE
FROM $node_image
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY . .
DOCKERFILE

for net in "$private" "$outside"; do
  d network create --internal --opt com.docker.network.bridge.gateway_mode_ipv4=isolated "$net" >/dev/null
done
test "$(d network inspect -f '{{.Internal}} {{.EnableIPv6}} {{index .Options "com.docker.network.bridge.gateway_mode_ipv4"}}' "$private")" = 'true false isolated'

d run -d --name "$db" --network "$private" --network-alias qa-db \
  --tmpfs /var/lib/postgresql/data:rw,nosuid,nodev,size=192m \
  -e POSTGRES_DB=website_qa -e POSTGRES_HOST_AUTH_METHOD=trust "$postgres_image" >/dev/null
for attempt in $(seq 1 20); do
  if d exec "$db" pg_isready -q -h 127.0.0.1 -U postgres -d website_qa; then break; fi
  sleep 1
done
d exec "$db" pg_isready -q -h 127.0.0.1 -U postgres -d website_qa

# Only the tables read or written by these fixture requests are present.
d exec -i "$db" psql -v ON_ERROR_STOP=1 -U postgres -d website_qa >/dev/null <<'SQL'
CREATE ROLE qa_fixture NOLOGIN;
CREATE TABLE brands (id text PRIMARY KEY, brand_name text, brand_category text, support_language text, is_active boolean);
INSERT INTO brands VALUES ('teviq', 'Teviq', 'SaaS', 'English', true);
CREATE TABLE knowledge_documents (id text PRIMARY KEY);
CREATE TABLE knowledge_chunks (id text PRIMARY KEY, brand_id text, document_id text, text text, metadata jsonb);
CREATE TABLE structured_knowledge (id text PRIMARY KEY, brand_id text, type text, question text, answer text, updated_at timestamptz DEFAULT now());
CREATE TABLE conversation_handoffs (brand_id text, channel text, customer_id text, paused boolean, owner_id text, updated_at timestamptz);
CREATE TABLE conversation_states (brand_id text, customer_id text, channel text, state text, context jsonb, updated_at timestamptz, PRIMARY KEY (brand_id, customer_id, channel));
CREATE TABLE chat_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, brand_id text, customer_id text, message text,
  detected_intent text, escalated boolean, source text, reply text, knowledge_confidence numeric,
  knowledge_citations jsonb, is_fallback boolean, response_time_ms integer, channel text,
  provider_message_id text, created_at timestamptz DEFAULT now()
);
CREATE TABLE channel_message_inbox (id bigint);
CREATE FUNCTION claim_channel_message(p_worker_id uuid) RETURNS SETOF channel_message_inbox
LANGUAGE sql STABLE AS $$ SELECT * FROM channel_message_inbox WHERE false $$;
GRANT USAGE ON SCHEMA public TO qa_fixture;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO qa_fixture;
GRANT INSERT, UPDATE ON conversation_states, chat_logs TO qa_fixture;
SQL

d run --rm -i --network none "$app_image" node - <<'JS' |
const { faqs } = require("/app/data/knowledge/teviq-workspace-knowledge.json");
const faq = faqs.find(({ question }) => question === "What does Teviq cost?");
if (!faq?.answer || !faq.answer.includes("₹999")) process.exit(1);
const literal = text => "'" + text.replaceAll("'", "''") + "'";
console.log("INSERT INTO structured_knowledge (id, brand_id, type, question, answer) VALUES ('qa-pricing', 'teviq', 'faq', " + literal(faq.question) + ", " + literal(faq.answer) + ");");
JS
d exec -i "$db" psql -v ON_ERROR_STOP=1 -U postgres -d website_qa >/dev/null

d run -d --name "$rest" --network "$private" --network-alias qa-rest \
  -e PGRST_DB_URI=postgres://postgres@qa-db:5432/website_qa \
  -e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=qa_fixture "$rest_image" >/dev/null

cat > "$work/rest-prefix.cjs" <<'JS'
const http = require("node:http");
http.createServer((req, res) => {
  if (!req.url.startsWith("/rest/v1/")) return res.writeHead(404).end();
  const headers = { ...req.headers, host: "qa-rest:3000" };
  delete headers.authorization;
  delete headers.apikey;
  const upstream = http.request({ hostname: "qa-rest", port: 3000, method: req.method,
    path: req.url.slice("/rest/v1".length), headers }, response => {
    res.writeHead(response.statusCode, response.headers);
    response.pipe(res);
  });
  upstream.on("error", () => res.writeHead(503).end());
  req.pipe(upstream);
}).listen(3000, "0.0.0.0");
JS
d run -d --name "$proxy" --network "$private" --network-alias qa-api --dns 127.0.0.1 \
  --read-only --user node --cap-drop ALL --security-opt no-new-privileges \
  "$node_image" node -e "$(cat "$work/rest-prefix.cjs")" >/dev/null

d run -d --name "$app" --network "$private" --dns 127.0.0.1 \
  --read-only --user node --cap-drop ALL --security-opt no-new-privileges \
  -e NODE_ENV=production -e PORT=8080 -e RENDER_GIT_COMMIT="$candidate" \
  -e SUPABASE_URL=http://qa-api:3000 -e SUPABASE_SERVICE_ROLE_KEY=dummy-fixture-only \
  -e WIDGET_SESSION_SECRET=dummy-fixture-session-signing-key-only \
  -e AI_TRIAL_METERING_ENABLED=false \
  "$app_image" node server.js >/dev/null

for container in "$db" "$rest" "$proxy" "$app"; do test -z "$(d port "$container")"; done
ip="$(d inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$app")"
d run --rm -i --network "$outside" -e QA_APP_IP="$ip" "$node_image" node - <<'JS'
const net = require("node:net");
const socket = net.connect({ host: process.env.QA_APP_IP, port: 8080 });
socket.once("connect", () => { console.error("Unexpected cross-network ingress"); process.exit(1); });
socket.once("error", () => console.log("PASS: Other Docker network cannot reach the backend."));
socket.setTimeout(1500, () => { console.log("PASS: Other Docker network cannot reach the backend."); socket.destroy(); });
JS

d exec -i "$app" node - <<'JS'
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { faqs } = require("/app/data/knowledge/teviq-workspace-knowledge.json");
const expected = faqs.find(faq => faq.question === "What does Teviq cost?");
const base = "http://127.0.0.1:8080";
async function request(path, data) {
  const init = { signal: AbortSignal.timeout(3000) };
  if (data) Object.assign(init, { method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify(data) });
  const response = await fetch(base + path, init);
  assert.equal(response.status, 200, path);
  return response.json();
}
(async () => {
  assert.equal(process.env.GROQ_API_KEY, undefined);
  const routes = fs.readFileSync("/proc/net/route", "utf8").split("\n").slice(1);
  assert.equal(routes.some(row => row.trim().split(/\s+/)[1] === "00000000"), false);
  console.log("PASS: No default route, no IPv6 or provider credentials, and no published ports.");
  let health;
  for (let attempt = 0; attempt < 12; attempt++) {
    try { health = await request("/health"); break; } catch { await new Promise(resolve => setTimeout(resolve, 500)); }
  }
  assert.equal(health?.revision, "e1b162df6a29377bc8ab55fb8c7d964a421ebe37");
  assert.equal((await request("/health/supabase")).supabase, "connected");
  const price = await request("/api/chat", {brandId: "teviq", message: expected.question});
  assert.equal(price.reply, expected.answer);
  for (const message of ["Tell me who won the 1954 chess championship.", "1954 chess championship ka winner batao."]) {
    const result = await request("/api/chat", {brandId: "teviq", message});
    assert.equal(result.source, "system");
    assert.match(result.reply, /verified information|confirmed information/i);
  }
  console.log("PASS: Exact candidate and fixture DB connected. Pricing and both unsupported prompts passed over the real Website HTTP route.");
})().catch(error => { console.error(error.message); process.exitCode = 1; });
JS
test "$(d exec "$db" psql -v ON_ERROR_STOP=1 -U postgres -d website_qa -Atc 'SELECT count(*) FROM channel_message_inbox')" = 0
test "$(d exec "$db" psql -v ON_ERROR_STOP=1 -U postgres -d website_qa -Atc "SELECT count(*) FROM chat_logs WHERE channel='widget' AND provider_message_id IS NULL")" = 3
printf 'PASS: Three local Website replies logged; delivery inbox empty.\n'

# The runner checks public TLS trust from outside the app network. No HTTP or model request.
if [[ "${1:-}" != --local-fixtures-only ]]; then
  timeout 15 openssl s_client -brief -connect api.groq.com:443 -servername api.groq.com \
    -verify_return_error -verify_hostname api.groq.com </dev/null >"$work/tls.log" 2>&1
  grep -Fq 'Verification: OK' "$work/tls.log"
  printf 'PASS: Runner validated the Groq hostname and certificate chain without a model call.\n'
fi
