# API Documentation

Base URL examples:

```text
Local:      http://localhost:5000
Production: https://teviq-support-ai-backend.onrender.com
```

## Authentication Rules

Public:

- `GET /health`
- `GET /api/brand-config/:brandId`
- `POST /api/chat`

Protected by Clerk JWT:

- `/api/knowledge/*`
- `/api/integrations/shopify/*`

Protected requests require:

```http
Authorization: Bearer <CLERK_JWT>
Content-Type: application/json
```

Knowledge upload uses `multipart/form-data`.

## `GET /health`

Authentication:
None.

Response:

```json
{
  "ok": true,
  "service": "teviq-support-ai-backend",
  "environment": "production"
}
```

## `GET /api/brand-config/:brandId`

Authentication:
None.

Purpose:
Return public widget config only.

Example:

```bash
curl https://teviq-support-ai-backend.onrender.com/api/brand-config/urban-demo
```

Response:

```json
{
  "brandName": "Urban Gadgets Demo",
  "widgetTitle": "Urban Gadgets Help",
  "welcomeMessage": "Welcome to Urban Gadgets support...",
  "themeColor": "#0f766e",
  "position": "bottom-right",
  "quickReplies": ["Track my order", "Warranty help", "Product compatibility", "Talk to human"]
}
```

Errors:

- `404 brand_not_found`

## `POST /api/chat`

Authentication:
None.

Rate limit:
60 requests per minute per IP.

Headers:

```http
Content-Type: application/json
```

Body:

```json
{
  "brandId": "vastra-demo",
  "message": "Where is my order?",
  "customerId": "guest_123"
}
```

Response:

```json
{
  "reply": "Please share your order ID so I can check the latest status for you.",
  "source": "system",
  "escalated": false,
  "intent": "order_tracking",
  "language": "english",
  "sentiment": "neutral",
  "warnings": [],
  "products": []
}
```

`products` is only populated when `intent` is `product_recommendation` and the catalog had a match. Each entry mirrors the synced Shopify product row plus a computed `productUrl` (the brand's own storefront product page, built from the connected store's primary domain and the product handle — `null` if no live domain is on file):

```json
{
  "title": "The Minimal Snowboard",
  "price": 1885.95,
  "currency": "INR",
  "handle": "the-minimal-snowboard",
  "imageUrl": "https://cdn.shopify.com/...",
  "imageAlt": "The Minimal Snowboard",
  "available": true,
  "productUrl": "https://teviq-test-store.myshopify.com/products/the-minimal-snowboard"
}
```

Possible `source` values:

- `system`
- `gemini`
- `groq`

Possible `intent` values:

- `order_tracking`
- `return_exchange`
- `refund_status`
- `cancellation`
- `shipping_policy`
- `size_help`
- `payment_cod`
- `product_recommendation`
- `discount_query`
- `human_support`
- `complaint`
- `business_enquiry`
- `general_faq`
- `unknown`

Error examples:

Missing brand:

```json
{
  "reply": "brandId is required.",
  "source": "system",
  "escalated": false,
  "intent": "unknown",
  "language": "english",
  "sentiment": "neutral",
  "warnings": ["missing_brand_id"]
}
```

Missing message:

```json
{
  "reply": "Please type a message so I can help you.",
  "source": "system",
  "escalated": false,
  "intent": "unknown",
  "language": "english",
  "sentiment": "neutral",
  "warnings": ["missing_message"]
}
```

Rate limited:

```json
{
  "reply": "Too many messages. Please wait a minute and try again.",
  "source": "system",
  "escalated": false,
  "intent": "general_faq"
}
```

## `GET /api/knowledge/:brandId/documents`

Authentication:
Required.

Purpose:
List uploaded knowledge documents and stats for one brand.

Example:

```bash
curl "$API/api/knowledge/urban-demo/documents" \
  -H "Authorization: Bearer <CLERK_JWT>"
```

Response:

```json
{
  "brandId": "urban-demo",
  "documents": [
    {
      "brandId": "urban-demo",
      "documentId": "doc_123",
      "title": "Warranty Policy",
      "sourceName": "warranty.pdf",
      "storedFileName": "doc_123.pdf",
      "mimeType": "application/pdf",
      "extension": "pdf",
      "sizeBytes": 12345,
      "uploadedAt": "2026-07-04T00:00:00.000Z",
      "chunkCount": 5
    }
  ],
  "stats": {
    "brandId": "urban-demo",
    "documentCount": 1,
    "chunkCount": 5
  }
}
```

Errors:

- `401 unauthorized`
- `401 invalid_token`
- `404 brand_not_found`

## `POST /api/knowledge/:brandId/upload`

Authentication:
Required.

Content type:
`multipart/form-data`

Fields:

- `document`: required file; PDF, DOCX, or TXT.
- `title`: optional.

Limits:

- Max file size: 10MB.
- One file per request.

Example:

```bash
curl -X POST "$API/api/knowledge/urban-demo/upload" \
  -H "Authorization: Bearer <CLERK_JWT>" \
  -F "document=@policy.pdf" \
  -F "title=Return Policy"
```

Response:

```json
{
  "ok": true,
  "brandId": "urban-demo",
  "document": {
    "documentId": "doc_123",
    "title": "Return Policy",
    "chunkCount": 4
  },
  "chunkCount": 4
}
```

Errors:

- `400 missing_document`
- `400 file_too_large`
- `400 Unsupported document type`
- `400 No readable text was found in this document`
- `401 unauthorized`
- `404 brand_not_found`

## `DELETE /api/knowledge/:brandId/documents/:documentId`

Authentication:
Required.

Example:

```bash
curl -X DELETE "$API/api/knowledge/urban-demo/documents/doc_123" \
  -H "Authorization: Bearer <CLERK_JWT>"
```

Response:

```json
{
  "ok": true,
  "brandId": "urban-demo",
  "documentId": "doc_123",
  "deletedChunks": 4
}
```

Errors:

- `401 unauthorized`
- `404 brand_not_found`
- `404 document_not_found`

## `POST /api/knowledge/:brandId/retrieve`

Authentication:
Required.

Purpose:
Debug retrieval. Returns internal citations and matching chunks.

Body:

```json
{
  "query": "Do earbuds have warranty?",
  "topK": 5
}
```

Response:

```json
{
  "brandId": "urban-demo",
  "query": "Do earbuds have warranty?",
  "confidence": 0.3123,
  "confidenceLabel": "medium",
  "lowConfidence": false,
  "citations": [
    {
      "chunkId": "doc_123_chunk_1",
      "documentId": "doc_123",
      "sourceName": "warranty.pdf",
      "sectionTitle": "Warranty Policy",
      "score": 0.3123
    }
  ],
  "matches": []
}
```

## `GET /api/integrations/shopify/:brandId/status`

Authentication:
Required.

Response:

```json
{
  "provider": "shopify-demo",
  "brandId": "urban-demo",
  "connected": true,
  "productCount": 3,
  "orderCount": 3,
  "categories": ["earbuds", "power bank", "accessories"],
  "lastSyncedAt": "2026-07-04T00:00:00.000Z",
  "mode": "demo",
  "status": "connected",
  "message": "Demo Shopify connector is ready for this brand."
}
```

## `POST /api/integrations/shopify/:brandId/sync`

Authentication:
Required.

Response:

```json
{
  "ok": true,
  "provider": "shopify-demo",
  "brandId": "urban-demo",
  "syncedAt": "2026-07-04T00:00:00.000Z",
  "imported": {
    "products": 3,
    "orders": 3
  },
  "mode": "demo",
  "message": "Demo sync completed from local Shopify-style JSON data."
}
```

## `GET /api/integrations/shopify/:brandId/products`

Authentication:
Required.

Response:

```json
{
  "brandId": "urban-demo",
  "provider": "shopify-demo",
  "products": [
    {
      "id": "gid://shopify/Product/urban-001",
      "handle": "swiftbuds-pro",
      "title": "SwiftBuds Pro",
      "category": "earbuds",
      "price": 2999,
      "currency": "INR",
      "available": true
    }
  ]
}
```


## Staged Workspace Team API

Use the [staging dashboard](https://teviq-support-ai-dashboard-git-staging-teviq-ai.vercel.app) and [staging backend](https://teviq-support-ai-staging.onrender.com). The routes require a Clerk Development session and the isolated Workspace Team gate. See the [role matrix](TEAM_ACCESS_ROLE_MATRIX.md) for resource and action permissions. A request may receive `403 workspace_access_denied` after a role, workspace, assignment or billing eligibility change even when its session is still valid.

| Operation | Request | Scope |
| --- | --- | --- |
| Discover workspace memberships | `GET /api/workspace-team` | Signed-in subject. Active claims and memberships only |
| View roster and seats | `GET /api/workspace-team/:brandId/members` | Current Owner |
| Change a member's role or status | `PATCH /api/workspace-team/:brandId/members/:memberId/role` or `/status` | Current Owner. Body carries `role` or `status` |
| Change delegated read access | `PUT /api/workspace-team/:brandId/members/:memberId/permissions/:permission` | Current Owner and effective Standard or Growth. Body carries `allowed` as true, false or null |
| Issue, rotate or revoke an invitation | `POST /api/workspace-team/:brandId/invitations`, `POST /api/workspace-team/:brandId/invitations/:invitationId/resend`, or `DELETE /api/workspace-team/:brandId/invitations/:invitationId` | Current Owner. Pending reservations and active members share the seat limit. Creation may include `readOverrides` on effective Standard or Growth |
| Accept an invitation | `POST /api/workspace-team/invitations/accept` | Body carries `token`. Verified invited email and available, still-reserved seat required |
| Read personal Team activity | `GET /api/workspace-team/activity?after=:eventId` | Exact recipient. Use `next` as the opaque cursor for the next page |
| Acknowledge a Team update | `PUT /api/workspace-team/activity/:eventId/read` | Exact recipient. Repeated acknowledgment returns `204` |
| Start or resolve a workspace ownership transfer | `POST /api/workspace-team/:brandId/ownership-transfers`, `POST /api/workspace-team/:brandId/ownership-transfers/:requestId/accept`, or `DELETE /api/workspace-team/:brandId/ownership-transfers/:requestId` | Exact participant with fresh session and transaction-time billing checks |
| Test a customer question | `POST /api/chat/playground` | Owner or operational Admin. Body carries canonical `brandId`, `message` and optional `sessionToken`. Existing widget billing admission applies |
| Read usage counters | `GET /api/ai-trial/:brandId` | Same permission as Analytics. Team response excludes provider cost and internal fields |

Team activity can return a `seat_capacity_reached` event with a `seat-capacity:<id>` identifier. The event belongs to the owner who held authority when the final team seat was allocated. The current ownership check also applies when reading, paging or acknowledging that event. The existing `next` cursor and read receipt contract apply to capacity events.

On invitation creation, `readOverrides` is an optional object with boolean `knowledge.read` and `analytics.read` values. Omitted permissions follow the invited role's defaults. Agent invitations cannot grant either permission. The owner-only pending list returns the saved overrides. Resending rotates the credential and preserves the saved overrides. Acceptance verifies the recipient email, owner, seat and plan before applying the overrides atomically. If the plan is now Starter, a pending custom invitation cannot be accepted or resent. The owner can revoke it and create a new invitation using the role defaults.

## Staged Platform Team API

The Platform Team gate is separate from Workspace Team. It requires a Clerk Development session from the authorized staging dashboard, verified platform membership and MFA. A staging platform identity needs an explicit, active workspace grant to read that workspace diagnostics or retry a saved reply.

| Operation | Request | Scope |
| --- | --- | --- |
| Read platform profile or assigned workspaces | `GET /api/platform-team/me` or `GET /api/platform-team/workspaces` | Current platform member |
| Refresh cached workspace grant deadlines | `POST /api/platform-team/workspaces/revalidate` | Current platform member. Accepts up to 50 previously listed `brandIds` and returns only active grants for that member |
| Read safe workspace setup and troubleshooting status | `GET /api/platform-team/workspaces/:brandId/setup` | Current platform member with exact grant. Role limits which fields are returned |
| Queue a saved reply retry | `POST /api/platform-team/workspaces/:brandId/delivery-review/:eventId/retry` | Platform Owner with recent MFA and an exact workspace grant. Body requires `reason` and `confirmedNotDelivered: true` |
| Read platform audit or manage grants | `GET /api/platform-team/audit`, `GET /api/platform-team/workspace-scopes`, `POST /api/platform-team/workspace-scopes` or `DELETE /api/platform-team/workspace-scopes/:scopeId` | Platform Owner. Writes require recent MFA |
| Check a staff member's MFA enrollment | `GET /api/platform-team/members/:memberId/mfa` | Current Platform Owner with recent MFA. Exact active or suspended staff subject. Returns only the enrollment boolean |
| Read or change workspace diagnostics restrictions | `GET /api/platform-team/workspace-scopes/:scopeId/permissions` or `PUT /api/platform-team/workspace-scopes/:scopeId/permissions/:permission` | Platform Owner. Writes require recent MFA and a still-active staff grant |

The permissions read returns `eligible` and `restricted` arrays. Supported values are `inbox_review`, `onboarding` and `subscription_support`. Send `restricted: true` to remove an eligible diagnostic and `restricted: false` to restore the role default. Successful writes return `204`. A restriction applies to the staff member and workspace across overlapping grants.

Directory refresh preserves the `brandIds` array and also returns `grants`, an array of `brandId` and ISO `expiresAt` pairs for the same IDs. The latest active grant supplies the deadline when multiple grants overlap. The response uses private, no-store caching and has no workspace names or audit contents. Successful initial directory and setup reads still have their own audit entries.

A delivery retry returns `202` with `status: "queued"`. Provider delivery is verified separately. Keep `404` for a disabled staging gate distinct from `403` for an authenticated request that lacks access.
