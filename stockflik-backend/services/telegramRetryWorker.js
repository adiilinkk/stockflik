'use strict';

const {
  claimDueTelegramRetries,
  finishTelegramDelivery,
  renewTelegramDeliveryLease,
  completeTelegramSummaryDelivery,
} = require('./db');
const { sendToSubscriber, createTelegramLeaseKeeper } = require('./telegram');
const { isStagingMode } = require('./stagingMode');

const DEFAULT_INTERVAL_MS = 15_000;
const DEFAULT_BATCH_SIZE = 25;

function createTelegramRetryWorker({
  claimDue = claimDueTelegramRetries,
  finish = finishTelegramDelivery,
  renew = renewTelegramDeliveryLease,
  complete = completeTelegramSummaryDelivery,
  send = sendToSubscriber,
  createKeeper = createTelegramLeaseKeeper,
  isStaging = isStagingMode,
  intervalMs = DEFAULT_INTERVAL_MS,
  batchSize = DEFAULT_BATCH_SIZE,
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
      if (!delivery.messageText || !delivery.subscriberId) {
        await finish(delivery.id, delivery.leaseToken, 'skipped', [], 'retry_payload_missing');
        return { status: 'skipped' };
      }
      keeper = createKeeper(
        { id: delivery.id, leaseToken: delivery.leaseToken },
        renew
      );
      result = await send(delivery.subscriberId, delivery.messageText, {
        purpose: 'daily_briefing',
        shouldContinue: () => keeper?.isHealthy() === true,
      });
      await keeper.stop();
      keeper = null;

      if (result?.success) {
        const finalized = await complete(
          delivery.id,
          delivery.leaseToken,
          result.messageIds || (result.messageId ? [result.messageId] : []),
          delivery.postSendStatus || null
        );
        return { status: finalized ? 'sent' : 'unknown' };
      }

      const outcome = result?.outcome === 'uncertain' || result?.outcome === 'partial'
        ? 'unknown'
        : result?.skipped ? 'skipped' : 'failed';
      const finalized = await finish(
        delivery.id,
        delivery.leaseToken,
        outcome,
        result?.messageIds || [],
        result?.error || 'Telegram retry failed'
      );
      return { status: finalized ? outcome : 'unknown' };
    } catch (error) {
      const outcome = result?.outcome === 'definite_failure' ? 'failed' : 'unknown';
      try {
        await finish(
          delivery.id,
          delivery.leaseToken,
          outcome,
          result?.messageIds || [],
          result?.error || 'telegram_retry_worker_error'
        );
      } catch {
        logger.error('[telegram-retry] Could not finalize claimed retry.');
      }
      return { status: outcome, error: error.message };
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
      // Claim one row at a time so every lease keeper starts immediately;
      // batch-claiming rows and processing sequentially could let later leases expire.
      while (results.length < batchSize) {
        const due = await claimDue(1);
        const delivery = due?.[0];
        if (!delivery) break;
        results.push(await processDelivery(delivery));
      }
      return { claimed: results.length, results };
    } catch (error) {
      logger.error('[telegram-retry] Retry scan failed:', error.message);
      return { error: error.message };
    } finally {
      running = false;
    }
  }

  function start() {
    if (isStaging() || timer) return false;
    stopped = false;
    // Run immediately on startup so work missed during a restart is recovered.
    runOnce().catch(() => {});
    timer = setIntervalFn(() => {
      if (!stopped) runOnce().catch(() => {});
    }, intervalMs);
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

const worker = createTelegramRetryWorker();
module.exports = {
  ...worker,
  createTelegramRetryWorker,
  DEFAULT_INTERVAL_MS,
  DEFAULT_BATCH_SIZE,
};
