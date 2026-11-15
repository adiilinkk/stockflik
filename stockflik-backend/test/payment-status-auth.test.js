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
const originalPayment = require.cache[paymentPath];
const originalDependencies = new Map(dependencyPaths.map((path) => [path, require.cache[path]]));

test('payment status requires a session and only returns the authenticated subscriber data', async () => {
  const ownSubscriber = {
    id: 'subscriber-own',
    phone: '+919876543210',
    status: 'paid',
    razorpay_subscription_id: 'sub_own',
    trial_ends_at: null,
    subscription_expires_at: '2027-01-01T00:00:00.000Z',
    paid_at: '2026-01-01T00:00:00.000Z',
  };
  const payments = [{
    id: 'payment-own', amount: 120000, currency: 'INR', status: 'captured',
    razorpay_payment_id: 'pay_own', razorpay_subscription_id: 'sub_own',
    event_type: 'checkout.verified', created_at: '2026-01-01T00:00:00.000Z',
  }];
  const paymentQueries = [];

  const mocks = {
    '../services/db': {
      getSubscriberByPhone: async () => { throw new Error('status route must not look up URL phone'); },
      getPaymentsForPhone: async (phone, limit) => {
        paymentQueries.push({ phone, limit });
        return payments;
      },
    },
    '../services/sequences': { sendTrialConverted: async () => ({ success: true }) },
    '../services/razorpay': {
      createSubscription: async () => {}, cancelSubscription: async () => {}, pauseSubscription: async () => {},
      verifyCheckoutSignature: () => false, verifyWebhookSignature: () => false,
    },
    '../services/whatsapp': { sendTextMessage: async () => {}, validatePhone: () => true },
    '../routes/auth': {
      requireAuth(req, res, next) {
        if (req.get('authorization') !== 'Bearer valid-session') {
          return res.status(401).json({ success: false, error: 'Unauthorized' });
        }
        req.subscriber = ownSubscriber;
        next();
      },
    },
  };

  for (let index = 0; index < dependencyPaths.length; index++) {
    const path = dependencyPaths[index];
    const name = dependencyPaths[index] === require.resolve('../services/db') ? '../services/db'
      : dependencyPaths[index] === require.resolve('../services/sequences') ? '../services/sequences'
      : dependencyPaths[index] === require.resolve('../services/razorpay') ? '../services/razorpay'
      : dependencyPaths[index] === require.resolve('../services/whatsapp') ? '../services/whatsapp'
      : '../routes/auth';
    require.cache[path] = { id: path, filename: path, loaded: true, exports: mocks[name] };
  }
  delete require.cache[paymentPath];

  const app = express();
  app.use('/api/payment', require('../routes/payment').router);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/payment/status`;

  try {
    let response = await fetch(`${base}/+919876543210`);
    assert.equal(response.status, 401, 'unauthenticated request is rejected');
    response = await fetch(`${base}/+919876543210`, {
      headers: { authorization: 'Bearer invalid-session' },
    });
    assert.equal(response.status, 401, 'invalid session is rejected');
    assert.deepEqual(paymentQueries, [], 'unauthenticated requests do not query payment data');

    response = await fetch(`${base}/+919876543210`, {
      headers: { authorization: 'Bearer valid-session' },
    });
    assert.equal(response.status, 200);
    const ownData = await response.json();
    assert.equal(ownData.status, 'paid');
    assert.equal(ownData.subscription.razorpay_subscription_id, 'sub_own');
    assert.equal(ownData.subscription.trial_ends_at, null);
    assert.equal(ownData.subscription.subscription_expires_at, ownSubscriber.subscription_expires_at);
    assert.equal(ownData.subscription.paid_at, ownSubscriber.paid_at);
    assert.deepEqual(ownData.payments, payments);

    response = await fetch(`${base}/+919876543299`, {
      headers: { authorization: 'Bearer valid-session' },
    });
    assert.equal(response.status, 200);
    const changedUrlData = await response.json();
    assert.equal(changedUrlData.status, 'paid');
    assert.deepEqual(changedUrlData.payments, payments);
    assert.deepEqual(paymentQueries, [
      { phone: ownSubscriber.phone, limit: 10 },
      { phone: ownSubscriber.phone, limit: 10 },
    ], 'URL phone never selects the account or payment history');
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (originalPayment) require.cache[paymentPath] = originalPayment;
    else delete require.cache[paymentPath];
    for (const path of dependencyPaths) {
      const original = originalDependencies.get(path);
      if (original) require.cache[path] = original;
      else delete require.cache[path];
    }
  }
});
