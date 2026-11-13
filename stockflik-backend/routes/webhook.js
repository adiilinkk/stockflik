const express = require('express');
const { logWebhook } = require('../services/db');

const router = express.Router();

const VERIFY_TOKEN = 'stockflik_webhook_token';

// GET /webhook — Meta verification handshake
router.get('/', (req, res) => {
  const mode      = req.query['hub.mode'];
  const token     = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    console.log('[webhook] Meta verification successful');
    return res.status(200).send(challenge);
  }

  console.warn('[webhook] Meta verification failed — token mismatch');
  return res.sendStatus(403);
});

// POST /webhook — Incoming message status updates
router.post('/', async (req, res) => {
  // Always respond 200 immediately — Meta will retry if we don't
  res.sendStatus(200);

  try {
    const body = req.body;
    console.log('[webhook] Raw payload:', JSON.stringify(body));

    const entry   = body?.entry?.[0];
    const changes = entry?.changes?.[0];
    const value   = changes?.value;

    if (!value) return;

    // Handle delivery / read status updates
    const statuses = value.statuses || [];
    for (const status of statuses) {
      await logWebhook(
        status.id,
        status.recipient_id,
        'status_update',
        status.status,
        body
      ).catch((err) => console.error('[webhook] logWebhook error:', err.message));
    }

    // Handle incoming messages (log only — no reply logic here)
    const messages = value.messages || [];
    for (const msg of messages) {
      await logWebhook(
        msg.id,
        msg.from,
        'incoming_message',
        msg.type,
        body
      ).catch((err) => console.error('[webhook] logWebhook error:', err.message));
    }
  } catch (err) {
    console.error('[webhook] POST handler error:', err.message);
  }
});

module.exports = router;
