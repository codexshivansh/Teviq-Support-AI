const assert = require("node:assert/strict");
const teamFaqs = require("../data/knowledge/teviq-team-faqs.json");
const { FAQS } = require("./seed-teviq-faqs");
const { rankChunks } = require("../knowledge/localTextSearch");
const { isPricingQuestion } = require("../services/structuredFaqResolver.service");

const existingFaqs = FAQS.flatMap(({ en, hi }) => [en, hi]);
const chunks = [...existingFaqs, ...teamFaqs].map(({ question, answer }, id) => ({
  id,
  text: `Q: ${question} A: ${answer}`,
  metadata: { question, source_type: "faq" }
}));

const prompts = [
  "How many seats are included with Starter, Standard and Growth?",
  "How do I accept my team invitation code?",
  "Do teammates have to buy a separate subscription?",
  "What conversations can agents see?",
  "What happens to seats during a plan downgrade?",
  "Can I reactivate a suspended teammate?"
];

for (const [index, question] of prompts.entries()) {
  assert.equal(isPricingQuestion(question), false, question);
  const [first] = rankChunks(chunks, question, 1);
  assert.equal(first?.id, existingFaqs.length + index, question);
  assert.ok(first.score >= 0.68, `Insufficient confidence for: ${question}`);
}

console.log("PASS all six Team FAQs rank first at the retrieval confidence threshold");
