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
    toast: (message) => messages.push(message),
    updateSpotCounters() {},
    openLogin() { messages.push('openLogin'); },
    getToken() { return localStorage.getItem('stockflik_token'); },
    clearToken() { localStorage.removeItem('stockflik_token'); },
    syncNavAuth() {},
    signupWhatsAppConsentRequested: false,
    signupWhatsAppConsentSaved: false,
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

test('signup consent is optional and is persisted only after successful OTP verification', async () => {
  async function verifyWithConsent(consentRequested, verificationSucceeds) {
    const elements = new Map();
    const calls = [];
    const getElementById = (id) => {
      if (!elements.has(id)) elements.set(id, { value: '', textContent: '', disabled: false, style: {} });
      return elements.get(id);
    };
    getElementById('suOtp').value = '123456';
    const context = {
      document: { getElementById },
      signupWhatsAppConsentRequested: consentRequested,
      signupWhatsAppConsentSaved: false,
      signupResendTimer: null,
      signupPhoneForOtp: '+919876543210',
      setToken() {}, syncNavAuth() {}, setMsg() {}, clearInterval() {},
      subscribeFreeTier: async () => { calls.push('/api/subscribe'); return true; },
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
    return { calls, context };
  }

  const withoutConsent = await verifyWithConsent(false, true);
  assert.deepEqual(withoutConsent.calls, ['/api/auth/verify-otp', '/api/subscribe']);
  const withConsent = await verifyWithConsent(true, true);
  assert.deepEqual(withConsent.calls, [
    '/api/auth/verify-otp', '/api/subscribe/whatsapp/opt-in', '/api/subscribe',
  ]);
  const invalidOtp = await verifyWithConsent(true, false);
  assert.deepEqual(invalidOtp.calls, ['/api/auth/verify-otp']);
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
