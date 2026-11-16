const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const adminPath = require.resolve('../routes/admin');
const dbPath = require.resolve('../services/db');
const razorpayPath = require.resolve('../services/razorpay');
const marketDataPath = require.resolve('../services/marketData');
const geminiPath = require.resolve('../services/gemini');
const htmlPath = path.join(__dirname, '..', 'stockflik-admin.html');

test('admin dashboard keeps credentials out of localStorage and escapes dynamic HTML fields', () => {
  const html = fs.readFileSync(htmlPath, 'utf8');
  assert.doesNotMatch(html, /localStorage\.(?:getItem|setItem)\(['"]adminPass/);
  const escapeSource = html.match(/const escapeHtml = ([^\r\n]+);/);
  assert.ok(escapeSource, 'shared HTML escaping helper exists');
  const escapeHtml = vm.runInNewContext(`(${escapeSource[1]})`);
  assert.equal(escapeHtml('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
  for (const [dynamic, rendered] of Object.entries({
    'c.name': 'escapeHtml(c.name', 'c.phone': 'escapeHtml(c.phone', 'c.status': 'escapeHtml(c.status',
    's.phone': 'escapeHtml(s.phone', 's.message': 'escapeHtml((s.message',
    'w.error_message': 'escapeHtml(w.error_message', 'row.error_message': 'escapeHtml(row.error_message',
    'res.message': 'escapeHtml(String(res.message',
  })) {
    assert.ok(html.includes(rendered), `expected safe rendering for ${dynamic}`);
  }
  const dashboard = html.slice(html.indexOf('id="tab-dashboard"'), html.indexOf('id="tab-contacts"'));
  assert.doesNotMatch(dashboard, /Apr 1[0-6], 2026|24 contacts total|96\.2%|1,800/);
});

test('admin preview adapts the structured report result to the frontend string contract', async () => {
  const originals = new Map([adminPath, marketDataPath, geminiPath].map((file) => [file, require.cache[file]]));
  require.cache[marketDataPath] = { id: marketDataPath, filename: marketDataPath, loaded: true, exports: {
    fetchMarketData: async () => ({ fetched_at: '2026-11-16T00:00:00.000Z' }),
  } };
  require.cache[geminiPath] = { id: geminiPath, filename: geminiPath, loaded: true, exports: {
    generateMarketSummary: async () => ({ status: 'failed', reason: 'ai_provider_failure', message: 'LIMITED SERVICE — verified facts only' }),
    generateABTest: async () => ({}),
  } };
  delete require.cache[adminPath];
  try {
    const router = require('../routes/admin');
    const handler = router.stack.find((layer) => layer.route?.path === '/preview').route.stack.at(-1).handle;
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await handler({ body: {} }, res);
    assert.equal(res.body.message, 'LIMITED SERVICE — verified facts only');
    assert.equal(res.body.generation_status, 'failed');
  } finally {
    for (const file of [adminPath, marketDataPath, geminiPath]) {
      const original = originals.get(file);
      if (original) require.cache[file] = original; else delete require.cache[file];
    }
  }
});

test('admin routes require a short lived cookie session and never accept the shared password header', () => {
  const originalPassword = process.env.ADMIN_PASSWORD;
  process.env.ADMIN_PASSWORD = 'admin-test-password';
  delete require.cache[adminPath];
  const router = require('../routes/admin');
  const login = router.stack.find((layer) => layer.route?.path === '/login').route.stack[0].handle;
  let cookie;
  const loginRes = { setHeader: (_key, value) => { cookie = value; }, json: (value) => value, status() { return this; } };
  login({ body: { password: 'admin-test-password' }, secure: true, headers: {} }, loginRes);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /Secure/);
  const auth = router.adminAuth;
  const paymentHealthIndex = router.stack.findIndex((layer) => layer.route?.path === '/payment-health');
  const reconcileIndex = router.stack.findIndex((layer) => layer.route?.path === '/payment-reconcile/link-pending');
  const authIndex = router.stack.findIndex((layer) => layer.name === 'adminAuth');
  assert.ok(paymentHealthIndex > authIndex && reconcileIndex > authIndex && authIndex >= 0,
    'payment health and reconciliation routes are registered behind admin session authentication');
  let nextCalled = false;
  auth({ headers: { authorization: 'admin-test-password' } }, { status(code) { this.code = code; return this; }, json(body) { this.body = body; } }, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  let authorized = false;
  auth({ headers: { cookie: cookie.split(';')[0] } }, {}, () => { authorized = true; });
  assert.equal(authorized, true);
  if (originalPassword === undefined) delete process.env.ADMIN_PASSWORD;
  else process.env.ADMIN_PASSWORD = originalPassword;
});

test('admin reconciliation fetches and verifies provider ownership and plan before linking the pending claim', async () => {
  const originalAdmin = require.cache[adminPath];
  const originalDb = require.cache[dbPath];
  const originalRazorpay = require.cache[razorpayPath];
  const workerPath = require.resolve('../services/razorpayWebhookWorker');
  const originalWorker = require.cache[workerPath];
  const originalPlan = process.env.RAZORPAY_PLAN_ID;
  const id = '11111111-1111-4111-8111-111111111111';
  const claim = 'pending:22222222-2222-4222-8222-222222222222';
  let dbArgs;
  let wakeCount = 0;
  let fetchedSubscription = { id: 'sub_12345678', notes: { subscriber_id: id, plan_type: 'annual' }, plan_id: 'plan_annual' };
  process.env.RAZORPAY_PLAN_ID = 'plan_annual';
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: {
    getSubscriberById: async () => ({ id, status: 'free', plan_type: 'annual', razorpay_subscription_id: claim }),
    reconcilePendingRazorpaySubscription: async (args) => { dbArgs = args; return { linked: true, requeued: 1 }; },
  } };
  require.cache[razorpayPath] = { id: razorpayPath, filename: razorpayPath, loaded: true, exports: {
    fetchSubscription: async () => fetchedSubscription,
  } };
  require.cache[workerPath] = { id: workerPath, filename: workerPath, loaded: true, exports: { wake: () => { wakeCount++; } } };
  delete require.cache[adminPath];
  try {
    const router = require('../routes/admin');
    const route = router.stack.find((layer) => layer.route?.path === '/payment-reconcile/link-pending').route.stack.at(-1).handle;
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await route({ body: { subscriber_id: id, subscription_id: 'sub_12345678' } }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(dbArgs, { subscriberId: id, expectedClaim: claim, subscriptionId: 'sub_12345678' });
    assert.equal(res.body.failed_events_requeued, 1);
    assert.equal(wakeCount, 1);
    fetchedSubscription = null;
    const missing = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await route({ body: { subscriber_id: id, subscription_id: 'sub_missing1234' } }, missing);
    assert.equal(missing.statusCode, 409);
    assert.equal(dbArgs.subscriptionId, 'sub_12345678', 'missing provider subscriptions never change local claims');
  } finally {
    if (originalPlan === undefined) delete process.env.RAZORPAY_PLAN_ID;
    else process.env.RAZORPAY_PLAN_ID = originalPlan;
    for (const [key, original] of [[adminPath, originalAdmin], [dbPath, originalDb], [razorpayPath, originalRazorpay], [workerPath, originalWorker]]) {
      if (original) require.cache[key] = original; else delete require.cache[key];
    }
  }
});

test('admin payment-link flow stops when conditional subscription assignment fails', async () => {
  const originalAdmin = require.cache[adminPath];
  const originalDb = require.cache[dbPath];
  const originalRazorpay = require.cache[razorpayPath];
  let providerCalls = 0;
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: {
    getSubscriberByPhoneStrict: async () => ({ id: 'sub-1', phone: '+919876543210', name: 'Tester', status: 'free', razorpay_subscription_id: null }),
    getWhatsAppConsentBySubscriberId: async () => ({ consent_status: 'opted_in' }),
    claimSubscriberSubscription: async () => ({ success: false, conflict: true }),
    completeSubscriberSubscriptionClaim: async () => false,
    releaseSubscriberSubscriptionClaim: async () => true,
  } };
  require.cache[razorpayPath] = { id: razorpayPath, filename: razorpayPath, loaded: true, exports: { createSubscription: async () => { providerCalls++; return { id: 'provider-sub' }; } } };
  delete require.cache[adminPath];
  try {
    const router = require('../routes/admin');
    const route = router.stack.find((layer) => layer.route?.path === '/send-payment-link').route.stack.at(-1).handle;
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await route({ body: { phone: '+919876543210' } }, res);
    assert.equal(res.statusCode, 409);
    assert.equal(providerCalls, 0);
  } finally {
    for (const [key, original] of [[adminPath, originalAdmin], [dbPath, originalDb], [razorpayPath, originalRazorpay]]) {
      if (original) require.cache[key] = original; else delete require.cache[key];
    }
  }
});

test('admin payment-link flow does not return or send an unlinked provider subscription', async () => {
  const originalAdmin = require.cache[adminPath];
  const originalDb = require.cache[dbPath];
  const originalRazorpay = require.cache[razorpayPath];
  let sent = false;
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: {
    getSubscriberByPhoneStrict: async () => ({ id: 'sub-1', phone: '+919876543210', name: 'Tester', status: 'free', razorpay_subscription_id: null }),
    getWhatsAppConsentBySubscriberId: async () => ({ consent_status: 'opted_in', consent_source: 'test', consent_at: new Date().toISOString() }),
    claimSubscriberSubscription: async () => ({ success: true }),
    completeSubscriberSubscriptionClaim: async () => false,
    releaseSubscriberSubscriptionClaim: async () => true,
  } };
  require.cache[razorpayPath] = { id: razorpayPath, filename: razorpayPath, loaded: true, exports: { createSubscription: async () => ({ id: 'provider-sub', short_url: 'https://checkout.invalid' }) } };
  const whatsappPath = require.resolve('../services/whatsapp');
  const originalWhatsapp = require.cache[whatsappPath];
  require.cache[whatsappPath] = { id: whatsappPath, filename: whatsappPath, loaded: true, exports: {
    validatePhone: (phone) => /^\+91[6-9]\d{9}$/.test(phone), sendTextMessage: async () => { sent = true; return { success: true }; },
  } };
  delete require.cache[adminPath];
  try {
    const router = require('../routes/admin');
    const route = router.stack.find((layer) => layer.route?.path === '/send-payment-link').route.stack.at(-1).handle;
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await route({ body: { phone: '+919876543210' } }, res);
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.subscription_id, undefined);
    assert.equal(sent, false);
  } finally {
    for (const [key, original] of [[adminPath, originalAdmin], [dbPath, originalDb], [razorpayPath, originalRazorpay], [whatsappPath, originalWhatsapp]]) {
      if (original) require.cache[key] = original; else delete require.cache[key];
    }
  }
});

test('dashboard data uses strict Telegram table counts and reports scheduler health unavailable', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'services', 'db.js'), 'utf8');
  assert.match(source, /telegram_connections'[\s\S]*count: 'exact'/);
  assert.match(source, /telegram_preferences'[\s\S]*briefing_enabled/);
  assert.match(source, /telegram_delivery_logs'[\s\S]*message_type, idempotency_key[\s\S]*daily_briefing/);
  assert.match(source, /health: 'unavailable'/);
  assert.match(source, /nextIst\.getTime\(\) - 330 \* 60 \* 1000/);
});

test('dashboard metrics reflect database counts, Telegram outcomes, and missing scheduler health', async () => {
  const originalDb = require.cache[dbPath];
  const supabaseJsPath = require.resolve('@supabase/supabase-js');
  const originalSupabaseJs = require.cache[supabaseJsPath];
  const originalSupabaseUrl = process.env.SUPABASE_URL;
  const originalSupabaseKey = process.env.SUPABASE_KEY;
  const logs = [
    { id: 1, subscriber_id: 's1', status: 'sent', message_type: 'daily_briefing', idempotency_key: 'run-x', created_at: '2026-01-06T02:45:00Z', sent_at: '2026-01-06T02:45:01Z' },
    { id: 2, subscriber_id: 's2', status: 'failed', message_type: 'daily_briefing', idempotency_key: 'run-x', created_at: '2026-01-06T02:45:00Z', sent_at: null },
    { id: 3, subscriber_id: 's3', status: 'sent', message_type: 'daily_briefing', idempotency_key: 'older-run', created_at: '2026-01-05T02:45:00Z', sent_at: '2026-01-05T02:45:01Z' },
  ];
  const counts = { subscribers: 8, telegram_connections: 3, telegram_preferences: 2 };
  const fakeClient = {
    from(table) {
      let mode = 'count';
      const query = {
        select(_fields, options) { mode = options?.head ? 'count' : 'rows'; return query; },
        neq() { return query; }, eq() { return query; }, or() { return query; }, is() { return query; }, order() { return query; }, limit() { return query; },
        then(resolve, reject) {
          let result;
          if (table === 'subscribers' && mode === 'count') result = { count: 8, data: null };
          if (table === 'subscribers' && mode === 'count' && query.status === 'paid') result = { count: 2, data: null };
          if (table === 'subscribers' && mode === 'count' && query.status === 'free') result = { count: 5, data: null };
          if (table === 'telegram_connections') result = { count: counts.telegram_connections, data: null };
          if (table === 'telegram_preferences') result = { count: counts.telegram_preferences, data: null };
          if (table === 'telegram_delivery_logs') result = { data: logs, error: null };
          return Promise.resolve(result || { count: 5, data: null }).then(resolve, reject);
        },
      };
      const originalEq = query.eq;
      query.eq = (field, value) => { if (field === 'status') query.status = value; return originalEq(field, value); };
      return query;
    },
  };
  require.cache[supabaseJsPath] = { id: supabaseJsPath, filename: supabaseJsPath, loaded: true, exports: { createClient: () => fakeClient } };
  process.env.SUPABASE_URL = 'https://dashboard.test.invalid';
  process.env.SUPABASE_KEY = 'test-only-key';
  delete require.cache[dbPath];
  try {
    const data = await require('../services/db').getAdminDashboardData();
    assert.deepEqual(data.subscribers, { total: 8, paid: 2, free: 5 });
    assert.deepEqual(data.telegram.last_result, { successful: 1, failed: 1, pending: 0 });
    assert.equal(data.telegram.successful, 2);
    assert.equal(data.telegram.failed, 1);
    assert.equal(data.scheduler.health, 'unavailable');
    assert.match(data.scheduler.next_execution_at, /^\d{4}-\d\d-\d\dT/);
  } finally {
    if (originalDb) require.cache[dbPath] = originalDb; else delete require.cache[dbPath];
    if (originalSupabaseJs) require.cache[supabaseJsPath] = originalSupabaseJs; else delete require.cache[supabaseJsPath];
    if (originalSupabaseUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = originalSupabaseUrl;
    if (originalSupabaseKey === undefined) delete process.env.SUPABASE_KEY; else process.env.SUPABASE_KEY = originalSupabaseKey;
  }
});
