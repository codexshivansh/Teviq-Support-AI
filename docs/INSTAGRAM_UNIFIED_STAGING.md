# Instagram Unified Login: isolated staging

This candidate adds Meta Unified Login for the approved old account `@helloteviq`
only. Default legacy Instagram Login remains unchanged. WhatsApp login, credentials,
payment controls, billing reservations and settlement logic are unchanged.

## Evidence and deployment boundary

Prepared from the observed staging runtime `7cb23324aa5873d337127d51e4733acf2388c0cc`.
Meta staging app `1504217235250633` now has the Instagram use case. Its UI explicitly
disallows Instagram Login for new apps. The tester invitation for `helloteviq` is
pending owner acceptance; do not claim OAuth or hosted DM acceptance from this.
The existing production account is `@teviq.ai`; never change its app, webhook or token.

Sources checked 2027-01-02:
- https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/get-started
- https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/authentication

The new flow uses a distinct Facebook Login for Business configuration and the
parent Meta App ID/secret, code exchange on Graph v27.0, client business ID and
assigned Instagram account lookup. It does not interpret `/me.id` as an Instagram
account. The approved staging scope is exactly account `17841412423284987` and
workspace `teviq-billing-qa-7c1dd417ec11`. Broader/ambiguous assets fail closed.

## Configuration

Preserve all existing WhatsApp variables and its config ID `4167845113367639`.
Coordinate a single explicit runtime revision with Shivam before saving Render
environment settings; Save and deploy must not silently deploy a different head.

Required staging-only variables:

| Name | Value/source |
| --- | --- |
| `INSTAGRAM_LOGIN_MODE` | `unified` |
| `INSTAGRAM_UNIFIED_META_APP_ID` | `1504217235250633` |
| `INSTAGRAM_UNIFIED_META_APP_SECRET` | Parent staging app secret; private secret-entry flow only |
| `INSTAGRAM_UNIFIED_CONFIG_ID` | Separate Instagram-compatible configuration, never WhatsApp's |
| `INSTAGRAM_UNIFIED_BRAND_ID` | `teviq-billing-qa-7c1dd417ec11` |
| `INSTAGRAM_WEBHOOK_VERIFY_TOKEN` | Private staging token matching Meta |

Existing isolated backend/dashboard/database origins and credential encryption key
remain required. Callback: `https://teviq-support-ai-staging.onrender.com/api/instagram/oauth/callback`.
Webhook: `https://teviq-support-ai-staging.onrender.com/api/instagram/webhook`.
Request Instagram assets and only `instagram_basic`, `instagram_manage_messages`.
The template preview currently includes advertising/content permissions and a
non-expiring token; do not authorize that broad template. The custom configuration
wizard currently lists only WhatsApp permissions, even after adding the Instagram
use case. No configuration was saved. Resolve permission availability in the
supported Meta setup before owner OAuth consent; do not modify the WhatsApp config.

## Storage and lifecycle

Unified token plus provider, client business, configuration, app, account and workspace
binding are stored together inside the existing encrypted credential column. This
uses the existing atomic owner-checked channel connect RPC and needs no schema/RPC
change. Public status exposes no token or internal credential metadata. Legacy
token strings remain readable. Routing follows each credential's provider; changing
the environment cannot turn a legacy credential into a Unified token.

Unified credentials are rejected outside the isolated staging scope. OAuth state
binds the selected configuration and remains one-use. Config changes require a new
OAuth start. Unified tokens never use `ig_refresh_token`. Expiring Unified tokens
are marked for owner reconnection before expiry; automatic system-user token renewal
is deliberately not activated. No refresh schedule is enabled by this candidate.

Rollback: close staging dispatch/worker scope, disconnect the Unified staging
connection through the authenticated owner flow, then revert runtime/configuration.
Do not run the old build against an active Unified credential envelope. No shared
schema rollback or production credential change is necessary.

## Acceptance still required

Offline tests cover OAuth, replay/config mismatch, account/workspace isolation,
credential storage, Unified Graph send/profile routing, signature selection,
deduplicated durable intake and legacy refresh separation. Existing Instagram,
WhatsApp, worker, takeover/reply-window and funded-settlement tests must pass too.

Hosted evidence is separate: accepted tester role, minimum-scope compatible config,
private credentials, exact coordinated staging deploy, owner OAuth, account webhook
subscription, authorized test sender, active reviewed runtime scope and approved
funding. Keep payments disabled. No fabricated paid cycle or billing bypass is
authorized. Correlate one inbound message, one AI send, dashboard transcript,
takeover suppression/manual response/resume, and exact credit operation settlement.
Provider send acceptance alone is not recipient delivery confirmation. Restore
closed test controls afterward. All these hosted checks remain pending.
