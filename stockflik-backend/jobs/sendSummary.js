const { fetchMarketData }                          = require('../services/marketData');
const { generateMarketSummary, generateFreeMessage } = require('../services/gemini');
const { sendToSubscriber, createTelegramLeaseKeeper } = require('../services/telegram');
const {
  getAllActiveSubscribers,
  getTelegramRecipients,
  reserveTelegramDelivery,
  finishTelegramDelivery,
  renewTelegramDeliveryLease,
  completeTelegramSummaryDelivery,
  logTelegramDelivery,
  getConfig,
} = require('../services/db');
const { isTelegramBriefingEligible } = require('../services/telegramEligibility');
const { buildPublicTelegramBriefing, deliverTelegramChannelBriefing } = require('./telegramChannelSummary');

const MS_PER_DAY = 24 * 60 * 60 * 1000;

// Days remaining (rounded up) until `target`. Negative means past.
function daysUntil(target) {
  if (!target) return null;
  const diffMs = new Date(target).getTime() - Date.now();
  return Math.ceil(diffMs / MS_PER_DAY);
}

// Trial copy appended to the full premium message based on time left.
function trialFooter(daysRemaining) {
  if (daysRemaining == null) return '';
  if (daysRemaining <= 1) {
    return (
      `\n\n📅 *Last free brief tomorrow*\n` +
      `Your ₹1,200/year plan starts after tomorrow. Cancel anytime at stockflik.com/account`
    );
  }
  if (daysRemaining <= 3) {
    return (
      `\n\n⏰ *Trial ending soon*\n` +
      `You have ${daysRemaining} days left. Your plan continues automatically — no action needed.\n` +
      `Questions? Send /help`
    );
  }
  return '';
}

function freeTierFooter(summaryCount, freeCap) {
  const used = (summaryCount ?? 0) + 1; // count this send
  return `\n\n📊 ${used} of ${freeCap} free briefs used · Full intelligence at stockflik.com`;
}

function isTelegramSummaryEligible(subscriber, telegramState, now = new Date()) {
  return isTelegramBriefingEligible(subscriber, telegramState, now);
}

function istBriefingKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const scheduledTelegramRetries = new Map();

function scheduleTelegramSummaryRetry(key, attemptNumber, callback, setTimer = setTimeout) {
  if (attemptNumber >= 3 || scheduledTelegramRetries.has(key)) return false;
  const delayMs = (attemptNumber === 1 ? 60_000 : 300_000) + 5_000;
  const timer = setTimer(() => {
    scheduledTelegramRetries.delete(key);
    Promise.resolve(callback()).catch(() => {
      console.error('[summary] Scheduled Telegram retry failed.');
    });
  }, delayMs);
  timer?.unref?.();
  scheduledTelegramRetries.set(key, timer);
  return true;
}

async function deliverTelegramBriefing(subscriber, message, idempotencyKey, postSendStatus, scheduleRetry = scheduleTelegramSummaryRetry) {
  let claim = null;
  let result = null;
  let sendStarted = false;
  let keeper = null;
  try {
    claim = await reserveTelegramDelivery(subscriber.id, 'daily_briefing', idempotencyKey, message, postSendStatus || null);
    if (!claim) return { status: 'busy_or_terminal' };

    keeper = createTelegramLeaseKeeper(claim, renewTelegramDeliveryLease);
    sendStarted = true;
    result = await sendToSubscriber(subscriber.id, message, {
      purpose: 'daily_briefing',
      shouldContinue: () => keeper?.isHealthy() === true,
    });
    await keeper.stop();
    keeper = null;

    if (result?.success) {
      const finalized = await completeTelegramSummaryDelivery(
        claim.id, claim.leaseToken, result.messageIds || (result.messageId ? [result.messageId] : []), postSendStatus || null
      );
      if (!finalized) return { status: 'unknown', error: 'atomic_summary_finalization_failed' };
      return { status: 'sent' };
    }

    const outcome = result?.outcome === 'uncertain' || result?.outcome === 'partial' ? 'unknown'
      : result?.skipped ? 'skipped' : 'failed';
    const finalized = await finishTelegramDelivery(
      claim.id, claim.leaseToken, outcome, result?.messageIds || [], result?.error || 'Telegram delivery failed'
    );
    if (outcome === 'failed' && finalized && claim.attemptNumber < 3) {
      scheduleRetry(`${subscriber.id}:${idempotencyKey}`, claim.attemptNumber, () =>
        deliverTelegramBriefing(subscriber, message, idempotencyKey, postSendStatus, scheduleRetry)
      );
    }
    return { status: finalized ? outcome : 'unknown', error: result?.error };
  } catch (error) {
    if (!claim) {
      try { await logTelegramDelivery(subscriber.id, 'daily_briefing', 'failed', 'Telegram delivery reservation failed'); } catch {}
      return { status: 'failed', error: 'delivery_reservation_failed' };
    }

    const outcome = result?.outcome === 'definite_failure' && sendStarted ? 'failed' : 'unknown';
    try {
      const finalized = await finishTelegramDelivery(
        claim.id, claim.leaseToken, outcome, result?.messageIds || [],
        result?.error || 'Telegram delivery processing outcome uncertain'
      );
      if (outcome === 'failed' && finalized && claim.attemptNumber < 3) {
        scheduleRetry(`${subscriber.id}:${idempotencyKey}`, claim.attemptNumber, () =>
          deliverTelegramBriefing(subscriber, message, idempotencyKey, postSendStatus, scheduleRetry)
        );
      }
    } catch {
      console.error('[summary] Could not finalize Telegram delivery attempt.');
    }
    return { status: outcome, error: error.message };
  } finally {
    if (keeper) await keeper.stop().catch(() => {});
  }
}

const FREE_TIER_EXHAUSTED_MESSAGE =
  `📈 *Stockflik — Free Trial Complete*\n\n` +
  `You've received all 10 free briefs.\n\n` +
  `Today's market moved — but you missed the brief.\n\n` +
  `Upgrade for ₹100/month to never miss another morning.\n` +
  `👉 stockflik.com\n\n` +
  `Send /stop to pause Telegram briefings.`;

// ── runMorningSummary ─────────────────────────────────────────────────────────

async function runMorningSummary({ scheduleRetry = scheduleTelegramSummaryRetry } = {}) {
  try {
    console.log('STOCKFLIK: Morning summary job started at', new Date().toISOString());

    const marketData = await fetchMarketData();
    if (!marketData || !marketData.nifty) {
      console.log('STOCKFLIK: Market data fetch failed — aborting job');
      return { success: false, reason: 'market_data_failed' };
    }

    // Start the public path before private AI generation. It consumes only the
    // fetched market data and does not depend on private report generation.
    const now = new Date();
    const channelPromise = (async () => {
      if (!String(process.env.TELEGRAM_CHANNEL_ID || '').trim()) return { status: 'disabled', reason: 'channel_not_configured' };
      try {
        const publicMessage = buildPublicTelegramBriefing(marketData, now);
        return publicMessage
          ? await deliverTelegramChannelBriefing(publicMessage, `weekday-channel-brief:${istBriefingKey(now)}`)
          : { status: 'skipped', reason: 'no_fresh_verified_public_market_data' };
      } catch {
        console.error('[summary] Telegram channel delivery failed independently.');
        return { status: 'failed', error: 'telegram_channel_delivery_unavailable' };
      }
    })();

    // Private variants are generated independently of channel content.
    const generated = await Promise.allSettled([
      generateMarketSummary(marketData),
      generateFreeMessage(marketData),
    ]);
    const reportResult = (entry) => {
      if (entry.status !== 'fulfilled') return { status: 'failed', message: null };
      // Keep string results accepted for legacy injected implementations/tests.
      if (typeof entry.value === 'string') return { status: 'complete', message: entry.value };
      return {
        status: entry.value?.status === 'complete' ? 'complete' : entry.value?.message ? 'degraded' : 'failed',
        message: typeof entry.value?.message === 'string' ? entry.value.message : null,
      };
    };
    const premiumReport = reportResult(generated[0]);
    const freeReport = reportResult(generated[1]);
    const premiumMessage = premiumReport.message;
    const freeMessage = freeReport.message;

    if (premiumMessage) console.log('STOCKFLIK: Generated premium message.');
    if (freeMessage) console.log('STOCKFLIK: Generated free-tier teaser.');

    const channelResult = await channelPromise;

    let config;
    try {
      config = await getConfig();
    } catch (error) {
      console.error('[summary] Private briefing configuration unavailable after channel attempt.');
      return { success: false, reason: 'private_configuration_unavailable', channel: channelResult };
    }

    const allSubscribers = await getAllActiveSubscribers();
    const telegramRows = await getTelegramRecipients(allSubscribers.map((subscriber) => subscriber.id));
    const telegramBySubscriber = new Map(telegramRows.map((row) => [row.subscriber_id, row]));

    const freeCap = parseInt(config.free_summary_count, 10) || 10;
    const eligibleSubscribers = allSubscribers.filter((subscriber) =>
      isTelegramSummaryEligible(subscriber, telegramBySubscriber.get(subscriber.id), now)
    );

    let sent     = 0;
    let failed   = 0;
    let skipped  = allSubscribers.length - eligibleSubscribers.length;

    for (const subscriber of eligibleSubscribers) {
      let outgoingMessage = null;
      let statusUpdate    = null;

      if (subscriber.status === 'paid') {
        outgoingMessage = premiumMessage;
      } else if (subscriber.status === 'trial') {
        const daysLeft = daysUntil(subscriber.trial_ends_at);
        outgoingMessage = premiumMessage ? premiumMessage + trialFooter(daysLeft) : null;
      } else if (subscriber.status === 'free') {
        const count = subscriber.summary_count ?? 0;
        if (count < freeCap) {
          outgoingMessage = freeMessage ? freeMessage + freeTierFooter(count, freeCap) : null;
        } else {
          outgoingMessage = FREE_TIER_EXHAUSTED_MESSAGE;
          statusUpdate    = 'paused';
        }
      } else {
        skipped++;
        continue;
      }

      if (!outgoingMessage || !outgoingMessage.trim()) {
        // This subscriber was eligible, but no trustworthy report could be
        // generated; count it as a failure and leave delivery/idempotency untouched.
        failed++;
        continue;
      }

      const deliveryKey = `weekday-brief:${istBriefingKey(now)}`;
      const result = await deliverTelegramBriefing(
        subscriber,
        outgoingMessage,
        deliveryKey,
        statusUpdate,
        scheduleRetry
      );
      if (result.status === 'sent') sent++;
      else if (result.status === 'skipped' || result.status === 'busy_or_terminal') skipped++;
      else failed++;
      await wait(600).catch(() => {});
    }

    console.log(
      `STOCKFLIK: Job complete. Sent: ${sent}, Failed: ${failed}, Skipped: ${skipped}`
    );
    return { success: true, sent, failed, skipped, total: allSubscribers.length, eligible: eligibleSubscribers.length, channel: channelResult,
      reportQuality: { premium: premiumReport.status, free: freeReport.status } };
  } catch (err) {
    console.error('STOCKFLIK: Unexpected error in runMorningSummary:', err.message);
    return { success: false, reason: err.message };
  }
}

module.exports = {
  runMorningSummary,
  isTelegramSummaryEligible,
  istBriefingKey,
  deliverTelegramBriefing,
  scheduleTelegramSummaryRetry,
  scheduledTelegramRetries,
};
