'use strict';

require('dotenv').config();

const Groq = require('groq-sdk');
const { splitTelegramMessage, TELEGRAM_MESSAGE_LIMIT } = require('./telegram');

const MODEL = 'llama-3.3-70b-versatile';
const MAX_AI_INTERPRETATION_CHARS = 650;
const DEFAULT_PROMPT = `Write exactly one short, neutral interpretation for an Indian pre-market briefing using only the supplied verified observations. Start with "Overall,". Do not state or infer prices, levels, percentages, flows, stock names, events, causes, forecasts, recommendations, or facts. Do not add headings, dates, or figures. Describe only a cautious general market tone. Clearly treat this as interpretation, not data.`;
const FREE_TIER_PROMPT = DEFAULT_PROMPT;

let _client = null;
function getClient() {
  if (!_client) {
    if (!process.env.GROQ_API_KEY) throw new Error('GROQ_API_KEY is not set in environment');
    _client = new Groq({ apiKey: process.env.GROQ_API_KEY });
  }
  return _client;
}

function isFiniteNumber(value) {
  return value !== null && value !== undefined &&
    (typeof value === 'number' || typeof value === 'string') &&
    !(typeof value === 'string' && value.trim() === '') && Number.isFinite(Number(value));
}

function isUsableSourceTime(value, now = Date.now()) {
  if (!value) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed <= now + 5 * 60_000 && now - parsed <= 72 * 60 * 60_000;
}

function verifiedObservations(data = {}, { tier = 'premium' } = {}) {
  const rows = [];
  const add = (label, item, fields) => {
    if (!isUsableSourceTime(item?.as_of)) return;
    for (const [key, title, suffix = ''] of fields) {
      if (isFiniteNumber(item?.[key])) rows.push(`${label} ${title}: ${Number(item[key])}${suffix}${item.as_of ? ` (as of ${item.as_of})` : ''}`);
    }
  };
  if (tier !== 'free') add('Nifty pre-open', data.nifty, [['pre_open', 'level'], ['change_pct', 'change', '%']]);
  for (const [key, label] of [['sp500', 'S&P 500'], ['nasdaq', 'Nasdaq'], ['nikkei', 'Nikkei'], ['gift_nifty', 'GIFT Nifty']]) {
    add(label, data.global?.[key], [['price', 'reported level'], ['change_pct', 'change', '%']]);
  }
  if (tier !== 'free' && isUsableSourceTime(data.vix?.as_of) && isFiniteNumber(data.vix?.value ?? data.vix)) rows.push(`India VIX: ${Number(data.vix?.value ?? data.vix)} (as of ${data.vix.as_of})`);
  if (tier !== 'free') for (const row of data.gainers || []) if (row && typeof row.symbol === 'string' && isFiniteNumber(row.change_pct) && isUsableSourceTime(row.as_of)) rows.push(`Gainer ${row.symbol}: ${Number(row.change_pct)}% (as of ${row.as_of})`);
  if (tier !== 'free') for (const row of data.losers || []) if (row && typeof row.symbol === 'string' && isFiniteNumber(row.change_pct) && isUsableSourceTime(row.as_of)) rows.push(`Loser ${row.symbol}: ${Number(row.change_pct)}% (as of ${row.as_of})`);
  return rows;
}

function buildUserMessage(marketData) {
  const tier = marketData?._report_tier || 'premium';
  return `Verified observations follow. These are the only facts available. No FII/DII data is supplied.\n${verifiedObservations(marketData, { tier }).join('\n') || 'No verified numeric observations are available.'}\n\nReturn only a brief qualitative interpretation. Do not repeat or add facts.`;
}

function validateInterpretation(raw, marketData) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim().replace(/^```(?:text|markdown)?\s*/i, '').replace(/\s*```$/, '').trim();
  if (!text || text.length > MAX_AI_INTERPRETATION_CHARS || !/^Overall,\s/i.test(text) || /[.!?].+\S|\n|\b(?:FII|DII|buy|sell|target|support|resistance|will|likely|expected|forecast|tomorrow|today's event|driven by|because|due to)\b/i.test(text)) return null;
  if (/[₹$€£]|\b\d+(?:[,.]\d+)*(?:\s*%|\s*(?:points?|pts|crore|lakh))?\b/i.test(text)) return null;
  if (/\b[A-Z][a-z]{2,}\b|\b[A-Z]{2,}\b/.test(text.slice('Overall,'.length))) return null;
  const suppliedNames = new Set([...(marketData?.gainers || []), ...(marketData?.losers || [])].map((r) => typeof r === 'string' ? r.split(/\s+/)[0] : r?.symbol).filter(Boolean).map((s) => s.toLowerCase()));
  if ([...suppliedNames].some((name) => new RegExp(`\\b${name.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}\\b`, 'i').test(text))) return null;
  if (/(?:\b(?:nifty|bank nifty|sensex|vix|gift nifty)\b)[^.!?]{0,50}\b(?:at|to|above|below|near|reach|hit)\b/i.test(text)) return null;
  return text;
}

async function requestInterpretation(marketData, customPrompt, dependencies = {}) {
  if (!verifiedObservations(marketData).length) return { status: 'failed', reason: 'no_verified_market_observations' };
  try {
    // Database and ad-hoc prompts are intentionally ignored: they may request unsupported claims.
    const systemPrompt = DEFAULT_PROMPT;
    const client = (dependencies.getClient || getClient)();
    const completion = await client.chat.completions.create({
      model: MODEL,
      messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: buildUserMessage(marketData) }],
      temperature: 0.2,
      max_tokens: 180,
    });
    const text = validateInterpretation(completion?.choices?.[0]?.message?.content, marketData);
    if (!text || text.length > TELEGRAM_MESSAGE_LIMIT) return { status: 'failed', reason: 'invalid_model_response' };
    return { status: 'complete', interpretation: text };
  } catch (error) {
    console.error(`[groq] Interpretation generation failed: ${error.message}`);
    return { status: 'failed', reason: 'ai_provider_failure' };
  }
}

function makeReport(marketData, interpretation, tier) {
  const observations = verifiedObservations(marketData, { tier });
  if (!observations.length) return null;
  const lines = [
    `Stockflik ${tier === 'free' ? 'Free' : 'Market'} Brief`,
    `Market data retrieved: ${marketData.fetched_at || 'timestamp unavailable'}`,
    '',
    'Verified market observations:',
    ...observations.slice(0, tier === 'free' ? 4 : 12).map((line) => `• ${line}`),
    ...(marketData.fii_dii?.as_of && Array.isArray(marketData.fii_dii?.values)
      ? [`FII/DII (source ${marketData.fii_dii.as_of}): ${marketData.fii_dii.values.join(', ')}`]
      : ['FII/DII flows: unavailable from configured market-data sources']),
  ];
  if (tier === 'free') lines.push('', 'Premium Nifty levels and stock lists are not included in the free brief.');
  if (interpretation) lines.push('', 'Interpretation (AI-generated):', interpretation);
  else lines.unshift('LIMITED SERVICE — AI interpretation is unavailable; verified observations only.');
  lines.push('', 'For information only; not investment advice.');
  const result = lines.join('\n');
  return splitTelegramMessage(result).length === 1 ? result : null;
}

async function generateReport(marketData, tier, customPrompt, dependencies) {
  const input = tier === 'free' ? { ...marketData, nifty: null, gainers: [], losers: [], vix: null, _report_tier: 'free' } : marketData;
  const generated = await requestInterpretation(input, customPrompt, dependencies);
  const message = makeReport(input, generated.status === 'complete' ? generated.interpretation : null, tier);
  if (!message) return { status: 'failed', reason: generated.reason || 'no_verified_market_observations' };
  return { status: generated.status, message, reason: generated.reason || null };
}

async function generateMarketSummary(marketData, customPrompt, dependencies) { return generateReport(marketData, 'premium', customPrompt, dependencies); }
async function generateFreeMessage(marketData, dependencies) { return generateReport(marketData, 'free', FREE_TIER_PROMPT, dependencies); }

async function generateABTest(marketData, promptA, promptB) {
  const [a, b] = await Promise.all([generateMarketSummary(marketData, promptA), generateMarketSummary(marketData, promptB)]);
  return { message_a: a.message || null, message_b: b.message || null, market_data: marketData };
}

module.exports = {
  generateMarketSummary, generateFreeMessage, generateABTest,
  buildUserMessage, verifiedObservations, validateInterpretation, makeReport,
  DEFAULT_PROMPT, FREE_TIER_PROMPT, MAX_AI_INTERPRETATION_CHARS,
  isUsableSourceTime,
};
