const express = require('express');
const {
  updateSubscriberStatus,
  activateNewSubscriber,
  getSubscriberById,
  getWhatsAppConsentBySubscriberId,
  setWhatsAppConsent,
} = require('../services/db');
const { validatePhone } = require('../services/whatsapp');
const { requireAuth } = require('./auth');

const router = express.Router();

// POST /api/subscribe
router.post('/', requireAuth, async (req, res) => {
  try {
    const { phone } = req.body || {};

    if (!validatePhone(phone)) {
      return res.status(400).json({ error: 'Please enter a valid Indian mobile number with +91' });
    }

    if (phone !== req.subscriber.phone) {
      return res.status(403).json({ success: false, error: 'Phone number does not match the authenticated account.' });
    }

    if (req.subscriber.status === 'free') {
      return res.json({ success: true, message: 'Free access is already active.' });
    }

    if (req.subscriber.status !== 'new') {
      return res.status(409).json({ success: false, error: 'This account cannot be activated as free access.' });
    }

    const activated = await activateNewSubscriber(req.subscriber.id);
    if (activated) {
      return res.json({ success: true, message: 'Free access activated.' });
    }

    // A concurrent request may have activated the same account already.
    const current = await getSubscriberById(req.subscriber.id);
    if (current?.status === 'free') {
      return res.json({ success: true, message: 'Free access is already active.' });
    }
    if (current?.status !== 'new') {
      return res.status(409).json({ success: false, error: 'This account cannot be activated as free access.' });
    }

    return res.status(500).json({ success: false, error: 'Could not activate free access. Please try again.' });

  } catch (err) {
    console.error('[subscribe] POST /api/subscribe error:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// Explicit, authenticated WhatsApp consent. This does not alter subscription status.
router.get('/whatsapp/consent', requireAuth, async (req, res) => {
  try {
    const consent = await getWhatsAppConsentBySubscriberId(req.subscriber.id);
    return res.status(200).json({
      success: true,
      consent_status: consent?.consent_status || 'unknown',
    });
  } catch (err) {
    console.error('[subscribe] WhatsApp consent lookup failed:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

router.post('/whatsapp/opt-in', requireAuth, async (req, res) => {
  try {
    await setWhatsAppConsent(req.subscriber.phone, 'opted_in', 'authenticated_explicit_action');
    return res.status(200).json({ success: true, message: 'WhatsApp messages enabled.' });
  } catch (err) {
    console.error('[subscribe] WhatsApp opt-in failed:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

router.post('/whatsapp/opt-out', requireAuth, async (req, res) => {
  try {
    await setWhatsAppConsent(req.subscriber.phone, 'opted_out', 'authenticated_preference');
    return res.status(200).json({ success: true, message: 'WhatsApp messages disabled.' });
  } catch (err) {
    console.error('[subscribe] WhatsApp opt-out failed:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// POST /api/subscribe/unsubscribe — legacy account unsubscribe also records consent.
router.post('/unsubscribe', requireAuth, async (req, res) => {
  try {
    const requestedPhone = req.body?.phone || req.subscriber.phone;
    if (requestedPhone !== req.subscriber.phone) {
      return res.status(403).json({ success: false, error: 'Phone number does not match the authenticated account.' });
    }

    await setWhatsAppConsent(req.subscriber.phone, 'opted_out', 'authenticated_unsubscribe');
    const statusUpdate = await updateSubscriberStatus(req.subscriber.id, 'paused');
    if (!statusUpdate.success) {
      console.error('[subscribe] WhatsApp opt-out saved but subscription pause failed.');
      return res.status(500).json({ success: false, error: 'Messages are disabled, but account status could not be updated.' });
    }
    return res.status(200).json({ success: true, message: 'Unsubscribed successfully.' });
  } catch (err) {
    console.error('[subscribe] POST /unsubscribe error:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

module.exports = router;
