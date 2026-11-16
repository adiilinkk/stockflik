const express = require('express');
const crypto  = require('crypto');

const {
  supabase,
  getSubscriberByPhone,
  getSubscriberById,
  getSubscriberBySubscriptionId,
  claimSubscriberSubscription,
  completeSubscriberSubscriptionClaim,
  releaseSubscriberSubscriptionClaim,
  activateTrialForSubscription,
  markSubscriberPaid,
  markSubscriberUnpaid,
  cancelSubscriberSubscription,
  recordPayment,
  logRequest,
  logWebhookEvent,
  enqueueRazorpayWebhookEvent,
  applyRazorpaySubscriptionState,
  getPaymentsForPhone,
  setSubscriberTrial,
  markSequenceSent,
} = require('../services/db');
const { sendTrialConverted } = require('../services/sequences');
const {
  createSubscription,
  fetchSubscription,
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

const TERMINAL_RAZORPAY_SUBSCRIPTION_STATES = new Set(['cancelled', 'completed', 'expired']);

function checkoutDetails(subscriptionId, planType, amountPaise, subscription = null) {
  return {
    success: true,
    subscription_id: subscriptionId,
    key_id: process.env.RAZORPAY_KEY_ID,
    short_url: subscription?.short_url || null,
    amount_paise: amountPaise,
    currency: 'INR',
    plan_type: planType,
  };
}

async function initiateSubscriberSubscription(subscriber, planType) {
  if (!subscriber?.id || !validatePhone(subscriber.phone)) {
    throw Object.assign(new Error('Authenticated account has no valid phone number.'), { status: 400 });
  }
  if (planType !== 'annual' && planType !== 'monthly') {
    throw Object.assign(new Error('plan_type must be annual or monthly'), { status: 400 });
  }

  const planId = planType === 'monthly'
    ? process.env.RAZORPAY_MONTHLY_PLAN_ID
    : process.env.RAZORPAY_PLAN_ID;
  if (!planId) throw Object.assign(new Error('Subscription plan is not configured.'), { status: 503 });
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
    throw Object.assign(new Error('Payment provider is not configured.'), { status: 503 });
  }

  const amountPaise = planType === 'monthly'
    ? parseInt(process.env.RAZORPAY_MONTHLY_AMOUNT_PAISE, 10) || 14900
    : parseInt(process.env.RAZORPAY_SUBSCRIPTION_AMOUNT_PAISE, 10) || 120000;
  const previousSubscriptionId = subscriber.razorpay_subscription_id || null;
  const previousPlanType = subscriber.plan_type || null;

  if (previousSubscriptionId) {
    if (previousSubscriptionId.startsWith('pending:')) {
      throw Object.assign(new Error('Subscription setup is already in progress.'), { status: 409 });
    }

    let existing;
    try {
      existing = await fetchSubscription(previousSubscriptionId);
    } catch {
      throw Object.assign(new Error('Could not confirm the existing subscription state.'), { status: 409 });
    }

    const providerState = String(existing?.status || '').toLowerCase();
    if (!TERMINAL_RAZORPAY_SUBSCRIPTION_STATES.has(providerState)) {
      const samePlan = (!previousPlanType || previousPlanType === planType) &&
        (!existing?.plan_id || existing.plan_id === planId);
      if (!samePlan) {
        throw Object.assign(new Error('An existing subscription uses a different plan.'), { status: 409 });
      }
      // A retry returns the already-linked subscription instead of creating a
      // second provider subscription or replacing the subscriber's binding.
      return checkoutDetails(previousSubscriptionId, planType, amountPaise, existing);
    }
  }

  const claimId = `pending:${crypto.randomUUID()}`;
  const claim = await claimSubscriberSubscription(
    subscriber.id, previousSubscriptionId, claimId, planType, previousPlanType
  );
  if (!claim.success) {
    if (claim.conflict) {
      throw Object.assign(new Error('Subscription setup changed. Please retry.'), { status: 409 });
    }
    throw Object.assign(new Error('Could not reserve subscription setup.'), { status: 500 });
  }

  let subscription;
  try {
    subscription = await createSubscription(
      subscriber.id,
      { phone: subscriber.phone, name: subscriber.name || null, plan_type: planType },
      { trial_days: TRIAL_DAYS, total_count: LIFETIME_CYCLES, plan_id: planId }
    );
  } catch (error) {
    const statusCode = Number(error?.statusCode || error?.status);
    if (statusCode >= 400 && statusCode < 500) {
      await releaseSubscriberSubscriptionClaim(
        subscriber.id, claimId, previousSubscriptionId, previousPlanType
      );
    }
    // Transport/server errors have an uncertain provider outcome. Keep the
    // claim so a retry cannot create a duplicate subscription.
    throw Object.assign(new Error('Could not safely confirm subscription creation.'), { status: 502 });
  }

  if (!subscription?.id) {
    throw Object.assign(new Error('Provider returned no subscription ID; setup requires reconciliation.'), { status: 502 });
  }
  const linked = await completeSubscriberSubscriptionClaim(
    subscriber.id, claimId, subscription.id
  );
  if (!linked) {
    throw Object.assign(new Error('Subscription was created but could not be linked; setup requires reconciliation.'), { status: 502 });
  }
  return checkoutDetails(subscription.id, planType, amountPaise, subscription);
}

// ── POST /api/payment/create-subscription ─────────────────────────────────────
// Body: { plan_type } — subscriber identity comes from the authenticated session.

router.post('/create-subscription', requireAuth, async (req, res) => {
  const ip = clientIp(req);
  try {
    const requestedPhone = req.body?.phone;
    const planType = (req.body?.plan_type || 'annual').toLowerCase();

    if (requestedPhone !== undefined && requestedPhone !== req.subscriber.phone) {
      return res.status(403).json({ success: false, error: 'Phone does not match the signed-in account.' });
    }

    const result = await initiateSubscriberSubscription(req.subscriber, planType);
    const phone = req.subscriber.phone;

    await logRequest({
      endpoint: '/api/payment/create-subscription', method: 'POST', ip, phone,
      status_code: 200, note: `subscription_created:${planType}`,
    });

    return res.json(result);
  } catch (err) {
    console.error('[payment] /create-subscription error:', err.message);
    await logRequest({
      endpoint: '/api/payment/create-subscription', method: 'POST', ip,
      phone: req.subscriber?.phone, status_code: err.status || 500, note: err.message,
    });
    return res.status(err.status || 500).json({ success: false, error: err.message || 'Could not create subscription' });
  }
});

// ── POST /api/payment/verify-subscription ─────────────────────────────────────
// Synchronous success callback from Razorpay Checkout for the trial subscription.

router.post('/verify-subscription', requireAuth, async (req, res) => {
  const ip = clientIp(req);
  try {
    const { razorpay_payment_id, razorpay_subscription_id, razorpay_signature, phone } = req.body || {};

    if (!razorpay_payment_id || !razorpay_subscription_id || !razorpay_signature) {
      return res.status(400).json({ success: false, error: 'Missing fields' });
    }
    const ok = verifyCheckoutSignature(
      razorpay_subscription_id,
      razorpay_payment_id,
      razorpay_signature
    );
    if (!ok) {
      await logRequest({
        endpoint: '/api/payment/verify-subscription', method: 'POST', ip,
        status_code: 400, note: 'signature_mismatch',
      });
      return res.status(400).json({ success: false, error: 'Invalid signature' });
    }

    const subscriber = await getSubscriberBySubscriptionId(razorpay_subscription_id);
    if (!subscriber || subscriber.status === 'deleted') {
      return res.status(404).json({ success: false, error: 'Subscription is not linked to an active subscriber.' });
    }
    if (subscriber.id !== req.subscriber.id) {
      return res.status(403).json({ success: false, error: 'Subscription does not belong to this account.' });
    }
    if (phone !== undefined && (!validatePhone(phone) || phone !== subscriber.phone)) {
      return res.status(403).json({ success: false, error: 'Subscription does not belong to this phone.' });
    }

    const activated = await activateTrialForSubscription(
      subscriber.id, razorpay_subscription_id, trialEndDate()
    );
    if (!activated && !['trial', 'paid'].includes(subscriber.status)) {
      return res.status(409).json({ success: false, error: 'Subscription could not be activated.' });
    }

    await recordPayment({
      subscriber_id:            subscriber.id,
      phone:                    subscriber.phone,
      razorpay_payment_id,
      razorpay_subscription_id,
      status:                   'authenticated',
      event_type:               'checkout.verified',
    });

    await logRequest({
      endpoint: '/api/payment/verify-subscription', method: 'POST', ip, phone: subscriber.phone,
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

router.post('/subscription', requireAuth, async (req, res) => {
  try {
    const requestedPhone = req.body?.phone;
    if (requestedPhone !== undefined && requestedPhone !== req.subscriber.phone) {
      return res.status(403).json({ error: 'Phone does not match the signed-in account.' });
    }

    const result = await initiateSubscriberSubscription(req.subscriber, 'annual');
    return res.json({
      subscription_id: result.subscription_id,
      key_id: result.key_id,
      short_url: result.short_url,
      amount_paise: result.amount_paise,
      currency: result.currency,
    });
  } catch (err) {
    console.error('[payment] POST /subscription error:', err.message);
    return res.status(err.status || 500).json({ error: err.message || 'Could not create subscription. Please try again.' });
  }
});

// ── POST /api/payment/verify ──────────────────────────────────────────────────
// Legacy: flips an existing subscriber to 'paid' immediately on Checkout success.

router.post('/verify', requireAuth, async (req, res) => {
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
    if (subscriber.id !== req.subscriber.id) {
      return res.status(403).json({ error: 'Subscription does not belong to this account.' });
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

router.get('/status/:phone', requireAuth, async (req, res) => {
  try {
    // Keep the legacy URL shape for compatibility, but never use its phone as
    // proof of identity. The session middleware supplies the account owner.
    const subscriber = req.subscriber;
    const phone = subscriber.phone;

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
        return res.status(502).json({ success: false, error: 'Could not confirm cancellation with the payment provider. Your local subscription state was not changed.' });
      }
    }

    const cancelled = await cancelSubscriberSubscription(subscriber.id);
    if (!cancelled?.success) {
      return res.status(503).json({ success: false, error: 'Provider cancellation may have succeeded, but account status could not be updated. Contact support before retrying payment changes.' });
    }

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
        return res.status(502).json({ success: false, error: 'Could not confirm the pause with the payment provider. Your local subscription state was not changed.' });
      }
    }

    const paused = await markSubscriberUnpaid(subscriber.id);
    if (!paused?.success) {
      return res.status(503).json({ success: false, error: 'Provider pause may have succeeded, but account status could not be updated. Contact support before retrying payment changes.' });
    }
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

  const eventId = String(req.headers['x-razorpay-event-id'] || '').trim();
  if (!eventId || eventId.length > 200 || typeof payload.event !== 'string') {
    return res.status(400).send('invalid event');
  }
  try {
    const persisted = await enqueueRazorpayWebhookEvent({ eventId, eventType: payload.event, payload });
    if (!persisted?.success) return res.status(503).send('persistence unavailable');
    // Durable before acknowledgement. The poller is independent of this request.
    require('../services/razorpayWebhookWorker').wake();
    return res.status(200).send('ok');
  } catch (err) {
    console.error('[payment] webhook persistence failed:', err.message);
    return res.status(503).send('persistence unavailable');
  }
}

async function processWebhookPayload(payload, webhookEventId = null) {
  const event = payload?.event;
  switch (event) {
    case 'subscription.activated': return handleSubscriptionActivated(payload, webhookEventId);
    case 'subscription.charged':
    case 'subscription.resumed': return handleSubscriptionCharged(payload, webhookEventId);
    case 'subscription.cancelled':
    case 'subscription.completed': return handleSubscriptionEnded(payload, webhookEventId);
    case 'subscription.paused': return handleSubscriptionPaused(payload, webhookEventId);
    case 'subscription.halted': return handleSubscriptionHalted(payload, webhookEventId);
    case 'payment.failed': return handlePaymentFailed(payload, webhookEventId);
    default: return { ignored: true };
  }
}

async function resolveSubscriber(subscriptionEntity) {
  const noteId = subscriptionEntity?.notes?.subscriber_id;
  if (noteId) {
    const s = await getSubscriberById(noteId);
    // Notes locate the candidate account; they are not proof that it owns this
    // provider subscription. Require the exact stored binding.
    if (s && s.razorpay_subscription_id !== subscriptionEntity?.id) {
      throw transitionError('ownership_conflict', 'Webhook subscription ownership');
    }
    if (s) return s;
  }
  if (subscriptionEntity?.id) {
    return getSubscriberBySubscriptionId(subscriptionEntity.id);
  }
  return null;
}

async function fetchCurrentSubscription(subscriptionEntity) {
  if (!subscriptionEntity?.id) throw new Error('Webhook subscription ID missing');
  // Event delivery is unordered. Consult Razorpay's current state before
  // changing account access so an old event cannot undo a newer transition.
  return fetchSubscription(subscriptionEntity.id);
}

function requireDbSuccess(result, operation) {
  if (result?.success === false) throw new Error(`${operation} database update failed`);
  return result;
}

function requireSubscriptionTransition(result, operation) {
  requireDbSuccess(result, operation);
  if (result?.outcome === 'applied' || result?.outcome === 'already_applied') return result.outcome;
  if (result?.outcome === 'stale' || result?.outcome === 'blocked') return result.outcome;
  if (['ownership_conflict', 'deleted', 'missing_subscriber'].includes(result?.outcome)) {
    throw transitionError(result.outcome, operation);
  }
  throw Object.assign(new Error(`${operation} returned an unrecognized result.`), { code: 'invalid_subscription_transition_result' });
}

function transitionError(outcome, operation) {
  const code = outcome === 'ownership_conflict' ? 'subscription_ownership_conflict'
    : outcome === 'deleted' ? 'subscriber_deleted'
      : 'subscriber_missing';
  return Object.assign(new Error(`${operation} could not be applied (${code}).`), { code });
}

function unlinkedSubscriptionError() {
  return Object.assign(new Error('Verified provider subscription is not linked to a subscriber; manual reconciliation required'), {
    code: 'subscription_unlinked',
  });
}

function webhookEventTime(payload) {
  const seconds = Number(payload?.created_at);
  if (!Number.isSafeInteger(seconds) || seconds <= 0) throw new Error('Webhook event timestamp is missing or invalid');
  return new Date(seconds * 1000).toISOString();
}

async function handleSubscriptionActivated(payload, webhookEventId) {
  const eventSub = payload?.payload?.subscription?.entity;
  if (!eventSub) return;
  const sub = await fetchCurrentSubscription(eventSub);
  if (!['created', 'authenticated', 'active'].includes(String(sub.status || '').toLowerCase())) return;

  const subscriber = await resolveSubscriber(sub);
  if (!subscriber) {
    throw unlinkedSubscriptionError();
  }

  const transition = requireSubscriptionTransition(await applyRazorpaySubscriptionState({
    subscriberId: subscriber.id, subscriptionId: sub.id, state: 'trial', eventAt: webhookEventTime(payload),
    trialEndsAt: subscriber.trial_ends_at || trialEndDate(),
  }), 'trial activation');
  if (transition === 'stale' || transition === 'blocked') return { skipped: transition };

  requireDbSuccess(await recordPayment({
    subscriber_id:            subscriber.id,
    phone:                    subscriber.phone,
    razorpay_subscription_id: sub.id,
    status:                   sub.status || 'authenticated',
    event_type:               payload.event,
    raw_payload:              payload,
    webhook_event_id:         webhookEventId,
  }), 'payment record');
}

async function handleSubscriptionCharged(payload, webhookEventId) {
  const eventSub = payload?.payload?.subscription?.entity;
  const payment = payload?.payload?.payment?.entity;
  if (!eventSub) return;
  const sub = await fetchCurrentSubscription(eventSub);
  if (String(sub.status || '').toLowerCase() !== 'active') return;

  const subscriber = await resolveSubscriber(sub);
  if (!subscriber) {
    throw unlinkedSubscriptionError();
  }

  const expiresAt = razorpayEndToDate(sub.current_end);
  const paymentId = payment?.id || sub.latest_invoice || null;

  // Detect the first successful charge: this subscriber has no `paid_at` yet
  // (still trialing or new). Send the conversion message once.
  const isFirstCharge = !subscriber.paid_at && !subscriber.converted_sent_at;

  const transition = requireSubscriptionTransition(await applyRazorpaySubscriptionState({
    subscriberId: subscriber.id, subscriptionId: sub.id, state: 'paid', eventAt: webhookEventTime(payload),
    paymentId, expiresAt,
  }), 'paid state');
  if (transition === 'stale' || transition === 'blocked') return { skipped: transition };

  requireDbSuccess(await recordPayment({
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
    webhook_event_id:         webhookEventId,
  }), 'payment record');

  if (transition === 'applied' && isFirstCharge && subscriber.phone) {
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

async function handleSubscriptionEnded(payload, webhookEventId) {
  const eventSub = payload?.payload?.subscription?.entity;
  if (!eventSub) return;
  const sub = await fetchCurrentSubscription(eventSub);
  if (!['cancelled', 'completed', 'expired'].includes(String(sub.status || '').toLowerCase())) return;

  const subscriber = await resolveSubscriber(sub);
  if (!subscriber) {
    throw unlinkedSubscriptionError();
  }

  const transition = requireSubscriptionTransition(await applyRazorpaySubscriptionState({
    subscriberId: subscriber.id, subscriptionId: sub.id, state: 'paused', eventAt: webhookEventTime(payload),
  }), 'subscription ended state');
  if (transition === 'stale' || transition === 'blocked') return { skipped: transition };

  requireDbSuccess(await recordPayment({
    subscriber_id:            subscriber.id,
    phone:                    subscriber.phone,
    razorpay_subscription_id: sub.id,
    status:                   sub.status || 'cancelled',
    event_type:               payload.event,
    raw_payload:              payload,
    webhook_event_id:         webhookEventId,
  }), 'payment record');
}

async function handleSubscriptionHalted(payload, webhookEventId) {
  const eventSub = payload?.payload?.subscription?.entity;
  if (!eventSub) return;
  const sub = await fetchCurrentSubscription(eventSub);
  if (String(sub.status || '').toLowerCase() !== 'halted') return;

  const subscriber = await resolveSubscriber(sub);
  if (!subscriber) {
    throw unlinkedSubscriptionError();
  }

  const transition = requireSubscriptionTransition(await applyRazorpaySubscriptionState({
    subscriberId: subscriber.id, subscriptionId: sub.id, state: 'paused', eventAt: webhookEventTime(payload),
  }), 'subscription halted state');
  if (transition === 'stale' || transition === 'blocked') return { skipped: transition };

  requireDbSuccess(await recordPayment({
    subscriber_id:            subscriber.id,
    phone:                    subscriber.phone,
    razorpay_subscription_id: sub.id,
    status:                   'halted',
    event_type:               payload.event,
    raw_payload:              payload,
    webhook_event_id:         webhookEventId,
  }), 'payment record');

  if (transition === 'applied' && subscriber.phone) {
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

async function handleSubscriptionPaused(payload, webhookEventId) {
  const eventSub = payload?.payload?.subscription?.entity;
  if (!eventSub) return;
  const sub = await fetchCurrentSubscription(eventSub);
  if (String(sub.status || '').toLowerCase() !== 'paused') return;
  const subscriber = await resolveSubscriber(sub);
  if (!subscriber) throw unlinkedSubscriptionError();
  const transition = requireSubscriptionTransition(await applyRazorpaySubscriptionState({
    subscriberId: subscriber.id, subscriptionId: sub.id, state: 'paused', eventAt: webhookEventTime(payload),
  }), 'subscription paused state');
  if (transition === 'stale' || transition === 'blocked') return { skipped: transition };
  requireDbSuccess(await recordPayment({
    subscriber_id: subscriber.id, phone: subscriber.phone, razorpay_subscription_id: sub.id,
    status: 'paused', event_type: payload.event, raw_payload: payload, webhook_event_id: webhookEventId,
  }), 'subscription pause record');
}

async function handlePaymentFailed(payload, webhookEventId) {
  const payment = payload?.payload?.payment?.entity;
  if (!payment) return;

  let subscriber = null;
  if (payment.subscription_id) {
    subscriber = await getSubscriberBySubscriptionId(payment.subscription_id);
  }

  requireDbSuccess(await recordPayment({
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
    webhook_event_id:         webhookEventId,
  }), 'failed payment record');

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

module.exports = { router, webhookHandler, processWebhookPayload };
