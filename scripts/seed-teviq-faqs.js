// Preview or safely synchronize the canonical Teviq FAQs (English + Hinglish).
// straight into the real "teviq" brand's Knowledge Base.
//
// This calls structuredKnowledge.service.js's createFaq() directly — the exact
// same function the dashboard's "Add FAQ" button hits via the authenticated
// HTTP API — so each FAQ gets embedded and indexed into knowledge_chunks
// (source_type="faq") exactly like a manually-added one would, and shows up
// immediately in both the dashboard's FAQs tab and the widget's retrieval.
//
// Run from inside backend/:
//   node scripts/seed-teviq-faqs.js          (preview only)
//   node scripts/seed-teviq-faqs.js --apply --backup-dir /private/backups
// Existing IDs are preserved; unrelated FAQs are kept; --replace is rejected.
//
// Requires backend/.env to already have SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
// set. Indexing is local; no embedding-provider API key is needed.

const BRAND_ID = "teviq";

const { faqs } = require('../data/knowledge/teviq-workspace-knowledge.json');

async function run() {
  if (process.argv.includes('--replace')) throw new Error('Destructive replacement is disabled. Use --apply --backup-dir <private-directory> to sync existing FAQs safely.');
  require('dotenv').config({ quiet: true });
  const service = require('../knowledge/structuredKnowledge.service');
  const { syncFaqs } = require('./lib/sync-faqs');
  const at = process.argv.indexOf('--backup-dir');
  const result = await syncFaqs({ brandId: BRAND_ID, desired: faqs, service,
    apply: process.argv.includes('--apply'), backupDir: at >= 0 ? process.argv[at + 1] : null });
  console.log(JSON.stringify(result, null, 2));
}

module.exports = { FAQS: faqs };

if (require.main === module) run().catch((error) => {
  console.error("[seed-teviq-faqs] Unexpected failure:", error);
  process.exitCode = 1;
});
