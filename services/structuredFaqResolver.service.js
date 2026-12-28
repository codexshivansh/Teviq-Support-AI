const structuredKnowledge = require("../knowledge/structuredKnowledge.service");
const { isTeviqSalesBrand } = require("./teviqSalesScope.service");
const { regionalCreditOffersPreview } = require("./creditBillingCatalog.service");

const PRICING_QUERY_PATTERN =
  /\b(?:pricings?|prices?|cost|costing|plans?|charges?|rate|kitna|kitne|kya price|how much)\b/i;

const TEAM_SEAT_QUERY_PATTERN =
  /\b(?:seats?|teammates?|team members?)\b|(?:सीट|टीम सदस्य)/iu;

const REGIONAL_QUERY_PATTERN = /\b(?:regional|international|india|indian|inr|usd|u\.s\. dollars?|us dollars?)\b/i;
const EXISTING_PLAN_QUERY_PATTERN = /\b(?:starter|standard|growth|legacy|existing|my plan|my subscription)\b/i;

function isPricingQuestion(message) {
  const text = String(message || "");
  return PRICING_QUERY_PATTERN.test(text) && !TEAM_SEAT_QUERY_PATTERN.test(text);
}

function prefersEnglish(message, language) {
  if (language === "english") return true;
  return /\b(?:what|how much|prices?|pricings?|cost|charges?)\b/i.test(String(message || ""));
}

function looksEnglish(question) {
  return /\b(?:what|how|price|pricing|cost|plan)\b/i.test(String(question || "")) &&
    !/\b(?:kya|kitna|kitne|hai|hain)\b/i.test(String(question || ""));
}

function pricingScore(faq) {
  const tags = Array.isArray(faq.tags) ? faq.tags.map((tag) => String(tag).toLowerCase()) : [];
  const question = String(faq.question || "");
  let score = 0;
  if (tags.includes("cost")) score += 6;
  if (/\b(?:pricing|prices?|cost|plans?)\b/i.test(question)) score += 5;
  if (tags.includes("pricing")) score += 2;
  if (tags.includes("trial") || /\b(?:trial|try|paying)\b/i.test(question)) score -= 6;
  return score;
}

function regionalPreviewFaq(message, env) {
  if (!REGIONAL_QUERY_PATTERN.test(message) || EXISTING_PLAN_QUERY_PATTERN.test(message)) return null;
  const offers = regionalCreditOffersPreview(env);
  if (!offers) return null;

  const offersText = offers.map(offer => {
    const india = offer.market === "india";
    const label = india ? "India" : "Supported international markets";
    const format = amountMinor => new Intl.NumberFormat(india ? "en-IN" : "en-US", {
      currency: offer.currency, style: "currency", minimumFractionDigits: amountMinor % 100 === 0 ? 0 : 2
    }).format(amountMinor / 100);
    const { authorizationWindowHours, minimumAccessHours, maximumAccessHours, firstChargeAfterSetupHours } = offer.trial;
    const trialHours = minimumAccessHours === maximumAccessHours
      ? minimumAccessHours : `${minimumAccessHours}–${maximumAccessHours}`;
    return [
      `${label}: ${format(offer.amountMinor)}/month with ${offer.monthlyCredits.toLocaleString("en-US")} monthly credits. ${format(offer.recharge.amountMinor)} per extra ${offer.recharge.priceQuantity.toLocaleString("en-US")} credits.`,
      `Authorize AutoPay within ${authorizationWindowHours} hours. Trial: ${trialHours} hours. First debit ${firstChargeAfterSetupHours} hours after setup.`
    ].join(" ");
  });
  return {
    question: "What does the regional Teviq pricing preview show?",
    answer: [
      "Staging preview only. Recharge rates are proposed. Trial activation is closed. Regional checkout and recharge are unavailable here.",
      "Existing subscriptions retain their terms.",
      ...offersText,
      "Website, WhatsApp and Instagram integrations are included, subject to onboarding and provider eligibility. Taxes and external messaging fees may apply.",
      "Trials require business verification."
    ].join(" ")
  };
}

async function resolveStructuredFaq({ brandId, message, language, env = process.env }) {
  if (!brandId || !isPricingQuestion(message)) return null;

  if (isTeviqSalesBrand(brandId)) {
    const preview = regionalPreviewFaq(message, env);
    if (preview) return preview;
  }

  const faqs = await structuredKnowledge.listItems({ brandId, type: "faq", search: "pricing" });
  const pricingFaqs = faqs
    .map((faq) => ({ faq, score: pricingScore(faq) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score);
  if (!pricingFaqs.length) return null;

  const wantEnglish = prefersEnglish(message, language);
  const bestScore = pricingFaqs[0].score;
  const best = pricingFaqs.filter(({ score }) => score === bestScore).map(({ faq }) => faq);
  return best.find((faq) => looksEnglish(faq.question) === wantEnglish) || best[0];
}

module.exports = { isPricingQuestion, resolveStructuredFaq };
