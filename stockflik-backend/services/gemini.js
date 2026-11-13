require('dotenv').config();

const Groq = require('groq-sdk');
const { getConfig } = require('./db');

const MODEL    = 'llama-3.3-70b-versatile';
const FALLBACK = 'Markets opening today. Global cues mixed. Watch key Nifty levels. Trade carefully. — Stockflik 📈';

const DEFAULT_PROMPT = 'You are a senior market analyst writing a WhatsApp pre-market brief for Indian retail investors — both beginners and experienced. Use the market data provided. Start with market mood: BULLISH/CAUTIOUS/BEARISH with one emoji and one sentence why. Then 4 sections: Global Cues (2-3 lines, what it means not just numbers), Nifty Outlook (likely open, key support, key resistance, what to watch), Sectors and Stocks to Watch (3 specific points with stock names and action guidance), One Thing to Avoid Today (one specific caution). End with: Key level to watch: Nifty [NUMBER]. Above = bullish. Below = stay cautious. Footer: Stockflik 📈. Rules: under 300 words, use WhatsApp bold with asterisks, never say buy or sell, sound like a knowledgeable warm friend, every section must use actual data provided.';

let _client = null;

function getClient() {
  if (!_client) {
    if (!process.env.GROQ_API_KEY) throw new Error('GROQ_API_KEY is not set in environment');
    _client = new Groq({ apiKey: process.env.GROQ_API_KEY });
  }
  return _client;
}

// ── User message builder ──────────────────────────────────────────────────────

function buildUserMessage(marketData) {
  const { nifty, global: g, gainers, losers, vix } = marketData;

  const fmt    = (val) => (val != null ? val : 'N/A');
  const fmtPct = (val) => (val != null ? `${val}%` : 'N/A');

  const niftyBlock = `NIFTY DATA:
Previous Close: ${fmt(nifty?.prev_close)}
Pre-Open Level: ${fmt(nifty?.pre_open)}
Change: ${fmt(nifty?.change)} (${fmtPct(nifty?.change_pct)})`;

  const globalBlock = `GLOBAL MARKETS:
S&P 500: ${fmt(g?.sp500?.price)} (${fmtPct(g?.sp500?.change_pct)})
Nasdaq: ${fmt(g?.nasdaq?.price)} (${fmtPct(g?.nasdaq?.change_pct)})
Nikkei: ${fmt(g?.nikkei?.price)} (${fmtPct(g?.nikkei?.change_pct)})
GIFT Nifty: ${fmt(g?.gift_nifty?.price)} (${fmtPct(g?.gift_nifty?.change_pct)})`;

  const gainersLine = gainers?.length ? gainers.join(', ') : 'N/A';
  const losersLine  = losers?.length  ? losers.join(', ')  : 'N/A';

  const today = new Date().toLocaleDateString('en-IN', {
    weekday:  'long',
    year:     'numeric',
    month:    'long',
    day:      'numeric',
    timeZone: 'Asia/Kolkata',
  });

  return `Here is today's pre-market market data for Indian markets:

${niftyBlock}

${globalBlock}

TOP GAINERS YESTERDAY: ${gainersLine}
TOP LOSERS YESTERDAY: ${losersLine}
INDIA VIX: ${fmt(vix)}
Date: ${today}

Generate the pre-market WhatsApp brief now.`;
}

// ── generateMarketSummary ─────────────────────────────────────────────────────

async function generateMarketSummary(marketData, customPrompt) {
  try {
    console.log('[groq] Starting market summary generation...');

    let systemPrompt = customPrompt;
    if (!systemPrompt) {
      console.log('[groq] No custom prompt — loading gemini_prompt from configs...');
      const config = await getConfig();
      systemPrompt = config.gemini_prompt || DEFAULT_PROMPT;
      const source = config.gemini_prompt ? 'DB' : 'hardcoded default';
      console.log(`[groq] System prompt loaded from ${source}`);
    } else {
      console.log('[groq] Using provided custom prompt');
    }

    const userMessage = buildUserMessage(marketData);
    console.log('[groq] User message built');

    console.log('[groq] Calling Groq API...');

    const completion = await getClient().chat.completions.create({
      model: MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user',   content: userMessage  },
      ],
      temperature:      0.7,
      max_tokens:       700,
    });

    const text = completion.choices[0]?.message?.content?.trim();
    if (!text) throw new Error('Groq returned empty response');

    console.log(`[groq] Summary generated successfully (${text.length} chars)`);
    return text;

  } catch (err) {
    console.error(`[groq] generateMarketSummary failed — ${err.message}`);
    return FALLBACK;
  }
}

// ── generateFreeMessage ───────────────────────────────────────────────────────
// Teaser version of the brief shown to free-tier users. Mood + global cues are
// unlocked; Nifty levels and stocks are deliberately redacted to nudge upgrade.

const FREE_TIER_PROMPT =
  `You are a senior market analyst writing a TEASER WhatsApp pre-market brief ` +
  `for free-tier Indian retail investors. Use the market data provided. ` +
  `Structure exactly: ` +
  `1) Market mood line: BULLISH/CAUTIOUS/BEARISH with one emoji and one short sentence why. ` +
  `2) *Global Cues* section: 2-3 lines, what it means not just numbers — use the actual data. ` +
  `3) *Nifty Outlook* section: replace the entire body with exactly this line: ` +
  `🔒 Upgrade to see exact support/resistance ` +
  `4) *Sectors & Stocks to Watch* section: replace the entire body with exactly this line: ` +
  `🔒 Upgrade to unlock today's stock picks ` +
  `5) Footer: Stockflik 📈 ` +
  `Rules: under 180 words total, use WhatsApp bold with asterisks, never say buy or sell, ` +
  `warm tone, do NOT mention any specific Nifty level numbers in your output, ` +
  `do NOT mention any specific stock names in your output.`;

async function generateFreeMessage(marketData) {
  try {
    console.log('[groq] Starting FREE-tier teaser generation...');

    const userMessage = buildUserMessage(marketData);

    const completion = await getClient().chat.completions.create({
      model: MODEL,
      messages: [
        { role: 'system', content: FREE_TIER_PROMPT },
        { role: 'user',   content: userMessage     },
      ],
      temperature: 0.6,
      max_tokens:  500,
    });

    const text = completion.choices[0]?.message?.content?.trim();
    if (!text) throw new Error('Groq returned empty teaser response');

    console.log(`[groq] Teaser generated (${text.length} chars)`);
    return text;
  } catch (err) {
    console.error(`[groq] generateFreeMessage failed — ${err.message}`);
    return (
      `📈 *Stockflik — Pre-market brief*\n\n` +
      `*Global Cues*\nGlobal markets mixed overnight. Watch GIFT Nifty for direction.\n\n` +
      `*Nifty Outlook*\n🔒 Upgrade to see exact support/resistance\n\n` +
      `*Sectors & Stocks to Watch*\n🔒 Upgrade to unlock today's stock picks\n\n` +
      `— Stockflik 📈`
    );
  }
}

// ── generateABTest ────────────────────────────────────────────────────────────

async function generateABTest(marketData, promptA, promptB) {
  console.log('[groq] Starting A/B test — generating two variants...');

  const [message_a, message_b] = await Promise.all([
    generateMarketSummary(marketData, promptA),
    generateMarketSummary(marketData, promptB),
  ]);

  console.log('[groq] A/B test complete');

  return { message_a, message_b, market_data: marketData };
}

module.exports = {
  generateMarketSummary,
  generateFreeMessage,
  generateABTest,
};
