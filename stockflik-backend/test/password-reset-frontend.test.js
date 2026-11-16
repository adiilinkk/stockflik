const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const root = path.join(__dirname, '..', '..');

const publicHtml = fs.readFileSync(require.resolve('../stockflik-public.html'), 'utf8');
const publicMirrorHtml = fs.readFileSync(path.join(root, 'stockflik-public.html.html'), 'utf8');
const portalHtml = fs.readFileSync(path.join(root, 'stockflik-portal.html'), 'utf8');
const servedPortalHtml = fs.readFileSync(require.resolve('../stockflik-portal.html'), 'utf8');

function extractFunction(source, name) {
  const match = source.match(new RegExp(`(?:async )?function ${name}\\s*\\(`));
  assert.ok(match, `function ${name} exists`);
  const start = match.index;
  const signatureEnd = source.indexOf(')', start);
  const open = source.indexOf('{', signatureEnd);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`function ${name} is not closed`);
}

function element() {
  return {
    value: '', textContent: '', disabled: false, style: {}, classList: {
      values: new Set(), add(value) { this.values.add(value); }, remove(value) { this.values.delete(value); },
    }, focus() {}, addEventListener() {},
  };
}

function publicHarness(apiFetch) {
  const elements = new Map();
  const calls = [];
  const localStorage = { values: {}, getItem(key) { return this.values[key] ?? null; }, setItem(key, value) { this.values[key] = value; } };
  const context = {
    document: { getElementById(id) { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); } },
    localStorage,
    apiFetch: async (...args) => { calls.push(args); return apiFetch(...args); },
  };
  ['loginForm','passwordRecovery','recoveryPhoneStep','recoveryOtpStep','recoverySuccessStep','recoveryMsg','recoveryRequestBtn','recoveryVerifyBtn','recoverySuccessMessage','recoveryPhone','recoveryOtp','recoveryNewPassword','recoveryConfirmPassword'].forEach((id) => context.document.getElementById(id));
  context.document.getElementById('recoverySuccessMessage').textContent = 'If your OTP was valid and your new password met the requirements, recovery is processing. Please try signing in shortly.';
  vm.runInNewContext([
    extractFunction(publicHtml, 'resetPasswordRecovery'), extractFunction(publicHtml, 'openPasswordRecovery'),
    extractFunction(publicHtml, 'returnToPasswordLogin'), extractFunction(publicHtml, 'requestPasswordResetOtp'),
    extractFunction(publicHtml, 'verifyPasswordResetOtp'),
  ].join('\n'), context);
  return { context, elements, calls, localStorage };
}

test('public pages and account portal expose Forgot Password and use the existing recovery endpoints', () => {
  for (const source of [publicHtml, publicMirrorHtml, portalHtml, servedPortalHtml]) {
    assert.match(source, /Forgot Password\?/);
    assert.match(source, /password-reset\/request-otp/);
    assert.match(source, /password-reset\/verify-otp/);
  }
  assert.match(publicHtml, /id="forgotPasswordLink"/);
  assert.match(portalHtml, /id="forgot-password-link"/);
});

test('portal inline JavaScript parses in both the source page and backend-served page', () => {
  for (const [filename, source] of [['stockflik-portal.html', portalHtml], ['served stockflik-portal.html', servedPortalHtml]]) {
    for (const match of source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      if (/\bsrc\s*=/.test(match[1]) || /application\/ld\+json/i.test(match[1])) continue;
      new vm.Script(match[2], { filename });
    }
  }
});

test('public recovery screen opens, requests an OTP without auth, and returns to login cleanly', async () => {
  const harness = publicHarness(async () => ({ ok: true, status: 202, data: { success: true, test_otp: 'must-not-display' } }));
  const { context, elements, calls } = harness;
  context.openPasswordRecovery();
  assert.equal(elements.get('loginForm').style.display, 'none');
  assert.equal(elements.get('passwordRecovery').style.display, 'block');
  elements.get('recoveryPhone').value = '9876543210';
  await context.requestPasswordResetOtp();
  assert.equal(calls[0][0], '/api/auth/password-reset/request-otp');
  assert.equal(calls[0][1].auth, false);
  assert.equal(calls[0][1].body.phone, '+919876543210');
  assert.equal(elements.get('recoveryMsg').textContent, 'If an account exists for this number, an OTP will be sent.');
  assert.doesNotMatch(elements.get('recoveryMsg').textContent, /must-not-display|registered|not found/i);
  context.returnToPasswordLogin();
  assert.equal(elements.get('loginForm').style.display, 'block');
  assert.equal(elements.get('recoveryPhone').value, '');
});

test('password confirmation mismatch prevents verification; valid confirmation uses the existing verify API', async () => {
  const harness = publicHarness(async () => ({ ok: true, status: 202, data: { success: true } }));
  const { context, elements, calls, localStorage } = harness;
  elements.get('recoveryPhone').value = '9876543210';
  elements.get('recoveryOtp').value = '123456';
  elements.get('recoveryNewPassword').value = 'new-pass123';
  elements.get('recoveryConfirmPassword').value = 'different123';
  await context.verifyPasswordResetOtp();
  assert.equal(calls.length, 0);
  assert.equal(elements.get('recoveryMsg').textContent, 'Passwords do not match.');

  elements.get('recoveryConfirmPassword').value = 'new-pass123';
  await context.verifyPasswordResetOtp();
  assert.equal(calls[0][0], '/api/auth/password-reset/verify-otp');
  assert.equal(calls[0][1].auth, false);
  assert.equal(calls[0][1].body.phone, '+919876543210');
  assert.equal(calls[0][1].body.otp, '123456');
  assert.equal(calls[0][1].body.new_password, 'new-pass123');
  assert.equal(elements.get('recoveryNewPassword').value, '');
  assert.equal(elements.get('recoveryConfirmPassword').value, '');
  assert.equal(elements.get('recoverySuccessStep').style.display, 'block');
  assert.match(elements.get('recoverySuccessMessage').textContent, /If your OTP was valid and your new password met the requirements/);
  assert.deepEqual(Object.keys(localStorage.values), []);
});

test('invalid or expired OTP outcome remains generic and does not claim a confirmed reset', async () => {
  const harness = publicHarness(async () => ({ ok: true, status: 202, data: { success: true, message: 'If your verification was valid, password recovery is processing. Please try signing in shortly.' } }));
  const { context, elements } = harness;
  elements.get('recoveryPhone').value = '9876543210';
  elements.get('recoveryOtp').value = '000000';
  elements.get('recoveryNewPassword').value = 'new-pass123';
  elements.get('recoveryConfirmPassword').value = 'new-pass123';
  await context.verifyPasswordResetOtp();
  assert.match(elements.get('recoverySuccessMessage').textContent, /If your OTP was valid and your new password met the requirements/);
  assert.doesNotMatch(elements.get('recoverySuccessMessage').textContent, /password has been reset|invalid OTP|number is not registered/i);
});

test('rate limits and network failures are handled without displaying backend account details', async () => {
  for (const result of [
    { ok: false, status: 429, data: { error: 'Please wait', phone: '+919876543210' } },
    { ok: false, status: 0, data: { error: 'network failed' } },
  ]) {
    const harness = publicHarness(async () => result);
    harness.elements.get('recoveryPhone').value = '9876543210';
    await harness.context.requestPasswordResetOtp();
    assert.match(harness.elements.get('recoveryMsg').textContent, /Too many attempts|could not process/i);
    assert.doesNotMatch(harness.elements.get('recoveryMsg').textContent, /\+91|9876543210|registered|not found/i);
  }
});

test('portal recovery flow requests and verifies with skipAuth and only holds secrets in memory', async () => {
  const elements = new Map();
  const calls = [];
  const context = {
    $: (selector) => { const id = selector.slice(1); if (!elements.has(id)) elements.set(id, element()); return elements.get(id); },
    setMsg(el, text, kind) { el.textContent = text || ''; el.kind = kind || ''; },
    api: async (...args) => { calls.push(args); return { ok: true, status: 202, data: { success: true } }; },
  };
  const setup = `const recoveryPhone=$('#recovery-phone'); const recoveryOtp=$('#recovery-otp'); const recoveryPassword=$('#recovery-new-password'); const recoveryConfirmation=$('#recovery-confirm-password'); const recoveryMsg=$('#recovery-msg'); const recoveryRequestBtn=$('#recovery-request'); const recoveryVerifyBtn=$('#recovery-verify');`;
  const functions = ['openPasswordRecovery', 'closePasswordRecovery', 'requestPasswordResetOtp', 'verifyPasswordResetOtp']
    .map((name) => extractFunction(portalHtml, name)).join('\n');
  assert.doesNotMatch(functions, /localStorage|console\.(?:log|info|warn|error)/);
  vm.runInNewContext(`${setup}\n${functions}`, context);
  context.openPasswordRecovery();
  assert.ok(elements.get('login-fields').classList.values.has('hidden'));
  elements.get('recovery-phone').value = '9876543210';
  await context.requestPasswordResetOtp();
  elements.get('recovery-otp').value = '123456';
  elements.get('recovery-new-password').value = 'new-pass123';
  elements.get('recovery-confirm-password').value = 'new-pass123';
  await context.verifyPasswordResetOtp();
  assert.equal(calls[0][0], '/api/auth/password-reset/request-otp');
  assert.equal(calls[0][1].skipAuth, true);
  assert.equal(calls[1][0], '/api/auth/password-reset/verify-otp');
  assert.equal(calls[1][1].skipAuth, true);
  assert.equal(elements.get('recovery-new-password').value, '');
  context.closePasswordRecovery();
  assert.ok(!elements.get('login-fields').classList.values.has('hidden'));
});
