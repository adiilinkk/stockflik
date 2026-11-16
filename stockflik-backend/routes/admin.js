const express = require('express');
const crypto = require('crypto');
const {
  getStats,
  getRecentActivity,
  getAllSubscribers,
  addSubscriber,
  updateSubscriberStatus,
  deleteSubscriber,
  bulkUpdateStatus,
  getSummaries,
  getAnalytics,
  getConfig,
  saveConfig,
  getWebhookLogs,
  getAdminDashboardData,
  claimSubscriberSubscription,
  completeSubscriberSubscriptionClaim,
  releaseSubscriberSubscriptionClaim,
  getRazorpayWebhookMetrics,
  getSubscriberById,
  reconcilePendingRazorpaySubscription,
} = require('../services/db');
const { validatePhone, sendTextMessage } = require('../services/whatsapp');
const { fetchMarketData }               = require('../services/marketData');
const { generateMarketSummary, generateABTest } = require('../services/gemini');
const { runMorningSummary }             = require('../jobs/sendSummary');
const { createSubscription, fetchSubscription } = require('../services/razorpay');
const { isWhatsAppRecipientEligible }   = require('../services/whatsappEligibility');
const telegramService = require('../services/telegram');
const telegramDb = require('../services/db');
const { isTelegramBriefingEligible } = require('../services/telegramEligibility');
const {
  getSubscriberByPhoneStrict,
  getWhatsAppConsentBySubscriberId,
} = require('../services/db');

const router = express.Router();
const adminSessions = new Map();
const ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const SESSION_COOKIE = 'stockflik_admin_session';

function readSessionCookie(req) {
  const raw = req.headers.cookie || '';
  const entry = raw.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${SESSION_COOKIE}=`));
  return entry ? decodeURIComponent(entry.slice(SESSION_COOKIE.length + 1)) : '';
}

// ── Auth middleware ───────────────────────────────────────────────────────────

function adminAuth(req, res, next) {
  const token = readSessionCookie(req);
  const expiresAt = adminSessions.get(token);
  if (!token || !expiresAt || expiresAt <= Date.now()) {
    if (token) adminSessions.delete(token);
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// ── POST /api/admin/login — no auth middleware on this one ────────────────────

router.post('/login', (req, res) => {
  const { password } = req.body;
  if (password && password === process.env.ADMIN_PASSWORD) {
    for (const [session, expiry] of adminSessions) if (expiry <= Date.now()) adminSessions.delete(session);
    const token = crypto.randomBytes(32).toString('hex');
    adminSessions.set(token, Date.now() + ADMIN_SESSION_TTL_MS);
    const secure = req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/api/admin; Max-Age=${ADMIN_SESSION_TTL_MS / 1000}${secure}`);
    return res.json({ success: true });
  }
  return res.status(401).json({ error: 'Wrong password' });
});

// Apply auth to all routes defined after this line
router.use(adminAuth);

router.get('/session', (req, res) => res.json({ success: true }));

router.post('/logout', (req, res) => {
  adminSessions.delete(readSessionCookie(req));
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/api/admin; Max-Age=0${req.secure ? '; Secure' : ''}`);
  return res.json({ success: true });
});

router.get('/dashboard', async (req, res) => {
  try { return res.json(await getAdminDashboardData()); }
  catch (err) {
    console.error('[admin] dashboard lookup failed:', err.message);
    return res.status(503).json({ success: false, error: 'Dashboard data is unavailable.' });
  }
});

function telegramEligible(subscriber, state, now = Date.now()) {
  return isTelegramBriefingEligible(subscriber, state, now);
}

async function selectTelegramTargets(body) {
  const { isAll, ids } = normalizeTelegramTarget(body);
  const subscribers = await telegramDb.getTelegramAdminSubscribers(ids || undefined);
  const recipientRows = await telegramDb.getTelegramRecipients(subscribers.map((s) => s.id));
  const stateById = new Map(recipientRows.map((row) => [row.subscriber_id, row]));
  const eligible = subscribers.filter((s) => telegramEligible(s, stateById.get(s.id)));
  return { eligible, total: isAll ? subscribers.length : ids.length, skipped: (isAll ? subscribers.length : ids.length) - eligible.length };
}

function normalizeTelegramTarget(body = {}) {
  const isAll = body.scope === 'all';
  const ids = !isAll && Array.isArray(body.subscriber_ids)
    ? [...new Set(body.subscriber_ids.filter((id) => typeof id === 'string').slice(0, 500))]
    : null;
  if (!isAll && (!ids || ids.length === 0)) throw Object.assign(new Error('Select at least one subscriber.'), { status: 400 });
  return { isAll, ids };
}

function personalizeTelegramMessage(message, name) {
  const safeName = String(name || '').trim() || 'there';
  return String(message).replace(/\{\{\s*name\s*\}\}/gi, safeName);
}

router.post('/telegram/preview', async (req, res) => {
  try {
    const { eligible, total, skipped } = await selectTelegramTargets(req.body || {});
    return res.json({ success: true, eligible: eligible.length, skipped, total, preview: String(req.body?.message || '').slice(0, 20000) });
  } catch (err) {
    return res.status(err.status || 500).json({ success: false, error: err.status ? err.message : 'Could not prepare Telegram preview.' });
  }
});

router.get('/telegram/contacts', async (req, res) => {
  try {
    const subscribers = await telegramDb.getTelegramAdminSubscribers();
    const states = await telegramDb.getTelegramRecipients(subscribers.map((s) => s.id));
    const stateById = new Map(states.map((state) => [state.subscriber_id, state]));
    return res.json(subscribers.map((subscriber) => ({
      id: subscriber.id,
      connected: Boolean(stateById.get(subscriber.id)?.connected),
      briefing_enabled: Boolean(stateById.get(subscriber.id)?.briefing_enabled),
    })));
  } catch (err) {
    console.error('[admin] Telegram contact status lookup failed');
    return res.status(500).json({ success: false, error: 'Could not load Telegram contact statuses.' });
  }
});

router.post('/telegram/send', async (req, res) => {
  const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  if (!message || message.length > 20000) return res.status(400).json({ success: false, error: 'Enter a message up to 20,000 characters.' });
  try {
    const { eligible, total, skipped: initiallySkipped } = await selectTelegramTargets(req.body || {});
    let successful = 0;
    let failed = 0;
    let skipped = initiallySkipped;
    for (const subscriber of eligible) {
      try {
        const result = await telegramService.sendToSubscriber(
          subscriber.id, personalizeTelegramMessage(message, subscriber.name), { purpose: 'admin_custom' }
        );
        if (result.success) {
          await telegramDb.logTelegramDelivery(subscriber.id, 'admin_custom', 'sent', null, result.messageIds || (result.messageId ? [result.messageId] : []));
          successful++;
        } else if (result.skipped) {
          await telegramDb.logTelegramDelivery(subscriber.id, 'admin_custom', 'skipped', result.error, result.messageIds || []);
          skipped++;
        } else {
          await telegramDb.logTelegramDelivery(subscriber.id, 'admin_custom', 'failed', result.error || 'Telegram delivery failed', result.messageIds || []);
          failed++;
        }
      } catch (error) {
        failed++;
        try { await telegramDb.logTelegramDelivery(subscriber.id, 'admin_custom', 'failed', 'Telegram delivery failed'); } catch (_) {}
      }
    }
    return res.json({ success: true, eligible: eligible.length, skipped, successful, failed, total });
  } catch (err) {
    return res.status(err.status || 500).json({ success: false, error: err.status ? err.message : 'Could not send Telegram messages.' });
  }
});

router.get('/telegram/history', async (req, res) => {
  try {
    const logs = await telegramDb.getTelegramDeliveryHistory(req.query.limit);
    const subscribers = await telegramDb.getTelegramAdminSubscribers([...new Set(logs.map((log) => log.subscriber_id).filter(Boolean))]);
    const byId = new Map(subscribers.map((s) => [s.id, s]));
    return res.json(logs.map((log) => ({
      id: log.id, name: byId.get(log.subscriber_id)?.name || 'Deleted account',
      message_type: log.message_type, status: log.status, error: log.error_message,
      created_at: log.created_at, sent_at: log.sent_at,
    })));
  } catch (err) {
    console.error('[admin] Telegram history lookup failed');
    return res.status(500).json({ success: false, error: 'Could not load Telegram delivery history.' });
  }
});

// ── GET /api/admin/stats ──────────────────────────────────────────────────────

router.get('/stats', async (req, res) => {
  try {
    const stats = await getStats();
    return res.json(stats);
  } catch (err) {
    console.error('[admin] /stats error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ── GET /api/admin/activity ───────────────────────────────────────────────────

router.get('/activity', async (req, res) => {
  try {
    const activity = await getRecentActivity(10);
    return res.json(activity);
  } catch (err) {
    console.error('[admin] /activity error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ── GET /api/admin/subscribers?status=paid&search=john ───────────────────────

router.get('/subscribers', async (req, res) => {
  try {
    const { status, search } = req.query;
    const data = await getAllSubscribers(status || null, search || null);
    return res.json(data);
  } catch (err) {
    console.error('[admin] GET /subscribers error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ── POST /api/admin/subscriber ────────────────────────────────────────────────

router.post('/subscriber', async (req, res) => {
  try {
    const { phone, name, email, status } = req.body;

    if (!validatePhone(phone)) {
      return res.status(400).json({ error: 'Please enter a valid Indian mobile number with +91' });
    }

    const result = await addSubscriber(phone, name, email);

    if (!result.success) {
      return res.status(400).json({ error: result.error });
    }

    // If an explicit status was passed and differs from the default 'free', update it
    if (status && status !== 'free') {
      await updateSubscriberStatus(result.data.id, status);
    }

    return res.json(result);
  } catch (err) {
    console.error('[admin] POST /subscriber error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ── PUT /api/admin/subscriber/:id ─────────────────────────────────────────────

router.put('/subscriber/:id', async (req, res) => {
  try {
    const { id }              = req.params;
    const { name, status, email } = req.body;

    const updates = {};
    if (status) updates.status = status;
    if (name   !== undefined) updates.name  = name;
    if (email  !== undefined) updates.email = email;

    if (status) {
      const result = await updateSubscriberStatus(id, status);
      if (!result.success) return res.status(500).json({ error: result.error });
    }

    // Update name/email directly via supabase if provided
    if (name !== undefined || email !== undefined) {
      const { supabase } = require('../services/db');
      const fields = {};
      if (name  !== undefined) fields.name  = name;
      if (email !== undefined) fields.email = email;
      const { error } = await supabase.from('subscribers').update(fields).eq('id', id);
      if (error) return res.status(500).json({ error: error.message });
    }

    return res.json({ success: true });
  } catch (err) {
    console.error('[admin] PUT /subscriber/:id error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ── DELETE /api/admin/subscriber/:id ─────────────────────────────────────────

router.delete('/subscriber/:id', async (req, res) => {
  try {
    const result = await deleteSubscriber(req.params.id);
    if (!result.success) return res.status(500).json({ error: result.error });
    return res.json({ success: true });
  } catch (err) {
    console.error('[admin] DELETE /subscriber/:id error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ── POST /api/admin/subscribers/bulk ─────────────────────────────────────────

router.post('/subscribers/bulk', async (req, res) => {
  try {
    const { action, ids } = req.body;

    if (action === 'pause') {
      const result = await bulkUpdateStatus(ids, 'paused');
      return res.json(result);
    }

    if (action === 'resume') {
      const result = await bulkUpdateStatus(ids, 'free');
      return res.json(result);
    }

    if (action === 'export') {
      const data = await getAllSubscribers();
      const header = 'name,phone,email,status,summary_count,created_at';
      const rows = data.map((s) =>
        [
          `"${(s.name  || '').replace(/"/g, '""')}"`,
          `"${(s.phone || '').replace(/"/g, '""')}"`,
          `"${(s.email || '').replace(/"/g, '""')}"`,
          `"${s.status || ''}"`,
          s.summary_count ?? 0,
          `"${s.created_at || ''}"`,
        ].join(',')
      );
      const csv = [header, ...rows].join('\n');
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="subscribers.csv"');
      return res.send(csv);
    }

    return res.status(400).json({ error: 'Invalid action. Use: pause, resume, export' });
  } catch (err) {
    console.error('[admin] POST /subscribers/bulk error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ── GET /api/admin/summaries?limit=50&offset=0 ───────────────────────────────

router.get('/summaries', async (req, res) => {
  try {
    const limit  = parseInt(req.query.limit)  || 50;
    const offset = parseInt(req.query.offset) || 0;
    const data   = await getSummaries(limit, offset);
    return res.json(data);
  } catch (err) {
    console.error('[admin] /summaries error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ── GET /api/admin/analytics ──────────────────────────────────────────────────

router.get('/analytics', async (req, res) => {
  try {
    const data = await getAnalytics();
    return res.json(data);
  } catch (err) {
    console.error('[admin] /analytics error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ── GET /api/admin/config ─────────────────────────────────────────────────────

router.get('/config', async (req, res) => {
  try {
    const config = await getConfig();
    return res.json(config);
  } catch (err) {
    console.error('[admin] GET /config error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ── POST /api/admin/config ────────────────────────────────────────────────────

router.post('/config', async (req, res) => {
  try {
    await saveConfig(req.body);
    return res.json({ success: true });
  } catch (err) {
    console.error('[admin] POST /config error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ── POST /api/admin/preview ───────────────────────────────────────────────────

router.post('/preview', async (req, res) => {
  try {
    const { prompt_override } = req.body;
    const market_data = await fetchMarketData();
    const report      = await generateMarketSummary(market_data, prompt_override || null);
    return res.json({
      message: report?.message || '',
      generation_status: report?.status || 'failed',
      market_data,
      generated_at: new Date(),
    });
  } catch (err) {
    console.error('[admin] /preview error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ── POST /api/admin/send-test ─────────────────────────────────────────────────

router.post('/send-test', async (req, res) => {
  try {
    const { phone, message } = req.body;

    if (!validatePhone(phone)) {
      return res.status(400).json({ error: 'Please enter a valid Indian mobile number with +91' });
    }

    const subscriber = await getSubscriberByPhoneStrict(phone);
    if (!subscriber) return res.status(404).json({ success: false, error: 'Subscriber not found.' });
    const consent = await getWhatsAppConsentBySubscriberId(subscriber.id);
    if (!isWhatsAppRecipientEligible(subscriber, consent, { purpose: 'admin' })) {
      return res.status(409).json({ success: false, error: 'Subscriber is not eligible for WhatsApp delivery.' });
    }

    const result = await sendTextMessage(phone, message, 'marketing');

    if (result.success) {
      return res.json({ success: true });
    }
    return res.status(500).json({ success: false, error: result.error });
  } catch (err) {
    console.error('[admin] /send-test error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ── POST /api/admin/send-now ──────────────────────────────────────────────────

router.post('/send-now', (req, res) => {
  // Fire and forget — do not await
  runMorningSummary().catch((err) =>
    console.error('[admin] /send-now background job error:', err.message)
  );

  return res.json({
    triggered: true,
    message:   'Job started. Check summaries page in a few minutes.',
  });
});

// ── POST /api/admin/abtest ────────────────────────────────────────────────────

router.post('/abtest', async (req, res) => {
  try {
    const { prompt_a, prompt_b } = req.body;

    if (!prompt_a || !prompt_b) {
      return res.status(400).json({ error: 'prompt_a and prompt_b are required' });
    }

    const market_data = await fetchMarketData();
    const result      = await generateABTest(market_data, prompt_a, prompt_b);

    return res.json(result);
  } catch (err) {
    console.error('[admin] /abtest error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ── POST /api/admin/send-payment-link ─────────────────────────────────────────
// Creates a Razorpay subscription for the given phone and sends the short_url
// to the subscriber via WhatsApp.

router.post('/send-payment-link', async (req, res) => {
  try {
    const { phone } = req.body;

    if (!validatePhone(phone)) {
      return res.status(400).json({ error: 'Please enter a valid Indian mobile number with +91' });
    }

    const subscriber = await getSubscriberByPhoneStrict(phone);
    if (!subscriber || subscriber.status === 'deleted') {
      return res.status(404).json({ error: 'Subscriber not found' });
    }
    const consent = await getWhatsAppConsentBySubscriberId(subscriber.id);
    if (!isWhatsAppRecipientEligible(subscriber, consent, { purpose: 'admin' })) {
      return res.status(409).json({ success: false, error: 'Subscriber is not eligible for WhatsApp delivery.' });
    }

    if (subscriber.razorpay_subscription_id) {
      return res.status(409).json({ success: false, error: 'Subscriber already has a subscription binding.' });
    }
    const claimId = `pending:${crypto.randomUUID()}`;
    const claim = await claimSubscriberSubscription(subscriber.id, null, claimId, 'annual');
    if (!claim.success) return res.status(claim.conflict ? 409 : 500).json({ success: false, error: 'Could not reserve subscription setup.' });
    let subscription;
    try {
      subscription = await createSubscription(subscriber.id, { phone, name: subscriber.name || null, source: 'admin' });
    } catch (err) {
      const status = Number(err?.statusCode || err?.status);
      if (status >= 400 && status < 500) await releaseSubscriberSubscriptionClaim(subscriber.id, claimId, null, null);
      throw err;
    }
    if (!subscription?.id) return res.status(502).json({ success: false, error: 'Provider returned no subscription ID; setup requires reconciliation.' });
    if (!await completeSubscriberSubscriptionClaim(subscriber.id, claimId, subscription.id)) {
      return res.status(502).json({ success: false, error: 'Subscription was created but could not be linked; setup requires reconciliation.' });
    }

    const name = subscriber.name ? `Hi ${subscriber.name},` : 'Hi,';
    const message =
      `${name}\n\n` +
      `Continue your Stockflik daily briefs with the annual plan — ₹1200/year.\n\n` +
      `Pay here: ${subscription.short_url}\n\n` +
      `— Stockflik 📈`;

    const result = await sendTextMessage(phone, message, 'transactional');

    if (!result.success) {
      return res.status(500).json({
        success:         false,
        error:           result.error,
        subscription_id: subscription.id,
        short_url:       subscription.short_url,
      });
    }

    return res.json({
      success:         true,
      subscription_id: subscription.id,
      short_url:       subscription.short_url,
    });
  } catch (err) {
    console.error('[admin] /send-payment-link error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ── GET /api/admin/webhooks ───────────────────────────────────────────────────

router.get('/webhooks', async (req, res) => {
  try {
    const data = await getWebhookLogs(50);
    return res.json(data);
  } catch (err) {
    console.error('[admin] /webhooks error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

router.get('/payment-health', async (req, res) => {
  try {
    const metrics = await getRazorpayWebhookMetrics();
    return res.json({ success: true, ...metrics });
  } catch (err) {
    console.error('[admin] /payment-health error:', err.message);
    return res.status(503).json({ success: false, error: 'Payment processing metrics unavailable.' });
  }
});

router.post('/payment-reconcile/link-pending', async (req, res) => {
  const subscriberId = String(req.body?.subscriber_id || '').trim();
  const subscriptionId = String(req.body?.subscription_id || '').trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(subscriberId)
      || !/^sub_[A-Za-z0-9]{4,100}$/.test(subscriptionId)) {
    return res.status(400).json({ success: false, error: 'Invalid subscriber or subscription identifier.' });
  }
  try {
    const subscriber = await getSubscriberById(subscriberId);
    if (!subscriber || subscriber.status === 'deleted') return res.status(404).json({ success: false, error: 'Subscriber unavailable.' });
    if (!/^pending:[0-9a-f-]{36}$/i.test(String(subscriber.razorpay_subscription_id || ''))) {
      return res.status(409).json({ success: false, error: 'Subscriber has no pending subscription claim.' });
    }
    const providerSubscription = await fetchSubscription(subscriptionId);
    if (providerSubscription?.id !== subscriptionId || providerSubscription?.notes?.subscriber_id !== subscriberId) {
      return res.status(409).json({ success: false, error: 'Provider subscription ownership could not be verified.' });
    }
    const expectedPlanId = subscriber.plan_type === 'monthly'
      ? process.env.RAZORPAY_MONTHLY_PLAN_ID : process.env.RAZORPAY_PLAN_ID;
    if (!expectedPlanId || providerSubscription.plan_id !== expectedPlanId
        || providerSubscription.notes?.plan_type !== subscriber.plan_type) {
      return res.status(409).json({ success: false, error: 'Provider subscription plan does not match the pending account claim.' });
    }
    const result = await reconcilePendingRazorpaySubscription({
      subscriberId, expectedClaim: subscriber.razorpay_subscription_id, subscriptionId,
    });
    if (!result?.linked) return res.status(409).json({ success: false, error: 'Pending claim changed or subscription is already linked.' });
    require('../services/razorpayWebhookWorker').wake();
    return res.json({ success: true, linked: true, failed_events_requeued: Number(result.requeued) || 0,
      message: 'Provider ownership was verified. Webhook processing will update account status.' });
  } catch (err) {
    console.error('[admin] payment reconciliation failed:', String(err?.code || err?.name || 'error').slice(0, 80));
    return res.status(503).json({ success: false, error: 'Provider or database verification failed; claim was not cleared.' });
  }
});

router.normalizeTelegramTarget = normalizeTelegramTarget;
router.telegramEligible = telegramEligible;
router.personalizeTelegramMessage = personalizeTelegramMessage;
router.adminAuth = adminAuth;
module.exports = router;
