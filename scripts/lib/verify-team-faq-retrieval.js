const teamFaqs = require("../../data/knowledge/teviq-team-faqs.json");
const { retrieveKnowledge } = require("../../knowledge/retrieval.service");
const { listItems } = require("../../knowledge/structuredKnowledge.service");
const { isPricingQuestion } = require("../../services/structuredFaqResolver.service");

const queries = [
  "How many seats are included with Starter, Standard and Growth?",
  "How do I accept my team invitation code?",
  "Do teammates have to buy a separate subscription?",
  "What conversations can agents see?",
  "What happens to seats during a plan downgrade?",
  "Can I reactivate a suspended teammate?"
];

function normalizeWhitespace(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

async function verifyTeamFaqRetrieval({ brandId }) {
  if (queries.length !== teamFaqs.length) throw new Error("Each Team FAQ needs a retrieval query.");
  const rows = await listItems({ brandId, type: "faq" });

  for (const [index, faq] of teamFaqs.entries()) {
    const label = `Team FAQ ${index + 1}`;
    const expectedQuestion = normalizeWhitespace(faq.question).toLowerCase();
    const matchingRows = rows.filter(row => normalizeWhitespace(row.question).toLowerCase() === expectedQuestion);
    const [row] = matchingRows;
    if (matchingRows.length !== 1 || row.brandId !== brandId || row.type !== "faq" || !row.id ||
        row.question !== faq.question || row.answer !== faq.answer ||
        JSON.stringify(row.tags) !== JSON.stringify(faq.tags)) {
      throw new Error(`${label} does not match one exact approved FAQ in the workspace.`);
    }

    const query = queries[index];
    if (isPricingQuestion(query)) throw new Error(`${label} would be handled by the pricing FAQ resolver.`);
    const result = await retrieveKnowledge({ brandId, query, topK: 5 });
    const [match] = result.matches;
    const [citation] = result.citations;
    if (result.brandId !== brandId || result.lowConfidence || !match ||
        result.matches.some(chunk => chunk.brandId !== brandId) ||
        citation?.chunkId !== match.id || citation?.sourceId !== row.id || citation?.sourceType !== "faq" ||
        normalizeWhitespace(match.text) !== normalizeWhitespace(`Q: ${faq.question}\nA: ${faq.answer}`)) {
      throw new Error(`${label} did not retrieve the approved indexed FAQ as the first confident result.`);
    }
  }

  return { mode: "verified-retrieval", faqCount: teamFaqs.length };
}

module.exports = { verifyTeamFaqRetrieval };
