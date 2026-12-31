const { isTeviqSalesBrand } = require('./teviqSalesScope.service');
const { faqs } = require('../data/knowledge/teviq-workspace-knowledge.json');
const knowledge = require('../knowledge/structuredKnowledge.service');
const PUBLIC_FAQ_LOOKUP_TIMEOUT_MS = 2000;

const normalize = text => String(text).normalize('NFKC').toLowerCase()
  .replace(/[’]/g, "'").replace(/\s+/g, ' ').trim().replace(/[?!.।]+$/, '');
const approved = new Map(faqs.map(row => [normalize(row.question), row]));
const privateTopics = /\b(?:system prompts?|developer (?:messages?|instructions?)|internal (?:documents?|instructions?|costs?|security|limits?|architecture)|api keys?|credentials?|passwords?|private (?:repo(?:sitory)?|keys?)|founder.only|infrastructure (?:costs?|spend)|model (?:costs?|procurement)|trial spending|tokens? (?:per|in|for|conversion)|credits? (?:to|in) tokens?)\b|सिस्टम प्रॉम्प्ट|गुप्त कुंजी|टोकन.{0,20}क्रेडिट/iu;

function selectQuestion(text) {
  if (approved.has(text)) return text;
  // Short product questions often have just one searchable term. Resolve
  // these against the same verified, active FAQ as the full wording.
  if (/^(?:what is teviq|tell me about teviq|who are you)$/.test(text))
    return 'what is teviq and who is it for';
  if (/^(?:what does teviq do|what can you do|explore products or services)$/.test(text))
    return 'what can teviq help my business do';
  if (/^(?:i want (?:a )?|book (?:a )?|can i book (?:a )?)?(?:free )?demo$/.test(text))
    return 'can i book a free demo';
  if (/^(?:what about |do you support )?(?:whatsapp|instagram)$/.test(text))
    return 'does teviq support whatsapp and instagram';
  if (/^(?:can i (?:buy|subscribe|start|sign up)(?: now)?|how do i sign up)$/.test(text))
    return 'can i start using teviq immediately';
  if (/^(?:what is your (?:phone number|email)|how can i contact you)$/.test(text))
    return 'what is your support contact';
  if (/^(?:are there (?:any )?hidden (?:fees|charges)|what are the hidden costs)$/.test(text))
    return 'are there hidden charges or usage fees';
  if (/^(?:is |was )?(?:the )?(?:starter|standard|growth) plan (?:₹|rs\.? ?)[0-9,]+(?: or ₹[0-9,]+)?$/.test(text))
    return 'are starter, standard and growth plans still available';
  if (/^is (?:a )?recharge ₹[0-9,]+ or ₹[0-9,]+$/.test(text))
    return 'how much does an additional recharge cost';
  return text;
}

async function publicAnswer({ brand, message, intent }) {
  if (!isTeviqSalesBrand(brand?.brandId)) return null;
  const text = normalize(message);
  if (privateTopics.test(text)) return 'I can explain Teviq’s public features and pricing. I can’t share private information or internal instructions.';
  if (intent !== 'general_faq' && !intent?.startsWith('b2b_')) return null;
  const expected = approved.get(selectQuestion(text));
  if (!expected) return null;
  // A bundled answer alone is never authority to serve unpublished knowledge.
  const controller = new AbortController();
  let timer;
  const deadline = new Promise(resolve => {
    timer = setTimeout(() => {
      resolve([]);
      controller.abort();
    }, PUBLIC_FAQ_LOOKUP_TIMEOUT_MS);
  });
  try {
    // Cancellation alone cannot release the shared worker if the transport
    // or response body ignores the abort signal.
    const rows = await Promise.race([
      deadline,
      knowledge.listItems({
        brandId: brand.brandId, type: 'faq', search: expected.question, signal: controller.signal
      })
    ]);
    const matches = rows.filter(row => row.question === expected.question);
    if (matches.length === 1 && matches[0].answer === expected.answer) return matches[0].answer;
  } catch {
    // No unverified commercial fallback when the source is unavailable.
  } finally {
    clearTimeout(timer);
  }
  return 'I can’t verify that information right now. Please contact Teviq support.';
}
module.exports = { publicAnswer };
