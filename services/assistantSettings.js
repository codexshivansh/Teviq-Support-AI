const SUPPORT_LANGUAGES = new Set(["Hindi", "English", "Hinglish"]);

const REPLY_TONES = new Map([
  ["default", ""],
  ["friendly", "Use warm, approachable language while keeping the answer clear and professional."],
  ["formal", "Use polite, professional language and avoid casual phrasing."]
]);

module.exports = { SUPPORT_LANGUAGES, REPLY_TONES };
