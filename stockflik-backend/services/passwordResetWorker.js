'use strict';

const {
  claimPasswordResetDelivery,
  finishPasswordResetDelivery,
  getSubscriberByPhoneStrict,
  savePasswordResetRequest,
} = require('./db');
const { sendOtp } = require('./twoFactor');

const RESET_TTL_MS = 5 * 60 * 1000;
let running = false;
let timer = null;

async function processOnePasswordResetDelivery() {
  const job = await claimPasswordResetDelivery();
  if (!job) return false;

  let result = 'failed';
  try {
    const subscriber = await getSubscriberByPhoneStrict(job.phone);
    if (!subscriber || subscriber.status === 'deleted') {
      result = 'ignored';
    } else {
      const otp = await sendOtp(job.phone.replace(/^\+/, ''));
      await savePasswordResetRequest(
        job.phone,
        subscriber.id,
        otp.sessionId,
        new Date(Date.now() + RESET_TTL_MS)
      );
      result = 'sent';
    }
  } catch {
    // Never retry a claimed delivery automatically: a provider timeout can
    // mean the SMS was delivered, and retrying could issue duplicate messages.
    console.error('[password-reset-worker] delivery processing failed.');
  }

  try {
    await finishPasswordResetDelivery(job.queue_id, result);
  } catch {
    // A stuck processing row is safer than retrying an uncertain SMS delivery.
    console.error('[password-reset-worker] delivery result could not be recorded.');
  }
  return true;
}

async function poll() {
  if (running) return;
  running = true;
  try {
    // Drain the current backlog serially. Database claims coordinate instances.
    while (await processOnePasswordResetDelivery()) { /* continue */ }
  } catch {
    console.error('[password-reset-worker] queue polling failed.');
  } finally {
    running = false;
  }
}

function startPasswordResetWorker(intervalMs = 1000) {
  if (timer) return timer;
  timer = setInterval(() => { void poll(); }, intervalMs);
  timer.unref?.();
  void poll();
  return timer;
}

module.exports = { processOnePasswordResetDelivery, startPasswordResetWorker };
