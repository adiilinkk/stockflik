'use strict';

const crypto = require('crypto');
const express = require('express');
const { logWebhook, setWhatsAppConsent } = require('../services/db');
const { normalizeWhatsAppPhone } = require('../services/whatsapp');

const router = express.Router();

const OPT_OUT_KEYWORDS = new Set(['STOP', 'STOPALL', 'STOP ALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT']);
const OPT_IN_KEYWORDS = new Set(['START', 'UNSTOP', 'SUBSCRIBE']);

function isValidMetaSignature(req) {
  const secret = process.env.WHATSAPP_APP_SECRET || process.env.META_APP_SECRET;
  if (!secret || !Buffer.isBuffer(req.rawBody)) return false;

  const supplied = String(req.headers['x-hub-signature-256'] || '');
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex')}`;
  const suppliedBuffer = Buffer.from(supplied);
  const expectedBuffer = Buffer.from(expected);
  return suppliedBuffer.length === expectedBuffer.length
    && crypto.timingSafeEqual(suppliedBuffer, expectedBuffer);
}

function parseConsentKeyword(message) {
  if (message?.type !== 'text' || typeof message.text?.body !== 'string') return null;
  const keyword = message.text.body.trim().toUpperCase().replace(/[.!?]+$/, '').trim();
  if (OPT_OUT_KEYWORDS.has(keyword)) return 'opted_out';
  if (OPT_IN_KEYWORDS.has(keyword)) return 'opted_in';
  return null;
}

function eventTimestamp(message) {
  const rawTimestamp = message?.timestamp;
  if (!/^\d+$/.test(String(rawTimestamp ?? ''))) return null;
  const seconds = Number(rawTimestamp);
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return null;
  const milliseconds = seconds * 1000;
  if (!Number.isSafeInteger(milliseconds)) return null;
  const timestamp = new Date(milliseconds);
  return Number.isFinite(timestamp.getTime()) ? timestamp : null;
}

// GET /webhook — Meta verification handshake
router.get('/', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const verifyToken = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;

  if (verifyToken && mode === 'subscribe' && token === verifyToken) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// Consent changes are persisted before acknowledgment. Signature validation
// authenticates the sender; the SQL event key makes Meta retries idempotent.
router.post('/', async (req, res) => {
  if (!isValidMetaSignature(req)) return res.sendStatus(401);

  try {
    const body = req.body;
    for (const entry of body?.entry || []) {
      for (const change of entry?.changes || []) {
        const value = change?.value;
        if (!value) continue;

        for (const status of value.statuses || []) {
          await logWebhook(status.id, status.recipient_id, 'status_update', status.status, body);
        }

        for (const message of value.messages || []) {
          const consentStatus = parseConsentKeyword(message);
          if (consentStatus) {
            const phone = normalizeWhatsAppPhone(message.from);
            const occurredAt = eventTimestamp(message);
            const messageId = String(message.id || '').trim();
            if (phone && messageId && occurredAt) {
              const keyword = String(message.text.body).trim().toUpperCase().replace(/[.!?]+$/, '').trim();
              await setWhatsAppConsent(
                phone,
                consentStatus,
                `whatsapp:${keyword}`,
                messageId,
                occurredAt
              );
            } else {
              console.warn('[webhook] Ignoring malformed WhatsApp consent event.');
            }
          }

          await logWebhook(message.id, message.from, 'incoming_message', message.type, body);
        }
      }
    }

    return res.sendStatus(200);
  } catch (err) {
    console.error('[webhook] WhatsApp webhook processing failed:', err.message);
    return res.sendStatus(500);
  }
});

module.exports = { router, isValidMetaSignature, parseConsentKeyword, eventTimestamp };
