require('dotenv').config();

const axios = require('axios');

const BASE_URL = `https://graph.facebook.com/v19.0/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`;

const headers = {
  'Authorization': `Bearer ${process.env.WHATSAPP_TOKEN}`,
  'Content-Type':  'application/json',
};

// ── Privacy helper ────────────────────────────────────────────────────────────

function maskPhone(phone) {
  const s = String(phone);
  return `****${s.slice(-4)}`;
}

// ── 1. sendTemplateMessage ────────────────────────────────────────────────────

async function sendTemplateMessage(phone, messageText, templateName) {
  const template = templateName || process.env.TEMPLATE_NAME || 'daily_market_brief';

  console.log(`[whatsapp] sendTemplateMessage → ${maskPhone(phone)} | template: ${template}`);

  try {
    const payload = {
      messaging_product: 'whatsapp',
      to: phone,
      type: 'template',
      template: {
        name:     template,
        language: { code: 'en' },
        components: [
          {
            type:       'body',
            parameters: [{ type: 'text', text: messageText }],
          },
        ],
      },
    };

    const response = await axios.post(BASE_URL, payload, { headers });
    const messageId = response.data?.messages?.[0]?.id || null;

    console.log(`[whatsapp] sendTemplateMessage ✓ ${maskPhone(phone)} | messageId: ${messageId}`);
    return { success: true, messageId };

  } catch (err) {
    const errorMessage = err.response?.data
      ? JSON.stringify(err.response.data)
      : err.message;

    console.error(`[whatsapp] sendTemplateMessage ✗ ${maskPhone(phone)} | error: ${errorMessage}`);
    return { success: false, error: errorMessage };
  }
}

// ── 2. sendTextMessage ────────────────────────────────────────────────────────

async function sendTextMessage(phone, messageText) {
  console.log(`[whatsapp] sendTextMessage → ${maskPhone(phone)}`);

  try {
    const payload = {
      messaging_product: 'whatsapp',
      to:   phone,
      type: 'text',
      text: { body: messageText },
    };

    const response = await axios.post(BASE_URL, payload, { headers });
    const messageId = response.data?.messages?.[0]?.id || null;

    console.log(`[whatsapp] sendTextMessage ✓ ${maskPhone(phone)} | messageId: ${messageId}`);
    return { success: true, messageId };

  } catch (err) {
    const errorMessage = err.response?.data
      ? JSON.stringify(err.response.data)
      : err.message;

    console.error(`[whatsapp] sendTextMessage ✗ ${maskPhone(phone)} | error: ${errorMessage}`);
    return { success: false, error: errorMessage };
  }
}

// ── 3. sleep ──────────────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── 4. validatePhone ──────────────────────────────────────────────────────────

function validatePhone(phone) {
  // +91 followed by a digit in [6-9], then exactly 9 more digits
  return /^\+91[6-9]\d{9}$/.test(String(phone));
}

module.exports = {
  sendTemplateMessage,
  sendTextMessage,
  sleep,
  validatePhone,
};
