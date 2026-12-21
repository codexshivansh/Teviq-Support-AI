# Team access role matrix

These rules describe the staged Team paths. The public Website chat is a customer surface with its existing widget session and billing admission controls. The Team Playground is an authenticated operator surface. The approved platform and customer roles share Clerk identity but use independent role records.

## Workspace

| Action | Owner | Admin | Manager | Support Agent | Viewer | Enforcement |
| --- | --- | --- | --- | --- | --- | --- |
| Discover the workspace and read safe subscription or setup status | Yes | Yes | Yes | Yes | Yes | Verified Clerk identity and active membership or authoritative owner claim |
| Read inbox and conversation history | All | All | All | Assigned only | Denied | Role and server-side query scope |
| Reply to channel conversations | Yes | Yes | Yes | Assigned only | Denied | Role, assignment, provider window, exact conversation and send fencing |
| Assign, reassign, or change AI handoff | Yes | Yes | Yes | Denied | Denied | Role and transaction-time scope of the conversation |
| Review delivery and mark handled | Yes | Yes | Yes | Denied | Denied | Current role plus workspace lock at resolution |
| Retry a saved delivery | Denied | Denied | Denied | Denied | Denied | Separate scoped platform action |
| Read or edit Knowledge | Read and edit | Read and edit by default | Delegated read only | Denied | Delegated read only | Operational role. Eligible overrides affect read only. Dashboard editing uses the current server capability |
| View Analytics and shared AI usage | Yes | Yes by default | Yes by default | Denied | Delegated read only | Operational role and eligible read override. Credit totals and conversation counts use the reconciled ledger and current Analytics permission. Provider costs and financial details use their own restricted views. |
| View advanced team activity reports | Eligible | Eligible | Eligible | Denied | Denied | Active paid Growth entitlement and current Analytics access |
| Configure operational settings and use AI Playground | Yes | Yes | Denied | Denied | Denied | Current operational role. Playground binds conversations to the workspace and Clerk session, rechecks access before generation and delivery, and retains the funded AI admission check. |
| Edit AI support tone and sales reply language | Yes | Yes | Denied | Denied | Denied | Current operational role, active workspace, and matching version shared with scoped Platform editors |
| Read assistant settings change history | Yes | Denied | Denied | Denied | Denied | Current workspace owner. Customer changes show the actor and role. Platform changes show Teviq Platform. |
| Read channel status | Yes | Yes | Yes | Yes | Denied | Workspace role |
| Connect or disconnect channels and confirm installation or live setup | Yes | Denied | Denied | Denied | Denied | Current owner authority and applicable entitlements |
| Confirm an AI Playground test | Yes | Yes | Denied | Denied | Denied | Operational role rechecked inside the setup mutation |
| Manage billing, wallet, spending controls and retention selection | Yes | Denied | Denied | Denied | Denied | Current owner, feature and lifecycle gates. Legacy payment verification also binds to the original payer |
| Read roster and member audit or manage invitations, statuses and overrides | Yes | Denied | Denied | Denied | Denied | Exact owner, workspace locks, seat capacity and plan rules |
| Review invitation history | Yes | Denied | Denied | Denied | Denied | Current owner and exact workspace. The history reports role, actor and timestamps without email addresses, codes or delivery credentials |
| Initiate protected ownership transfer | Yes | Denied | Denied | Denied | Denied | Current owner and fresh session. Active, exact nominee can accept with fresh session |
| Check billing readiness for an ownership transfer | Yes | Denied | Denied | Denied | Denied | Current owner and fresh session. The advisory exposes blocker codes only. Acceptance independently verifies the current billing evidence. |
| Cancel or decline a pending ownership transfer | Cancel with fresh session | Exact active nominee can decline | Exact active nominee can decline | Exact active nominee can decline | Exact active nominee can decline | The current owner still sees the outgoing request if the nominee is suspended or removed. Nominee actions require current active membership and a fresh session. |
| Read Team activity or mark its notices read | Own notices | Own notices | Own notices | Own notices | Own notices | Exact recipient. Historical notices remain accessible to their recipient after suspension |

Standard and Growth permit explicit Knowledge and Analytics read overrides. Starter uses the role defaults. Overrides cannot grant ownership, editing, payment or channel administration. The owner is counted once. Active members and valid pending invitations share the plan's 3, 5 or 10 seats.

## Platform

All supported paths require an active and verified platform membership and Clerk MFA, except invitation acceptance, which checks the intended verified email and fresh MFA before membership is created. Workspace surfaces require an active, time-limited explicit grant for that workspace. Publishing a staging gate cannot establish real-owner provenance.

| Action | Platform Owner | Co-founder Admin | Technical Admin | Operations Manager | Support Staff | Enforcement |
| --- | --- | --- | --- | --- | --- | --- |
| Own profile and assigned workspace directory | Yes | Yes | Yes | Yes | Yes | Current membership and scoped directory |
| Basic workspace setup diagnostics | Scoped | Scoped | Scoped | Scoped | Scoped | Grant, active workspace and audit |
| Onboarding and redacted subscription status in setup | Scoped | Scoped | Denied | Scoped | Denied | Role and grant |
| Seven-day support activity totals | Scoped | Scoped | Denied | Scoped | Denied | Active grant, current role, owner restriction and audited setup read. No customer identifiers or message content |
| Shopify connection status in setup | Scoped | Denied | Scoped | Denied | Denied | Active grant, current role and audited setup read. Status excludes store and credential details |
| Inbox review flags in setup | Scoped | Denied | Scoped | Denied | Denied | Role and grant. Flags contain no message content |
| Queue a saved reply retry | Scoped | Denied | Denied | Denied | Denied | Recent MFA, exact active grant, explicit confirmation, event and replay checks |
| Platform members, counts, workspace grants or audit directory | Yes | Denied | Denied | Denied | Denied | Owner role. Writes require recent MFA. |
| Delegated wallet refund audit history | Yes | Denied | Denied | Denied | Denied | Current Platform Owner and Clerk MFA. Timeline includes staff, workspace and internal recharge references. Provider references and amounts stay in protected Billing Review. |
| Staff invitations | Yes | Own invitations for explicitly delegated roles | Denied | Denied | Denied | Owner-granted invitation role and expiry, current authority, verified email and single-use acceptance. Writes require recent MFA. Workspace grants follow their existing independent approval. |
| Manage invitation permissions | Yes | Denied | Denied | Denied | Denied | Active Platform Owner with recent MFA grants or revokes one non-peer invitation role per permission. |
| Remove a non-owner Platform member | Yes | Denied | Denied | Denied | Denied | Recent MFA and an active Owner. The transaction ends membership and revokes all of that staff member's workspace grants with actor-attributed audit entries. |
| Thirty-day posted subscription charges and refunds | Scoped | Scoped | Denied | Denied | Denied | Active grant, current role and separately audited ledger read. Owner can restrict or restore Co-founder access per workspace |
| Scoped INR recurring run rate and thirty-day posted subscription totals | Scoped | Scoped | Denied | Denied | Denied | Current verified role, MFA, exact active grants and applicable Co-founder finance restrictions. One audited read of the deduplicated authorized workspaces. |
| Funded Groq on-demand USD estimate and coverage | Scoped | Scoped | Denied | Denied | Denied | Same verified role, MFA, exact grant, and Co-founder finance restriction as the subscription portfolio. The report exposes aggregate usage coverage and estimated amounts. |
| Razorpay Test settlement totals by currency | Scoped subscriptions and wallet | Scoped subscriptions | Denied | Denied | Denied | Current MFA, active workspace scope, finance restriction and exact provider-to-ledger match. Reviews and duplicate evidence stay in protected operator records. |
| Reviewed Groq account invoices | Read and record | Denied | Denied | Denied | Denied | Isolated Platform Billing Review with current MFA and fresh MFA for records and corrections. The database verifies the active Owner in the same transaction, records the reviewer, preserves revisions and audits reads. |
| Reviewed invoice allocations and billed workspace costs | Review and record with all involved grants. Scoped cost read. | Scoped cost read | Denied | Denied | Denied | Exact workspace grants and Co-founder finance restriction. An active Platform Owner with recent MFA may record an immutable batch tied to the current invoice revision. |
| Delegate reconciliation of a processed manual wallet refund | Grant or revoke for an active Co-founder on the exact staging wallet workspace | Denied | Denied | Denied | Current Platform Owner and recent MFA. The permission is bound to the original workspace grant. |
| Reconcile a processed manual wallet refund | Existing Billing Review | Explicitly delegated and scoped | Denied | Denied | Denied | Current role and MFA, recent MFA for reconciliation, active exact-workspace authority and finance access, complete provider evidence and one audited wallet ledger reversal. |
| Current INR prepaid balance and thirty-day wallet credit postings | Scoped | Denied | Denied | Denied | Denied | Current Platform Owner with Clerk MFA and an active exact-workspace grant. Separately audited read of signed credit amounts. |
| Review unresolved funded AI reservations and recorded Groq receipts | Scoped | Denied | Denied | Denied | Denied | Current Platform Owner with Clerk MFA and an active exact-workspace grant. Audited read on isolated funded staging. The review has no settlement or release action. |
| Assistant reply tone and sales reply language | Scoped | Scoped | Scoped | Denied | Denied | Current workspace grant and verified role. Writes require recent Clerk MFA, matching settings version and an atomic before/after audit |
| Billing review and sensitive billing mutations | Yes | Denied | Denied | Denied | Denied | Platform gate and owner role. Mutations require recent MFA |
| Initiate platform ownership transfer | Yes | Denied | Denied | Denied | Denied | Current owner and recent MFA. Exact nominated active participant can accept |
| Read platform ownership transfer audit history | Yes | Denied | Denied | Denied | Denied | Current owner with Clerk MFA. Requests, cancellations and acceptances include actor, outgoing owner, nominee, transfer reference and event time |
| Customer billing, Knowledge and inbox access | Independent workspace authority required | Independent workspace authority required | Independent workspace authority required | Independent workspace authority required | Independent workspace authority required | A platform role does not confer a customer role |

Platform Owners can restrict a staff member’s built-in inbox diagnostics, onboarding, subscription support, support activity, subscription ledger access or assistant settings on an exact workspace. Restoring a setting returns to the role default. Restrictions remain effective across overlapping grants and cannot grant an additional role capability. The Platform Owner UI exposes eligible restriction and restore actions. One active Platform Owner can grant another Platform Owner a workspace without either owner granting access to themselves. Hosted acceptance with a verified Platform Owner remains pending. The approved program's remaining platform operational and financial surfaces require explicit authorization coverage and staging evidence before release. Auto Top-up remains separately gated and deferred. Provider-side email delivery, actual Meta dispatch and provider-effective renewal and downgrade are tracked as open acceptance in the [implementation tracker](TEAM_ACCESS_IMPLEMENTATION.md).
