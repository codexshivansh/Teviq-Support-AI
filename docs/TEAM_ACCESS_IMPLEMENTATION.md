# Goal 2 · Unified Team & Access Management

Code changes are gated on Goal 1 mandatory staging acceptance. The [program, section 4](TEVIQ_MASTER_ENGINEERING_PROGRAM.txt) is authoritative.

## Kickoff review

| Existing path | Goal 2 implementation dependency |
| --- | --- |
| `clerkAuth.middleware.js` authenticates the user. `brandAccess.middleware.js` trusts a single Clerk workspace assignment or the broad `teviq_admin` role. The admin billing router checks the same role separately. | Introduce separate workspace and platform membership checks with explicit permissions and workspace scope on every protected request. Cover owner-only actions, customer and platform accounts with both contexts, immediate revocation, and denied access while migration data is incomplete. |
| `client_workspace_owners` makes both the user and workspace unique. `billing_subscriptions` stores a unique subscription owner and the owner-only routes query that user alongside the workspace. | Backfill verified ownership and record ambiguous workspaces for review. Account for one owner across several workspaces and atomic transfer. Keep the authorization check separate from historical payment and consent attribution. Exercise Goal 1 billing flows before changing route authorization. |
| Conversations use workspace-level access. Handoff already records the authenticated actor. | Reuse that attribution path and add conversation assignment and action-level permission checks across widget, WhatsApp and Instagram before exposing collaboration UI. |
| Subscription lifecycle already records effective plan changes. | Resolve seat entitlements from the effective workspace plan. Lock seat reservation, invitation acceptance and reactivation together, and apply downgrade retention at the verified billing boundary. |

First implementation checkpoint after the Goal 1 gate: additive membership and permission data model, verified owner backfill in staging, direct API and RLS denial tests, and last-owner concurrency tests. Invitation acceptance and billing-bound seat enforcement follow that checkpoint. Platform owner provenance and MFA evidence are tracked in [Founder Action G2-01](TEVIQ_FOUNDER_ACTIONS.md).

| Acceptance area | Required evidence | State |
| --- | --- | --- |
| Authorization | Both platform and workspace role matrices, scoped overrides, direct backend and RLS denials, protected owner transfer, last-owner protections, administrator MFA and sensitive reauthentication. Verify multi-workspace switching and no leaks through URLs, caches, realtime or workers. | Pending |
| Invitations and seats | Verified-email and current inviter authority, 48-hour expiry, single-use and resend/revoke, atomic acceptance, duplicate and concurrent 3/5/10-seat enforcement. Prove suspension immediately revokes access and reactivation uses available seats. | Pending |
| Shared entitlements | One workspace subscription, token balance, wallet and region. Upgrades take effect on verified activation, downgrade retention and deterministic suspension at billing boundary, pending-invite reconciliation, trial/grace/expiry restrictions. | Pending |
| Collaboration | All three channels, assignment/reassignment, concurrent replies, individual attribution, AI handoff/pause and safe removal with preserved history. | Pending |
| UX and operations | Responsive accessible light/dark customer and platform screens, authorized activity analytics, deduplicated notifications, audit trails and verified owner migration. | Pending |
| Integration and knowledge | Hosted staging, Goal 1 regressions, pricing/team FAQs, policy drafts, support runbook and official Teviq knowledge retrieval. | Pending |
