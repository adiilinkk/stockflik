'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTelegramRetryWorker } = require('../services/telegramRetryWorker');

function makeWorker(overrides = {}) {
  const calls = { claims: 0, sends: [], finishes: [], completes: [] };
  const pending = [...(overrides.deliveries || [])];
  const worker = createTelegramRetryWorker({
    isStaging: () => false,
    claimDue: async () => {
      calls.claims++;
      return pending.splice(0, 1);
    },
    finish: async (...args) => { calls.finishes.push(args); return true; },
    renew: async () => true,
    complete: async (...args) => { calls.completes.push(args); return true; },
    send: async (...args) => {
      calls.sends.push(args);
      return overrides.sendResult || {
        success: true, outcome: 'sent', messageIds: ['9001'],
      };
    },
    createKeeper: () => ({ isHealthy: () => true, stop: async () => {} }),
    logger: { error() {} },
  });
  return { worker, calls };
}

test('restart recovery sends the persisted message and applies post-send status atomically', async () => {
  const delivery = {
    id: 42,
    subscriberId: 'subscriber-42',
    idempotencyKey: 'weekday-brief:2026-11-15',
    messageText: 'Persisted exact market briefing',
    postSendStatus: 'paused',
    leaseToken: 'lease-42',
    attemptNumber: 2,
  };
  const { worker, calls } = makeWorker({ deliveries: [delivery] });
  const result = await worker.runOnce();

  assert.equal(result.claimed, 1);
  assert.equal(calls.sends.length, 1);
  assert.equal(calls.sends[0][0], 'subscriber-42');
  assert.equal(calls.sends[0][1], 'Persisted exact market briefing');
  assert.equal(calls.completes.length, 1);
  assert.deepEqual(calls.completes[0], [42, 'lease-42', ['9001'], 'paused']);
  assert.equal(calls.finishes.length, 0);
});

test('uncertain outcomes are terminal and never automatically retried', async () => {
  const { worker, calls } = makeWorker({
    deliveries: [{
      id: 7, subscriberId: 's7', messageText: 'brief', postSendStatus: null,
      leaseToken: 'lease-7', attemptNumber: 2,
    }],
    sendResult: {
      success: false, outcome: 'uncertain', error: 'telegram_timeout', messageIds: [],
    },
  });
  await worker.runOnce();
  assert.equal(calls.finishes.length, 1);
  assert.equal(calls.finishes[0][2], 'unknown');
  assert.equal(calls.completes.length, 0);
});

test('staging worker never claims or sends Telegram retries', async () => {
  let claims = 0;
  const worker = createTelegramRetryWorker({
    isStaging: () => true,
    claimDue: async () => { claims++; return []; },
    logger: { error() {} },
  });
  const result = await worker.runOnce();
  assert.deepEqual(result, { skipped: true, reason: 'staging' });
  assert.equal(claims, 0);
});

test('migration defines durable payload, skip-locked recovery and atomic post-send status', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const sql = fs.readFileSync(path.join(__dirname, '..', 'telegram_durable_retry_migration.sql'), 'utf8');
  assert.match(sql, /add column if not exists message_text text/i);
  assert.match(sql, /claim_due_telegram_retries/i);
  assert.match(sql, /for update skip locked/i);
  assert.match(sql, /complete_telegram_summary_delivery_v2/i);
  assert.match(sql, /status = coalesce\(p_post_send_status, status\)/i);
  assert.match(sql, /attempt_count < 3/i);
});
