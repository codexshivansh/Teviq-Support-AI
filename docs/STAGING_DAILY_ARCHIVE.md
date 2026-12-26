# Isolated daily archive readiness

The staging archive command is off by default. It is ready for an approved private destination and runner. The earlier PostgreSQL, uploaded-original and Clerk restore drills supply recovery evidence. No recurring job, cloud upload, production access or paid service was enabled by this work.

## Source and format

The command reuses the fixed isolated Supabase project check and requires certificate-verified PostgreSQL with read-only sessions. It streams the compressed application, private billing and migration ledger dump and the originals in the private knowledge bucket. It compares the Storage inventory before and after the capture and checks original size and available version evidence. A populated bucket outside that scope stops the run. Capture errors, changed inventory and incomplete files stop the upload.

An ephemeral AES-256-GCM data key encrypts every file before it touches disk. The archive contents and original object paths are authenticated. The manifest and database are ciphertext. The data key is wrapped to the recovery operator's RSA public key using OAEP with SHA-256. The private recovery key stays with the operator. One conditional R2 upload per UTC date produces a complete snapshot or leaves it absent. Transport checksum verification and readback check the uploaded size and SHA-256 metadata. If the upload response is lost, accept only matching evidence for that same immutable key and original local ciphertext. The command has no delete or overwrite operation and removes only its temporary encrypted working directory.

A previously verified isolated encrypted database snapshot was about 4.22 MB. Supabase daily database snapshots exclude Storage original bytes. The approved rolling window therefore requires its own archive of originals. R2 Standard includes an account-shared 10 GB-month, 1 million Class A and 10 million Class B operations. The announced Standard price is $0.0185 per GB-month above the free allocation for new subscriptions from January 2027. Usage, account headroom and the actual jurisdiction still need review. Checkout opens a metered subscription even when estimated usage is zero. An account, bucket or runner provision is not authorized by this candidate. [Supabase backup coverage](https://supabase.com/docs/guides/platform/backups) · [R2 pricing](https://developers.cloudflare.com/r2/pricing/) · [R2 activation](https://developers.cloudflare.com/r2/get-started/)

## Founder and operator controls

1. Select an approved existing R2 account and a dedicated private `teviq-staging-backups` bucket using Standard storage. Record the allowed data location and whether it is a jurisdiction guarantee or a location hint. Keep both custom public domains and the managed public domain disabled. The [lifecycle draft](INDIA_STAGING_R2_LIFECYCLE.json) matches the writer's `isolated-staging/YYYY-MM-DD.tar` key and expires those objects after 30 days. Before applying, review the complete current rule set and preserve unrelated rules because the API replaces the entire set. Read back the enabled prefix and expiry before starting the runner. Confirm the account quota can support the approved snapshot volume. Cloudflare can apply physical expiry asynchronously. The offline verifier refuses out-of-window snapshots based on their authenticated capture time. Retain readback evidence of eventual removal. [R2 location scope](https://developers.cloudflare.com/r2/reference/data-location/) · [Private access](https://developers.cloudflare.com/r2/buckets/public-buckets/) · [Lifecycle behavior](https://developers.cloudflare.com/r2/buckets/object-lifecycles/) · [Lifecycle API](https://developers.cloudflare.com/api/r2/buckets/lifecycle/methods/replace/)
2. Select an approved protected runner for the isolated endpoint, using Node.js, the PostgreSQL client, tar and AWS CLI v2 with conditional PutObject support. Use a dedicated read-only database credential and a scoped Storage reader. Provide only the archive bucket credential to AWS CLI, and hold the separate private recovery key outside the runner. Do not copy the app service-role key to a new runner as a substitute for restricted access. Do not put credentials in the command arguments, repository or job artifacts. This public repository has no self-hosted runner. Standard GitHub-hosted capacity on public repos is free, with scheduled workflow definitions on the default branch. That is separate from approving a private credential-bearing runner and does not authorize changing main or the existing billing workflow. [GitHub runner cost](https://docs.github.com/en/billing/concepts/product-billing/github-actions) · [GitHub scheduled event](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule) · [R2 credentials](https://developers.cloudflare.com/r2/api/tokens/)
3. Record the bucket lifecycle, private access, secret scopes, runner, key fingerprint, daily byte ceiling, and operator signature before setting either activation flag. Choose one stable UTC schedule and forbid overlapping executions. Route failures and overdue runs to the verified staging monitor. Start with one authorized no-spend staging run. Verify the R2 key and checksum independently and prove rejection of anonymous reads. Read back the lifecycle and test inability to replace the same date. Leave the original staging deployment and billing controls unchanged.
4. Schedule the observed job daily only after acceptance. Record its completion UTC date, byte size, digest, upload count and retained migration count in the controlled recovery record outside the bucket. Set a 24-hour recovery point target. Send only operational metadata to monitoring. Use the existing isolated recovery procedure and record expiry and restore evidence. An R2 Object Read & Write token is bucket-scoped but is still a writer to that bucket. Restrict its lifetime and custody separately from the operator's restore credential.

Supply configuration only through the protected runner:

| Setting | Required scope |
| --- | --- |
| `NODE_ENV`, `SUPABASE_URL`, `ISOLATED_TEST_SUPABASE_URL`, `PRODUCTION_SUPABASE_URL` | Isolated staging identifier and split-environment verification used by the existing staging connection guard |
| `DATABASE_URL`, `TEVIQ_BACKUP_SUPABASE_CA` | Verified TLS and read-only database role with the approved inventory and dump access |
| `TEVIQ_BACKUP_STORAGE_API_KEY`, `TEVIQ_BACKUP_STORAGE_TOKEN` | Staging gateway key and separate read access to the eligible private bucket |
| `TEVIQ_BACKUP_PUBLIC_KEY_PEM` | Reviewed RSA public key of at least 3072 bits |
| `TEVIQ_BACKUP_R2_ACCOUNT`, `TEVIQ_BACKUP_R2_BUCKET`, `TEVIQ_BACKUP_R2_JURISDICTION` | Exact reviewed private Standard destination |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, optional `AWS_SESSION_TOKEN` | Only the approved backup bucket credential |
| `TEVIQ_BACKUP_MAX_BYTES` | Approved limit for one complete archived day including encrypted packaging overhead, based on account headroom |
| `TEVIQ_ARCHIVE_DESTINATION_REVIEWED`, `TEVIQ_STAGING_ARCHIVE_ENABLED` | Both remain disabled until readback and confirmation |

The scheduled entry point is `node scripts/staging-daily-archive.js`. A disabled environment exits with `disabled` and does not contact any host. A successful run prints metadata only. Do not log bucket inventory, client identifiers, credentials or original content. The local synthetic test is `node scripts/test-staging-daily-archive.js`.

## Restore steps

1. In a disposable isolated recovery environment, download the active snapshot with the separate read-only archive credential. Take the expected SHA-256, byte size and UTC date from the independent completion record. Run the offline verifier using a separately held private key. It checks the outer archive before key use, authenticates each expected entry, refuses snapshots at or beyond the 30-day cutoff, and emits only verification metadata. It has no database or network operation and writes no plaintext files.

   ```sh
   node scripts/verify-staging-daily-archive.js \
     --archive /absolute/isolated-copy.tar \
     --sha256 "$TEVIQ_ARCHIVE_REVIEWED_SHA256" \
     --bytes "$TEVIQ_ARCHIVE_REVIEWED_BYTES" \
     --date "$TEVIQ_ARCHIVE_REVIEWED_DATE" \
     --private-key /absolute/offline-key.pem
   ```

2. After verification, use the approved recovery procedure with the same verified ciphertext. Each encrypted entry starts with a 12-byte IV and ends with the 16-byte GCM tag. Associated data binds the archive format, run ID and exact entry name. Recheck authentication as part of applying plaintext. Verify that the destination is disposable and isolated. Rebuild only the reviewed roles and access grants, and reapply erasure and retention decisions before anything is exposed.
3. Verify tenant permissions, private billing isolation, checksums and migration inventory on the restored database. Restore eligible private originals to the authorized isolated path and check their metadata and signed tenant download. Remove test material and rotate temporary recovery grants. Keep database and storage completion evidence together. The verifier covers archive integrity and retention. The isolated restore checks prove that the contents can be recovered and used safely.

## Staging alert readiness

The approved responder inbox is connected. No Sentry connector, Sentry CLI credential, Render log-stream credential or staging alert rule was available for authenticated readback. There is no corresponding GitHub hook or configured billing-staging monitor credential. The single approved probe remains unused.

Provide the existing approved staging monitor project or rule name and narrowly scoped read and synthetic-ingestion access. Owners should confirm the rule shows the actual approved mailbox and responsible operator, isolated staging filter, suppression window and sanitized event format. If no existing alert project exists, approve the isolated Render service override and an approved filtered log destination such as the Grafana Cloud Free service. Disable body, header, token and customer-field logging before forwarding. Keep the workspace default untouched. A log notification, artifact of a test runner, uptime failure or generic email does not establish app-security alert delivery. [Render stream scope](https://render.com/docs/log-streams) · [Sentry alert rules](https://docs.sentry.io/product/monitors-and-alerts/alerts/) · [Grafana email contacts](https://grafana.com/docs/grafana-cloud/observe-and-act/alert-and-measure-reliability/alerting/configure-notifications/manage-contact-points/)

After reviewing the destination and rule, authorize the already-approved probe handoff with the coordinating release operator once. Use one sanitized event with a unique staging reference. Match the emitted reference, observed rule, email receipt and responder acknowledgment in UTC. The inbox acknowledgment is mandatory. Preserve the existing production alert channels.
