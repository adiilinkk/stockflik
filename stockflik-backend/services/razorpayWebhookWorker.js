'use strict';

const db = require('./db');

let running = false;
let timer = null;
let wakeQueued = false;

async function drain({ claim = db.claimRazorpayWebhookEvents, finish = db.finishRazorpayWebhookEvent,
  renew = db.renewRazorpayWebhookEvent,
  process = (payload, eventId) => require('../routes/payment').processWebhookPayload(payload, eventId), logger = console } = {}) {
  if (running) { wakeQueued = true; return 0; }
  running = true;
  let handled = 0;
  try {
    do {
      wakeQueued = false;
      // Claim one at a time: batch claims would start their leases while they
      // wait behind earlier events in this sequential worker.
      const events = await claim(1);
      for (const event of events) {
        const leaseTimer = renew ? setInterval(() => renew(event.id, event.claim_token).catch((error) => {
          logger.error('[razorpay-webhook] lease renewal failed:', String(error?.message || '').slice(0, 300));
        }), 30_000) : null;
        leaseTimer?.unref?.();
        try {
          await process(event.payload, event.provider_event_id);
          await finish(event.id, 'completed', null, event.claim_token);
        } catch (error) {
          // Provider exception messages can embed payment data. Persist only a
          // bounded machine-readable class/code, never event or provider text.
          const code = String(error?.code || error?.name || 'processing_error').replace(/[^a-zA-Z0-9_.:-]/g, '').slice(0, 80);
          const message = `${code}: processing attempt failed`;
          logger.error('[razorpay-webhook] event processing failed:', message);
          try { await finish(event.id, 'failed', message, event.claim_token); }
          catch (finishError) { logger.error('[razorpay-webhook] could not persist failure state:', String(finishError?.message || '').slice(0, 300)); }
        } finally {
          if (leaseTimer) clearInterval(leaseTimer);
        }
        handled++;
      }
    } while (wakeQueued);
  } catch (error) {
    logger.error('[razorpay-webhook] queue poll failed:', String(error?.message || '').slice(0, 300));
  } finally {
    running = false;
  }
  return handled;
}

function wake() {
  wakeQueued = true;
  if (!running) setImmediate(() => drain());
}

function start({ intervalMs = 5000 } = {}) {
  if (timer) return;
  timer = setInterval(() => drain(), intervalMs);
  timer.unref?.();
  wake();
}

function stop() { if (timer) clearInterval(timer); timer = null; }

module.exports = { drain, start, stop, wake };
