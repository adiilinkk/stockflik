'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTelegramService } = require('../services/telegram');
const { buildPublicTelegramBriefing, deliverTelegramChannelBriefing } = require('../jobs/telegramChannelSummary');
const { createTelegramChannelRetryWorker } = require('../services/telegramChannelRetryWorker');

test('channel send supports negative Telegram channel ids without changing private chat validation', async () => {
  const oldToken = process.env.TELEGRAM_BOT_TOKEN;
  const oldChannel = process.env.TELEGRAM_CHANNEL_ID;
  process.env.TELEGRAM_BOT_TOKEN = '12345:mocked_token';
  process.env.TELEGRAM_CHANNEL_ID = '-1001234567890';
  const requests = [];
  const service = createTelegramService({ stagingCheck: () => false, sleep: async () => {}, fetchImpl: async (url, options) => {
    requests.push({ url, payload: JSON.parse(options.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 42 } }) };
  } });
  try {
    const result = await service.sendToChannel('Public overview');
    assert.equal(result.success, true);
    assert.equal(requests[0].payload.chat_id, '-1001234567890');
    assert.match(requests[0].url, /\/sendMessage$/);
    assert.equal((await service.sendMessage('-1001234567890', 'private')).error, 'invalid_chat_id');
  } finally {
    if (oldToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = oldToken;
    if (oldChannel === undefined) delete process.env.TELEGRAM_CHANNEL_ID; else process.env.TELEGRAM_CHANNEL_ID = oldChannel;
  }
});

test('missing channel configuration is recorded as a safe failure without an API call', async () => {
  const oldToken = process.env.TELEGRAM_BOT_TOKEN;
  const oldChannel = process.env.TELEGRAM_CHANNEL_ID;
  process.env.TELEGRAM_BOT_TOKEN = '12345:mocked_token';
  delete process.env.TELEGRAM_CHANNEL_ID;
  let calls = 0;
  const service = createTelegramService({ stagingCheck: () => false, fetchImpl: async () => { calls++; } });
  try {
    const result = await service.sendToChannel('Public overview');
    assert.equal(result.outcome, 'definite_failure');
    assert.equal(result.error, 'telegram_channel_not_configured');
    assert.equal(calls, 0);
  } finally {
    if (oldToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = oldToken;
    if (oldChannel === undefined) delete process.env.TELEGRAM_CHANNEL_ID; else process.env.TELEGRAM_CHANNEL_ID = oldChannel;
  }
});

test('staging mode prevents shared channel API requests', async () => {
  const oldToken = process.env.TELEGRAM_BOT_TOKEN;
  const oldChannel = process.env.TELEGRAM_CHANNEL_ID;
  process.env.TELEGRAM_BOT_TOKEN = '12345:mocked_token';
  process.env.TELEGRAM_CHANNEL_ID = '-1001234567890';
  let calls = 0;
  const service = createTelegramService({ stagingCheck: () => true, fetchImpl: async () => { calls++; } });
  try {
    const result = await service.sendToChannel('Public overview');
    assert.equal(result.skipped, true);
    assert.equal(calls, 0);
  } finally {
    if (oldToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = oldToken;
    if (oldChannel === undefined) delete process.env.TELEGRAM_CHANNEL_ID; else process.env.TELEGRAM_CHANNEL_ID = oldChannel;
  }
});

test('Telegram channel API failures return bounded error codes without leaking response text', async () => {
  const oldToken = process.env.TELEGRAM_BOT_TOKEN;
  const oldChannel = process.env.TELEGRAM_CHANNEL_ID;
  process.env.TELEGRAM_BOT_TOKEN = '12345:mocked_token';
  process.env.TELEGRAM_CHANNEL_ID = '@stockflik_test';
  const service = createTelegramService({ stagingCheck: () => false, fetchImpl: async () => ({
    ok: false, status: 403, json: async () => ({ ok: false, description: 'private channel details and token-like data' }),
  }) });
  try {
    const result = await service.sendToChannel('Public overview');
    assert.equal(result.outcome, 'definite_failure');
    assert.equal(result.error, 'telegram_api_error_403');
    assert.equal(JSON.stringify(result).includes('private channel details'), false);
    assert.equal(JSON.stringify(result).includes('mocked_token'), false);
  } finally {
    if (oldToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = oldToken;
    if (oldChannel === undefined) delete process.env.TELEGRAM_CHANNEL_ID; else process.env.TELEGRAM_CHANNEL_ID = oldChannel;
  }
});

test('public channel briefing contains broad market percentages only, not private or paid-only fields', () => {
  const message = buildPublicTelegramBriefing({
    nifty: { pre_open: 25000, change_pct: 2.5 },
    global: {
      sp500: { change_pct: 0.37, as_of: '2026-11-16T02:55:00Z' }, nasdaq: { change_pct: -0.24, as_of: '2026-11-16T02:55:00Z' },
      nikkei: { change_pct: 1.1, as_of: '2026-11-16T02:55:00Z' }, gift_nifty: { change_pct: 0.42, as_of: '2026-11-16T02:55:00Z' },
    },
    gainers: ['SECRET_PAID_PICK'], losers: ['PRIVATE_WATCHLIST'],
  }, new Date('2026-11-16T03:00:00Z'));
  assert.match(message, /S&P 500 \+0\.37%/);
  assert.match(message, /2026-11-16T02:55:00Z/);
  assert.match(message, /Nasdaq -0\.24%/);
  assert.doesNotMatch(message, /25000|SECRET_PAID_PICK|PRIVATE_WATCHLIST|subscriber|paid|premium/i);
  assert.match(message, /Not investment advice/);
});

test('public channel report omits missing and stale market values', () => {
  const message = buildPublicTelegramBriefing({
    fetched_at: '2026-11-16T03:00:00Z',
    global: {
      sp500: { change_pct: 0.8, as_of: '2026-11-10T03:00:00Z' },
      nasdaq: { change_pct: null, as_of: '2026-11-16T02:50:00Z' },
      nikkei: { change_pct: -0.2, as_of: '2026-11-16T02:50:00Z' },
    },
  }, new Date('2026-11-16T03:00:00Z'));
  assert.doesNotMatch(message, /S&P 500|Nasdaq/);
  assert.match(message, /Nikkei -0\.20%/);
});

test('channel delivery has independent idempotency and records successful sends', async () => {
  const reserved = new Set();
  const finished = [];
  let sends = 0;
  const dependencies = {
    reserve: async (key) => {
      if (reserved.has(key)) return null;
      reserved.add(key);
      return { id: 9, leaseToken: 'channel-lease', attemptNumber: 1 };
    },
    finish: async (...args) => { finished.push(args); return true; },
    renew: async () => true,
    createKeeper: () => ({ isHealthy: () => true, stop: async () => {} }),
    send: async () => { sends++; return { success: true, messageIds: ['900'] }; },
  };
  const first = await deliverTelegramChannelBriefing('Public only', 'weekday-channel-brief:2026-11-16', dependencies);
  const duplicate = await deliverTelegramChannelBriefing('Different text ignored', 'weekday-channel-brief:2026-11-16', dependencies);
  assert.equal(first.status, 'sent');
  assert.equal(duplicate.status, 'already_claimed_or_complete');
  assert.equal(sends, 1);
  assert.deepEqual(finished[0], [9, 'channel-lease', 'sent', ['900'], null]);
});

test('channel definite failures get retryable records while uncertain results stay terminal', async () => {
  const statuses = [];
  const dependencies = {
    reserve: async () => ({ id: 2, leaseToken: 'lease', attemptNumber: 1 }),
    finish: async (_id, _lease, status) => { statuses.push(status); return true; },
    createKeeper: () => ({ isHealthy: () => true, stop: async () => {} }),
    send: async () => ({ success: false, outcome: 'definite_failure', error: 'telegram_api_error_403' }),
  };
  assert.equal((await deliverTelegramChannelBriefing('Public', 'daily:one', dependencies)).status, 'failed');
  dependencies.send = async () => ({ success: false, outcome: 'uncertain', error: 'telegram_transport_error' });
  assert.equal((await deliverTelegramChannelBriefing('Public', 'daily:two', dependencies)).status, 'unknown');
  assert.deepEqual(statuses, ['failed', 'unknown']);
});

test('channel retry worker recovers persisted payloads and staging prevents claims', async () => {
  const queued = [{ id: 7, idempotencyKey: 'daily:one', messageText: 'Persisted public report', leaseToken: 'lease-7', attemptNumber: 2 }];
  const calls = { sends: [], finishes: [] };
  const worker = createTelegramChannelRetryWorker({
    isStaging: () => false,
    claimDue: async () => queued.splice(0, 1),
    send: async (message) => { calls.sends.push(message); return { success: true, messageIds: ['77'] }; },
    finish: async (...args) => { calls.finishes.push(args); return true; },
    renew: async () => true,
    createKeeper: () => ({ isHealthy: () => true, stop: async () => {} }),
    logger: { error() {} },
  });
  const recovered = await worker.runOnce();
  assert.equal(recovered.claimed, 1);
  assert.deepEqual(calls.sends, ['Persisted public report']);
  assert.equal(calls.finishes[0][2], 'sent');

  let claims = 0;
  const stagingWorker = createTelegramChannelRetryWorker({
    isStaging: () => true, claimDue: async () => { claims++; return []; }, logger: { error() {} },
  });
  assert.deepEqual(await stagingWorker.runOnce(), { skipped: true, reason: 'staging' });
  assert.equal(claims, 0);
});

test('channel retry worker retries definite failures using the persisted public payload', async () => {
  const queue = [
    { id: 5, idempotencyKey: 'daily:retry', messageText: 'Exact public retry text', leaseToken: 'lease-1', attemptNumber: 1 },
    { id: 5, idempotencyKey: 'daily:retry', messageText: 'Exact public retry text', leaseToken: 'lease-2', attemptNumber: 2 },
  ];
  const statuses = [];
  const messages = [];
  const worker = createTelegramChannelRetryWorker({
    isStaging: () => false,
    claimDue: async () => queue.splice(0, 1),
    send: async (message) => {
      messages.push(message);
      return messages.length === 1
        ? { success: false, outcome: 'definite_failure', error: 'telegram_api_error_403' }
        : { success: true, messageIds: ['51'] };
    },
    finish: async (_id, _lease, status) => { statuses.push(status); return true; },
    renew: async () => true,
    createKeeper: () => ({ isHealthy: () => true, stop: async () => {} }),
    logger: { error() {} },
  });
  await worker.runOnce();
  await worker.runOnce();
  assert.deepEqual(messages, ['Exact public retry text', 'Exact public retry text']);
  assert.deepEqual(statuses, ['failed', 'sent']);
});

test('channel migration separates idempotency, payload, leases and bounded retry state from subscriber logs', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'telegram_channel_delivery_migration.sql'), 'utf8');
  assert.match(sql, /telegram_channel_delivery_logs/);
  assert.match(sql, /idempotency_key text not null unique/);
  assert.match(sql, /message_text text not null/);
  assert.match(sql, /for update skip locked/i);
  assert.match(sql, /attempt_count < 3/);
  assert.match(sql, /interval '1 minute'/);
  assert.match(sql, /interval '5 minutes'/);
  assert.doesNotMatch(sql, /subscriber_id|subscribers\s*\(/i);
});
