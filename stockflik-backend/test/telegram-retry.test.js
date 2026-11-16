'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

function loadMorningJob(db, sendResults, sendCounter, channelDelivery = {}, generatorOverrides = {}) {
  const jobPath = require.resolve('../jobs/sendSummary');
  delete require.cache[jobPath];
  const originalLoad = Module._load;
  const generationCounter = { count: 0 };
  const mocks = {
    '../services/marketData': { fetchMarketData: async () => ({ nifty: { value: 1 } }) },
    '../services/gemini': {
      generateMarketSummary: async (...args) => { generationCounter.count++; return generatorOverrides.premium ? generatorOverrides.premium(...args) : 'premium briefing'; },
      generateFreeMessage: async (...args) => { generationCounter.count++; return generatorOverrides.free ? generatorOverrides.free(...args) : 'free briefing'; },
    },
    '../services/telegram': {
      createTelegramLeaseKeeper: () => ({ stop: async () => {}, isHealthy: () => true }),
      sendToSubscriber: async () => {
        sendCounter.count++;
        sendCounter.onSend?.();
        return sendResults.shift() || { success: true, outcome: 'sent', messageId: '88', messageIds: ['88'] };
      },
    },
    '../services/db': db,
    './telegramChannelSummary': {
      buildPublicTelegramBriefing: (marketData) => `public market report ${marketData?.nifty?.value || ''}`,
      deliverTelegramChannelBriefing: async (message, key) => {
        channelDelivery.calls?.push({ message, key });
        return channelDelivery.result || { status: 'sent' };
      },
    },
  };
  Module._load = function(request, parent, isMain) {
    if (parent?.filename === jobPath && Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return { run: require(jobPath).runMorningSummary, generationCounter };
  } finally {
    Module._load = originalLoad;
    delete require.cache[jobPath];
  }
}

function createMockDeliveryDb() {
  const subscriber = { id: 'subscriber-1', status: 'free', summary_count: 0 };
  const delivery = { status: null, attempt_count: 0, lease: false, next_attempt_at: null };
  const finishCalls = [];
  const completeCalls = [];
  let retryReady = false;
  let nextLease = 1;
  let activeLease = null;
  let leaseExpired = false;
  return {
    subscriber, delivery, finishCalls, completeCalls,
    setRetryReady() { retryReady = true; },
    expireLease() { leaseExpired = true; },
    async getConfig() { return { free_summary_count: 10 }; },
    async getAllActiveSubscribers() { return [subscriber]; },
    async getTelegramRecipients() { return [{ subscriber_id: subscriber.id, connected: true, briefing_enabled: true }]; },
    async reserveTelegramDelivery() {
      if (delivery.status === 'pending' && leaseExpired) {
        delivery.status = 'unknown'; delivery.lease = false; activeLease = null;
        return null;
      }
      if (delivery.status === null) {
        delivery.status = 'pending'; delivery.attempt_count = 1; delivery.lease = true;
      } else if (delivery.status === 'failed' && retryReady && delivery.attempt_count < 3) {
        delivery.status = 'pending'; delivery.attempt_count++; delivery.lease = true; retryReady = false;
      } else return null;
      activeLease = `lease-${nextLease++}`;
      return { id: 1, leaseToken: activeLease, attemptNumber: delivery.attempt_count };
    },
    async finishTelegramDelivery(id, lease, status, messageIds, error) {
      finishCalls.push({ id, lease, status, messageIds, error });
      if (delivery.status !== 'pending' || lease !== activeLease) return false;
      delivery.status = status;
      delivery.lease = false;
      activeLease = null;
      if (status === 'failed' && delivery.attempt_count < 3) delivery.next_attempt_at = delivery.attempt_count === 1 ? 60 : 300;
      return true;
    },
    async renewTelegramDeliveryLease(id, lease) {
      return delivery.status === 'pending' && delivery.lease && !leaseExpired && lease === activeLease;
    },
    async completeTelegramSummaryDelivery(id, lease, messageIds) {
      completeCalls.push({ id, lease, messageIds });
      if (delivery.status !== 'pending' || leaseExpired || lease !== activeLease || !messageIds.length) return false;
      subscriber.summary_count++;
      delivery.status = 'sent';
      delivery.lease = false;
      activeLease = null;
      return true;
    },
    async updateSubscriberStatus() { return { success: true }; },
    async logTelegramDelivery() { return true; },
  };
}

function senderResults(...results) { return { count: 0, results }; }

test('complete first briefing is counted and not repeated by a later same-day run', async () => {
  const db = createMockDeliveryDb();
  const sends = senderResults({ success: true, outcome: 'sent', messageId: '1', messageIds: ['1'] });
  const { run } = loadMorningJob(db, sends.results, sends);
  await run();
  await run();
  assert.equal(sends.count, 1);
  assert.equal(db.subscriber.summary_count, 1);
  assert.equal(db.delivery.status, 'sent');
  assert.equal(db.completeCalls.length, 1);
});

test('channel failure does not block private delivery and private failure does not block channel attempt', async () => {
  const oldChannel = process.env.TELEGRAM_CHANNEL_ID;
  process.env.TELEGRAM_CHANNEL_ID = '-1001234567890';
  try {
  const db = createMockDeliveryDb();
  const channelCalls = [];
  const sends = senderResults();
  const { run } = loadMorningJob(db, sends.results, sends, { calls: channelCalls, result: { status: 'failed' } });
  const result = await run();
  assert.equal(channelCalls.length, 1);
  assert.equal(result.sent, 1);
  assert.equal(sends.count, 1);

  const secondDb = createMockDeliveryDb();
  const secondChannelCalls = [];
  const failedPrivate = senderResults({ success: false, outcome: 'definite_failure', error: 'mock_private_failure', messageIds: [] });
  const second = loadMorningJob(secondDb, failedPrivate.results, failedPrivate, { calls: secondChannelCalls });
  const secondResult = await second.run();
  assert.equal(secondChannelCalls.length, 1);
  assert.equal(secondResult.failed, 1);
  } finally {
    if (oldChannel === undefined) delete process.env.TELEGRAM_CHANNEL_ID;
    else process.env.TELEGRAM_CHANNEL_ID = oldChannel;
  }
});

test('private AI generation failure does not prevent independent channel report delivery', async () => {
  const oldChannel = process.env.TELEGRAM_CHANNEL_ID;
  process.env.TELEGRAM_CHANNEL_ID = '-1001234567890';
  try {
    const db = createMockDeliveryDb();
    const calls = [];
    const sends = senderResults();
    const { run } = loadMorningJob(db, sends.results, sends, { calls }, {
      premium: async () => { throw new Error('mock private AI failure'); },
      free: async () => { throw new Error('mock free AI failure'); },
    });
    const result = await run();
    assert.equal(calls.length, 1);
    assert.equal(result.channel.status, 'sent');
    assert.equal(sends.count, 0, 'no complete or degraded private content is available from this legacy mock');
  } finally {
    if (oldChannel === undefined) delete process.env.TELEGRAM_CHANNEL_ID;
    else process.env.TELEGRAM_CHANNEL_ID = oldChannel;
  }
});

test('private configuration failure occurs after the independent channel delivery attempt', async () => {
  const oldChannel = process.env.TELEGRAM_CHANNEL_ID;
  process.env.TELEGRAM_CHANNEL_ID = '-1001234567890';
  try {
  const db = createMockDeliveryDb();
  db.getConfig = async () => { throw new Error('private config unavailable'); };
  const channelCalls = [];
  const sends = senderResults();
  const { run } = loadMorningJob(db, sends.results, sends, { calls: channelCalls });
  const result = await run();
  assert.equal(channelCalls.length, 1);
  assert.equal(result.success, false);
  assert.equal(result.channel.status, 'sent');
  assert.equal(sends.count, 0);
  } finally {
    if (oldChannel === undefined) delete process.env.TELEGRAM_CHANNEL_ID;
    else process.env.TELEGRAM_CHANNEL_ID = oldChannel;
  }
});

test('definite failure is not counted and a later claim can make one bounded retry', async () => {
  const db = createMockDeliveryDb();
  const sends = senderResults(
    { success: false, outcome: 'definite_failure', error: 'telegram_api_error_400', messageIds: [] },
    { success: true, outcome: 'sent', messageId: '2', messageIds: ['2'] },
  );
  const scheduled = [];
  const { run, generationCounter } = loadMorningJob(db, sends.results, sends);
  const scheduleRetry = (key, attemptNumber, callback) => scheduled.push({ key, attemptNumber, callback });
  await run({ scheduleRetry });
  assert.equal(db.delivery.status, 'failed');
  assert.equal(db.delivery.next_attempt_at, 60);
  assert.equal(db.subscriber.summary_count, 0);
  assert.equal(scheduled.length, 1);
  db.setRetryReady(); // Represents the database backoff window having elapsed.
  await scheduled.shift().callback();
  assert.equal(sends.count, 2);
  assert.equal(generationCounter.count, 2, 'retry reuses briefing content without rerunning AI');
  assert.equal(db.delivery.attempt_count, 2);
  assert.equal(db.delivery.status, 'sent');
  assert.equal(db.subscriber.summary_count, 1);
});

test('automatic retry stops after three total definite failures', async () => {
  const db = createMockDeliveryDb();
  const sends = senderResults(
    { success: false, outcome: 'definite_failure', error: '400', messageIds: [] },
    { success: false, outcome: 'definite_failure', error: '400', messageIds: [] },
    { success: false, outcome: 'definite_failure', error: '400', messageIds: [] },
  );
  const { run } = loadMorningJob(db, sends.results, sends);
  const scheduled = [];
  const scheduleRetry = (key, attemptNumber, callback) => scheduled.push({ attemptNumber, callback });
  await run({ scheduleRetry });
  assert.equal(scheduled[0].attemptNumber, 1);
  db.setRetryReady();
  await scheduled.shift().callback();
  assert.equal(scheduled[0].attemptNumber, 2);
  db.setRetryReady();
  await scheduled.shift().callback();
  assert.equal(db.delivery.attempt_count, 3);
  assert.equal(db.delivery.status, 'failed');
  assert.equal(scheduled.length, 0);
  assert.equal(db.subscriber.summary_count, 0);
  assert.equal(sends.count, 3);
});

test('uncertain outcome is terminal and is never retried automatically', async () => {
  const db = createMockDeliveryDb();
  const sends = senderResults({ success: false, outcome: 'uncertain', error: 'telegram_timeout', messageIds: [] });
  const { run } = loadMorningJob(db, sends.results, sends);
  await run();
  await run();
  assert.equal(db.delivery.status, 'unknown');
  assert.equal(sends.count, 1);
  assert.equal(db.subscriber.summary_count, 0);
  assert.deepEqual(db.finishCalls.map((call) => call.status), ['unknown']);
});

test('partial split-message acceptance is recorded as uncertain and not resent', async () => {
  const db = createMockDeliveryDb();
  const sends = senderResults({ success: false, skipped: true, outcome: 'partial', error: 'recipient_not_eligible', messageIds: ['part-1'] });
  const { run } = loadMorningJob(db, sends.results, sends);
  await run();
  await run();
  assert.equal(db.delivery.status, 'unknown');
  assert.deepEqual(db.finishCalls[0].messageIds, ['part-1']);
  assert.equal(sends.count, 1);
  assert.equal(db.subscriber.summary_count, 0);
});

test('concurrent scheduler invocations cannot claim the same user/date simultaneously', async () => {
  const db = createMockDeliveryDb();
  const sends = senderResults();
  const { run } = loadMorningJob(db, sends.results, sends);
  await Promise.all([run(), run()]);
  assert.equal(sends.count, 1);
  assert.equal(db.completeCalls.length, 1);
  assert.equal(db.subscriber.summary_count, 1);
});

test('concurrent automatic retry callbacks allow only one worker to send', async () => {
  const db = createMockDeliveryDb();
  const sends = senderResults(
    { success: false, outcome: 'definite_failure', error: '400', messageIds: [] },
    { success: true, outcome: 'sent', messageId: 'retry', messageIds: ['retry'] },
  );
  const { run } = loadMorningJob(db, sends.results, sends);
  const scheduled = [];
  await run({ scheduleRetry: (key, attempt, callback) => scheduled.push(callback) });
  db.setRetryReady();
  await Promise.all([scheduled[0](), scheduled[0]()]);
  assert.equal(sends.count, 2);
  assert.equal(db.delivery.attempt_count, 2);
  assert.equal(db.delivery.status, 'sent');
  assert.equal(db.subscriber.summary_count, 1);
});

test('lease keeper renews a long-running claim and stops renewing after completion', async () => {
  const { createTelegramLeaseKeeper } = require('../services/telegram');
  let tick;
  let cleared = false;
  const renewals = [];
  const keeper = createTelegramLeaseKeeper(
    { id: 7, leaseToken: 'current-token' },
    async (id, token) => { renewals.push([id, token]); return true; },
    { intervalMs: 10, setIntervalFn: (fn) => { tick = fn; return 42; }, clearIntervalFn: (id) => { assert.equal(id, 42); cleared = true; } },
  );
  tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(renewals, [[7, 'current-token']]);
  assert.equal(keeper.isHealthy(), true);
  await keeper.stop();
  assert.equal(cleared, true);
  tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(renewals.length, 1);
});

test('expired lease makes an active worker terminally uncertain instead of allowing a duplicate send', async () => {
  const db = createMockDeliveryDb();
  let releaseSend;
  let notifySendStarted;
  const sendStarted = new Promise((resolve) => { notifySendStarted = resolve; });
  const pendingSend = new Promise((resolve) => { releaseSend = resolve; });
  const sends = { count: 0, results: [pendingSend], onSend: notifySendStarted };
  const { run } = loadMorningJob(db, sends.results, sends);
  const originalRun = run();
  await sendStarted;
  db.expireLease();
  await run();
  releaseSend({ success: true, outcome: 'sent', messageId: 'ok', messageIds: ['ok'] });
  await originalRun;
  assert.equal(sends.count, 1);
  assert.equal(db.delivery.status, 'unknown');
  assert.equal(db.subscriber.summary_count, 0);
});

test('migration has bounded leased claims and retry backoff while retaining unique date key', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const sql = fs.readFileSync(path.join(__dirname, '..', 'telegram_delivery_migration.sql'), 'utf8');
  assert.match(sql, /unique index if not exists telegram_delivery_dedupe_uidx[\s\S]*subscriber_id, idempotency_key/i);
  assert.match(sql, /for update/i);
  assert.match(sql, /lease_expires_at = now\(\) \+ interval '3 minutes'/i);
  assert.match(sql, /attempt_count >= 3/i);
  assert.match(sql, /now\(\) \+ interval '1 minute'/i);
  assert.match(sql, /now\(\) \+ interval '5 minutes'/i);
  assert.match(sql, /status = 'unknown'[\s\S]*outcome_uncertain_after_interruption/i);
});
