const assert = require('node:assert/strict');

const structuredPath = require.resolve('../knowledge/structuredKnowledge.service');
const calls = [];
require.cache[structuredPath] = {
  id: structuredPath,
  filename: structuredPath,
  loaded: true,
  exports: {
    listItems: async (query) => {
      calls.push(query);
      return [
        { question: 'Kya main Teviq ko paise dene se pehle try kar sakta hoon?', answer: 'Hindi trial answer', tags: ['trial', 'pricing'] },
        { question: 'Can I try Teviq before paying?', answer: 'English trial answer', tags: ['trial', 'pricing'] },
        { question: 'Teviq ki cost kya hai?', answer: 'Hindi pricing answer', tags: ['pricing', 'cost'] },
        { question: 'What does Teviq cost?', answer: 'English pricing answer', tags: ['pricing', 'cost'] }
      ];
    }
  }
};

const { resolveStructuredFaq } = require('../services/structuredFaqResolver.service');

async function run() {
  assert.equal(await resolveStructuredFaq({ brandId: 'teviq', message: 'Hello', language: 'english' }), null);
  assert.equal((await resolveStructuredFaq({ brandId: 'teviq', message: 'What are the pricings?', language: 'english' })).answer, 'English pricing answer');
  assert.equal((await resolveStructuredFaq({ brandId: 'teviq', message: 'Teviq ka plan kitne ka hai?', language: 'hinglish' })).answer, 'Hindi pricing answer');
  for (const message of [
    'How many seats does the Starter plan include?',
    'Standard plan mein kitne team members add kar sakte hain?',
    'Growth plan में कितनी सीटें हैं?',
    'What does the Growth plan cost and how many seats does it include?'
  ]) {
    assert.equal(await resolveStructuredFaq({ brandId: 'teviq', message }), null,
      'Team seat questions should reach normal retrieval');
  }
  assert.deepEqual(calls, [
    { brandId: 'teviq', type: 'faq', search: 'pricing' },
    { brandId: 'teviq', type: 'faq', search: 'pricing' }
  ]);
  calls.length = 0;
  const stagingDb = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
  const env = {
    NODE_ENV: 'staging',
    SUPABASE_URL: stagingDb,
    ISOLATED_TEST_SUPABASE_URL: stagingDb,
    PRODUCTION_SUPABASE_URL: 'https://production-fixture.supabase.co',
    CREDIT_BILLING_OFFER_TEST_ENABLED: 'true',
    REGIONAL_CREDIT_OFFER_PREVIEW_TEST_ENABLED: 'true'
  };
  const question = { brandId: 'teviq', message: 'What is the regional credit pricing?', language: 'english', env };
  const preview = await resolveStructuredFaq(question);
  assert.match(preview.answer, /India: ₹999\/month with 1,000 monthly credits\. ₹199 per extra 1,000 credits\./);
  assert.match(preview.answer, /Supported international markets: \$19\.99\/month with 1,000 monthly credits\. \$3\.99 per extra 1,000 credits\./);
  assert.match(preview.answer, /Website, WhatsApp and Instagram integrations are included/);
  assert.doesNotMatch(preview.answer, /\btokens?\b/i);
  assert.match(preview.answer, /Taxes and external messaging fees may apply/);
  assert.match(preview.answer, /India:.*within 6 hours\. Trial: 66–72 hours\. First debit 72 hours after setup\./);
  assert.match(preview.answer, /Supported international markets:.*within 6 hours\. Trial: 72 hours\. First debit 78 hours after setup\./);
  assert.match(preview.answer, /Regional checkout and recharge are unavailable here.*Existing subscriptions retain their terms/);
  assert.equal(calls.length, 0, 'The approved preview should not select a historical pricing row');

  for (const query of [
    { ...question, brandId: 'other-workspace' },
    { ...question, message: 'What does my existing India plan cost?' },
    { ...question, message: 'What does Teviq cost?' },
    { ...question, env: { ...env, NODE_ENV: 'production' } },
    { ...question, env: { ...env, REGIONAL_CREDIT_OFFER_PREVIEW_TEST_ENABLED: 'false' } },
    { ...question, env: { ...env, SUPABASE_URL: env.PRODUCTION_SUPABASE_URL } }
  ]) {
    assert.equal((await resolveStructuredFaq(query)).answer, 'English pricing answer');
  }
  assert.equal(calls.length, 6, 'Outside the preview scope the existing pricing lookup still applies');
  console.log('PASS structured pricing FAQ answers are deterministic across English and Hinglish queries');
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
