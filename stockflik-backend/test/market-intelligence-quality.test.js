'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { fetchMarketData, parseYahoo } = require('../services/marketData');
const {
  verifiedObservations, buildUserMessage, validateInterpretation, makeReport,
  generateMarketSummary, generateFreeMessage,
} = require('../services/gemini');
const { splitTelegramMessage, TELEGRAM_MESSAGE_LIMIT } = require('../services/telegram');

function recent() { return new Date().toISOString(); }
function sampleData(overrides = {}) {
  const as_of = recent();
  return {
    fetched_at: recent(),
    nifty: { pre_open: 24123.45, change_pct: 0.25, as_of },
    global: {
      sp500: { price: 6100, change_pct: 0.4, as_of },
      nasdaq: { price: 20100, change_pct: -0.1, as_of },
      nikkei: { price: 39000, change_pct: 0.2, as_of },
      gift_nifty: { price: 0, change_pct: null, as_of },
    },
    vix: { value: 14.2, as_of },
    gainers: [{ symbol: 'TESTCO', change_pct: 2.5, as_of }],
    losers: [{ symbol: 'OTHERCO', change_pct: -2.1, as_of }],
    fii_dii: null,
    ...overrides,
  };
}

test('verified inputs omit absent and stale fields and never introduce FII/DII values', () => {
  const data = sampleData({
    nifty: { pre_open: 50000, change_pct: 4, as_of: '2020-01-01T00:00:00Z' },
    global: { sp500: { change_pct: 1, as_of: recent() }, nasdaq: null, nikkei: null },
    gainers: [], losers: [], vix: null, fii_dii: null,
  });
  const facts = verifiedObservations(data);
  assert.deepEqual(facts.length, 1);
  assert.match(facts[0], /S&P 500/);
  assert.doesNotMatch(buildUserMessage(data), /50000|FII.*\d|DII.*\d/);
  assert.doesNotMatch(verifiedObservations(sampleData({ global: { sp500: { change_pct: '  ', as_of: recent() } } })).join('\n'), /S&P 500/);
});

test('Yahoo parser preserves source timestamp and rejects missing market metadata', () => {
  assert.equal(parseYahoo({ chart: { result: [] } }), null);
  const parsed = parseYahoo({ chart: { result: [{ meta: {
    regularMarketPrice: 101, chartPreviousClose: 100, regularMarketTime: 1794794400,
  } }] } });
  assert.equal(parsed.change_pct, 1);
  assert.equal(parsed.as_of, new Date(1794794400 * 1000).toISOString());
  assert.equal(parsed.source, 'Yahoo Finance chart API');
});

test('market-data retrieval records retrieval time, drops invalid movers, and does not mislabel Yahoo Nifty as GIFT', async () => {
  const originalGet = axios.get;
  const requested = [];
  const now = Math.floor(Date.now() / 1000);
  axios.get = async (url) => {
    requested.push(url);
    if (url === 'https://www.nseindia.com') return { headers: { 'set-cookie': [] } };
    if (url.includes('market-data-pre-open')) return { data: { data: [{ metadata: {
      symbol: 'NIFTY', previousClose: 24000, lastPrice: 24100, pChange: 0.4, lastUpdateTime: recent(),
    } }] } };
    if (url.includes('index=gainers')) return { data: { timestamp: recent(), data: [
      { symbol: 'GOOD', perChange: 1.2 }, { symbol: 'BAD', perChange: 'not-a-number' },
    ] } };
    if (url.includes('index=losers')) return { data: { timestamp: recent(), data: [] } };
    if (url.includes('allIndices')) return { data: { data: [{ indexSymbol: 'INDIA VIX', lastPrice: 13, timestamp: recent() }] } };
    return { data: { chart: { result: [{ meta: {
      regularMarketPrice: 100, chartPreviousClose: 99, regularMarketTime: now,
    } }] } } };
  };
  try {
    const data = await fetchMarketData();
    assert.ok(Date.parse(data.fetched_at));
    assert.deepEqual(data.gainers.map((row) => row.symbol), ['GOOD']);
    assert.equal(data.gainers[0].change_pct, 1.2);
    assert.equal(data.vix.value, 13);
    assert.equal(data.fii_dii, null);
    assert.equal(data.global.gift_nifty.price, null);
    assert.equal(requested.some((url) => url.includes('%5ENSEI')), false);
  } finally {
    axios.get = originalGet;
  }
});

test('malformed, factual, oversized and provider-failed AI output becomes a labeled degraded report', async () => {
  const data = sampleData();
  for (const response of ['', null, 'Nifty will reach 25000 tomorrow.', 'A 2% rise looks positive.', 'x'.repeat(700)]) {
    assert.equal(validateInterpretation(response, data), null);
  }
  const failClient = () => { throw new Error('mock provider down'); };
  const failed = await generateMarketSummary(data, undefined, { getClient: failClient });
  assert.equal(failed.status, 'failed');
  assert.match(failed.message, /LIMITED SERVICE/);
  assert.match(failed.message, /Verified market observations/);
  const missing = await generateMarketSummary({ fetched_at: recent(), nifty: null, global: {} }, undefined, { getClient: failClient });
  assert.deepEqual(missing, { status: 'failed', reason: 'no_verified_market_observations' });
});

test('complete reports separate facts from interpretation and free reports omit premium levels and stock picks', async () => {
  const data = sampleData();
  const mock = () => ({
    chat: { completions: { create: async () => ({
      choices: [{ message: { content: 'Overall, mixed overseas cues suggest caution may be appropriate.' } }],
    }) } },
  });
  const premium = await generateMarketSummary(data, undefined, { getClient: mock });
  const free = await generateFreeMessage(data, { getClient: mock });
  assert.equal(premium.status, 'complete');
  assert.match(premium.message, /Interpretation \(AI-generated\)/);
  assert.match(premium.message, /Nifty pre-open level: 24123\.45/);
  assert.match(premium.message, /FII\/DII flows: unavailable/);
  assert.equal(free.status, 'complete');
  assert.doesNotMatch(free.message, /24123|TESTCO|OTHERCO|India VIX/);
  assert.match(free.message, /Premium Nifty levels and stock lists are not included/);
});

test('Telegram splitting stays within API message limits for Unicode text', () => {
  const chunks = splitTelegramMessage('📈'.repeat(5000));
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => Array.from(chunk).length <= TELEGRAM_MESSAGE_LIMIT));
});

