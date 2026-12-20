# Security Guide

## Security Model

Teviq currently has two classes of APIs:

Public widget APIs:

- `GET /health`
- `GET /api/brand-config/:brandId`
- `POST /api/chat`

Protected dashboard APIs:

- `/api/knowledge/*`
- `/api/integrations/shopify/*`

The widget must remain public because it runs on client storefronts. The dashboard APIs must remain protected because they expose brand documents, Shopify demo data, and operational controls.

## Clerk Authentication

Frontend:

- `dashboard/src/main.jsx` wraps the app with `ClerkProvider`.
- `dashboard/src/auth/AuthContext.jsx` obtains JWTs via `useAuth().getToken()`.
- `dashboard/src/services/api.js` attaches `Authorization: Bearer <jwt>` for protected requests.

Backend:

- `backend/middleware/clerkAuth.middleware.js` verifies JWTs with `@clerk/backend`.
- `CLERK_SECRET_KEY` must be configured in backend environment.

Protected request flow:

```text
Dashboard page loads
  -> Clerk session available
  -> getToken() returns JWT
  -> API client sends Authorization header
  -> Express middleware verifies token
  -> Controller executes
```

## Demo Login

Dashboard demo login is intentionally restricted:

```js
!import.meta.env.PROD &&
(import.meta.env.DEV || import.meta.env.VITE_ENABLE_DEMO_LOGIN === "true")
```

Backend demo auth is also restricted to non-production:

```js
NODE_ENV !== "production" && ENABLE_DEMO_LOGIN !== "false"
```

Production users must not be able to bypass Clerk with `x-teviq-demo-auth`.

## CORS

CORS is configured in:

```text
backend/config/cors.js
```

Current behavior:

- Whitelist-based origins.
- Credentials allowed.
- Authorization header allowed.
- Content-Type header allowed.
- `x-teviq-demo-auth` allowed for non-production demo flow.
- Vercel preview deployments are allowed by regex.

Do not use:

```js
origin: "*"
```

because credentials and Authorization headers require a specific allowed origin.

## Rate Limiting

`POST /api/chat` uses `express-rate-limit`:

- 60 requests per minute per IP.

This is basic abuse protection only. It is not billing-grade or tenant-aware.

## Helmet

The backend uses Helmet with cross-origin resource policy set to `cross-origin` so API/widget interactions do not break.

## Secrets

Secrets:

- `GEMINI_API_KEY`
- `GROQ_API_KEY`
- `CLERK_SECRET_KEY`
- `SUPABASE_SERVICE_ROLE_KEY`
- `SHOPIFY_CLIENT_SECRET`
- `SHOPIFY_CREDENTIALS_SECRET`
- `TWILIO_AUTH_TOKEN`
- `INTERNAL_CRON_SECRET`

Non-secrets:

- Clerk publishable key.
- Public widget URL.
- Public backend URL.
- Brand IDs.

Rules:

- Never commit `.env`.
- Never put backend secrets in Vite frontend env variables.
- Rotate leaked keys immediately.
- Keep `.env.example` placeholders only.

## Brand Isolation

Brand isolation is enforced at multiple boundaries:

- Public chat validates the active Supabase brand.
- Protected routes use Clerk auth plus `requireBrandAccess`.
- Normal users can access only their Clerk-assigned `brandId`; `teviq_admin` is explicit.
- Knowledge RPCs filter by `p_brand_id` inside SQL.
- Storage object paths are namespaced by validated `brandId`.
- Shopify connections, cache, webhooks, conversations, analytics, leads, and requests are brand-scoped.
- Live order details require order plus matching customer email/phone verification.

`brandId` remains a public routing identifier, never proof of authorization.

## Data Exposure Rules

`/api/brand-config/:brandId` must expose only public fields:

- Brand name.
- Widget title.
- Welcome message.
- Theme color.
- Position.
- Quick replies.

It must not expose:

- Policies.
- FAQs.
- Manager contact.
- Escalation rules.
- Internal notes.
- Private documents.

## Remaining Security Recommendations

The controlled pilot already has Clerk-to-brand authorization, persistent
Supabase runtime data, and private Supabase Storage for original knowledge
documents.

Remaining hardening:

- Add audit logs for dashboard mutations.
- Add request IDs and structured logging.
- Add upload malware scanning before accepting documents from untrusted operators.
- Add content sniffing so file bytes must match the declared extension/MIME type.
- Add per-brand rate limits and billing-grade usage enforcement.

## Staged Team access threat model

Customer workspace membership, platform membership and provider identities are separate trust domains. A verified Clerk subject identifies the caller. Server-side workspace ownership, membership and explicit platform grants decide authority for the requested action. Support staff and workspace members have separate data scopes even when they share a Clerk account.

| Risk | Control in staging | Verification or remaining gate |
| --- | --- | --- |
| Cross-workspace access or use of an old role | Resolve the current role against the exact requested workspace. Scope database reads and writes to the same workspace. Protected responses use private, no-store caching. | Hosted role change, workspace switching, direct API denial, and cache clearing are recorded in the Team tracker. |
| Role loss while a sensitive write is in flight | Critical membership, assignment and review mutations recheck authority under the workspace lock. Platform retry rechecks the active grant and role against the target event. | Hosted delivery resolution contention verified denial after the role update committed. Hosted platform resend remains open. |
| Wrong initial Platform Owner or concurrent provisioning | Require recorded founder approval, the exact verified Clerk Development identity and MFA enrollment. The staging operator command uses certificate-verified PostgreSQL and an exclusive membership write lock. It inserts only into an empty Platform membership table and records verifier and approval reference. | Disposable PostgreSQL verified two concurrent candidates yield one owner, exact replay and denial when membership history exists. Real owner approval and hosted MFA remain under G2-01. |
| Privilege escalation via staff invitations or ownership transfer | Restrict inviter authority, check the intended verified identity, consume invitation credentials once, protect the current owner, and bind transfer acceptance to the exact nominee and fresh session. | Hosted synthetic invitation and protected transfer acceptance passed. Real platform owner provenance is a founder dependency. |
| Provider payment evidence or historical payer reused as authority | Preserve stable payment and mandate references for reconciliation. Resolve current customer action authority from the owner claim. Grant access only from eligible verified billing state. | Synthetic billing lifecycle and hosted owner guards passed. Scheduled provider-effective renewal and downgrade remain open. |
| Duplicate email or message delivery | Deduplicate audit-linked email intents, fence workers by lease and reuse stable provider idempotency keys. Retain signed delivery evidence separately from acceptance. Scoped resend requires explicit non-delivery confirmation and rejects recorded acceptance or previous retry. | Staging database and controlled transport acceptance passed. Actual Resend and Meta delivery remain open. |
| Stale private content in the dashboard | Separate workspace/account context, revalidate protected views and clear prior data on authorization denial. | Hosted Analytics, AI usage, Knowledge and conversation tests cover observed revocation paths. Remaining platform and collaboration browser coverage stays tracked. |

Use the [role matrix](TEAM_ACCESS_ROLE_MATRIX.md), [staged API contracts](API_DOCUMENTATION.md#staged-workspace-team-api) and [Team acceptance tracker](TEAM_ACCESS_IMPLEMENTATION.md) for release evidence. Production activation requires explicit founder approval.
