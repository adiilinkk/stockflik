const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const axios = require('axios');

const db = require('../services/db');
const migration = fs.readFileSync(path.join(__dirname, '..', 'password_reset_otp_migration.sql'), 'utf8');
const authPath = require.resolve('../routes/auth');
const workerPath = require.resolve('../services/passwordResetWorker');
const originalAuthModule = require.cache[authPath];
const originalWorkerModule = require.cache[workerPath];
const originalDb = { ...db };
const originalAxiosGet = axios.get;
const originalEnv = { ...process.env };

const knownPhone = '+919876543210';
const unknownPhone = '+919876543211';
const otpSessionId = 'stockflik-staging:test-session';
const expectedRequest = {
  success: true,
  message: 'If an account exists for this number, an OTP will be sent.',
  staging_only: true,
  test_otp: '246810',
};
const expectedVerification = {
  success: true,
  message: 'If your verification was valid, password recovery is processing. Please try signing in shortly.',
};

let subscribers;
let resetRequests;
let sessions;
let deliveryQueue;
let savedSignup;
let counters;

function setupState(status = 'free') {
  subscribers = new Map([[knownPhone, {
    id: 'subscriber-1', phone: knownPhone, status, password_hash: null,
  }]]);
  resetRequests = new Map();
  sessions = new Set(['session-1', 'session-2']);
  deliveryQueue = [];
  counters = { complete: 0, createSession: 0, reserve: 0, release: 0, cancel: 0 };
  savedSignup = null;
}

function validReset(phone = knownPhone, sessionId = otpSessionId) {
  return {
    phone,
    subscriber_id: subscribers.get(phone)?.id,
    otp_session_id: sessionId,
    expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    attempt_count: 0,
  };
}

function installDbMocks() {
  Object.assign(db, {
    getSubscriberByPhoneStrict: async (phone) => subscribers.get(phone) || null,
    getSubscriberByEmailStrict: async () => null,
    getSubscriberByPhone: async (phone) => subscribers.get(phone) || null,
    getSubscriberByEmail: async () => null,
    getPasswordResetRequest: async (phone) => resetRequests.get(phone) || null,
    reservePasswordResetRequest: async () => {
      counters.reserve++;
      return { allowed: true, request_count: 1 };
    },
    releasePasswordResetRequest: async () => { counters.release++; return true; },
    cancelPasswordResetRequest: async () => { counters.cancel++; return true; },
    enqueuePasswordResetDelivery: async (phone, id) => {
      if (deliveryQueue.some((job) => job.phone === phone)) return false;
      deliveryQueue.push({ phone, queue_id: id });
      return true;
    },
    claimPasswordResetDelivery: async () => deliveryQueue.shift() || null,
    finishPasswordResetDelivery: async () => true,
    savePasswordResetRequest: async (phone, subscriberId, sessionId, expiresAt) => {
      const subscriber = subscribers.get(phone);
      if (!subscriber || subscriber.id !== subscriberId) throw new Error('phone/subscriber mismatch');
      resetRequests.set(phone, {
        phone, subscriber_id: subscriberId, otp_session_id: sessionId,
        expires_at: new Date(expiresAt).toISOString(), attempt_count: 0,
      });
      return true;
    },
    reservePasswordResetAttempt: async (phone, sessionId) => {
      const reset = resetRequests.get(phone);
      if (!reset || reset.otp_session_id !== sessionId || Date.parse(reset.expires_at) <= Date.now() || reset.attempt_count >= 5) return null;
      reset.attempt_count++;
      return reset.attempt_count;
    },
    releasePasswordResetAttempt: async (phone, sessionId, attempt) => {
      const reset = resetRequests.get(phone);
      if (reset?.otp_session_id === sessionId && reset.attempt_count === attempt) reset.attempt_count--;
      return true;
    },
    completePasswordReset: async (phone, sessionId, passwordHash) => {
      counters.complete++;
      const reset = resetRequests.get(phone);
      if (!reset || reset.otp_session_id !== sessionId || Date.parse(reset.expires_at) <= Date.now() || reset.attempt_count < 1 || reset.attempt_count > 5) return false;
      const subscriber = [...subscribers.values()].find((row) => row.id === reset.subscriber_id && row.phone === phone);
      if (!subscriber || subscriber.status === 'deleted') return false;
      resetRequests.delete(phone);
      subscriber.password_hash = passwordHash;
      sessions.clear();
      return true;
    },
    createSession: async () => { counters.createSession++; return { success: true }; },
    logRequest: async () => true,
    getPendingSignupByPhone: async () => null,
    getPendingSignupByEmail: async () => null,
    getSubscriberByReferralCode: async () => null,
    setSubscriberReferralCode: async () => ({ success: true }),
    reserveSignupOtpRequest: async () => ({ allowed: true, request_count: 1 }),
    releaseSignupOtpRequest: async () => true,
    cancelSignupOtpRequest: async () => true,
    savePendingSignup: async (signup) => { savedSignup = signup; return { success: true }; },
  });
}

function loadAuth() {
  delete require.cache[authPath];
  delete require.cache[workerPath];
  return require('../routes/auth');
}

function getPostHandler(router, routePath) {
  const layer = router.stack.find((entry) => entry.route?.path === routePath && entry.route.methods.post);
  assert.ok(layer, `POST ${routePath} is registered`);
  return layer.route.stack[0].handle;
}

async function invoke(handler, body = {}) {
  const result = { status: 200, body: null };
  const req = { body, headers: {}, ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' } };
  const res = {
    status(code) { result.status = code; return this; },
    json(value) { result.body = value; return this; },
  };
  await handler(req, res);
  return result;
}

test('password recovery routes and worker preserve privacy and account state', async (t) => {
  installDbMocks();
  setupState();
  let providerCalls = 0;
  axios.get = async (url) => {
    providerCalls++;
    if (url.includes('/VERIFY/')) {
      const code = decodeURIComponent(url.split('/').pop());
      return { data: code === '246810' ? { Status: 'Success', Details: 'OTP Matched' } : { Status: 'Error', Details: 'OTP Mismatch' } };
    }
    return { data: { Status: 'Success', Details: otpSessionId } };
  };
  process.env.TWOFACTOR_API_KEY = 'mock-key';
  process.env.STOCKFLIK_STAGING = 'true';
  process.env.STAGING_TEST_OTP = '246810';

  try {
    const { router, hashPassword, verifyPassword, waitForPasswordResetTasks } = loadAuth();
    const { processOnePasswordResetDelivery } = require('../services/passwordResetWorker');
    const requestHandler = getPostHandler(router, '/password-reset/request-otp');
    const verifyHandler = getPostHandler(router, '/password-reset/verify-otp');
    const verify = async (body) => {
      const response = await invoke(verifyHandler, body);
      await waitForPasswordResetTasks();
      return response;
    };

    await t.test('request responses match exactly; unknown phones never receive OTP', async () => {
      const known = await invoke(requestHandler, { phone: knownPhone });
      const unknown = await invoke(requestHandler, { phone: unknownPhone });
      assert.deepEqual(known, unknown);
      assert.deepEqual(known, { status: 202, body: expectedRequest });
      assert.equal(providerCalls, 0);
      assert.equal(resetRequests.has(knownPhone), false);
      await processOnePasswordResetDelivery();
      await processOnePasswordResetDelivery();
      assert.equal(resetRequests.has(knownPhone), true);
      assert.equal(resetRequests.has(unknownPhone), false);
      assert.equal(providerCalls, 0, 'staging provider is not called');
      assert.equal(subscribers.has(unknownPhone), false);
    });

    await t.test('duplicate concurrent requests enqueue only one job', async () => {
      setupState();
      const results = await Promise.all([
        invoke(requestHandler, { phone: knownPhone }),
        invoke(requestHandler, { phone: knownPhone }),
      ]);
      assert.deepEqual(results[0], results[1]);
      assert.equal(deliveryQueue.length, 1);
    });

    await t.test('known and unknown verification responses are exactly equal', async () => {
      setupState();
      resetRequests.set(knownPhone, validReset());
      const known = await verify({ phone: knownPhone, otp: '246810', new_password: 'Newpass123' });
      const unknown = await verify({ phone: unknownPhone, otp: '246810', new_password: 'Newpass123' });
      assert.deepEqual(known, unknown);
      assert.deepEqual(known, { status: 202, body: expectedVerification });
      assert.equal(subscribers.has(unknownPhone), false);
    });

    await t.test('wrong, expired, missing, and replayed codes use the same response', async () => {
      setupState();
      resetRequests.set(knownPhone, validReset());
      let response;
      for (let i = 0; i < 5; i++) {
        response = await verify({ phone: knownPhone, otp: '111111', new_password: 'Newpass123' });
        assert.deepEqual(response, { status: 202, body: expectedVerification });
      }
      assert.equal(resetRequests.get(knownPhone).attempt_count, 5);
      const expired = { ...validReset(), expires_at: new Date(Date.now() - 1).toISOString() };
      resetRequests.set(knownPhone, expired);
      assert.deepEqual(await verify({ phone: knownPhone, otp: '246810', new_password: 'Newpass123' }), response);
      assert.deepEqual(await verify({ phone: unknownPhone, otp: '246810', new_password: 'Newpass123' }), response);
    });

    await t.test('successful reset hashes password, revokes sessions, preserves status, and cannot replay', async () => {
      setupState('paused');
      resetRequests.set(knownPhone, validReset());
      const result = await verify({ phone: knownPhone, otp: '246810', new_password: 'Newpass123' });
      assert.deepEqual(result, { status: 202, body: expectedVerification });
      const subscriber = subscribers.get(knownPhone);
      assert.match(subscriber.password_hash, /^scrypt\$/);
      assert.equal(verifyPassword('Newpass123', subscriber.password_hash), true);
      assert.equal(subscriber.status, 'paused');
      assert.equal(sessions.size, 0);
      assert.equal(resetRequests.has(knownPhone), false);
      assert.equal(counters.createSession, 0);
      assert.deepEqual(await verify({ phone: knownPhone, otp: '246810', new_password: 'Otherpass123' }), result);
      assert.equal(counters.complete, 1);
    });

    await t.test('concurrent verifications consume at most one reset', async () => {
      setupState('trial');
      resetRequests.set(knownPhone, validReset());
      const results = await Promise.all([
        verify({ phone: knownPhone, otp: '246810', new_password: 'Newpass123' }),
        verify({ phone: knownPhone, otp: '246810', new_password: 'Newpass456' }),
      ]);
      assert.deepEqual(results, [{ status: 202, body: expectedVerification }, { status: 202, body: expectedVerification }]);
      assert.equal(subscribers.get(knownPhone).status, 'trial');
      assert.equal(resetRequests.has(knownPhone), false);
      assert.equal(sessions.size, 0);
    });

    await t.test('all subscriber statuses remain unchanged', async () => {
      for (const status of ['free', 'paid', 'trial', 'paused', 'new', 'deleted', 'custom']) {
        setupState(status);
        resetRequests.set(knownPhone, validReset());
        await verify({ phone: knownPhone, otp: '246810', new_password: 'Newpass123' });
        assert.equal(subscribers.get(knownPhone).status, status);
      }
    });

    await t.test('subscriber identity mismatch cannot change either account', async () => {
      setupState('paid');
      subscribers.set(unknownPhone, { id: 'subscriber-2', phone: unknownPhone, status: 'trial', password_hash: null });
      resetRequests.set(knownPhone, { ...validReset(), subscriber_id: 'subscriber-2' });
      await verify({ phone: knownPhone, otp: '246810', new_password: 'Newpass123' });
      assert.equal(subscribers.get(knownPhone).password_hash, null);
      assert.equal(subscribers.get(unknownPhone).password_hash, null);
      assert.equal(subscribers.get(knownPhone).status, 'paid');
      assert.equal(subscribers.get(unknownPhone).status, 'trial');
    });

    await t.test('production sends only for known accounts and never returns staging OTP', async () => {
      setupState();
      process.env.STOCKFLIK_STAGING = 'false';
      const known = await invoke(requestHandler, { phone: knownPhone });
      const unknown = await invoke(requestHandler, { phone: unknownPhone });
      assert.deepEqual(known, unknown);
      assert.equal(known.status, 202);
      assert.equal(known.body.test_otp, undefined);
      assert.equal(known.body.staging_only, undefined);
      assert.equal(providerCalls, 0, 'HTTP path does not call provider');
      await processOnePasswordResetDelivery();
      await processOnePasswordResetDelivery();
      assert.equal(providerCalls, 1);
      assert.equal(resetRequests.has(knownPhone), true);
      assert.equal(resetRequests.has(unknownPhone), false);
    });

    await t.test('provider verification timeout releases its attempt', async () => {
      setupState();
      resetRequests.set(knownPhone, validReset());
      axios.get = async () => { providerCalls++; throw new Error('timeout'); };
      assert.deepEqual(await verify({ phone: knownPhone, otp: '246810', new_password: 'Newpass123' }), {
        status: 202, body: expectedVerification,
      });
      assert.equal(resetRequests.get(knownPhone).attempt_count, 0);
    });

    await t.test('provider send failure is terminal and response remains generic', async () => {
      setupState();
      process.env.STOCKFLIK_STAGING = 'false';
      axios.get = async () => { providerCalls++; throw new Error('timeout'); };
      const response = await invoke(requestHandler, { phone: knownPhone });
      assert.deepEqual(response, { status: 202, body: {
        success: true,
        message: 'If an account exists for this number, an OTP will be sent.',
      } });
      await processOnePasswordResetDelivery();
      assert.equal(resetRequests.has(knownPhone), false);
      assert.equal(deliveryQueue.length, 0);
    });

    await t.test('existing signup and login remain functional', async () => {
      for (const route of ['/request-otp', '/verify-otp', '/login']) getPostHandler(router, route);
      process.env.STOCKFLIK_STAGING = 'true';
      const signup = await invoke(getPostHandler(router, '/request-otp'), {
        phone: '+919876543212', email: 'new@example.com', name: 'New User',
        password: 'Signup123', confirm_password: 'Signup123',
      });
      assert.equal(signup.status, 200);
      assert.match(savedSignup.password_hash, /^scrypt\$/);
      assert.equal(savedSignup.password, undefined);
      setupState('paid');
      const subscriber = subscribers.get(knownPhone);
      subscriber.password_hash = hashPassword('Existing123');
      const login = await invoke(getPostHandler(router, '/login'), { identifier: knownPhone, password: 'Existing123' });
      assert.equal(login.status, 200);
      assert.ok(login.body.token);
    });
  } finally {
    axios.get = originalAxiosGet;
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
    Object.assign(db, originalDb);
    if (originalAuthModule) require.cache[authPath] = originalAuthModule;
    else delete require.cache[authPath];
    if (originalWorkerModule) require.cache[workerPath] = originalWorkerModule;
    else delete require.cache[workerPath];
  }
});

test('recovery migration enforces private state, limits, identity, and atomic completion', () => {
  assert.match(migration, /create table if not exists public\.password_reset_requests/i);
  assert.match(migration, /create table if not exists public\.password_reset_rate_limits/i);
  assert.match(migration, /create table if not exists public\.password_reset_delivery_queue/i);
  assert.doesNotMatch(migration, /pending_signups|otp_signup_rate_limits/i);
  assert.match(migration, /attempt_count integer not null default 0 check \(attempt_count between 0 and 5\)/i);
  assert.match(migration, /interval '60 seconds'/i);
  assert.match(migration, /interval '1 hour'/i);
  assert.match(migration, /if v_count >= 3/i);
  assert.match(migration, /for update\s+skip locked/i);
  for (const table of ['password_reset_requests', 'password_reset_rate_limits', 'password_reset_delivery_queue']) {
    assert.match(migration, new RegExp(`revoke all on public\\.${table} from public, anon, authenticated`, 'i'));
    assert.match(migration, new RegExp(`grant all on public\\.${table} to service_role`, 'i'));
  }
  assert.match(migration, /where s\.id = p_subscriber_id and s\.phone = p_phone/i);
  const complete = migration.match(/create or replace function public\.complete_password_reset\([\s\S]*?\$\$;/i)?.[0];
  assert.ok(complete);
  assert.match(complete, /s\.id = v_subscriber_id and s\.phone = p_phone/i);
  assert.match(complete, /set password_hash = p_password_hash/i);
  assert.match(complete, /delete from public\.sessions where subscriber_id = v_subscriber_id/i);
  assert.doesNotMatch(complete, /set\s+status\s*=/i);
  assert.match(migration, /revoke all on function public\.claim_password_reset_delivery\(\) from public, anon, authenticated/i);
  assert.match(migration, /grant execute on function public\.claim_password_reset_delivery\(\) to service_role/i);
  assert.match(migration, /create or replace function public\.release_password_reset_attempt/i);
});
