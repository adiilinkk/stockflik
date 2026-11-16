const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const authPath = require.resolve('../routes/auth');
const dependencyPaths = [
  require.resolve('../services/db'),
  require.resolve('../services/whatsapp'),
  require.resolve('../services/sequences'),
  require.resolve('../services/twoFactor'),
  require.resolve('../services/stagingMode'),
];

test('referral application is authenticated, one-time, and allocates its bonus once', async (t) => {
  const originalAuth = require.cache[authPath];
  const originals = new Map(dependencyPaths.map((path) => [path, require.cache[path]]));
  const subscribers = new Map([
    ['referrer-1', { id: 'referrer-1', phone: '+919876543210', name: 'Referrer One', status: 'free', referral_code: 'REF111', referred_by: null, total_referred: 0, trial_ends_at: null, subscription_expires_at: null }],
    ['referrer-2', { id: 'referrer-2', phone: '+919876543211', name: 'Referrer Two', status: 'paid', referral_code: 'REF222', referred_by: null, total_referred: 0, trial_ends_at: null, subscription_expires_at: '2027-01-01T00:00:00.000Z' }],
    ['deleted-referrer', { id: 'deleted-referrer', phone: '+919876543214', name: 'Deleted', status: 'deleted', referral_code: 'DEL444', referred_by: null, total_referred: 0, trial_ends_at: null, subscription_expires_at: null }],
    ['referee-1', { id: 'referee-1', phone: '+919876543212', name: 'Referee', status: 'new', referral_code: 'OWN333', referred_by: null, total_referred: 0, trial_ends_at: null, subscription_expires_at: null }],
    ['referee-2', { id: 'referee-2', phone: '+919876543213', name: 'Second Referee', status: 'free', referral_code: null, referred_by: null, total_referred: 0, trial_ends_at: null, subscription_expires_at: null }],
  ]);
  const tokenOwners = new Map([
    ['token-referrer-1', 'referrer-1'], ['token-referrer-2', 'referrer-2'], ['token-referee', 'referee-1'], ['token-referee-2', 'referee-2'],
  ]);
  let failApplication = false;
  let rpcCalls = [];
  const db = new Proxy({
    getSessionByToken: async (token) => tokenOwners.has(token) ? { subscriber_id: tokenOwners.get(token) } : null,
    getSubscriberById: async (id) => subscribers.has(id) ? { ...subscribers.get(id) } : null,
    getSubscriberByReferralCode: async (code) => [...subscribers.values()].find((item) => item.referral_code === String(code).toUpperCase()) || null,
    applySubscriberReferral: async (subscriberId, referralCode) => {
      rpcCalls.push({ subscriberId, referralCode });
      if (failApplication) return { success: false, status: 'failed' };
      const referred = subscribers.get(subscriberId);
      const referrer = [...subscribers.values()].find((item) => item.referral_code === referralCode);
      if (!referred || referred.status === 'deleted') return { success: false, status: 'subscriber_not_found' };
      if (!referrer || referrer.status === 'deleted') return { success: false, status: 'invalid_code' };
      if (referrer.id === referred.id) return { success: false, status: 'self_referral' };
      if (referred.referred_by) return { success: false, status: 'already_applied' };

      // Synchronous state transition models the single transactional RPC used by production.
      referred.referred_by = referralCode;
      referrer.total_referred++;
      if (referrer.trial_ends_at) {
        referrer.trial_ends_at = new Date(Math.max(Date.parse(referrer.trial_ends_at), Date.now()) + 30 * 86400000).toISOString();
      } else if (referrer.subscription_expires_at) {
        referrer.subscription_expires_at = new Date(Math.max(Date.parse(referrer.subscription_expires_at), Date.now()) + 30 * 86400000).toISOString();
      } else {
        referrer.trial_ends_at = new Date(Date.now() + 30 * 86400000).toISOString();
        referrer.status = 'trial';
      }
      return { success: true, status: 'applied' };
    },
  }, {
    get(target, property) {
      if (property in target) return target[property];
      return async () => null;
    },
  });
  const mocks = {
    '../services/db': db,
    '../services/whatsapp': { validatePhone: () => true },
    '../services/sequences': { sendWelcomeMessage: async () => ({ success: true }) },
    '../services/twoFactor': { sendOtp: async () => ({}), verifyOtp: async () => true },
    '../services/stagingMode': { isStagingMode: () => false, getStagingTestOtp: () => null },
  };
  dependencyPaths.forEach((path, index) => {
    require.cache[path] = { id: path, filename: path, loaded: true, exports: mocks[Object.keys(mocks)[index]] };
  });
  delete require.cache[authPath];

  const app = express();
  app.use(express.json());
  app.use('/api/referral', require('../routes/auth').referralRouter);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/referral/apply`;
  const apply = (token, body) => fetch(base, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

  try {
    await t.test('unauthenticated and invalid sessions are rejected', async () => {
      assert.equal((await apply(null, { referral_code: 'REF111' })).status, 401);
      assert.equal((await apply('invalid-token', { referral_code: 'REF111' })).status, 401);
      assert.equal(rpcCalls.length, 0);
    });

    await t.test('invalid and self referral codes are rejected without bonus', async () => {
      const invalid = await apply('token-referee', { referral_code: 'MISSING' });
      assert.equal(invalid.status, 404);
      const deleted = await apply('token-referee', { referral_code: 'DEL444' });
      assert.equal(deleted.status, 404, 'deleted referrers are ineligible');
      const self = await apply('token-referrer-1', { referral_code: 'REF111' });
      assert.equal(self.status, 400);
      assert.equal(subscribers.get('referrer-1').total_referred, 0);
      assert.equal(subscribers.get('referee-1').referred_by, null);
    });

    await t.test('valid referral derives account from session and ignores supplied phone', async () => {
      const response = await apply('token-referee', {
        phone: '+919876543210', referral_code: ' ref111 ',
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { success: true, bonus: '1 month free added' });
      assert.deepEqual(rpcCalls.at(-1), { subscriberId: 'referee-1', referralCode: 'REF111' });
      assert.equal(subscribers.get('referee-1').referred_by, 'REF111');
      assert.equal(subscribers.get('referrer-1').total_referred, 1);
      assert.ok(subscribers.get('referrer-1').trial_ends_at);
    });

    await t.test('repeated and concurrent applications award exactly one bonus', async () => {
      const duplicate = await apply('token-referee', { referral_code: 'REF222' });
      assert.equal(duplicate.status, 409);
      const concurrent = await Promise.all([
        apply('token-referee-2', { referral_code: 'REF111' }),
        apply('token-referee-2', { referral_code: 'REF222' }),
      ]);
      assert.deepEqual(concurrent.map((response) => response.status).sort(), [200, 409]);
      assert.equal(subscribers.get('referrer-1').total_referred + subscribers.get('referrer-2').total_referred, 2);
    });

    await t.test('failed atomic assignment does not grant a bonus', async () => {
      const before = subscribers.get('referrer-2').total_referred;
      failApplication = true;
      const response = await apply('token-referrer-1', { referral_code: 'REF222' });
      failApplication = false;
      assert.equal(response.status, 500);
      assert.equal(subscribers.get('referrer-2').total_referred, before);
    });
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (originalAuth) require.cache[authPath] = originalAuth;
    else delete require.cache[authPath];
    dependencyPaths.forEach((path) => {
      const original = originals.get(path);
      if (original) require.cache[path] = original;
      else delete require.cache[path];
    });
  }
});
