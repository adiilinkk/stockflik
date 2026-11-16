const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const paymentPath = require.resolve('../routes/payment');
const dependencyPaths = [
  require.resolve('../services/db'),
  require.resolve('../services/sequences'),
  require.resolve('../services/razorpay'),
  require.resolve('../services/whatsapp'),
  require.resolve('../routes/auth'),
];

test('subscription checkout requires the subscriber session and protects reservations and verification', async (t) => {
  const originalPayment = require.cache[paymentPath];
  const originals = new Map(dependencyPaths.map((path) => [path, require.cache[path]]));
  const originalEnv = {};
  const testEnv = {
    RAZORPAY_PLAN_ID: 'plan_test_annual',
    RAZORPAY_MONTHLY_PLAN_ID: 'plan_test_monthly',
    RAZORPAY_KEY_ID: 'test_key_id',
    RAZORPAY_KEY_SECRET: 'test_key_secret',
  };
  for (const [key, value] of Object.entries(testEnv)) {
    originalEnv[key] = process.env[key];
    process.env[key] = value;
  }

  const subscribers = new Map([
    ['subscriber-1', { id: 'subscriber-1', phone: '+919876543210', name: 'Account One', status: 'free', razorpay_subscription_id: null, plan_type: null }],
    ['subscriber-2', { id: 'subscriber-2', phone: '+919876543211', name: 'Account Two', status: 'free', razorpay_subscription_id: null, plan_type: null }],
    ['subscriber-3', { id: 'subscriber-3', phone: '+919876543212', name: 'New OTP Account', status: 'free', razorpay_subscription_id: null, plan_type: null }],
  ]);
  const subscribersByToken = new Map([
    ['session-one', 'subscriber-1'], ['session-two', 'subscriber-2'], ['session-three', 'subscriber-3'],
  ]);
  const providerSubscriptions = new Map();
  const recordedPayments = [];
  let providerCalls = 0;
  let providerBehavior = 'normal';
  let cancelBehavior = 'normal';
  let pauseBehavior = 'normal';
  let signalProviderStarted;
  let releaseProvider;

  const db = {
    getSubscriberByPhone: async (phone) => [...subscribers.values()].find((item) => item.phone === phone) || null,
    getSubscriberById: async (id) => subscribers.has(id) ? { ...subscribers.get(id) } : null,
    getSubscriberBySubscriptionId: async (id) => {
      const subscriber = [...subscribers.values()].find((item) => item.razorpay_subscription_id === id);
      return subscriber ? { ...subscriber } : null;
    },
    claimSubscriberSubscription: async (id, expected, claim, planType) => {
      const subscriber = subscribers.get(id);
      if (!subscriber || subscriber.razorpay_subscription_id !== expected) return { success: false, conflict: true };
      subscriber.razorpay_subscription_id = claim;
      subscriber.plan_type = planType;
      return { success: true };
    },
    completeSubscriberSubscriptionClaim: async (id, claim, realId) => {
      const subscriber = subscribers.get(id);
      if (!subscriber || subscriber.razorpay_subscription_id !== claim) return false;
      subscriber.razorpay_subscription_id = realId;
      return true;
    },
    releaseSubscriberSubscriptionClaim: async (id, claim, previous, previousPlan) => {
      const subscriber = subscribers.get(id);
      if (!subscriber || subscriber.razorpay_subscription_id !== claim) return false;
      subscriber.razorpay_subscription_id = previous;
      subscriber.plan_type = previousPlan;
      return true;
    },
    activateTrialForSubscription: async (id, subscriptionId, trialEndsAt) => {
      const subscriber = subscribers.get(id);
      if (!subscriber || subscriptionId !== subscriber.razorpay_subscription_id ||
          ['trial', 'paid', 'deleted'].includes(subscriber.status)) return false;
      subscriber.status = 'trial';
      subscriber.trial_ends_at = new Date(trialEndsAt).toISOString();
      return true;
    },
    recordPayment: async (payment) => {
      if (!recordedPayments.some((item) => item.razorpay_payment_id === payment.razorpay_payment_id)) recordedPayments.push(payment);
      return { success: true };
    },
    logRequest: async () => ({ success: true }),
    getPaymentsForPhone: async () => [],
    cancelSubscriberSubscription: async (id) => { subscribers.get(id).status = 'paused'; return { success: true }; },
    markSubscriberUnpaid: async (id) => { subscribers.get(id).status = 'paused'; return { success: true }; },
  };
  const razorpay = {
    createSubscription: async (id, notes, opts) => {
      providerCalls++;
      assert.equal(notes.phone, subscribers.get(id).phone);
      if (providerBehavior === 'rejected') throw Object.assign(new Error('provider rejected request'), { statusCode: 400 });
      if (providerBehavior === 'uncertain') throw Object.assign(new Error('provider outcome uncertain'), { statusCode: 500 });
      if (providerBehavior === 'gate') {
        signalProviderStarted();
        await new Promise((resolve) => { releaseProvider = resolve; });
        providerBehavior = 'normal';
      }
      const created = {
        id: `sub_test_${providerCalls}`, status: 'created', plan_id: opts.plan_id,
        short_url: 'https://checkout.invalid/test',
      };
      providerSubscriptions.set(created.id, created);
      return created;
    },
    fetchSubscription: async (id) => providerSubscriptions.get(id),
    cancelSubscription: async () => { if (cancelBehavior === 'fail') throw new Error('mock cancel provider failure'); return {}; },
    pauseSubscription: async () => { if (pauseBehavior === 'fail') throw new Error('mock pause provider failure'); return {}; },
    verifyCheckoutSignature: (_subId, _paymentId, signature) => signature === 'valid-test-signature',
    verifyWebhookSignature: () => false,
  };
  const mocks = {
    '../services/db': db,
    '../services/sequences': { sendTrialConverted: async () => ({ success: true }) },
    '../services/razorpay': razorpay,
    '../services/whatsapp': { sendTextMessage: async () => ({}), validatePhone: (phone) => /^\+91\d{10}$/.test(phone) },
    '../routes/auth': {
      requireAuth(req, res, next) {
        const token = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
        const subscriberId = subscribersByToken.get(token);
        if (!subscriberId) return res.status(401).json({ success: false, error: 'Unauthorized' });
        req.subscriber = { ...subscribers.get(subscriberId) };
        next();
      },
    },
  };
  dependencyPaths.forEach((path, index) => {
    require.cache[path] = { id: path, filename: path, loaded: true, exports: mocks[Object.keys(mocks)[index]] };
  });
  delete require.cache[paymentPath];

  const app = express();
  app.use(express.json());
  app.use('/api/payment', require('../routes/payment').router);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/payment`;
  const request = (path, options = {}) => fetch(`${base}${path}`, {
    ...options,
    headers: { ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers || {}) },
  });
  const auth = (token) => ({ authorization: `Bearer ${token}` });
  const createRequest = (token, body = {}) => request('/create-subscription', {
    method: 'POST', headers: auth(token), body: JSON.stringify(body),
  });

  try {
    await t.test('missing and invalid sessions are rejected for creation and verification', async () => {
      for (const headers of [{}, auth('invalid-session')]) {
        const response = await request('/create-subscription', { method: 'POST', headers, body: '{}' });
        assert.equal(response.status, 401);
        const verify = await request('/verify-subscription', { method: 'POST', headers, body: '{}' });
        assert.equal(verify.status, 401);
      }
      assert.equal(providerCalls, 0);
    });

    await t.test('client phone cannot target another account', async () => {
      const response = await createRequest('session-one', { phone: '+919876543211', plan_type: 'annual' });
      assert.equal(response.status, 403);
      assert.equal(providerCalls, 0);
    });

    await t.test('definite provider rejection releases the claim and a retry can succeed', async () => {
      providerBehavior = 'rejected';
      const failed = await createRequest('session-one', { plan_type: 'annual' });
      assert.equal(failed.status, 502);
      assert.equal(subscribers.get('subscriber-1').razorpay_subscription_id, null);

      providerBehavior = 'normal';
      const retried = await createRequest('session-one', { plan_type: 'annual' });
      assert.equal(retried.status, 200);
      const result = await retried.json();
      assert.equal(result.plan_type, 'annual');
      assert.equal(result.amount_paise, 120000);
      assert.equal(result.currency, 'INR');
      assert.equal(result.key_id, 'test_key_id');
      assert.equal(providerCalls, 2);
    });

    await t.test('retry reuses the existing subscription and cannot silently replace it', async () => {
      const subscriber = subscribers.get('subscriber-1');
      const existingId = subscriber.razorpay_subscription_id;
      const retry = await createRequest('session-one', { plan_type: 'annual' });
      assert.equal(retry.status, 200);
      assert.equal((await retry.json()).subscription_id, existingId);
      const replacement = await createRequest('session-one', { plan_type: 'monthly' });
      assert.equal(replacement.status, 409);
      assert.equal(subscriber.razorpay_subscription_id, existingId);
    });

    await t.test('concurrent creates reserve once and only one reaches the provider', async () => {
      providerBehavior = 'gate';
      const providerStarted = new Promise((resolve) => { signalProviderStarted = resolve; });
      const firstCreate = createRequest('session-two', { plan_type: 'annual' });
      await providerStarted;
      const concurrent = await createRequest('session-two', { plan_type: 'annual' });
      assert.equal(concurrent.status, 409);
      releaseProvider();
      const firstResponse = await firstCreate;
      assert.equal(firstResponse.status, 200);
      assert.ok(subscribers.get('subscriber-2').razorpay_subscription_id);
    });

    await t.test('uncertain provider result remains reserved and does not retry into a duplicate', async () => {
      providerBehavior = 'uncertain';
      const before = providerCalls;
      const failed = await createRequest('session-three', { plan_type: 'annual' });
      assert.equal(failed.status, 502);
      const reservation = subscribers.get('subscriber-3').razorpay_subscription_id;
      assert.match(reservation, /^pending:/);
      const retry = await createRequest('session-three', { plan_type: 'annual' });
      assert.equal(retry.status, 409);
      assert.equal(providerCalls, before + 1);
    });

    await t.test('legacy create route still requires session and shares the same account binding', async () => {
      const unauthenticated = await request('/subscription', { method: 'POST', body: '{}' });
      assert.equal(unauthenticated.status, 401);
      const mismatch = await request('/subscription', {
        method: 'POST', headers: auth('session-one'), body: JSON.stringify({ phone: '+919876543211' }),
      });
      assert.equal(mismatch.status, 403);
      const ownRetry = await request('/subscription', {
        method: 'POST', headers: auth('session-one'), body: '{}',
      });
      assert.equal(ownRetry.status, 200);
      assert.equal(providerCalls, 4, 'legacy retry reuses the linked provider subscription');
    });

    await t.test('checkout verification enforces signature and authenticated subscription ownership', async () => {
      const subscriptionId = subscribers.get('subscriber-2').razorpay_subscription_id;
      const payload = {
        razorpay_payment_id: 'pay_test_2', razorpay_subscription_id: subscriptionId,
        razorpay_signature: 'valid-test-signature',
      };
      let response = await request('/verify-subscription', {
        method: 'POST', headers: auth('session-one'),
        body: JSON.stringify({ ...payload, phone: '+919876543211' }),
      });
      assert.equal(response.status, 403, 'another authenticated account cannot verify this subscription');
      assert.equal(subscribers.get('subscriber-2').status, 'free');

      response = await request('/verify', {
        method: 'POST', headers: auth('session-one'), body: JSON.stringify(payload),
      });
      assert.equal(response.status, 403, 'legacy verification also rejects another account subscription');

      response = await request('/verify-subscription', {
        method: 'POST', headers: auth('session-two'),
        body: JSON.stringify({ ...payload, razorpay_signature: 'invalid-signature' }),
      });
      assert.equal(response.status, 400);

      response = await request('/verify-subscription', {
        method: 'POST', headers: auth('session-two'), body: JSON.stringify(payload),
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).success, true);
      const trialEnd = subscribers.get('subscriber-2').trial_ends_at;
      assert.equal(subscribers.get('subscriber-2').status, 'trial');
      assert.equal(recordedPayments.length, 1);

      response = await request('/verify-subscription', {
        method: 'POST', headers: auth('session-two'), body: JSON.stringify(payload),
      });
      assert.equal(response.status, 200, 'valid duplicate callback is acknowledged');
      assert.equal(subscribers.get('subscriber-2').trial_ends_at, trialEnd, 'replay does not extend trial');
      assert.equal(recordedPayments.length, 1, 'payment record remains deduplicated');
    });
    await t.test('provider cancellation and pause failures do not mark the account inactive', async () => {
      const subscriber = subscribers.get('subscriber-1');
      subscriber.status = 'paid';
      subscriber.razorpay_subscription_id = 'sub_paid_1';
      cancelBehavior = 'fail';
      let response = await request('/cancel', { method: 'POST', headers: auth('session-one') });
      assert.equal(response.status, 502);
      assert.equal(subscriber.status, 'paid');

      pauseBehavior = 'fail';
      response = await request('/pause', { method: 'POST', headers: auth('session-one') });
      assert.equal(response.status, 502);
      assert.equal(subscriber.status, 'paid');
      cancelBehavior = 'normal';
      pauseBehavior = 'normal';
    });
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (originalPayment) require.cache[paymentPath] = originalPayment;
    else delete require.cache[paymentPath];
    dependencyPaths.forEach((path) => {
      const original = originals.get(path);
      if (original) require.cache[path] = original;
      else delete require.cache[path];
    });
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
