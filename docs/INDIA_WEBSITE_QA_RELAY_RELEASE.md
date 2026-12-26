# Isolated India Website relay candidate

The relay uses the existing regional Website session, bootstrap, admission, immutable Groq receipt, settlement and publication functions. It accepts a one-operation attestation from the existing protected Teviq.in staging alias. Server-to-server HMAC verification pins the exact issuer, QA brand, installation UUID and revision. Browser origin checks protect the Vercel form, while the Render endpoint authenticates the relay's credential and does not accept browser origin as proof.

## Scope and rollout

- Start from the reviewed release commit and protected Preview for Teviq.in. Keep the new Site and backend flags off until exact candidate review, isolated migration and verification. The Teviq.in runtime requires Preview, exact `staging` Git ref, exact repository, and canonical protected HTTPS alias. Verify the protection covers `/api/staging-website-qa`. Neither provider nor Supabase credentials belong in the Site project.
- Use only the founder-reviewed fresh synthetic workspace for recurring INR acceptance. The regional runtime has one persistent scope shared by Website and Meta. Once assigned, pausing or revoking the Website installation cannot clear or move that scope. The sponsored and expired workspaces cannot be substituted. Follow the existing owner/business and attested contract checks. Before allocation, the first approved checkout must independently verify the mandate and establish the trial.
- Review the exact installation UUID and revision with its current verified workspace owner, the site origin `https://teviq-in-git-staging-teviq-ai.vercel.app`, the issuer `teviq-website-qa-issuer` and the approval reference. Register using the private reviewed-installation function. No site endpoint can register an installation. The existing owner-change trigger revokes prior revisions.
- Verify the current reviewed Groq model rate and dated USD/INR conversion interval. Set no provider upgrade. The Website QA bound is GPT-OSS 20B, at most 5,000 reserved tokens per inference and at most the existing shared 100,000-token daily application budget. The activation and reservation enforce both trial budget caps independently. Resolve unavailable pricing or a missing reviewed runtime scope before inference.
- Prepare a single fresh 32-byte cryptographically random issuer key. Store it as 64 lowercase hexadecimal digits only inside isolated Render and the protected branch's Vercel **Preview** secret settings. Use an exact mutually configured non-secret key ID. Keep the credential separate from widget signing, Clerk, database and provider credentials. Do not use a public `VITE_` environment variable.

| Common server variables | Scope |
| --- | --- |
| `QA_WEBSITE_RELAY_BRAND` | One exact approved synthetic QA workspace |
| `QA_WEBSITE_RELAY_INSTALLATION_ID` | Reviewed v4 installation UUID |
| `QA_WEBSITE_RELAY_REVISION` | Exact active installation revision |
| `QA_WEBSITE_RELAY_KEY_ID` | Non-secret key name |
| `QA_WEBSITE_RELAY_SECRET` | Dedicated 32-byte issuer key, external to Git |

Render additionally needs `QA_WEBSITE_RELAY_STAGING_ENABLED=true` in the isolated service, `BILLING_TEST_ENABLED=false`, the pinned Supabase URL matching the isolated configuration with a distinct production project, the AI metering, wallet foundation and funded usage gates, and the existing server-only widget signing and Groq credentials. The Vercel relay uses `QA_WEBSITE_RELAY_PREVIEW_ENABLED=true` only on the approved Preview branch. Negative checks first cover the disabled flags, project separation, unauthenticated Site access, issuer signature, canonical origin, replay, expiry, exact reviewed workspace and no checkout activation.

## Bounded hosted acceptance

1. Verify the active trial belongs to the same approved contract and starts after verified mandate authorization. Pin the current trial and provider-hour window. Keep customer spending and legacy payment gates closed.
2. Open only the protected Site QA endpoint and ask one small, verifiable question about previously prepared synthetic knowledge. Record the opaque request reference. Check that retries of the exact request return the stored response without another provider dispatch; never use repeated requests to manufacture an average or exhaust Groq Free limits.
3. Verify operation → admission/hold → one immutable provider receipt → exact settled usage → validated/published reply. For a trial, record actual prompt, completion and total usage and estimated INR expenditure only in operator evidence. Confirm actual settled credits appear in the existing customer usage projection. The additional scoped read `/api/staging-website-qa/usage/:brandId?from=YYYY-MM-DD&to=YYYY-MM-DD` supplies published-reply attribution and low-sample status without returning token, cost, customer ID or provider data. Test an unrelated user and the signed-out response. A measured average requires at least ten actual conversations and 80% attribution; a synthetic regression is evidence of calculation only.
4. Confirm exact-route denies for an altered body, stale proof, unreviewed issuer or revision, expired session, foreign workspace, and revoked install. A provider rejection or ambiguous receipt leaves the hold without a published AI reply; never redispatch the same operation. Hosted provider throttling is observed only if it occurs within ordinary approved traffic.
5. Before live paid acceptance, repeat on the same approved recurring contract after a separate signed first paid cycle and verified included balance. Roll back app layer by closing both relay flags and retaining the prior protected Preview and Render release. Revoke the key and installation without modifying existing financial evidence. The additive migration has no data backfill or new enrollment.

The backend uses the already verified settlement and delivery fences. The acceptance endpoint does not turn on the marketing widget, Meta callbacks, or a production customer route.
