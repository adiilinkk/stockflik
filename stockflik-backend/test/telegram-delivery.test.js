'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTelegramService, splitTelegramMessage, safePlainText, TELEGRAM_MESSAGE_LIMIT } = require('../services/telegram');
const { isTelegramSummaryEligible, istBriefingKey } = require('../jobs/sendSummary');
const { expiryIsEligible } = require('../services/telegramEligibility');
const { safeEqual, validWebhookSecret, validId, validPrivateMessage, createLinkCredentials, TOKEN_TTL_MS } = require('../routes/telegram');
const telegramRouter = require('../routes/telegram').router;
const telegramRoutesService = require('../services/telegram');
const adminRouter = require('../routes/admin');
const db = require('../services/db');

test('Telegram messages split at the limit without losing Unicode content', () => {
  const input = '📈 market '.repeat(700);
  const chunks = splitTelegramMessage(input, 256);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => Array.from(chunk).length <= 256));
  assert.equal(chunks.join(''), input);
});

test('generated markdown is sent as safe plain text without changing message words', () => {
  assert.equal(safePlainText('*Market *brief* **today** [Open](https://example.com)'), 'Market brief today Open (https://example.com)');
});

test('private send returns Telegram message IDs and uses separate private sendMessage requests', async () => {
  const oldToken = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = '12345:mocked_token';
  const payloads = [];
  const service = createTelegramService({
    stagingCheck: () => false,
    sleep: async () => {},
    fetchImpl: async (url, options) => {
      payloads.push({ url, body: JSON.parse(options.body) });
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: payloads.length } }) };
    },
  });
  try {
    const result = await service.sendMessage('998877', 'private hello');
    assert.deepEqual(result, { success: true, outcome: 'sent', messageId: '1', messageIds: ['1'] });
    assert.equal(payloads[0].body.chat_id, '998877');
    assert.match(payloads[0].url, /\/sendMessage$/);
  } finally {
    if (oldToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = oldToken;
  }
});

test('Telegram 429 retry honors retry_after and reports API failures structurally', async () => {
  const oldToken = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = '12345:mocked_token';
  let calls = 0;
  const waits = [];
  const service = createTelegramService({
    stagingCheck: () => false,
    sleep: async (ms) => waits.push(ms),
    fetchImpl: async () => {
      calls++;
      return calls === 1
        ? { ok: false, status: 429, json: async () => ({ ok: false, parameters: { retry_after: 2 } }) }
        : { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 23 } }) };
    },
  });
  try {
    const result = await service.sendMessage('112233', 'hello');
    assert.equal(result.success, true);
    assert.equal(calls, 2);
    assert.equal(waits[0], 2000);
    assert.ok(waits.slice(1).every((ms) => ms >= 0 && ms <= 40));
  } finally {
    if (oldToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = oldToken;
  }
});

test('Telegram classifies explicit rejection, lost response, and partial chunk delivery separately', async () => {
  const oldToken = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = '12345:mocked_token';
  try {
    const rejected = createTelegramService({
      stagingCheck: () => false, sleep: async () => {},
      fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ ok: false, description: 'rejected' }) }),
    });
    assert.equal((await rejected.sendMessage('123', 'brief')).outcome, 'definite_failure');

    const timeout = createTelegramService({
      stagingCheck: () => false, sleep: async () => {},
      fetchImpl: async () => { throw new Error('socket reset'); },
    });
    assert.equal((await timeout.sendMessage('123', 'brief')).outcome, 'uncertain');

    let part = 0;
    const partial = createTelegramService({
      stagingCheck: () => false, sleep: async () => {},
      fetchImpl: async () => {
        part++;
        return part === 1
          ? { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 500 } }) }
          : { ok: false, status: 400, json: async () => ({ ok: false, description: 'rejected second part' }) };
      },
    });
    const partialResult = await partial.sendMessage('123', 'x'.repeat(TELEGRAM_MESSAGE_LIMIT + 20));
    assert.equal(partialResult.outcome, 'partial');
    assert.deepEqual(partialResult.messageIds, ['500']);
    assert.equal(part, 2);
  } finally {
    if (oldToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = oldToken;
  }
});

test('staging mode suppresses all Telegram HTTP calls', async () => {
  const oldToken = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = '12345:mocked_token';
  let calls = 0;
  const service = createTelegramService({ stagingCheck: () => true, fetchImpl: async () => { calls++; } });
  try {
    const result = await service.sendMessage('112233', 'never sent');
    assert.equal(result.skipped, true);
    assert.equal(calls, 0);
  } finally {
    if (oldToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = oldToken;
  }
});

test('daily eligibility preserves free, paid and valid trial access and suppresses paused/expired states', () => {
  const now = new Date('2026-11-14T06:00:00.000Z');
  const active = { connected: true, briefing_enabled: true };
  assert.equal(isTelegramSummaryEligible({ status: 'free' }, active, now), true);
  assert.equal(isTelegramSummaryEligible({ status: 'paid', subscription_expires_at: '2026-12-01T00:00:00Z' }, active, now), true);
  assert.equal(isTelegramSummaryEligible({ status: 'trial', trial_ends_at: '2026-11-15T00:00:00Z' }, active, now), true);
  assert.equal(isTelegramSummaryEligible({ status: 'trial', trial_ends_at: '2026-11-13T00:00:00Z' }, active, now), false);
  for (const status of ['paid', 'trial']) {
    const field = status === 'paid' ? 'subscription_expires_at' : 'trial_ends_at';
    const cases = [
      [undefined, true], [null, true], ['', true], ['not-a-date', false],
      ['2026-02-30T10:00:00Z', false], ['2026-11-14T05:59:59Z', false],
      ['2026-11-14T06:00:01Z', true],
    ];
    for (const [expiry, expected] of cases) {
      const subscriber = { status, [field]: expiry };
      assert.equal(isTelegramSummaryEligible(subscriber, active, now), expected, `${status} expiry ${String(expiry)}`);
      assert.equal(adminRouter.telegramEligible(subscriber, active, now), expected, `admin ${status} expiry ${String(expiry)}`);
    }
  }
  assert.equal(isTelegramSummaryEligible({ status: 'paused' }, active, now), false);
  assert.equal(isTelegramSummaryEligible({ status: 'free' }, { ...active, briefing_enabled: false }, now), false);
  assert.equal(istBriefingKey(now), '2026-11-14');
});

test('expiry helper fails closed for malformed values but treats absent dates as legacy non-expiring', () => {
  const now = Date.parse('2026-11-14T06:00:00Z');
  assert.equal(expiryIsEligible(undefined, now), true);
  assert.equal(expiryIsEligible(null, now), true);
  assert.equal(expiryIsEligible('', now), true);
  assert.equal(expiryIsEligible('bad date', now), false);
  assert.equal(expiryIsEligible('2026-02-30', now), false);
  assert.equal(expiryIsEligible('2026-12-01', now), true);
});

test('sendToSubscriber rechecks preference immediately before provider delivery', async () => {
  const oldToken = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = '12345:mocked_token';
  const oldSubscriberLookup = db.getSubscriberById;
  const oldRecipientLookup = db.getTelegramRecipient;
  let recipientLookups = 0;
  let providerCalls = 0;
  db.getSubscriberById = async () => ({ id: 'sub-1', status: 'free' });
  db.getTelegramRecipient = async () => {
    recipientLookups++;
    return { chat_id: '456', connected: true, briefing_enabled: recipientLookups === 1 };
  };
  const service = createTelegramService({
    stagingCheck: () => false,
    fetchImpl: async () => { providerCalls++; return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) }; },
  });
  try {
    const result = await service.sendToSubscriber('sub-1', 'brief');
    assert.equal(result.skipped, true);
    assert.equal(providerCalls, 0);
    assert.equal(recipientLookups, 2);
  } finally {
    db.getSubscriberById = oldSubscriberLookup;
    db.getTelegramRecipient = oldRecipientLookup;
    if (oldToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = oldToken;
  }
});

test('webhook validation rejects missing secret, malformed ids and non-private chats', () => {
  assert.equal(safeEqual('', 'secret'), false);
  assert.equal(safeEqual('secret', 'secret'), true);
  assert.equal(validWebhookSecret('short'), false);
  assert.equal(validWebhookSecret('a'.repeat(40)), true);
  assert.equal(validId(-1), false);
  assert.equal(validId(21), true);
  assert.equal(validPrivateMessage({ chat: { type: 'group', id: 1 }, from: { id: 1 }, text: '/start' }), false);
});

test('Telegram webhook fails closed on missing or wrong secret and ignores duplicate updates', async () => {
  const oldSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const oldCommand = db.processTelegramCommand;
  const oldSender = telegramRoutesService.sendMessage;
  const layer = telegramRouter.stack.find((item) => item.route?.path === '/webhook');
  const handler = layer.route.stack[0].handle;
  const makeResponse = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
  let dbCalls = 0;
  let sends = 0;
  db.processTelegramCommand = async () => { dbCalls++; return 'duplicate'; };
  telegramRoutesService.sendMessage = async () => { sends++; return { success: true }; };
  try {
    delete process.env.TELEGRAM_WEBHOOK_SECRET;
    let response = makeResponse();
    await handler({ get: () => 'a'.repeat(40), body: { update_id: 1 } }, response);
    assert.equal(response.statusCode, 401);
    process.env.TELEGRAM_WEBHOOK_SECRET = 'a'.repeat(40);
    response = makeResponse();
    await handler({ get: () => 'wrong', body: { update_id: 1 } }, response);
    assert.equal(response.statusCode, 401);
    response = makeResponse();
    await handler({
      get: () => 'a'.repeat(40),
      body: { update_id: 55, message: { chat: { type: 'private', id: 42 }, from: { id: 42 }, text: '/stop' } },
    }, response);
    assert.equal(response.statusCode, 200);
    assert.equal(dbCalls, 1);
    assert.equal(sends, 0);
  } finally {
    db.processTelegramCommand = oldCommand;
    telegramRoutesService.sendMessage = oldSender;
    if (oldSecret === undefined) delete process.env.TELEGRAM_WEBHOOK_SECRET;
    else process.env.TELEGRAM_WEBHOOK_SECRET = oldSecret;
  }
});

test('link credentials are cryptographically random, hashed for storage, and expire after ten minutes', () => {
  const created = createLinkCredentials('subscriber-1', 1000);
  assert.match(created.token, /^[A-Za-z0-9_-]{40,50}$/);
  assert.equal(created.tokenHash.length, 64);
  assert.notEqual(created.tokenHash, created.token);
  assert.equal(Date.parse(created.expiresAt), 1000 + TOKEN_TTL_MS);
});

test('admin recipient selector supports one, selected, and all eligible scopes', () => {
  assert.deepEqual(adminRouter.normalizeTelegramTarget({ scope: 'selected', subscriber_ids: ['one'] }), {
    isAll: false, ids: ['one'],
  });
  assert.deepEqual(adminRouter.normalizeTelegramTarget({ scope: 'selected', subscriber_ids: ['one', 'two', 'one'] }), {
    isAll: false, ids: ['one', 'two'],
  });
  assert.deepEqual(adminRouter.normalizeTelegramTarget({ scope: 'all' }), { isAll: true, ids: null });
  assert.throws(() => adminRouter.normalizeTelegramTarget({ scope: 'selected', subscriber_ids: [] }), /Select at least one/);
  assert.equal(adminRouter.telegramEligible({ status: 'free' }, { connected: true, briefing_enabled: true }), true);
  assert.equal(adminRouter.telegramEligible({ status: 'deleted' }, { connected: true, briefing_enabled: true }), false);
  assert.equal(adminRouter.personalizeTelegramMessage('Hello {{name}}', 'Mira'), 'Hello Mira');
});

test('database migration enforces hashed one-use links, webhook idempotency and private unique links', () => {
  const migration = fs.readFileSync(path.join(__dirname, '..', 'telegram_delivery_migration.sql'), 'utf8');
  assert.match(migration, /token_hash text primary key/i);
  assert.match(migration, /telegram_webhook_updates\s*\([\s\S]*update_id bigint primary key/i);
  assert.match(migration, /where disconnected_at is null/i);
  assert.match(migration, /for update/i);
  assert.match(migration, /security invoker/i);
  assert.match(migration, /from public, anon, authenticated/i);
  assert.match(migration, /to service_role/i);
  assert.match(migration, /on conflict do nothing/i);
});


test('Telegram 429 retry stops when briefing consent is withdrawn during the wait', async () => {
  const oldToken = process.env.TELEGRAM_BOT_TOKEN;
  const oldSubscriberLookup = db.getSubscriberById;
  const oldRecipientLookup = db.getTelegramRecipient;

  process.env.TELEGRAM_BOT_TOKEN = '12345:mocked_token';

  let briefingEnabled = true;
  let providerCalls = 0;
  let recipientLookups = 0;

  db.getSubscriberById = async () => ({ id: 'sub-429', status: 'free' });
  db.getTelegramRecipient = async () => {
    recipientLookups++;
    return {
      chat_id: '456',
      connected: true,
      briefing_enabled: briefingEnabled,
    };
  };

  const service = createTelegramService({
    stagingCheck: () => false,
    sleep: async (ms) => {
      if (ms === 2000) briefingEnabled = false;
    },
    fetchImpl: async () => {
      providerCalls++;
      return providerCalls === 1
        ? { ok: false, status: 429, json: async () => ({
            ok: false,
            parameters: { retry_after: 2 },
          }) }
        : { ok: true, status: 200, json: async () => ({
            ok: true,
            result: { message_id: 99 },
          }) };
    },
  });

  try {
    const result = await service.sendToSubscriber('sub-429', 'daily briefing');

    assert.equal(result.skipped, true);
    assert.equal(result.outcome, 'skipped');
    assert.equal(result.error, 'recipient_not_eligible');
    assert.equal(providerCalls, 1, 'must not make a second Telegram API request');
    assert.ok(recipientLookups >= 3, 'eligibility must be checked after the wait');
  } finally {
    db.getSubscriberById = oldSubscriberLookup;
    db.getTelegramRecipient = oldRecipientLookup;

    if (oldToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = oldToken;
  }
});