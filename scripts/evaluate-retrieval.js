const fs = require('node:fs');
const path = require('node:path');
const { FAQS } = require('./seed-teviq-faqs');
const { rankChunks } = require('../knowledge/localTextSearch');
const fixture = require('../data/evaluation/retrieval-regression.json');

// The regression fixture numbers the original 17 bilingual FAQ topics.
const newTopics = {
  'टीम का संपर्क नंबर क्या है?': 14,
  'What is your support contact?': 14,
  'Team se contact kaise karoon?': 14,

  'What is Teviq’s monthly price in India and internationally?': 9,
  'भारत में Teviq की मासिक कीमत कितनी है?': 9,
  'Are Starter, Standard and Growth plans still available?': 9,
  'How many trial credits do I receive and do they carry forward?': 0,
  'Does Teviq support WhatsApp and Instagram?': 6,
  'Can I cancel my subscription?': 10,
};
const chunks = FAQS.map((faq, index) => ({
  id: `faq-${index}`, topicIndex: index < 34 ? Math.floor(index / 2) : (newTopics[faq.question] ?? -1),
  text: `Q: ${faq.question} A: ${faq.answer}`,
  metadata: { question: faq.question, source_type: 'faq' }
}));
const results = fixture.cases.map(item => {
  const matches = rankChunks(chunks, item.question, 3);
  const confident = matches.filter(match => match.score >= 0.68);
  const passed = item.topicIndex === null ? confident.length === 0
    : confident.some(match => match.topicIndex === item.topicIndex);
  return { ...item, passed, topMatches: matches.map(match => ({ id: match.id, score: Number(match.score.toFixed(4)) })) };
});
const known = results.filter(r => r.topicIndex !== null);
const unsupported = results.filter(r => r.topicIndex === null);
const summary = { scope: 'Offline retrieval relevance only; no paid model calls or answer-quality claims.',
  total: results.length, passed: results.filter(r => r.passed).length,
  knownPassed: known.filter(r => r.passed).length, knownTotal: known.length,
  unsupportedPassed: unsupported.filter(r => r.passed).length, unsupportedTotal: unsupported.length,
  results };
const output = process.argv[2];
if (output) { fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, JSON.stringify(summary, null, 2) + '\n'); }
console.log(`Retrieval relevance: ${summary.knownPassed}/${known.length} supported cases; ${summary.unsupportedPassed}/${unsupported.length} unsupported cases safely below confidence threshold.`);
for (const row of results.filter(r => !r.passed)) console.log(`FAIL ${row.id}: ${row.question} (${row.topMatches.map(m => `${m.id}:${m.score}`).join(', ')})`);
if (summary.knownPassed / known.length < 0.9 || summary.unsupportedPassed !== unsupported.length) process.exitCode = 1;
