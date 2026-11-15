const express = require('express');
const crypto  = require('crypto');

const {
  supabase,
  getSubscriberByPhone,
  getSubscriberById,
  getSubscriberBySubscriptionId,
  setSubscriberSubscription,
  markSubscriberPaid,
  markSubscriberUnpaid,
  cancelSubscriberSubscription,
  upsertTrialSubscriber,
  recordPayment,
  logRequest,
  logWebhookEvent,
  getPaymentsForPhone,
  setSubscriberTrial,
  markSequenceSent,
} = require('../services/db');
const { sendTrialConverted } = require('../services/sequences');
const {
  createSubscription,
  cancelSubscription,
  pauseSubscription,
  verifyCheckoutSignature,
  verifyWebhookSignature,
} = require('../services/razorpay');
const { sendTextMessage, validatePhone } = require('../services/whatsapp');
const { requireAuth } = require('./auth');

const router = express.Router();

const ONE_YEAR_MS  = 365 * 24 * 60 * 60 * 1000;
const TRIAL_DAYS   = parseInt(process.env.RAZORPAY_TRIAL_DAYS, 10) || 10;
const LIFETIME_CYCLES =
  parseInt(process.env.RAZORPAY_SUBSCRIPTION_TOTAL_COUNT, 10) || 120;

function oneYearFromNow() {
  return new Date(Date.now() + ONE_YEAR_MS);
}

function trialEndDate() {
  return new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000);
}

function razorpayEndToDate(epochSeconds) {
  if (!epochSeconds || typeof epochSeconds !== 'number') return oneYearFromNow();
  return new Date(epochSeconds * 1000);
}

function clientIp(req) {
  const xfwd = req.headers['x-forwarded-for'];
  if (typeof xfwd === 'string' && xfwd.length) return xfwd.split(',')[0].trim();
  return req.ip || req.socket?.remoteAddress || null;
}

// ── POST /api/payment/create-subscription ─────────────────────────────────────
// Body: { phone, name, email } — used by the portal and public site.

router.post('/create-subscription', async (req, res) => {
  const ip = clientIp(req);
  try {
    const { phone, name, email } = req.body || {};
    const planType = (req.body?.plan_type || 'annual').toLowerCase();

    if (!validatePhone(phone)) {
      return res.status(400).json({
        success: false,
        error:   'Please enter a valid Indian mobile number with +91',
      });
    }

    if (planType !== 'annual' && planType !== 'monthly') {
      return res.status(400).json({ success: false, error: 'plan_type must be annual or monthly' });
    }

    const planId = planType === 'monthly'
      ? process.env.RAZORPAY_MONTHLY_PLAN_ID
      : process.env.RAZORPAY_PLAN_ID;
    if (!planId) {
      return res.status(500).json({
        success: false,
        error:   `${planType === 'monthly' ? 'RAZORPAY_MONTHLY_PLAN_ID' : 'RAZORPAY_PLAN_ID'} is not configured`,
      });
    }

    const amountPaise = planType === 'monthly'
      ? parseInt(process.env.RAZORPAY_MONTHLY_AMOUNT_PAISE, 10) || 14900
      : parseInt(process.env.RAZORPAY_SUBSCRIPTION_AMOUNT_PAISE, 10) || 120000;

    // Ensure a subscriber row exists. If it doesn't, create a placeholder so
    // we can link the Razorpay subscription back to it via notes/db.
    let subscriber = await getSubscriberByPhone(phone);
    if (!subscriber || subscriber.status === 'deleted') {
      const created = await upsertTrialSubscriber({
        phone,
        name,
        email,
        razorpay_subscription_id: null,
        trial_ends_at:            null,
      });
      if (!created.success) {
        return res.status(500).json({ success: false, error: 'Could not initialise account' });
      }
      subscriber = created.data;
    }

    // Persist plan_type before talking to Razorpay so post-charge logic knows
    // which plan the user signed up for.
    await supabase
      .from('subscribers')
      .update({ plan_type: planType })
      .eq('id', subscriber.id);

    const subscription = await createSubscription(
      subscriber.id,
      { phone, name: name || subscriber.name || null, plan_type: planType },
      { trial_days: TRIAL_DAYS, total_count: LIFETIME_CYCLES, plan_id: planId }
    );

    await setSubscriberSubscription(subscriber.id, subscription.id);

    await logRequest({
      endpoint: '/api/payment/create-subscription', method: 'POST', ip, phone,
      status_code: 200, note: `subscription_created:${planType}`,
    });

    return res.json({
      success:         true,
      subscription_id: subscription.id,
      key_id:          process.env.RAZORPAY_KEY_ID,
      short_url:       subscription.short_url,
      amount_paise:    amountPaise,
      currency:        'INR',
      plan_type:       planType,
    });
  } catch (err) {
    console.error('[payment] /create-subscription error:', err.message);
    await logRequest({
      endpoint: '/api/payment/create-subscription', method: 'POST', ip,
      phone: req.body?.phone, status_code: 500, note: err.message,
    });
    return res.status(500).json({ success: false, error: 'Could not create subscription' });
  }
});

// ── POST /api/payment/verify-subscription ─────────────────────────────────────
// Synchronous success callback from Razorpay Checkout for the trial subscription.

router.post('/verify-subscription', async (req, res) => {
  const ip = clientIp(req);
  try {
    const {
      razorpay_payment_id,
      razorpay_subscription_id,
      razorpay_signature,
      phone,
      name,
      email,
    } = req.body || {};

    if (!razorpay_payment_id || !razorpay_subscription_id || !razorpay_signature) {
      return res.status(400).json({ success: false, error: 'Missing fields' });
    }
    if (!validatePhone(phone)) {
      return res.status(400).json({ success: false, error: 'Invalid phone' });
    }

    const ok = verifyCheckoutSignature(
      razorpay_subscription_id,
      razorpay_payment_id,
      razorpay_signature
    );
    if (!ok) {
      await logRequest({
        endpoint: '/api/payment/verify-subscription', method: 'POST', ip, phone,
        status_code: 400, note: 'signature_mismatch',
      });
      return res.status(400).json({ success: false, error: 'Invalid signature' });
    }

    const trialEndsAt = trialEndDate();

    const result = await upsertTrialSubscriber({
      phone,
      name,
      email,
      razorpay_subscription_id,
      trial_ends_at: trialEndsAt,
    });

    if (!result.success) {
      return res.status(500).json({ success: false, error: 'Could not save subscription' });
    }

    await recordPayment({
      subscriber_id:            result.data.id,
      phone,
      razorpay_payment_id,
      razorpay_subscription_id,
      status:                   'authenticated',
      event_type:               'checkout.verified',
    });

    await logRequest({
      endpoint: '/api/payment/verify-subscription', method: 'POST', ip, phone,
      status_code: 200, note: 'verified',
    });

    return res.json({ success: true });
  } catch (err) {
    console.error('[payment] /verify-subscription error:', err.message);
    return res.status(500).json({ success: false, error: 'Verification failed' });
  }
});

// ── POST /api/payment/subscription ────────────────────────────────────────────
// Legacy endpoint kept for the existing public site / admin flow.

router.post('/subscription', async (req, res) => {
  try {
    const { phone } = req.body || {};

    if (!validatePhone(phone)) {
      return res.status(400).json({ error: 'Please enter a valid Indian mobile number with +91' });
    }

    const subscriber = await getSubscriberByPhone(phone);
    if (!subscriber || subscriber.status === 'deleted') {
      return res
        .status(404)
        .json({ error: 'Number not subscribed. Please sign up for the free tier first.' });
    }

    const subscription = await createSubscription(subscriber.id, { phone });
    await setSubscriberSubscription(subscriber.id, subscription.id);

    return res.json({
      subscription_id: subscription.id,
      key_id:          process.env.RAZORPAY_KEY_ID,
      short_url:       subscription.short_url,
      amount_paise:    parseInt(process.env.RAZORPAY_SUBSCRIPTION_AMOUNT_PAISE, 10) || 120000,
      currency:        'INR',
    });
  } catch (err) {
    console.error('[payment] POST /subscription error:', err.message);
    return res.status(500).json({ error: 'Could not create subscription. Please try again.' });
  }
});

// ── POST /api/payment/verify ──────────────────────────────────────────────────
// Legacy: flips an existing subscriber to 'paid' immediately on Checkout success.

router.post('/verify', async (req, res) => {
  try {
    const {
      razorpay_payment_id,
      razorpay_subscription_id,
      razorpay_signature,
    } = req.body || {};

    const ok = verifyCheckoutSignature(
      razorpay_subscription_id,
      razorpay_payment_id,
      razorpay_signature
    );
    if (!ok) {
      console.warn('[payment] /verify signature mismatch');
      return res.status(400).json({ error: 'Invalid signature' });
    }

    const subscriber = await getSubscriberBySubscriptionId(razorpay_subscription_id);
    if (!subscriber) {
      return res.status(404).json({ error: 'Subscription not linked to a subscriber' });
    }

    await markSubscriberPaid(subscriber.id, razorpay_payment_id, oneYearFromNow());
    await recordPayment({
      subscriber_id:            subscriber.id,
      phone:                    subscriber.phone,
      razorpay_payment_id,
      razorpay_subscription_id,
      status:                   'captured',
      event_type:               'checkout.verified',
    });

    return res.json({ success: true });
  } catch (err) {
    console.error('[payment] POST /verify error:', err.message);
    return res.status(500).json({ error: 'Verification failed' });
  }
});

// ── GET /api/payment/status/:phone ───────────────────────────────────────────

router.get('/status/:phone', async (req, res) => {
  try {
    const phone = req.params.phone;
    if (!validatePhone(phone)) {
      return res.status(400).json({ success: false, error: 'Invalid phone' });
    }

    const subscriber = await getSubscriberByPhone(phone);
    if (!subscriber || subscriber.status === 'deleted') {
      return res.status(404).json({ success: false, error: 'Not found' });
    }

    const payments = await getPaymentsForPhone(phone, 10);

    return res.json({
      success: true,
      status:  subscriber.status,
      subscription: {
        razorpay_subscription_id: subscriber.razorpay_subscription_id || null,
        trial_ends_at:            subscriber.trial_ends_at || null,
        subscription_expires_at:  subscriber.subscription_expires_at || null,
        paid_at:                  subscriber.paid_at || null,
      },
      payments,
    });
  } catch (err) {
    console.error('[payment] /status/:phone error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal error' });
  }
});

// ── POST /api/payment/cancel ──────────────────────────────────────────────────
// Subscriber-initiated cancellation. Cancels at cycle end so they keep what
// they've paid for. Falls back to local state if Razorpay call fails so the
// user still sees "cancelled" in the portal.

router.post('/cancel', requireAuth, async (req, res) => {
  const phone = req.subscriber.phone;
  const ip    = clientIp(req);
  try {
    const subscriber = await getSubscriberByPhone(phone);
    if (!subscriber) return res.status(404).json({ success: false, error: 'Not found' });

    if (subscriber.razorpay_subscription_id) {
      try {
        await cancelSubscription(subscriber.razorpay_subscription_id, true);
      } catch (err) {
        console.error('[payment] razorpay cancel error:', err.message);
      }
    }

    await cancelSubscriberSubscription(subscriber.id);

    await logRequest({
      endpoint: '/api/payment/cancel', method: 'POST', ip, phone,
      status_code: 200, note: 'cancelled',
    });

    return res.json({ success: true });
  } catch (err) {
    console.error('[payment] /cancel error:', err.message);
    return res.status(500).json({ success: false, error: 'Cancel failed' });
  }
});

// ── POST /api/payment/pause ───────────────────────────────────────────────────

router.post('/pause', requireAuth, async (req, res) => {
  const phone = req.subscriber.phone;
  try {
    const subscriber = await getSubscriberByPhone(phone);
    if (!subscriber) return res.status(404).json({ success: false, error: 'Not found' });

    if (subscriber.razorpay_subscription_id) {
      try {
        await pauseSubscription(subscriber.razorpay_subscription_id);
      } catch (err) {
        console.error('[payment] razorpay pause error:', err.message);
      }
    }

    await markSubscriberUnpaid(subscriber.id);
    return res.json({ success: true });
  } catch (err) {
    console.error('[payment] /pause error:', err.message);
    return res.status(500).json({ success: false, error: 'Pause failed' });
  }
});

// ── Webhook handler ───────────────────────────────────────────────────────────
// Mounted in server.js with express.raw before express.json so HMAC sees the
// raw body. Always responds 200 immediately, then processes asynchronously.

async function webhookHandler(req, res) {
  const signature = req.headers['x-razorpay-signature'];
  const rawBody   = req.body;

  let payload;
  try {
    if (!Buffer.isBuffer(rawBody)) {
      console.warn('[payment] webhook: raw body missing — middleware misconfigured');
      return res.status(400).send('bad body');
    }

    const ok = verifyWebhookSignature(rawBody, signature);
    if (!ok) {
      console.warn('[payment] webhook signature mismatch');
      return res.status(400).send('invalid signature');
    }

    payload = JSON.parse(rawBody.toString('utf8'));
  } catch (err) {
    console.error('[payment] webhook pre-handle error:', err.message);
    return res.status(400).send('bad request');
  }

  // Acknowledge immediately so Razorpay doesn't retry while we process.
  res.status(200).send('ok');

  setImmediate(async () => {
    try {
      const event = payload.event;
      console.log(`[payment] webhook event=${event}`);

      await logWebhookEvent({ event_type: event, payload, processed: false });

      switch (event) {
        case 'subscription.activated':
          await handleSubscriptionActivated(payload);
          break;

        case 'subscription.charged':
        case 'subscription.resumed':
          await handleSubscriptionCharged(payload);
          break;

        case 'subscription.cancelled':
        case 'subscription.completed':
          await handleSubscriptionEnded(payload);
          break;

        case 'subscription.halted':
          await handleSubscriptionHalted(payload);
          break;

        case 'payment.failed':
          await handlePaymentFailed(payload);
          break;

        default:
          console.log(`[payment] webhook unhandled event: ${event}`);
      }

      await logWebhookEvent({ event_type: `${event}.processed`, payload, processed: true });
    } catch (err) {
      console.error('[payment] webhook handler error:', err.message);
    }
  });
}

async function resolveSubscriber(subscriptionEntity) {
  const noteId = subscriptionEntity?.notes?.subscriber_id;
  if (noteId) {
    const s = await getSubscriberById(noteId);
    if (s) return s;
  }
  if (subscriptionEntity?.id) {
    return getSubscriberBySubscriptionId(subscriptionEntity.id);
  }
  return null;
}

async function handleSubscriptionActivated(payload) {
  const sub = payload?.payload?.subscription?.entity;
  if (!sub) return;

  const subscriber = await resolveSubscriber(sub);
  if (!subscriber) {
    console.warn(`[payment] webhook: no subscriber for subscription ${sub.id}`);
    return;
  }

  await setSubscriberTrial(subscriber.id, subscriber.trial_ends_at || trialEndDate());

  await recordPayment({
    subscriber_id:            subscriber.id,
    phone:                    subscriber.phone,
    razorpay_subscription_id: sub.id,
    status:                   sub.status || 'authenticated',
    event_type:               payload.event,
    raw_payload:              payload,
  });
}

async function handleSubscriptionCharged(payload) {
  const sub     = payload?.payload?.subscription?.entity;
  const payment = payload?.payload?.payment?.entity;
  if (!sub) return;

  const subscriber = await resolveSubscriber(sub);
  if (!subscriber) {
    console.warn(`[payment] webhook: no subscriber for subscription ${sub.id}`);
    return;
  }

  const expiresAt = razorpayEndToDate(sub.current_end);
  const paymentId = payment?.id || sub.latest_invoice || null;

  // Detect the first successful charge: this subscriber has no `paid_at` yet
  // (still trialing or new). Send the conversion message once.
  const isFirstCharge = !subscriber.paid_at && !subscriber.converted_sent_at;

  await markSubscriberPaid(subscriber.id, paymentId, expiresAt);

  await recordPayment({
    subscriber_id:            subscriber.id,
    phone:                    subscriber.phone,
    razorpay_payment_id:      payment?.id || null,
    razorpay_order_id:        payment?.order_id || null,
    razorpay_subscription_id: sub.id,
    amount:                   payment?.amount || null,
    currency:                 payment?.currency || 'INR',
    payment_method:           payment?.method || null,
    status:                   payment?.status || 'captured',
    event_type:               payload.event,
    raw_payload:              payload,
  });

  if (isFirstCharge && subscriber.phone) {
    try {
      const r = await sendTrialConverted(subscriber.phone, expiresAt, payment?.amount);
      if (r && r.success) {
        await markSequenceSent(subscriber.id, 'converted_sent_at');
      }
    } catch (err) {
      console.error('[payment] sendTrialConverted error:', err.message);
    }
  }
}

async function handleSubscriptionEnded(payload) {
  const sub = payload?.payload?.subscription?.entity;
  if (!sub) return;

  const subscriber = await resolveSubscriber(sub);
  if (!subscriber) {
    console.warn(`[payment] webhook: no subscriber for subscription ${sub.id}`);
    return;
  }

  await markSubscriberUnpaid(subscriber.id);

  await recordPayment({
    subscriber_id:            subscriber.id,
    phone:                    subscriber.phone,
    razorpay_subscription_id: sub.id,
    status:                   sub.status || 'cancelled',
    event_type:               payload.event,
    raw_payload:              payload,
  });
}

async function handleSubscriptionHalted(payload) {
  const sub = payload?.payload?.subscription?.entity;
  if (!sub) return;

  const subscriber = await resolveSubscriber(sub);
  if (!subscriber) {
    console.warn(`[payment] webhook: halted — no subscriber for ${sub.id}`);
    return;
  }

  await markSubscriberUnpaid(subscriber.id);

  await recordPayment({
    subscriber_id:            subscriber.id,
    phone:                    subscriber.phone,
    razorpay_subscription_id: sub.id,
    status:                   'halted',
    event_type:               payload.event,
    raw_payload:              payload,
  });

  if (subscriber.phone) {
    const msg =
      `⚠️ *Stockflik — payment issue*\n\n` +
      `We couldn't charge your subscription. Your daily briefs are paused.\n\n` +
      `Please update your payment method at stockflik.com/account to resume.\n\n` +
      `— Stockflik 📈`;
    sendTextMessage(subscriber.phone, msg, 'transactional').catch((err) =>
      console.error('[payment] halted WhatsApp error:', err.message)
    );
  }
}

async function handlePaymentFailed(payload) {
  const payment = payload?.payload?.payment?.entity;
  if (!payment) return;

  let subscriber = null;
  if (payment.subscription_id) {
    subscriber = await getSubscriberBySubscriptionId(payment.subscription_id);
  }

  await recordPayment({
    subscriber_id:            subscriber?.id || null,
    phone:                    subscriber?.phone || null,
    razorpay_payment_id:      payment.id,
    razorpay_order_id:        payment.order_id || null,
    razorpay_subscription_id: payment.subscription_id || null,
    amount:                   payment.amount,
    currency:                 payment.currency || 'INR',
    payment_method:           payment.method || null,
    status:                   'failed',
    event_type:               payload.event,
    raw_payload:              payload,
  });

  if (subscriber?.phone) {
    const msg =
      `⚠️ *Stockflik — payment failed*\n\n` +
      `Your last payment attempt didn't go through. We'll retry automatically.\n\n` +
      `Update your payment method at stockflik.com/account.\n\n` +
      `— Stockflik 📈`;
    sendTextMessage(subscriber.phone, msg, 'transactional').catch((err) =>
      console.error('[payment] payment.failed WhatsApp error:', err.message)
    );
  }
}

module.exports = { router, webhookHandler };
