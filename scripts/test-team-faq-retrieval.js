const assert = require("node:assert/strict");
const teamFaqs = require("../data/knowledge/teviq-team-faqs.json");
const { FAQS } = require("./seed-teviq-faqs");
const { verifyTeamFaqRetrieval } = require("./lib/verify-team-faq-retrieval");

const brandId = "team-faq-test";
const storeOrigin = "https://team-faq-store.invalid";
process.env.SUPABASE_URL = storeOrigin;
process.env.SUPABASE_SERVICE_ROLE_KEY = "fixture";

const existing = FAQS.filter(faq => !teamFaqs.some(teamFaq => teamFaq.question === faq.question));
const expectedRows = [...existing, ...teamFaqs].map((faq, index) => ({
  ...faq, type: "faq", brand_id: brandId, id: `faq-${index}`
}));
const expectedChunks = expectedRows.map(row => ({
  id: `chunk-${row.id}`, brand_id: brandId, document_id: row.id,
  text: `Q: ${row.question}\nA: ${row.answer}`,
  metadata: { question: row.question, source_type: "faq", source_id: row.id }
}));

let records = expectedRows;
let chunks = expectedChunks;
let retrievalRequests = 0;
global.fetch = async (request, options) => {
  const url = new URL(request);
  assert.equal(url.origin, storeOrigin);
  assert.equal(options.method ?? "GET", "GET");
  assert.equal(url.searchParams.get("brand_id"), `eq.${brandId}`);
  if (url.pathname === "/rest/v1/structured_knowledge") {
    assert.equal(url.searchParams.get("type"), "eq.faq");
    return Response.json(records);
  }
  assert.equal(url.pathname, "/rest/v1/knowledge_chunks");
  retrievalRequests += 1;
  return Response.json(chunks);
};

async function main() {
  assert.deepEqual(await verifyTeamFaqRetrieval({ brandId }), {
    mode: "verified-retrieval", faqCount: teamFaqs.length
  });
  assert.equal(retrievalRequests, teamFaqs.length);

  const index = existing.length;
  records = [...expectedRows, { ...expectedRows[index], id: "duplicate" }];
  await assert.rejects(verifyTeamFaqRetrieval({ brandId }), /FAQ 1 does not match one exact approved FAQ/);
  assert.equal(retrievalRequests, teamFaqs.length, "Duplicate records must stop before searching the index.");
  records = expectedRows;

  chunks = expectedChunks.map((chunk, position) => position === index
    ? { ...chunk, text: chunk.text.replace(teamFaqs[0].answer, "Old team seat terms.") } : chunk);
  await assert.rejects(verifyTeamFaqRetrieval({ brandId }), /FAQ 1 did not retrieve the approved indexed FAQ/);

  chunks = expectedChunks.map((chunk, position) => position === index
    ? { ...chunk, metadata: { ...chunk.metadata, source_id: "old-faq" } } : chunk);
  await assert.rejects(verifyTeamFaqRetrieval({ brandId }), /FAQ 1 did not retrieve the approved indexed FAQ/);
  console.log("PASS six Team FAQ queries through production lexical retrieval, duplicate records, stale text and wrong citations.");
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
