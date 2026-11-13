const express = require('express');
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
} = require('../services/db');
const { validatePhone, sendTextMessage } = require('../services/whatsapp');
const { fetchMarketData }               = require('../services/marketData');
const { generateMarketSummary, generateABTest } = require('../services/gemini');
const { runMorningSummary }             = require('../jobs/sendSummary');
const { createSubscription }            = require('../services/razorpay');
const {
  getSubscriberByPhone,
  setSubscriberSubscription,
} = require('../services/db');

const router = express.Router();

// ── Auth middleware ───────────────────────────────────────────────────────────

function adminAuth(req, res, next) {
  const auth = req.headers['authorization'];
  if (!auth || auth !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// ── POST /api/admin/login — no auth middleware on this one ────────────────────

router.post('/login', (req, res) => {
  const { password } = req.body;
  if (password && password === process.env.ADMIN_PASSWORD) {
    return res.json({ success: true });
  }
  return res.status(401).json({ error: 'Wrong password' });
});

// Apply auth to all routes defined after this line
router.use(adminAuth);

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
    const message     = await generateMarketSummary(market_data, prompt_override || null);
    return res.json({ message, market_data, generated_at: new Date() });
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

    const result = await sendTextMessage(phone, message);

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

    const subscriber = await getSubscriberByPhone(phone);
    if (!subscriber || subscriber.status === 'deleted') {
      return res.status(404).json({ error: 'Subscriber not found' });
    }

    const subscription = await createSubscription(subscriber.id, { phone, source: 'admin' });
    await setSubscriberSubscription(subscriber.id, subscription.id);

    const name = subscriber.name ? `Hi ${subscriber.name},` : 'Hi,';
    const message =
      `${name}\n\n` +
      `Continue your Stockflik daily briefs with the annual plan — ₹1200/year.\n\n` +
      `Pay here: ${subscription.short_url}\n\n` +
      `— Stockflik 📈`;

    const result = await sendTextMessage(phone, message);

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

module.exports = router;
