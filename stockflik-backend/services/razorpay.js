require('dotenv').config();

const crypto   = require('crypto');
const Razorpay = require('razorpay');
const { assertPaymentsEnabled } = require('./stagingMode');

// Lazy singleton — only created on first use so missing env vars don't crash at import
let _client = null;

function getClient() {
  if (!_client) {
    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
      throw new Error('RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET must be set in .env');
    }
    _client = new Razorpay({
      key_id:     process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET,
    });
  }
  return _client;
}

// ── 1. createSubscription ─────────────────────────────────────────────────────

async function createSubscription(subscriberId, notes = {}, opts = {}) {
  assertPaymentsEnabled();
  const planId = opts.plan_id || process.env.RAZORPAY_PLAN_ID;
  if (!planId) throw new Error('RAZORPAY_PLAN_ID must be set in .env');

  // total_count = max billing cycles before subscription auto-ends.
  // Default 120 ≈ 10 years for a monthly plan, effectively lifetime.
  const totalCount =
    opts.total_count ||
    parseInt(process.env.RAZORPAY_SUBSCRIPTION_TOTAL_COUNT, 10) ||
    120;

  // Trial: delay billing start by `trial_days`. Razorpay's `start_at` field
  // (unix epoch seconds) shifts the first charge — used to implement free trial.
  const trialDays =
    opts.trial_days != null
      ? parseInt(opts.trial_days, 10)
      : parseInt(process.env.RAZORPAY_TRIAL_DAYS, 10) || 0;

  const params = {
    plan_id:         planId,
    customer_notify: 1,
    total_count:     totalCount,
    quantity:        1,
    notes:           { subscriber_id: subscriberId, ...notes },
  };

  if (trialDays > 0) {
    params.start_at = Math.floor(Date.now() / 1000) + trialDays * 24 * 60 * 60;
  }

  const subscription = await getClient().subscriptions.create(params);

  console.log(
    `[razorpay] subscription created | id=${subscription.id} | subscriber=${subscriberId} | trial_days=${trialDays}`
  );
  return subscription;
}

async function fetchSubscription(subscriptionId) {
  assertPaymentsEnabled();
  if (!subscriptionId) throw new Error('subscriptionId required');
  return getClient().subscriptions.fetch(subscriptionId);
}

// ── 4. cancelSubscription ─────────────────────────────────────────────────────

async function cancelSubscription(subscriptionId, cancelAtCycleEnd = true) {
  assertPaymentsEnabled();
  if (!subscriptionId) throw new Error('subscriptionId required');
  return getClient().subscriptions.cancel(subscriptionId, cancelAtCycleEnd);
}

// ── 5. pauseSubscription ──────────────────────────────────────────────────────

async function pauseSubscription(subscriptionId) {
  assertPaymentsEnabled();
  if (!subscriptionId) throw new Error('subscriptionId required');
  return getClient().subscriptions.pause(subscriptionId, { pause_at: 'now' });
}

// ── 2. verifyCheckoutSignature ────────────────────────────────────────────────
// Razorpay Checkout returns razorpay_signature = HMAC_SHA256(payment_id + '|' + subscription_id, key_secret)

function verifyCheckoutSignature(subscriptionId, paymentId, signature) {
  if (!subscriptionId || !paymentId || !signature) return false;

  const expected = crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${paymentId}|${subscriptionId}`)
    .digest('hex');

  return safeEqual(expected, signature);
}

// ── 3. verifyWebhookSignature ─────────────────────────────────────────────────
// Razorpay sends x-razorpay-signature = HMAC_SHA256(rawBody, webhook_secret)

function verifyWebhookSignature(rawBody, signature) {
  if (!signature) return false;
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) throw new Error('RAZORPAY_WEBHOOK_SECRET must be set in .env');

  const expected = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');

  return safeEqual(expected, signature);
}

// Constant-time string compare that won't throw on length mismatch
function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

module.exports = {
  createSubscription,
  fetchSubscription,
  cancelSubscription,
  pauseSubscription,
  verifyCheckoutSignature,
  verifyWebhookSignature,
};
