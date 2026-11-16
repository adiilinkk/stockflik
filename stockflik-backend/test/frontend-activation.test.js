const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require.resolve('../stockflik-public.html'), 'utf8');

test('public page inline JavaScript parses', () => {
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc\s*=/.test(match[1]) || /application\/ld\+json/i.test(match[1])) continue;
    new vm.Script(match[2], { filename: 'stockflik-public.html inline script' });
  }
});

function extractFunction(name) {
  const match = html.match(new RegExp(`(?:async )?function ${name}\\s*\\(`));
  assert.ok(match, `function ${name} exists`);
  const start = match.index;
  const signatureEnd = html.indexOf(')', start);
  const open = html.indexOf('{', signatureEnd);
  let depth = 0;
  for (let i = open; i < html.length; i++) {
    if (html[i] === '{') depth++;
    if (html[i] === '}' && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error(`function ${name} is not closed`);
}

function createBrowserHarness(apiFetch) {
  const elements = new Map();
  const messages = [];
  const apiCalls = [];
  const getElementById = (id) => {
    if (!elements.has(id)) elements.set(id, {
      style: {}, textContent: '', disabled: false,
      classList: { add() { this.addCalled = true; }, remove() {} },
    });
    return elements.get(id);
  };
  const localStorage = {
    values: { stockflik_token: 'valid-session-token' },
    getItem(key) { return this.values[key] ?? null; },
    setItem(key, value) { this.values[key] = String(value); },
    removeItem(key) { delete this.values[key]; },
  };
  const context = {
    document: { getElementById },
    localStorage,
    window: { location: { href: '' } },
    toast: (message) => messages.push(message),
    openLogin() { messages.push('openLogin'); },
    getToken() { return localStorage.getItem('stockflik_token'); },
    clearToken() { localStorage.removeItem('stockflik_token'); },
    syncNavAuth() {},
    apiFetch: async (...args) => { apiCalls.push(args); return apiFetch(...args); },
    console,
  };
  const functions = [
    'showFreeActivationFailure', 'retryFreeActivation', 'subscribeFreeTier', 'startFreeTrial',
  ].map(extractFunction).join('\n');
  vm.runInNewContext(functions, context);
  return { context, elements, messages, apiCalls, localStorage };
}

test('OTP-created account shows activation failure and can retry with its saved session', async () => {
  let activationAttempts = 0;
  const harness = createBrowserHarness(async (path) => {
    if (path === '/api/auth/me') return { ok: true, data: { success: true, subscriber: { phone: '+919876543210' } } };
    activationAttempts++;
    if (activationAttempts === 1) return { ok: false, data: { error: 'Activation unavailable' } };
    return { ok: true, data: { success: true } };
  });

  await harness.context.subscribeFreeTier({ signupFlow: true });
  assert.equal(harness.elements.get('signupChoiceTitle').textContent, 'Account created, but free access was not activated');
  assert.equal(harness.elements.get('retryFreeActivationBtn').style.display, 'block');
  assert.equal(harness.elements.get('moSuccess')?.classList.addCalled, undefined);
  assert.equal(harness.localStorage.getItem('stockflik_token'), 'valid-session-token');

  await harness.context.retryFreeActivation();
  assert.equal(activationAttempts, 2);
  assert.equal(harness.elements.get('signupChoiceTitle').textContent, 'Free access is active!');
  assert.equal(harness.elements.get('retryFreeActivationBtn').style.display, 'none');
  assert.equal(harness.localStorage.getItem('stockflik_token'), 'valid-session-token');
});

test('paid, trial, free, and paused subscribers do not get free activation calls', async () => {
  for (const status of ['paid', 'trial', 'free', 'paused']) {
    const harness = createBrowserHarness(async () => ({
      ok: true,
      data: { success: true, subscriber: { status } },
    }));
    await harness.context.startFreeTrial('monthly');
    assert.equal(harness.apiCalls.filter(([path]) => path === '/api/subscribe').length, 0, `${status} is not activated`);
    assert.equal(harness.localStorage.getItem('stockflik_token'), 'valid-session-token');
    if (status === 'paused') assert.ok(harness.messages.some((message) => /currently paused/i.test(message)));
  }
});

test('OTP verification establishes the session and activates free access without enabling message consent', async () => {
  async function verify(verificationSucceeds) {
    const elements = new Map();
    const calls = [];
    const sessionEvents = [];
    const getElementById = (id) => {
      if (!elements.has(id)) elements.set(id, { value: '', textContent: '', disabled: false, style: {} });
      return elements.get(id);
    };
    getElementById('suOtp').value = '123456';
    const context = {
      document: { getElementById },
      signupResendTimer: null,
      signupPhoneForOtp: '+919876543210',
      setToken(token) { sessionEvents.push(['session-stored', token]); }, syncNavAuth() {}, setMsg() {}, clearInterval() {},
      subscribeFreeTier: async () => { sessionEvents.push(['authenticated-flow-started']); calls.push('/api/subscribe'); return true; },
      showFreeActivationFailure() {},
      apiFetch: async (path) => {
        calls.push(path);
        if (path === '/api/auth/verify-otp') {
          return verificationSucceeds
            ? { ok: true, data: { success: true, token: 'test-token', subscriber: { name: 'Test' } } }
            : { ok: false, data: { success: false, error: 'Invalid OTP' } };
        }
        return { ok: true, data: { success: true } };
      },
    };
    vm.runInNewContext(extractFunction('verifySignupOtp'), context);
    await context.verifySignupOtp();
    return { calls, context, sessionEvents };
  }

  const verified = await verify(true);
  assert.deepEqual(verified.calls, ['/api/auth/verify-otp', '/api/subscribe']);
  assert.deepEqual(verified.sessionEvents, [['session-stored', 'test-token'], ['authenticated-flow-started']]);
  assert.equal(verified.context.signupWhatsAppConsentRequested, undefined);
  const invalidOtp = await verify(false);
  assert.deepEqual(invalidOtp.calls, ['/api/auth/verify-otp']);
});

test('successful free activation directs the new authenticated subscriber to Telegram setup', async () => {
  const harness = createBrowserHarness(async (path) => path === '/api/auth/me'
    ? { ok: true, data: { success: true, subscriber: { phone: '+919876543210' } } }
    : { ok: true, data: { success: true } });
  await harness.context.subscribeFreeTier({ signupFlow: true });
  assert.match(harness.elements.get('signupChoiceMessage').textContent, /connect Telegram and explicitly enable/i);
  assert.equal(harness.elements.get('signupPortalLink').style.display, 'block');
  assert.equal(harness.apiCalls.some(([path]) => path.includes('whatsapp')), false);
});

test('existing password login request and session storage remain unchanged', async () => {
  const elements = new Map();
  const getElementById = (id) => {
    if (!elements.has(id)) elements.set(id, { value: '', textContent: '', disabled: false });
    return elements.get(id);
  };
  getElementById('liIdent').value = '+919876543210';
  getElementById('liPass').value = 'correct horse battery';
  const calls = [];
  const storedTokens = [];
  const context = {
    document: { getElementById },
    apiFetch: async (...args) => {
      calls.push(args);
      return { ok: true, data: { success: true, token: 'login-session', subscriber: { name: 'Test User' } } };
    },
    setMsg() {},
    setToken: (...args) => storedTokens.push(args),
    syncNavAuth() {},
    closeLogin() {},
    toast() {},
  };
  vm.runInNewContext(extractFunction('submitLogin'), context);
  await context.submitLogin();
  assert.equal(calls[0][0], '/api/auth/login');
  assert.equal(calls[0][1].auth, false);
  assert.equal(calls[0][1].body.identifier, '+919876543210');
  assert.deepEqual(storedTokens[0], ['login-session', 'Test User']);
});

test('public checkout uses the OTP/login session and never sends client identity as account proof', async () => {
  const calls = [];
  let checkoutOptions;
  class RazorpayMock {
    constructor(options) { checkoutOptions = options; }
    on() {}
    open() {}
  }
  const context = {
    Razorpay: RazorpayMock,
    toast() {},
    openLogin() {},
    apiFetch: async (path, options) => {
      calls.push([path, options]);
      if (path === '/api/auth/me') {
        return { ok: true, data: { success: true, subscriber: { phone: '+919876543210', name: 'Session User' } } };
      }
      if (path === '/api/payment/create-subscription') {
        return { ok: true, data: { success: true, subscription_id: 'sub_frontend_test', key_id: 'test_key' } };
      }
      return { ok: true, data: { success: true } };
    },
  };
  vm.runInNewContext(extractFunction('openTrialCheckout'), context);
  await context.openTrialCheckout('annual', { phone: '+919876543299', name: 'Untrusted caller' });

  assert.deepEqual(calls.map(([path]) => path), ['/api/auth/me', '/api/payment/create-subscription']);
  assert.equal(calls[1][1].auth, undefined, 'default API helper attaches the stored session');
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1][1].body)), { plan_type: 'annual' });
  assert.equal(checkoutOptions.prefill.contact, '9876543210', 'prefill comes from session account data');

  await checkoutOptions.handler({
    razorpay_payment_id: 'pay_frontend_test',
    razorpay_subscription_id: 'sub_frontend_test',
    razorpay_signature: 'signature',
  });
  assert.equal(calls[2][0], '/api/payment/verify-subscription');
  assert.equal(calls[2][1].auth, undefined, 'verification also uses the stored session');
  assert.equal(Object.hasOwn(calls[2][1].body, 'phone'), false);
});

test('portal and legacy public checkout callers no longer suppress session authentication', () => {
  const portal = require('node:fs').readFileSync(require.resolve('../stockflik-portal.html'), 'utf8');
  const checkoutBlocks = [
    portal.match(/api\('\/api\/payment\/create-subscription',[\s\S]{0,180}/)?.[0],
    portal.match(/api\('\/api\/payment\/verify-subscription',[\s\S]{0,260}/)?.[0],
    html.match(/apiFetch\('\/api\/payment\/create-subscription',[\s\S]{0,180}/)?.[0],
    html.match(/apiFetch\('\/api\/payment\/verify-subscription',[\s\S]{0,240}/)?.[0],
    html.match(/apiFetch\('\/api\/payment\/subscription',[\s\S]{0,120}/)?.[0],
  ];
  for (const block of checkoutBlocks) {
    assert.ok(block, 'payment caller is present');
    assert.doesNotMatch(block, /skipAuth\s*:\s*true|auth\s*:\s*false/);
  }
  assert.match(portal, /if \(token && !opts\.skipAuth\) headers\['Authorization'\] = token;/);
  assert.match(html, /opts\.auth!==false\?authHeaders\(\):\{\}/);
  const legacyUpgrade = extractFunction('upgradeToAnnual');
  assert.match(legacyUpgrade, /apiFetch\('\/api\/auth\/me'/);
  assert.match(legacyUpgrade, /apiFetch\('\/api\/payment\/subscription'/);
  assert.doesNotMatch(legacyUpgrade, /fetch\('http:\/\/localhost:3000/);
});
