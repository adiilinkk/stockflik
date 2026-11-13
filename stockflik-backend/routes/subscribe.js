const express = require('express');
const {
  addSubscriber,
  getSubscriberByPhone,
  updateSubscriberStatus,
} = require('../services/db');
const { validatePhone } = require('../services/whatsapp');

const router = express.Router();

// POST /api/subscribe
router.post('/', async (req, res) => {
  try {
    const { phone, name, email } = req.body;

    if (!validatePhone(phone)) {
      return res.status(400).json({ error: 'Please enter a valid Indian mobile number with +91' });
    }

    const result = await addSubscriber(phone, name, email);

    if (!result.success && result.error === 'already_subscribed') {
      return res.status(400).json({ error: 'This number is already subscribed' });
    }

    if (!result.success) {
      return res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }

    return res.status(200).json({
      success: true,
      message: 'Subscribed! Your first brief arrives tomorrow at 8:15 AM IST.',
    });
  } catch (err) {
    console.error('[subscribe] POST /api/subscribe error:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// POST /api/unsubscribe
router.post('/unsubscribe', async (req, res) => {
  try {
    const { phone } = req.body;

    const subscriber = await getSubscriberByPhone(phone);
    if (!subscriber) {
      return res.status(404).json({ error: 'Number not found' });
    }

    await updateSubscriberStatus(subscriber.id, 'paused');

    return res.status(200).json({ success: true, message: 'Unsubscribed successfully.' });
  } catch (err) {
    console.error('[subscribe] POST /api/unsubscribe error:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

module.exports = router;
