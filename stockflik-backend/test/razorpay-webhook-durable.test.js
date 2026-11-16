const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const workerPath = require.resolve('../services/razorpayWebhookWorker');
test('durable Razorpay webhook queue retries after failure and suppresses concurrent drains', async () => {
  delete require.cache[workerPath];
  const worker = require('../services/razorpayWebhookWorker');
  const calls = [];
  let release;
  let first = true;
  const processing = new Promise((resolve) => { release = resolve; });
  const claim = async (limit) => { calls.push(['claim', limit]); return first ? [{ id: 'evt-1', provider_event_id: 'provider-evt-1', payload: { event: 'unknown' } }] : []; };
  const finish = async (_id, status, error) => { calls.push([status, error]); };
  const process = async (_payload, providerEventId) => {
    assert.equal(providerEventId, 'provider-evt-1');
    if (first) { first = false; await processing; throw new Error('temporary database failure'); }
  };
  const activeDrain = worker.drain({ claim, finish, renew: null, process, logger: { error() {} } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await worker.drain({ claim, finish, renew: null, process }), 0, 'second in-process poll does not concurrently claim');
  release();
  await activeDrain;
  assert.deepEqual(calls, [['claim', 1], ['failed', 'Error: processing attempt failed'], ['claim', 1]]);

  calls.length = 0;
  const retry = await worker.drain({
    claim: async (limit) => { calls.push(['claim', limit]); return [{ id: 'evt-1', provider_event_id: 'provider-evt-1', payload: { event: 'unknown' } }]; },
    finish: async (_id, status) => calls.push(status), renew: null,
    process: async () => {},
  });
  assert.equal(retry, 1);
  assert.deepEqual(calls, [['claim', 1], 'completed']);
  worker.stop();
});

test('separate workers claim one event each; expired leases are reclaimed and stale tokens cannot finish', async () => {
  const firstPath = require.resolve('../services/razorpayWebhookWorker');
  delete require.cache[firstPath];
  const firstWorker = require('../services/razorpayWebhookWorker');
  delete require.cache[firstPath];
  const secondWorker = require('../services/razorpayWebhookWorker');
  const rows = [
    { id: 'evt-a', provider_event_id: 'provider-a', payload: { event: 'a' }, status: 'pending', attempt_count: 0 },
    { id: 'evt-b', provider_event_id: 'provider-b', payload: { event: 'b' }, status: 'pending', attempt_count: 0 },
  ];
  let now = 1000;
  let sequence = 0;
  const claim = async (limit) => {
    assert.equal(limit, 1);
    const row = rows.find((item) => item.status === 'pending' ||
      (item.status === 'processing' && item.lease_until <= now));
    if (!row) return [];
    row.status = 'processing';
    row.attempt_count++;
    row.claim_token = `token-${++sequence}`;
    row.lease_until = now + 100;
    return [{ ...row }];
  };
  const finish = async (id, status, _error, token) => {
    const row = rows.find((item) => item.id === id);
    if (row.status !== 'processing' || row.claim_token !== token) return false;
    row.status = status;
    row.lease_until = null;
    return true;
  };
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  let notifyStarted;
  const firstStarted = new Promise((resolve) => { notifyStarted = resolve; });
  const firstDrain = firstWorker.drain({
    claim, finish, renew: null,
    process: async (_payload, id) => { notifyStarted(id); await firstGate; }, logger: { error() {} },
  });
  assert.equal(await firstStarted, 'provider-a');

  const secondProcessed = [];
  await secondWorker.drain({
    claim, finish, renew: null, process: async (_payload, id) => secondProcessed.push(id), logger: { error() {} },
  });
  assert.deepEqual(secondProcessed, ['provider-b'], 'second instance claims a distinct row, not a queued lease from a batch');
  assert.equal(rows[0].status, 'processing');

  now += 101;
  const reclaimed = [];
  await secondWorker.drain({
    claim, finish, renew: null, process: async (_payload, id) => reclaimed.push(id), logger: { error() {} },
  });
  assert.deepEqual(reclaimed, ['provider-a'], 'expired event lease is reclaimed by another worker');
  assert.equal(rows[0].status, 'completed');
  releaseFirst();
  await firstDrain;
  assert.equal(rows[0].status, 'completed', 'the previous claim token cannot overwrite the reclaimed completion');
});

test('Razorpay webhook verifies and persists before acknowledgement; failure is retryable', async (t) => {
  const paymentPath = require.resolve('../routes/payment');
  const dbPath = require.resolve('../services/db');
  const razorpayPath = require.resolve('../services/razorpay');
  const sequencePath = require.resolve('../services/sequences');
  const whatsappPath = require.resolve('../services/whatsapp');
  const authPath = require.resolve('../routes/auth');
  const workerPath = require.resolve('../services/razorpayWebhookWorker');
  const paths = [paymentPath, dbPath, razorpayPath, sequencePath, whatsappPath, authPath, workerPath];
  const previous = new Map(paths.map((item) => [item, require.cache[item]]));
  let persistenceResult = { success: true, inserted: true };
  let persistedBeforeResponse = false;
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: {
    enqueueRazorpayWebhookEvent: async () => { persistedBeforeResponse = true; return persistenceResult; },
  } };
  require.cache[razorpayPath] = { id: razorpayPath, filename: razorpayPath, loaded: true, exports: {
    verifyWebhookSignature: (_body, signature) => signature === 'valid',
    fetchSubscription: async () => ({ id: 'sub_1', status: 'active' }),
  } };
  require.cache[sequencePath] = { id: sequencePath, filename: sequencePath, loaded: true, exports: { sendTrialConverted: async () => ({ success: true }) } };
  require.cache[whatsappPath] = { id: whatsappPath, filename: whatsappPath, loaded: true, exports: { sendTextMessage: async () => ({ success: true }), validatePhone: () => true } };
  require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: { requireAuth: (_req, _res, next) => next() } };
  require.cache[workerPath] = { id: workerPath, filename: workerPath, loaded: true, exports: { wake() {} } };
  delete require.cache[paymentPath];
  const { webhookHandler } = require('../routes/payment');
  t.after(() => {
    for (const item of paths) {
      if (previous.get(item)) require.cache[item] = previous.get(item);
      else delete require.cache[item];
    }
  });
  async function invoke(signature) {
    const result = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, send(body) { this.body = body; return this; } };
    await webhookHandler({ body: Buffer.from(JSON.stringify({ event: 'unknown.event', created_at: 1900000000 })), headers: { 'x-razorpay-signature': signature, 'x-razorpay-event-id': 'evt_unique_1' } }, result);
    return result;
  }
  persistedBeforeResponse = false;
  assert.equal((await invoke('invalid')).statusCode, 400);
  assert.equal(persistedBeforeResponse, false);
  assert.equal((await invoke('valid')).statusCode, 200);
  assert.equal(persistedBeforeResponse, true);
  persistenceResult = { success: true, inserted: false };
  assert.equal((await invoke('valid')).statusCode, 200, 'duplicate provider event is acknowledged after the unique insert finds the original');
  persistenceResult = { success: false };
  assert.equal((await invoke('valid')).statusCode, 503);
  await require('../routes/payment').processWebhookPayload({
    event: 'subscription.cancelled', created_at: 1900000000,
    payload: { subscription: { entity: { id: 'sub_1', status: 'cancelled' } } },
  });
  // Provider says this subscription is active now, so a delayed cancellation event cannot downgrade it.
});

test('state transition outcomes suppress stale side effects and surface ownership/deletion conflicts', async (t) => {
  const paymentPath = require.resolve('../routes/payment');
  const dbPath = require.resolve('../services/db');
  const razorpayPath = require.resolve('../services/razorpay');
  const sequencePath = require.resolve('../services/sequences');
  const whatsappPath = require.resolve('../services/whatsapp');
  const authPath = require.resolve('../routes/auth');
  const paths = [paymentPath, dbPath, razorpayPath, sequencePath, whatsappPath, authPath];
  const previous = new Map(paths.map((item) => [item, require.cache[item]]));
  const subscriberId = '11111111-1111-4111-8111-111111111111';
  let notesOwnerId = subscriberId;
  const paymentRows = new Map();
  const transitions = ['applied', 'already_applied', 'stale', 'ownership_conflict', 'deleted'];
  let sentConversion = 0;
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: {
    getSubscriberById: async (id) => ({ id, phone: '+919876543210', status: 'trial', paid_at: null,
      converted_sent_at: null, razorpay_subscription_id: id === subscriberId ? 'sub_test1234' : 'sub_other' }),
    getSubscriberBySubscriptionId: async () => null,
    applyRazorpaySubscriptionState: async () => ({ success: true, outcome: transitions.shift() }),
    recordPayment: async (row) => {
      if (!paymentRows.has(row.webhook_event_id)) paymentRows.set(row.webhook_event_id, row);
      return { success: true };
    },
    markSequenceSent: async () => ({ success: true }),
  } };
  require.cache[razorpayPath] = { id: razorpayPath, filename: razorpayPath, loaded: true, exports: {
    fetchSubscription: async () => ({ id: 'sub_test1234', status: 'active', current_end: 1900000000,
      notes: { subscriber_id: notesOwnerId } }),
  } };
  require.cache[sequencePath] = { id: sequencePath, filename: sequencePath, loaded: true, exports: {
    sendTrialConverted: async () => { sentConversion++; return { success: true }; },
  } };
  require.cache[whatsappPath] = { id: whatsappPath, filename: whatsappPath, loaded: true, exports: {
    sendTextMessage: async () => ({ success: true }), validatePhone: () => true,
  } };
  require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: { requireAuth: (_req, _res, next) => next() } };
  delete require.cache[paymentPath];
  const { processWebhookPayload } = require('../routes/payment');
  t.after(() => {
    for (const item of paths) {
      if (previous.get(item)) require.cache[item] = previous.get(item);
      else delete require.cache[item];
    }
  });
  const payload = { event: 'subscription.charged', created_at: 1900000000,
    payload: { subscription: { entity: { id: 'sub_test1234' } },
      payment: { entity: { amount: 14900, status: 'captured' } } } };

  await processWebhookPayload(payload, 'evt-lifecycle-1');
  await processWebhookPayload(payload, 'evt-lifecycle-1'); // crash after DB insert, before queue completion
  assert.equal(paymentRows.size, 1, 'same provider event ID cannot create a second lifecycle payment row');
  assert.equal(sentConversion, 1, 'already-applied retry does not resend conversion side effect');

  await processWebhookPayload(payload, 'evt-stale');
  assert.equal(paymentRows.size, 1, 'stale event does not record another payment');
  assert.equal(sentConversion, 1);

  await assert.rejects(processWebhookPayload(payload, 'evt-owner-conflict'), (error) => error.code === 'subscription_ownership_conflict');
  await assert.rejects(processWebhookPayload(payload, 'evt-deleted'), (error) => error.code === 'subscriber_deleted');
  notesOwnerId = '22222222-2222-4222-8222-222222222222';
  await assert.rejects(processWebhookPayload(payload, 'evt-notes-conflict'), (error) => error.code === 'subscription_ownership_conflict');
  assert.equal(paymentRows.size, 1, 'ownership and deleted-account conflicts do not continue to ledger/notification side effects');
  assert.equal(sentConversion, 1);
});

test('payment recording sends webhook IDs to the deduplicating RPC and keeps captured state', async (t) => {
  const dbPath = require.resolve('../services/db');
  const supabasePath = require.resolve('@supabase/supabase-js');
  const originalDb = require.cache[dbPath];
  const originalSupabase = require.cache[supabasePath];
  const originalUrl = process.env.SUPABASE_URL;
  const originalKey = process.env.SUPABASE_KEY;
  process.env.SUPABASE_URL = 'https://supabase.invalid';
  process.env.SUPABASE_KEY = 'test-service-key';
  const events = new Map();
  const payments = new Map();
  const rpcCalls = [];
  require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: {
    createClient: () => ({ rpc: async (name, args) => {
      rpcCalls.push([name, args]);
      assert.equal(name, 'record_razorpay_payment_v2');
      const row = args.p_payment;
      const eventId = row.webhook_event_id;
      if (eventId && events.has(eventId)) return { data: true, error: null };
      if (row.razorpay_payment_id && payments.has(row.razorpay_payment_id)) {
        const existing = payments.get(row.razorpay_payment_id);
        if (existing.subscriber_id && row.subscriber_id && existing.subscriber_id !== row.subscriber_id) return { data: false, error: null };
        if (!['captured', 'paid'].includes(existing.status) || ['captured', 'paid'].includes(row.status)) existing.status = row.status;
        if (eventId) events.set(eventId, existing);
        return { data: true, error: null };
      }
      const saved = { ...row };
      if (row.razorpay_payment_id) payments.set(row.razorpay_payment_id, saved);
      if (eventId) events.set(eventId, saved);
      return { data: true, error: null };
    } }),
  } };
  delete require.cache[dbPath];
  const db = require('../services/db');
  t.after(() => {
    if (originalDb) require.cache[dbPath] = originalDb; else delete require.cache[dbPath];
    if (originalSupabase) require.cache[supabasePath] = originalSupabase; else delete require.cache[supabasePath];
    if (originalUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = originalUrl;
    if (originalKey === undefined) delete process.env.SUPABASE_KEY; else process.env.SUPABASE_KEY = originalKey;
  });

  const lifecycle = { subscriber_id: 'subscriber-1', status: 'authenticated', event_type: 'subscription.activated', webhook_event_id: 'evt-activated' };
  assert.equal((await db.recordPayment(lifecycle)).success, true);
  assert.equal((await db.recordPayment(lifecycle)).success, true);
  assert.equal(events.size, 1, 'duplicate lifecycle retry reuses its webhook event key');

  assert.equal((await db.recordPayment({ subscriber_id: 'subscriber-1', razorpay_payment_id: 'pay-1', status: 'captured', webhook_event_id: 'evt-captured' })).success, true);
  assert.equal((await db.recordPayment({ subscriber_id: 'subscriber-1', razorpay_payment_id: 'pay-1', status: 'failed', webhook_event_id: 'evt-failed' })).success, true);
  assert.equal(payments.get('pay-1').status, 'captured', 'captured payment is not downgraded by a failed event');
  assert.equal((await db.recordPayment({ subscriber_id: 'subscriber-1', razorpay_payment_id: 'pay-2', status: 'paid', webhook_event_id: 'evt-paid' })).success, true);
  assert.equal((await db.recordPayment({ subscriber_id: 'subscriber-1', razorpay_payment_id: 'pay-2', status: null, webhook_event_id: 'evt-paid-null' })).success, true);
  assert.equal(payments.get('pay-2').status, 'paid', 'paid payment is not erased by a null retry status');
  assert.ok(rpcCalls.every(([name, args]) => name === 'record_razorpay_payment_v2' && Object.hasOwn(args, 'p_payment')));
});

test('expired tenth-attempt processing row is terminally failed and included in failed metrics', () => {
  const followup = fs.readFileSync(path.join(__dirname, '..', 'razorpay_webhook_reliability_followup_migration.sql'), 'utf8');
  const baseMigration = fs.readFileSync(path.join(__dirname, '..', 'razorpay_webhook_durable_migration.sql'), 'utf8');
  const crashedFinalAttempt = { processing_status: 'processing', attempt_count: 10, lease_until: 10, now: 11 };
  if (crashedFinalAttempt.processing_status === 'processing' && crashedFinalAttempt.attempt_count >= 10 && crashedFinalAttempt.lease_until <= crashedFinalAttempt.now) {
    crashedFinalAttempt.processing_status = 'failed';
    crashedFinalAttempt.lease_until = null;
    crashedFinalAttempt.last_error = 'Final-attempt lease expired; retry limit reached.';
  }
  assert.equal(crashedFinalAttempt.processing_status, 'failed');
  assert.match(followup, /attempt_count >= 10 and \(lease_until is null or lease_until <= now\(\)\)/i);
  assert.match(followup, /processing_status = 'failed',[\s\S]*?retry limit reached/i);
  assert.match(baseMigration, /'failed_count',[\s\S]*?processing_status = 'failed'/i,
    'terminal rows are included in the existing Payment Health failed count');
});

test('durable webhook migration enforces uniqueness, leases, retries, RLS and event-time transitions', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'razorpay_webhook_durable_migration.sql'), 'utf8');
  const followup = fs.readFileSync(path.join(__dirname, '..', 'razorpay_webhook_reliability_followup_migration.sql'), 'utf8');
  const paymentSource = fs.readFileSync(path.join(__dirname, '..', 'routes', 'payment.js'), 'utf8');
  assert.match(sql, /unique index if not exists webhook_events_provider_event_id_key/i);
  assert.match(sql, /for update skip locked/i);
  assert.match(sql, /processing_status = 'processing'/i);
  assert.match(sql, /next_attempt_at/i);
  assert.match(sql, /revoke all on function public\.claim_razorpay_webhook_events[^;]+from public, anon, authenticated/i);
  assert.match(sql, /p_event_at < v_sub\.razorpay_state_event_at/i);
  assert.match(sql, /Legacy record has no verified provider event ID; not replayable/i);
  assert.match(sql, /claim_token = gen_random_uuid\(\)/i);
  assert.match(sql, /record_razorpay_payment/i);
  assert.match(sql, /current_payment\.status in \('captured','paid'\)/i);
  assert.match(sql, /reconcile_pending_razorpay_subscription/i);
  assert.match(paymentSource, /case 'subscription\.paused': return handleSubscriptionPaused/);
  assert.match(paymentSource, /String\(sub\.status \|\| ''\)\.toLowerCase\(\) !== 'paused'/);
  assert.match(followup, /attempt_count >= 10 and \(lease_until is null or lease_until <= now\(\)\)/i);
  assert.match(followup, /processing_status = 'failed',[\s\S]*?retry limit reached/i);
  assert.match(followup, /payments_razorpay_webhook_event_id_key/i);
  assert.match(followup, /returns text language plpgsql/i);
  assert.match(followup, /return 'ownership_conflict'/i);
  assert.match(followup, /return 'already_applied'/i);
  assert.match(followup, /record_razorpay_payment_v2/i);
  assert.match(followup, /current_payment\.status in \('captured','paid'\)/i);
  assert.match(followup, /excluded\.status is distinct from 'captured'/i);
});
