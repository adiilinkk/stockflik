const express = require('express');
const crypto = require('crypto');
const { requireAuth } = require('./auth');
const db = require('../services/db');
const telegram = require('../services/telegram');

const router = express.Router();
const TOKEN_TTL_MS = 10 * 60 * 1000;

function createLinkCredentials(subscriberId, now = Date.now()) {
  const token = crypto.randomBytes(32).toString('base64url');
  return {
    token,
    tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
    expiresAt: new Date(now + TOKEN_TTL_MS).toISOString(),
    subscriberId,
  };
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function validWebhookSecret(secret) {
  return typeof secret === 'string' && /^[A-Za-z0-9_-]{32,256}$/.test(secret);
}

function validId(value) {
  return (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) ||
    (typeof value === 'string' && /^\d{1,20}$/.test(value));
}

function validPrivateMessage(message) {
  return message && message.chat?.type === 'private' && validId(message.chat.id) &&
    validId(message.from?.id) && typeof message.text === 'string' && message.text.length <= 512;
}

async function reply(chatId, text, options) {
  return telegram.sendMessage(chatId, text, options);
}

router.post('/link', requireAuth, async (req, res) => {
  const username = String(process.env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, '');
  if (!/^[A-Za-z0-9_]{5,32}$/.test(username)) {
    return res.status(503).json({ success: false, error: 'Telegram connection is not configured.' });
  }
  try {
    const credentials = createLinkCredentials(req.subscriber.id);
    await db.createTelegramLinkToken(credentials.tokenHash, credentials.subscriberId, credentials.expiresAt);
    return res.json({ success: true, deep_link: `https://t.me/${username}?start=${credentials.token}`, expires_in_seconds: 600 });
  } catch (error) {
    console.error('[telegram] link token creation failed');
    return res.status(500).json({ success: false, error: 'Could not create a Telegram connection link.' });
  }
});

router.get('/preferences', requireAuth, async (req, res) => {
  try {
    const state = await db.getTelegramState(req.subscriber.id);
    return res.json({ success: true, ...state });
  } catch (error) {
    console.error('[telegram] preferences lookup failed');
    return res.status(500).json({ success: false, error: 'Could not load Telegram preferences.' });
  }
});

router.post('/preferences/:action', requireAuth, async (req, res) => {
  const action = req.params.action;
  if (!['activate', 'pause', 'resume', 'disconnect'].includes(action)) {
    return res.status(400).json({ success: false, error: 'Invalid Telegram preference action.' });
  }
  try {
    const result = await db.setTelegramPreference(req.subscriber.id, action);
    if (result === 'unlinked') return res.status(409).json({ success: false, error: 'Connect Telegram first.' });
    if (result !== 'updated') return res.status(400).json({ success: false, error: 'Could not update Telegram preferences.' });
    return res.json({ success: true, state: await db.getTelegramState(req.subscriber.id) });
  } catch (error) {
    console.error('[telegram] preference update failed');
    return res.status(500).json({ success: false, error: 'Could not update Telegram preferences.' });
  }
});

router.post('/webhook', async (req, res) => {
  const configuredSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!validWebhookSecret(configuredSecret) || !safeEqual(req.get('X-Telegram-Bot-Api-Secret-Token'), configuredSecret)) {
    return res.status(401).json({ success: false });
  }
  const update = req.body;
  if (!update || !validId(update.update_id)) return res.status(400).json({ success: false });
  try {
    if (update.callback_query) {
      const callback = update.callback_query;
      if (!validId(callback.from?.id) || callback.message?.chat?.type !== 'private' ||
          !validId(callback.message?.chat?.id) || callback.data !== 'briefing_activate') {
        return res.status(200).json({ success: true });
      }
      const outcome = await db.processTelegramCommand(update.update_id, callback.from.id,
        callback.message.chat.id, 'activate');
      if (outcome !== 'duplicate') {
        const message = outcome === 'processed'
          ? 'Daily market briefings are now enabled. Send /stop to pause or /disconnect to unlink.'
          : 'This Telegram chat is not connected. Connect it from your Stockflik account portal.';
        await reply(callback.message.chat.id, message);
      }
      return res.json({ success: true });
    }

    const message = update.message;
    if (!validPrivateMessage(message)) return res.status(200).json({ success: true });
    const match = message.text.trim().match(/^\/(start|stop|resume|help|disconnect)(?:@([A-Za-z0-9_]+))?(?:\s+([^\s]+))?$/i);
    if (!match) return res.status(200).json({ success: true });
    const command = match[1].toLowerCase();
    const arg = match[3] || null;

    if (command === 'start' && arg) {
      if (!/^[A-Za-z0-9_-]{30,64}$/.test(arg)) {
        const duplicateCheck = await db.processTelegramCommand(update.update_id, message.from.id, message.chat.id, 'help');
        if (duplicateCheck !== 'duplicate') {
          await reply(message.chat.id, 'That connection link is invalid or expired. Create a new link from your Stockflik account portal.');
        }
        return res.json({ success: true });
      }
      const hash = crypto.createHash('sha256').update(arg).digest('hex');
      const result = await db.consumeTelegramLinkToken(update.update_id, hash, message.from.id, message.chat.id);
      if (result !== 'duplicate') {
        const response = result === 'linked'
          ? 'Telegram is connected to your Stockflik account. Daily briefings are off until you explicitly enable them.'
          : 'That connection link is invalid, expired, or already used. Create a new one from your Stockflik account portal.';
        await reply(message.chat.id, response, result === 'linked' ? {
          reply_markup: { inline_keyboard: [[{ text: 'Enable daily briefings', callback_data: 'briefing_activate' }]] },
        } : undefined);
      }
      return res.json({ success: true });
    }

    const action = command === 'stop' ? 'stop' : command === 'resume' ? 'resume' :
      command === 'disconnect' ? 'disconnect' : 'help';
    const outcome = await db.processTelegramCommand(update.update_id, message.from.id, message.chat.id, action);
    if (outcome !== 'duplicate') {
      const response = outcome === 'unlinked'
        ? 'Connect Telegram from your Stockflik account portal to manage daily briefings.'
        : action === 'stop' ? 'Daily briefings are paused. Send /resume when you want them again.'
          : action === 'resume' ? 'Daily briefings are enabled.'
            : action === 'disconnect' ? 'Telegram has been disconnected from Stockflik.'
              : 'Commands: /resume enables daily briefings, /stop pauses them, /disconnect unlinks Telegram. You can also manage preferences in your Stockflik account portal.';
      await reply(message.chat.id, response);
    }
    return res.json({ success: true });
  } catch (error) {
    console.error('[telegram] webhook processing failed');
    return res.status(500).json({ success: false });
  }
});

module.exports = { router, safeEqual, validWebhookSecret, validId, validPrivateMessage, createLinkCredentials, TOKEN_TTL_MS };
