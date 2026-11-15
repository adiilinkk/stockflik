const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const axios = require('axios');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const db = require('../services/db');
const whatsapp = require('../services/whatsapp');
const marketData = require('../services/marketData');
const gemini = require('../services/gemini');
const migration = fs.readFileSync(path.join(__dirname, '..', 'whatsapp_consent_migration.sql'), 'utf8');
const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const publicHtml = fs.readFileSync(path.join(__dirname, '..', 'stockflik-public.html'), 'utf8');
const portalHtml = fs.readFileSync(path.join(__dirname, '..', 'stockflik-portal.html'), 'utf8');
const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
const webhookPath = require.resolve('../routes/webhook');
const subscribePath = require.resolve('../routes/subscribe');
const authPath = require.resolve('../routes/auth');
const summaryPath = require.resolve('../jobs/sendSummary');
const originalWebhookModule = require.cache[webhookPath];
const originalSubscribeModule = require.cache[subscribePath];
const originalAuthModule = require.cache[authPath];
const originalSummaryModule = require.cache[summaryPath];
const adminPath = require.resolve('../routes/admin');
const razorpayPath = require.resolve('../services/razorpay');
const originalAdminModule = require.cache[adminPath];
const originalRazorpayModule = require.cache[razorpayPath];
const originalDb = { ...db };
const originalWhatsApp = { ...whatsapp };
const originalMarketData = { ...marketData };
const originalGemini = { ...gemini };
const originalEnv = { ...process.env };

const phone = '+919876543210';
const subscriber = { id: 'subscriber-1', phone, status: 'paid' };
const explicitConsent = {
  subscriber_id: subscriber.id,
  consent_status: 'opted_in',
  consent_source: 'account_settings',
  consent_at: '2026-01-01T00:00:00.000Z',
  opt_out_at: null,
  opt_out_source: null,
};

function getHandler(router, method, routePath) {
  const layer = router.stack.find((entry) => entry.route?.path === routePath && entry.route.methods[method]);
  assert.ok(layer, `${method.toUpperCase()} ${routePath} is registered`);
  return layer.route.stack.map((entry) => entry.handle);
}

async function invokeHandlers(handlers, body = {}, options = {}) {
  const result = { status: 200, body: null };
  const req = {
    body,
    headers: options.headers || {},
    rawBody: options.rawBody,
    subscriber: options.subscriber,
    params: {},
    query: options.query || {},
  };
  const res = {
    status(code) { result.status = code; return this; },
    json(value) { result.body = value; return this; },
    send(value) { result.body = value; return this; },
    sendStatus(code) { result.status = code; return this; },
  };

  return new Promise((resolve, reject) => {
    const next = (index) => {
      if (index >= handlers.length) return resolve(result);
      try {
        Promise.resolve(handlers[index](req, res, () => next(index + 1)))
          .then(() => {
            if (index === handlers.length - 1) resolve(result);
          }, reject);
      } catch (err) {
        reject(err);
      }
    };
    next(0);
  });
}

function signedWebhookRequest(body, secret = 'test-app-secret') {
  const rawBody = Buffer.from(JSON.stringify(body));
  const signature = `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  return { rawBody, headers: { 'x-hub-signature-256': signature } };
}

test('WhatsApp consent, inbound keywords and morning eligibility are enforced', async (t) => {
  const consents = new Map();
  const processedEvents = new Set();
  const consentCalls = [];
  const subscribers = new Map([[phone, subscriber]]);

  Object.assign(db, {
    logWebhook: async () => ({ success: true }),
    getWhatsAppConsentBySubscriberId: async (id) => consents.get(id) || null,
    setWhatsAppConsent: async (recipientPhone, status, source, eventId, eventAt) => {
      eventId ||= `mock-event-${consentCalls.length + 1}`;
      eventAt ||= new Date();
      consentCalls.push({ recipientPhone, status, source, eventId });
      if (processedEvents.has(eventId)) return true;
      processedEvents.add(eventId);
      const matched = subscribers.get(recipientPhone);
      if (!matched) return false;
      const old = consents.get(matched.id) || { subscriber_id: matched.id, consent_status: 'unknown' };
      const incomingTime = new Date(eventAt).getTime();
      const consentTime = old.consent_at ? Date.parse(old.consent_at) : Number.NEGATIVE_INFINITY;
      const optOutTime = old.opt_out_at ? Date.parse(old.opt_out_at) : Number.NEGATIVE_INFINITY;
      const latestTime = Math.max(consentTime, optOutTime);
      const applies = status === 'opted_out' ? incomingTime >= latestTime : incomingTime > latestTime;
      if (applies) {
        if (status === 'opted_in') {
          consents.set(matched.id, {
            ...old, consent_status: status, consent_source: source,
            consent_at: new Date(eventAt).toISOString(),
          });
        } else {
          consents.set(matched.id, {
            ...old, consent_status: status,
            opt_out_at: new Date(eventAt).toISOString(), opt_out_source: source,
          });
        }
      }
      return true;
    },
  });

  process.env.WHATSAPP_APP_SECRET = 'test-app-secret';
  process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'test-verify-token';
  delete require.cache[webhookPath];
  const webhookModule = require('../routes/webhook');
  const webhookHandler = getHandler(webhookModule.router, 'post', '/')[0];
  const webhookGetHandler = getHandler(webhookModule.router, 'get', '/')[0];

  try {
    await t.test('unknown consent defaults to ineligible; statuses and expiry are checked', () => {
      const { isWhatsAppRecipientEligible } = require('../services/whatsappEligibility');
      assert.equal(isWhatsAppRecipientEligible(subscriber, null), false, 'existing subscriber is not opted in by default');
      assert.equal(isWhatsAppRecipientEligible(subscriber, explicitConsent), true);
      assert.equal(isWhatsAppRecipientEligible({ ...subscriber, status: 'paused' }, explicitConsent), false);
      assert.equal(isWhatsAppRecipientEligible({ ...subscriber, status: 'deleted' }, explicitConsent), false);
      assert.equal(isWhatsAppRecipientEligible({ ...subscriber, status: 'new' }, explicitConsent), false);
      assert.equal(isWhatsAppRecipientEligible({ ...subscriber, status: 'free' }, explicitConsent), true);
      assert.equal(isWhatsAppRecipientEligible({ ...subscriber, status: 'trial' }, explicitConsent), true);
      assert.equal(isWhatsAppRecipientEligible({ ...subscriber, status: 'paid' }, explicitConsent), true);
      assert.equal(isWhatsAppRecipientEligible({ ...subscriber, status: 'trial', trial_ends_at: '2025-12-31T23:59:59Z' }, explicitConsent), false);
      assert.equal(isWhatsAppRecipientEligible({ ...subscriber, status: 'paid', subscription_expires_at: '2025-12-31T23:59:59Z' }, explicitConsent), false);
      assert.equal(isWhatsAppRecipientEligible({ ...subscriber, phone: 'not-a-phone' }, explicitConsent), false);
      assert.equal(isWhatsAppRecipientEligible(subscriber, { ...explicitConsent, consent_status: 'opted_out' }), false);
    });

    await t.test('STOP is case-insensitive, persisted before 200, and duplicate delivery is idempotent', async () => {
      const body = { entry: [{ changes: [{ value: { messages: [{
        id: 'wamid-stop-1', from: '919876543210', timestamp: '1760000000', type: 'text', text: { body: 'sToP' },
      }] } }] }] };
      const signed = signedWebhookRequest(body);
      const response = await invokeHandlers([webhookHandler], body, signed);
      assert.equal(response.status, 200);
      assert.equal(consents.get(subscriber.id).consent_status, 'opted_out');
      const firstOptOutAt = consents.get(subscriber.id).opt_out_at;
      assert.deepEqual(await invokeHandlers([webhookHandler], body, signed), response);
      assert.equal(consents.get(subscriber.id).opt_out_at, firstOptOutAt);
      assert.equal(consentCalls.length, 2);
      assert.equal(subscriber.status, 'paid', 'STOP does not mutate subscription status');
    });

    await t.test('unrelated incoming text does not alter consent; invalid signature is rejected', async () => {
      const body = { entry: [{ changes: [{ value: { messages: [{
        id: 'wamid-other-1', from: '919876543210', type: 'text', text: { body: 'Please stop by the office' },
      }] } }] }] };
      const beforeCalls = consentCalls.length;
      const signed = signedWebhookRequest(body);
      assert.equal((await invokeHandlers([webhookHandler], body, signed)).status, 200);
      assert.equal(consentCalls.length, beforeCalls);
      assert.equal((await invokeHandlers([webhookHandler], body, { ...signed, headers: {} })).status, 401);

      const missingIdBody = { entry: [{ changes: [{ value: { messages: [{
        from: '919876543210', type: 'text', text: { body: 'STOP' },
      }] } }] }] };
      const missingId = await invokeHandlers([webhookHandler], missingIdBody, signedWebhookRequest(missingIdBody));
      assert.equal(missingId.status, 200, 'a malformed consent event is safely ignored');
      assert.equal(consentCalls.length, beforeCalls);

      for (const timestamp of [undefined, 'not-a-timestamp', '-1']) {
        const invalidBody = { entry: [{ changes: [{ value: { messages: [{
          id: `wamid-invalid-${String(timestamp)}`, from: '919876543210', timestamp, type: 'text', text: { body: 'STOP' },
        }] } }] }] };
        const response = await invokeHandlers([webhookHandler], invalidBody, signedWebhookRequest(invalidBody));
        assert.equal(response.status, 200, 'invalid timestamp is ignored without failing the batch');
        assert.equal(consentCalls.length, beforeCalls);
      }
      assert.equal(webhookModule.eventTimestamp({ timestamp: '1760000000' }).toISOString(), '2025-10-09T08:53:20.000Z');
      assert.equal(webhookModule.eventTimestamp({ timestamp: 'bad' }), null);
      assert.equal(webhookModule.eventTimestamp({}), null);
    });

    await t.test('explicit START keyword reopts in without changing account status', async () => {
      const body = { entry: [{ changes: [{ value: { messages: [{
        id: 'wamid-start-1', from: '919876543210', timestamp: '1760000100', type: 'text', text: { body: 'START' },
      }] } }] }] };
      const response = await invokeHandlers([webhookHandler], body, signedWebhookRequest(body));
      assert.equal(response.status, 200);
      assert.equal(consents.get(subscriber.id).consent_status, 'opted_in');
      assert.match(consents.get(subscriber.id).consent_source, /START/);
      assert.equal(subscriber.status, 'paid');
    });

    await t.test('STOP wins equal timestamps and older START cannot override a newer STOP', async () => {
      const timestamp = 1761000000;
      const initial = {
        ...explicitConsent,
        consent_at: new Date(timestamp * 1000).toISOString(),
        opt_out_at: null,
      };
      consents.set(subscriber.id, initial);
      const makeBody = (id, keyword, seconds) => ({ entry: [{ changes: [{ value: { messages: [{
        id, from: '919876543210', timestamp: String(seconds), type: 'text', text: { body: keyword },
      }] } }] }] });

      let body = makeBody('wamid-equal-stop', 'STOP', timestamp);
      assert.equal((await invokeHandlers([webhookHandler], body, signedWebhookRequest(body)).then((r) => r.status)), 200);
      assert.equal(consents.get(subscriber.id).consent_status, 'opted_out', 'STOP wins a tie with START');

      body = makeBody('wamid-equal-start', 'START', timestamp);
      await invokeHandlers([webhookHandler], body, signedWebhookRequest(body));
      assert.equal(consents.get(subscriber.id).consent_status, 'opted_out', 'equal timestamp START cannot undo STOP');

      body = makeBody('wamid-newer-stop', 'STOP', timestamp + 2);
      await invokeHandlers([webhookHandler], body, signedWebhookRequest(body));
      body = makeBody('wamid-older-start', 'START', timestamp + 1);
      await invokeHandlers([webhookHandler], body, signedWebhookRequest(body));
      assert.equal(consents.get(subscriber.id).consent_status, 'opted_out', 'older START cannot override newer STOP');
    });

    await t.test('every entry, change and message in a batch is processed and duplicate delivery is idempotent', async () => {
      const startAt = 1762000000;
      const batch = { entry: [
        { changes: [
          { value: { messages: [{ id: 'wamid-batch-1', from: '919876543210', timestamp: String(startAt), type: 'text', text: { body: 'START' } }] } },
          { value: { messages: [{ id: 'wamid-batch-2', from: '919876543210', timestamp: String(startAt + 1), type: 'text', text: { body: 'STOP' } }] } },
        ] },
        { changes: [{ value: { messages: [{ id: 'wamid-batch-3', from: '919876543210', timestamp: String(startAt + 2), type: 'text', text: { body: 'START' } }] } }] },
      ] };
      const before = consentCalls.length;
      const signed = signedWebhookRequest(batch);
      assert.equal((await invokeHandlers([webhookHandler], batch, signed)).status, 200);
      assert.deepEqual(consentCalls.slice(before).map((call) => call.eventId), [
        'wamid-batch-1', 'wamid-batch-2', 'wamid-batch-3',
      ]);
      assert.equal(consents.get(subscriber.id).consent_status, 'opted_in');
      const finalConsentAt = consents.get(subscriber.id).consent_at;
      await invokeHandlers([webhookHandler], batch, signed);
      assert.equal(consents.get(subscriber.id).consent_at, finalConsentAt);
    });

    await t.test('webhook verification token fails closed when missing or incorrect', async () => {
      const original = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;
      const query = { 'hub.mode': 'subscribe', 'hub.verify_token': 'test-verify-token', 'hub.challenge': 'challenge' };
      delete process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;
      assert.equal((await invokeHandlers([webhookGetHandler], {}, { query })).status, 403);
      process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'different-token';
      assert.equal((await invokeHandlers([webhookGetHandler], {}, { query })).status, 403);
      process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'test-verify-token';
      const accepted = await invokeHandlers([webhookGetHandler], {}, { query });
      assert.equal(accepted.status, 200);
      assert.equal(accepted.body, 'challenge');
      if (original === undefined) delete process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;
      else process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = original;
    });

    await t.test('authenticated settings endpoint is an explicit opt-in path', async () => {
      const fakeAuth = { requireAuth: (req, res, next) => { req.subscriber = subscriber; next(); } };
      require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: fakeAuth };
      delete require.cache[subscribePath];
      const subscribeRouter = require('../routes/subscribe');
      const handlers = getHandler(subscribeRouter, 'post', '/whatsapp/opt-in');
      consents.set(subscriber.id, { ...explicitConsent, consent_status: 'opted_out' });
      const response = await invokeHandlers(handlers, {}, { subscriber });
      assert.equal(response.status, 200);
      assert.equal(consents.get(subscriber.id).consent_status, 'opted_in');
      assert.equal(subscriber.status, 'paid');

      const statusResponse = await invokeHandlers(getHandler(subscribeRouter, 'get', '/whatsapp/consent'), {}, { subscriber });
      assert.equal(statusResponse.body.consent_status, 'opted_in');
      const optOutResponse = await invokeHandlers(getHandler(subscribeRouter, 'post', '/whatsapp/opt-out'), {}, { subscriber });
      assert.equal(optOutResponse.status, 200);
      assert.equal(consents.get(subscriber.id).consent_status, 'opted_out');
      assert.equal(subscriber.status, 'paid', 'message preference does not pause subscription');
    });
  } finally {
    Object.assign(db, originalDb);
    Object.assign(process.env, originalEnv);
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    if (originalWebhookModule) require.cache[webhookPath] = originalWebhookModule;
    else delete require.cache[webhookPath];
    if (originalSubscribeModule) require.cache[subscribePath] = originalSubscribeModule;
    else delete require.cache[subscribePath];
    if (originalAuthModule) require.cache[authPath] = originalAuthModule;
    else delete require.cache[authPath];
  }
});

test('morning summary sends individually only to eligible recipients and survives recipient errors', async () => {
  const now = new Date();
  const rows = [
    { id: 'free', phone: '+919876543201', status: 'free', summary_count: 0 },
    { id: 'paid', phone: '+919876543202', status: 'paid', subscription_expires_at: new Date(now.getTime() + 86400000).toISOString() },
    { id: 'trial', phone: '+919876543203', status: 'trial', trial_ends_at: new Date(now.getTime() + 86400000).toISOString() },
    { id: 'throwing', phone: '+919876543208', status: 'paid' },
    { id: 'paid-after-error', phone: '+919876543209', status: 'paid' },
    { id: 'paused', phone: '+919876543204', status: 'paused' },
    { id: 'expired-trial', phone: '+919876543205', status: 'trial', trial_ends_at: new Date(now.getTime() - 1).toISOString() },
    { id: 'bad-phone', phone: 'bad', status: 'free' },
    { id: 'no-consent', phone: '+919876543206', status: 'free' },
    { id: 'opted-out', phone: '+919876543207', status: 'free' },
  ];
  const consentRows = rows.filter((row) => !['no-consent', 'bad-phone', 'paused', 'expired-trial'].includes(row.id))
    .map((row) => ({
      subscriber_id: row.id, consent_status: row.id === 'opted-out' ? 'opted_out' : 'opted_in',
      consent_source: 'test', consent_at: new Date().toISOString(), opt_out_at: null,
    }));
  const sentPhones = [];
  const logs = [];
  Object.assign(db, {
    getConfig: async () => ({ free_summary_count: '10', template_name: 'daily_market_brief' }),
    getAllActiveSubscribers: async () => rows,
    getWhatsAppConsentsForSubscribers: async () => consentRows,
    updateSubscriberSent: async () => ({ success: true }),
    updateSubscriberStatus: async () => ({ success: true }),
    logMessage: async (...args) => { logs.push(args); return { success: true }; },
  });
  Object.assign(marketData, { fetchMarketData: async () => ({ nifty: { spot: 25000 } }) });
  Object.assign(gemini, {
    generateMarketSummary: async () => 'Premium brief',
    generateFreeMessage: async () => 'Free brief',
  });
  Object.assign(whatsapp, {
    sendTemplateMessage: async (to) => {
      sentPhones.push(to);
      if (to === '+919876543208') throw new Error('mock recipient failure');
      return { success: true, messageId: `wamid-${to}` };
    },
    sleep: async () => {},
  });
  delete require.cache[summaryPath];

  try {
    const { runMorningSummary } = require('../jobs/sendSummary');
    const result = await runMorningSummary();
    assert.equal(result.success, true);
    assert.equal(result.sent, 4);
    assert.equal(result.failed, 1);
    assert.equal(result.skipped, 5);
    assert.deepEqual(sentPhones.sort(), [
      '+919876543201', '+919876543202', '+919876543203', '+919876543208', '+919876543209',
    ].sort());
    assert.equal(logs.filter((entry) => entry[3] === 'failed').length, 1);
    assert.equal(result.total, rows.length);
  } finally {
    Object.assign(db, originalDb);
    Object.assign(marketData, originalMarketData);
    Object.assign(gemini, originalGemini);
    Object.assign(whatsapp, originalWhatsApp);
    if (originalSummaryModule) require.cache[summaryPath] = originalSummaryModule;
    else delete require.cache[summaryPath];
  }
});

test('summary database failures fail the job instead of reporting zero recipients; schedule remains configured', async () => {
  Object.assign(db, {
    getConfig: async () => ({ free_summary_count: '10', template_name: 'daily_market_brief' }),
    getAllActiveSubscribers: async () => { throw new Error('mock DB failure'); },
    getWhatsAppConsentsForSubscribers: async () => [],
  });
  Object.assign(marketData, { fetchMarketData: async () => ({ nifty: { spot: 25000 } }) });
  Object.assign(gemini, {
    generateMarketSummary: async () => 'Premium brief',
    generateFreeMessage: async () => 'Free brief',
  });
  let sendCalls = 0;
  Object.assign(whatsapp, { sendTemplateMessage: async () => { sendCalls++; return { success: true }; }, sleep: async () => {} });
  delete require.cache[summaryPath];

  try {
    const { runMorningSummary } = require('../jobs/sendSummary');
    const result = await runMorningSummary();
    assert.equal(result.success, false);
    assert.notEqual(result.reason, undefined);
    assert.equal(sendCalls, 0);
    assert.match(serverSource, /expression:\s*'15 8 \* \* 1-5'/);
    assert.match(serverSource, /timezone:\s*'Asia\/Kolkata'/);
  } finally {
    Object.assign(db, originalDb);
    Object.assign(marketData, originalMarketData);
    Object.assign(gemini, originalGemini);
    Object.assign(whatsapp, originalWhatsApp);
    if (originalSummaryModule) require.cache[summaryPath] = originalSummaryModule;
    else delete require.cache[summaryPath];
  }
});

test('consent lookup database failure aborts summary before any delivery', async () => {
  Object.assign(db, {
    getConfig: async () => ({ free_summary_count: '10', template_name: 'daily_market_brief' }),
    getAllActiveSubscribers: async () => [subscriber],
    getWhatsAppConsentsForSubscribers: async () => { throw new Error('mock consent DB failure'); },
  });
  Object.assign(marketData, { fetchMarketData: async () => ({ nifty: { spot: 25000 } }) });
  Object.assign(gemini, {
    generateMarketSummary: async () => 'Premium brief',
    generateFreeMessage: async () => 'Free brief',
  });
  let sendCalls = 0;
  Object.assign(whatsapp, { sendTemplateMessage: async () => { sendCalls++; return { success: true }; }, sleep: async () => {} });
  delete require.cache[summaryPath];

  try {
    const { runMorningSummary } = require('../jobs/sendSummary');
    const result = await runMorningSummary();
    assert.equal(result.success, false);
    assert.equal(sendCalls, 0);
  } finally {
    Object.assign(db, originalDb);
    Object.assign(marketData, originalMarketData);
    Object.assign(gemini, originalGemini);
    Object.assign(whatsapp, originalWhatsApp);
    if (originalSummaryModule) require.cache[summaryPath] = originalSummaryModule;
    else delete require.cache[summaryPath];
  }
});

test('existing admin send paths reject opted-out subscribers before sending or creating payment links', async () => {
  let sendCalls = 0;
  let subscriptionCalls = 0;
  Object.assign(db, {
    getSubscriberByPhoneStrict: async () => subscriber,
    getWhatsAppConsentBySubscriberId: async () => ({
      ...explicitConsent, consent_status: 'opted_out',
      opt_out_at: new Date().toISOString(), opt_out_source: 'whatsapp:STOP',
    }),
  });
  Object.assign(whatsapp, { sendTextMessage: async () => { sendCalls++; return { success: true }; } });
  require.cache[razorpayPath] = {
    id: razorpayPath, filename: razorpayPath, loaded: true,
    exports: { createSubscription: async () => { subscriptionCalls++; return { id: 'sub-1', short_url: 'https://pay.invalid' }; } },
  };
  delete require.cache[adminPath];

  try {
    const adminRouter = require('../routes/admin');
    const sendTest = getHandler(adminRouter, 'post', '/send-test')[0];
    const paymentLink = getHandler(adminRouter, 'post', '/send-payment-link')[0];
    const testResponse = await invokeHandlers([sendTest], { phone, message: 'Test' });
    const paymentResponse = await invokeHandlers([paymentLink], { phone });
    assert.equal(testResponse.status, 409);
    assert.equal(paymentResponse.status, 409);
    assert.equal(sendCalls, 0);
    assert.equal(subscriptionCalls, 0);
  } finally {
    Object.assign(db, originalDb);
    Object.assign(whatsapp, originalWhatsApp);
    if (originalAdminModule) require.cache[adminPath] = originalAdminModule;
    else delete require.cache[adminPath];
    if (originalRazorpayModule) require.cache[razorpayPath] = originalRazorpayModule;
    else delete require.cache[razorpayPath];
  }
});

test('shared text sender suppresses opted-out and missing subscribers before provider delivery', async () => {
  const oldStaging = process.env.STOCKFLIK_STAGING;
  delete process.env.STOCKFLIK_STAGING;
  let providerCalls = 0;
  const originalAxiosPost = axios.post;
  axios.post = async () => { providerCalls++; return { data: { messages: [{ id: 'wamid-test' }] } }; };
  Object.assign(db, {
    getSubscriberByPhoneStrict: async (recipientPhone) => recipientPhone === phone ? subscriber : null,
    getWhatsAppConsentBySubscriberId: async () => ({
      ...explicitConsent, consent_status: 'opted_out',
      opt_out_at: new Date().toISOString(), opt_out_source: 'whatsapp:STOP',
    }),
  });

  try {
    const optedOut = await whatsapp.sendTextMessage(phone, 'test', 'marketing');
    const transactional = await whatsapp.sendTextMessage(phone, 'payment update', 'transactional');
    const accountSecurity = await whatsapp.sendTextMessage(phone, 'account update', 'account_security');
    const optedOutTemplate = await whatsapp.sendTemplateMessage(phone, 'brief', 'daily_market_brief', 'daily_briefing');
    const unknown = await whatsapp.sendTextMessage('+919876543299', 'test');
    assert.equal(optedOut.skipped, true);
    assert.equal(transactional.skipped, true, 'transactional label cannot bypass STOP');
    assert.equal(accountSecurity.skipped, true, 'account label cannot bypass STOP');
    assert.equal(optedOutTemplate.skipped, true, 'template delivery performs a final consent check');
    assert.equal(unknown.skipped, true);
    assert.equal(providerCalls, 0);
    assert.deepEqual([...whatsapp.MESSAGE_CATEGORIES].sort(), [
      'account_security', 'daily_briefing', 'marketing', 'transactional',
    ]);
  } finally {
    axios.post = originalAxiosPost;
    Object.assign(db, originalDb);
    if (oldStaging === undefined) delete process.env.STOCKFLIK_STAGING;
    else process.env.STOCKFLIK_STAGING = oldStaging;
  }
});

test('signup consent is optional, recorded only after OTP success, and existing login remains present', () => {
  const checkboxTag = publicHtml.match(/<input id="suWhatsappConsent"[^>]*>/)?.[0] || '';
  assert.match(checkboxTag, /type="checkbox"/);
  assert.doesNotMatch(checkboxTag, /\bchecked\b|\brequired\b/i);
  assert.match(publicHtml, /market briefings, relevant account updates, and occasional promotional or referral messages on WhatsApp/i);
  assert.match(publicHtml, /replying STOP/i);
  assert.match(publicHtml, /signupWhatsAppConsentRequested=document\.getElementById\('suWhatsappConsent'\)\.checked/);
  assert.match(publicHtml, /if\(signupWhatsAppConsentRequested\)[\s\S]*?\/api\/subscribe\/whatsapp\/opt-in/);
  assert.match(publicHtml, /if\(verified\)\{[\s\S]*?signupWhatsAppConsentRequested[\s\S]*?subscribeFreeTier\(\{ signupFlow: true \}\)/);
  assert.match(publicHtml, /async function submitLogin\(/, 'existing login function remains available');
  assert.match(portalHtml, /\/api\/subscribe\/whatsapp\/consent/);
  assert.match(portalHtml, /updateWhatsAppConsent\('opt-in'\)/);
  assert.match(portalHtml, /updateWhatsAppConsent\('opt-out'\)/);
  assert.match(portalHtml, /This choice does not change your subscription or access/);
  for (const [filename, html] of [['stockflik-public.html', publicHtml], ['stockflik-portal.html', portalHtml]]) {
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      if (/\bsrc\s*=/.test(match[1]) || /application\/ld\+json/i.test(match[1])) continue;
      new vm.Script(match[2], { filename: `${filename} inline script` });
    }
  }
  assert.match(readme, /WHATSAPP_WEBHOOK_VERIFY_TOKEN/);
  assert.match(readme, /transactional or account label never bypasses opt-out/);
});

test('consent migration does not backfill existing subscribers and keeps consent private', () => {
  assert.match(migration, /create table if not exists public\.whatsapp_consents/i);
  assert.match(migration, /consent_status text not null default 'unknown'/i);
  assert.match(migration, /consent_source text/i);
  assert.match(migration, /consent_at timestamptz/i);
  assert.match(migration, /opt_out_at timestamptz/i);
  assert.match(migration, /opt_out_source text/i);
  assert.match(migration, /create table if not exists public\.whatsapp_consent_events/i);
  assert.match(migration, /message_id text primary key/i);
  assert.match(migration, /revoke all on public\.whatsapp_consents from public, anon, authenticated/i);
  assert.match(migration, /revoke all on public\.whatsapp_consent_events from public, anon, authenticated/i);
  assert.match(migration, /grant execute on function public\.set_whatsapp_consent\(text, text, text, text, timestamptz\)[\s\S]*?to service_role/i);
  assert.doesNotMatch(migration, /update public\.subscribers|insert into public\.subscribers/i);
  assert.match(migration, /excluded\.consent_at > greatest\([\s\S]*?public\.whatsapp_consents\.opt_out_at/i);
  assert.match(migration, /excluded\.opt_out_at >= greatest\([\s\S]*?public\.whatsapp_consents\.consent_at/i);
  assert.match(migration, /excluded\.consent_at > greatest\([\s\S]*?public\.whatsapp_consents\.opt_out_at/i);
  assert.match(migration, /on conflict \(message_id\) do nothing/i);
  assert.match(migration, /where s\.phone = p_phone/i);
  assert.match(migration, /security invoker/i);
  assert.match(migration, /set search_path = pg_catalog/i);
});
