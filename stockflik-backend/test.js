require('dotenv').config();

const { getStats, getConfig }       = require('./services/db');
const { fetchMarketData }           = require('./services/marketData');
const { generateMarketSummary }     = require('./services/gemini');
const { sendTextMessage }           = require('./services/whatsapp');

let passed = 0;
let failed = 0;

function logPass(label) {
  console.log(`  ✅ PASS — ${label}`);
  passed++;
}

function logFail(label, reason) {
  console.log(`  ❌ FAIL — ${label}`);
  console.log(`         Reason: ${reason}`);
  failed++;
}

// ─────────────────────────────────────────────────────────────────────────────
// TEST 1 — Environment variables
// ─────────────────────────────────────────────────────────────────────────────

async function test1() {
  console.log('\nTEST 1 — Environment Variables');

  const required = [
    'GROQ_API_KEY',
    'WHATSAPP_TOKEN',
    'WHATSAPP_PHONE_NUMBER_ID',
    'SUPABASE_URL',
    'SUPABASE_KEY',
    'ADMIN_PASSWORD',
    'TEST_PHONE',
  ];

  const missing = required.filter((key) => !process.env[key]);

  if (missing.length === 0) {
    logPass('All required environment variables are set');
  } else {
    logFail('Environment variables', `Missing: ${missing.join(', ')}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// TEST 2 — Supabase connection
// ─────────────────────────────────────────────────────────────────────────────

async function test2() {
  console.log('\nTEST 2 — Supabase Connection');

  try {
    const stats = await getStats();
    if (stats && typeof stats === 'object') {
      logPass('getStats() returned a valid object');
      console.log('         Stats:', JSON.stringify(stats));
    } else {
      logFail('Supabase connection', 'getStats() did not return an object');
    }
  } catch (err) {
    logFail('Supabase connection', err.message);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// TEST 3 — Market data fetch
// ─────────────────────────────────────────────────────────────────────────────

async function test3() {
  console.log('\nTEST 3 — Market Data Fetch');

  try {
    const data = await fetchMarketData();

    if (!data || !data.nifty) {
      logFail('fetchMarketData()', 'Returned null or missing nifty field');
      return;
    }

    logPass('fetchMarketData() returned data with nifty field');
    console.log('         Full market data:');
    console.log(JSON.stringify(data, null, 2));
  } catch (err) {
    logFail('fetchMarketData()', err.message);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// TEST 4 — Gemini message generation
// ─────────────────────────────────────────────────────────────────────────────

async function test4() {
  console.log('\nTEST 4 — Gemini Message Generation');

  const mockData = {
    nifty: {
      prev_close:  24177,
      pre_open:    24050,
      change:      -127,
      change_pct:  -0.52,
    },
    global: {
      sp500:      { price: 7126,  change_pct: 1.2  },
      nasdaq:     { price: 24468, change_pct: 1.5  },
      nikkei:     { price: 38200, change_pct: -0.3 },
      gift_nifty: { price: 23966, change_pct: -0.6 },
    },
    gainers:    ['MARUTI +4.6%', 'TECHM +3.7%', 'COALINDIA +3.5%'],
    losers:     ['SUNPHARMA -1.2%', 'ONGC -0.8%'],
    vix:        18.68,
    fetched_at: new Date().toISOString(),
  };

  try {
    const message = await generateMarketSummary(mockData);

    if (!message || message.trim() === '' || message.length <= 100) {
      logFail('generateMarketSummary()', `Message too short or empty (${message?.length ?? 0} chars)`);
      return;
    }

    logPass(`generateMarketSummary() returned a message (${message.length} chars)`);
    console.log('         Generated message:');
    console.log('         ─────────────────────────────────────');
    console.log(message);
    console.log('         ─────────────────────────────────────');
  } catch (err) {
    logFail('generateMarketSummary()', err.message);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// TEST 5 — WhatsApp test message
// ─────────────────────────────────────────────────────────────────────────────

async function test5() {
  console.log('\nTEST 5 — WhatsApp Test Message');

  try {
    const result = await sendTextMessage(
      process.env.TEST_PHONE,
      'STOCKFLIK TEST: System is working. This is a test message from your automated platform.'
    );

    if (result.success) {
      logPass(`Message sent to ${process.env.TEST_PHONE}`);
      console.log(`         Message ID: ${result.messageId}`);
    } else {
      logFail('sendTextMessage()', result.error);
      console.log('         Full error:', result.error);
    }
  } catch (err) {
    logFail('sendTextMessage()', err.message);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// TEST 6 — Config read
// ─────────────────────────────────────────────────────────────────────────────

async function test6() {
  console.log('\nTEST 6 — Config Read');

  try {
    const config = await getConfig();

    if (config && typeof config === 'object' && 'ai_engine' in config) {
      logPass('getConfig() returned object with ai_engine key');
      console.log(`         ai_engine: ${config.ai_engine}`);
      console.log(`         gemini_model: ${config.gemini_model}`);
      console.log(`         send_time: ${config.send_time}`);
    } else {
      logFail('getConfig()', 'Returned object is missing ai_engine key — did you run supabase_schema.sql?');
    }
  } catch (err) {
    logFail('getConfig()', err.message);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Runner
// ─────────────────────────────────────────────────────────────────────────────

(async () => {
  console.log('====================================');
  console.log('STOCKFLIK — END TO END TEST SUITE');
  console.log(`Started: ${new Date().toISOString()}`);
  console.log('====================================');

  await test1();
  await test2();
  await test3();
  await test4();
  await test5();
  await test6();

  console.log('\n====================================');
  console.log(`Total tests : 6`);
  console.log(`Passed      : ${passed}`);
  console.log(`Failed      : ${failed}`);
  console.log('====================================');

  if (failed === 0) {
    console.log('✅ STOCKFLIK SYSTEM READY TO GO LIVE');
  } else {
    console.log('❌ FIX THE FAILING TESTS BEFORE GOING LIVE');
  }

  console.log('====================================\n');
  process.exit(failed === 0 ? 0 : 1);
})();
