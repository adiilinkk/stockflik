const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const dbPath = require.resolve('../services/db');
const authPath = require.resolve('../routes/auth');
const subscribePath = require.resolve('../routes/subscribe');
const db = require(dbPath);

test('subscribe requires authentication and only activates the authenticated new subscriber', async () => {
  const originalDb = { ...db };
  const originalAuth = require.cache[authPath];
  const originalSubscribe = require.cache[subscribePath];
  const subscriber = { id: 'subscriber-1', phone: '+919876543210', status: 'new' };
  let activated = 0;

  Object.assign(db, {
    activateNewSubscriber: async (id) => {
      assert.equal(id, subscriber.id);
      activated++;
      subscriber.status = 'free';
      return { ...subscriber };
    },
    getSubscriberById: async () => ({ ...subscriber }),
    getSubscriberByPhone: async () => null,
    updateSubscriberStatus: async () => ({ success: true }),
  });

  require.cache[authPath] = {
    id: authPath,
    filename: authPath,
    loaded: true,
    exports: {
      requireAuth(req, res, next) {
        if (req.get('authorization') !== 'Bearer test-token') return res.status(401).json({ error: 'Unauthorized' });
        req.subscriber = { ...subscriber };
        next();
      },
    },
  };
  delete require.cache[subscribePath];
  const router = require(subscribePath);
  const app = express();
  app.use(express.json());
  app.use('/api/subscribe', router);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/subscribe`;

  try {
    let response = await fetch(base, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone: subscriber.phone, name: 'Legacy bypass' }),
    });
    assert.equal(response.status, 401, 'legacy unauthenticated creation is rejected');
    assert.equal(activated, 0);

    response = await fetch(base, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
      body: JSON.stringify({ phone: '+919876543211' }),
    });
    assert.equal(response.status, 403, 'authenticated phone mismatch is rejected');
    assert.equal(activated, 0);

    response = await fetch(base, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
      body: JSON.stringify({ phone: subscriber.phone }),
    });
    assert.equal(response.status, 200);
    assert.equal(activated, 1);

    // Repeating activation while free is active is idempotent.
    subscriber.status = 'free';
    response = await fetch(base, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
      body: JSON.stringify({ phone: subscriber.phone }),
    });
    assert.equal(response.status, 200);
    assert.equal(activated, 1);

    for (const status of ['trial', 'paid', 'paused', 'deleted']) {
      subscriber.status = status;
      response = await fetch(base, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
        body: JSON.stringify({ phone: subscriber.phone }),
      });
      assert.equal(response.status, 409, `${status} account is not activated as free`);
      assert.equal(subscriber.status, status, `${status} state remains unchanged`);
    }
  } finally {
    await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    Object.assign(db, originalDb);
    if (originalAuth) require.cache[authPath] = originalAuth;
    else delete require.cache[authPath];
    if (originalSubscribe) require.cache[subscribePath] = originalSubscribe;
    else delete require.cache[subscribePath];
  }
});
