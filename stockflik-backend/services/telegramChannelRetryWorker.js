'use strict';

const {
  claimDueTelegramChannelRetries,
  finishTelegramChannelDelivery,
  renewTelegramChannelDeliveryLease,
} = require('./db');
const { sendToChannel, createTelegramLeaseKeeper } = require('./telegram');
const { isStagingMode } = require('./stagingMode');

const DEFAULT_INTERVAL_MS = 15_000;

function createTelegramChannelRetryWorker({
  claimDue = claimDueTelegramChannelRetries,
  finish = finishTelegramChannelDelivery,
  renew = renewTelegramChannelDeliveryLease,
  send = sendToChannel,
  createKeeper = createTelegramLeaseKeeper,
  isStaging = isStagingMode,
  intervalMs = DEFAULT_INTERVAL_MS,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  logger = console,
} = {}) {
  let timer = null;
  let running = false;
  let stopped = true;

  async function processDelivery(delivery) {
    let keeper = null;
    let result = null;
    try {
      if (!delivery.messageText) {
        await finish(delivery.id, delivery.leaseToken, 'skipped', [], 'channel_retry_payload_missing');
        return { status: 'skipped' };
      }
      keeper = createKeeper({ id: delivery.id, leaseToken: delivery.leaseToken }, renew);
      result = await send(delivery.messageText, { shouldContinue: () => keeper?.isHealthy() === true });
      await keeper.stop();
      keeper = null;
      if (result?.success) {
        const completed = await finish(
          delivery.id, delivery.leaseToken, 'sent', result.messageIds || (result.messageId ? [result.messageId] : []), null
        );
        return { status: completed ? 'sent' : 'unknown' };
      }
      const status = result?.outcome === 'uncertain' || result?.outcome === 'partial'
        ? 'unknown' : result?.skipped ? 'skipped' : 'failed';
      const completed = await finish(
        delivery.id, delivery.leaseToken, status, result?.messageIds || [], result?.error || 'Telegram channel delivery failed'
      );
      return { status: completed ? status : 'unknown' };
    } catch (error) {
      try {
        await finish(delivery.id, delivery.leaseToken,
          result?.outcome === 'definite_failure' ? 'failed' : 'unknown',
          result?.messageIds || [], result?.error || 'telegram_channel_retry_error');
      } catch {
        logger.error('[telegram-channel-retry] Could not finalize channel retry.');
      }
      return { status: result?.outcome === 'definite_failure' ? 'failed' : 'unknown', error: error.message };
    } finally {
      if (keeper) await keeper.stop().catch(() => {});
    }
  }

  async function runOnce() {
    if (isStaging()) return { skipped: true, reason: 'staging' };
    if (running) return { skipped: true, reason: 'already_running' };
    running = true;
    try {
      const results = [];
      while (results.length < 5) {
        const due = await claimDue(1);
        if (!due?.length) break;
        results.push(await processDelivery(due[0]));
      }
      return { claimed: results.length, results };
    } catch (error) {
      logger.error('[telegram-channel-retry] Retry scan failed:', error.message);
      return { error: error.message };
    } finally {
      running = false;
    }
  }

  function start() {
    if (isStaging() || timer) return false;
    stopped = false;
    runOnce().catch(() => {});
    timer = setIntervalFn(() => { if (!stopped) runOnce().catch(() => {}); }, intervalMs);
    timer?.unref?.();
    return true;
  }

  function stop() {
    stopped = true;
    if (timer) clearIntervalFn(timer);
    timer = null;
  }

  return { start, stop, runOnce, processDelivery };
}

const worker = createTelegramChannelRetryWorker();
module.exports = { ...worker, createTelegramChannelRetryWorker, DEFAULT_INTERVAL_MS };
