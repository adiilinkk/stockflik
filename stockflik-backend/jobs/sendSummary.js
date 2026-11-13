const { fetchMarketData }                          = require('../services/marketData');
const { generateMarketSummary, generateFreeMessage } = require('../services/gemini');
const { sendTemplateMessage, sleep }               = require('../services/whatsapp');
const {
  getAllActiveSubscribers,
  updateSubscriberSent,
  updateSubscriberStatus,
  logMessage,
  getConfig,
} = require('../services/db');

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
      `Questions? Reply HELP`
    );
  }
  return '';
}

function freeTierFooter(summaryCount, freeCap) {
  const used = (summaryCount ?? 0) + 1; // count this send
  return `\n\n📊 ${used} of ${freeCap} free briefs used · Full intelligence at stockflik.com`;
}

const FREE_TIER_EXHAUSTED_MESSAGE =
  `📈 *Stockflik — Free Trial Complete*\n\n` +
  `You've received all 10 free briefs.\n\n` +
  `Today's market moved — but you missed the brief.\n\n` +
  `Upgrade for ₹100/month to never miss another morning.\n` +
  `👉 stockflik.com\n\n` +
  `Reply STOP to stop messages.`;

// ── runMorningSummary ─────────────────────────────────────────────────────────

async function runMorningSummary() {
  try {
    console.log('STOCKFLIK: Morning summary job started at', new Date().toISOString());

    const config = await getConfig();

    const marketData = await fetchMarketData();
    if (!marketData || !marketData.nifty) {
      console.log('STOCKFLIK: Market data fetch failed — aborting job');
      return { success: false, reason: 'market_data_failed' };
    }

    // Pre-generate both message variants once per run.
    const [premiumMessage, freeMessage] = await Promise.all([
      generateMarketSummary(marketData),
      generateFreeMessage(marketData),
    ]);

    if (!premiumMessage || premiumMessage.trim() === '') {
      console.log('STOCKFLIK: Premium message generation failed — aborting job');
      return { success: false, reason: 'generation_failed' };
    }

    console.log('STOCKFLIK: Generated premium message:\n', premiumMessage);
    console.log('STOCKFLIK: Generated free-tier teaser:\n', freeMessage);

    const allSubscribers = await getAllActiveSubscribers();

    const freeCap = parseInt(config.free_summary_count, 10) || 10;
    const now     = new Date();

    let sent     = 0;
    let failed   = 0;
    let skipped  = 0;

    for (const subscriber of allSubscribers) {
      let outgoingMessage = null;
      let statusUpdate    = null;

      if (subscriber.status === 'paid') {
        if (
          subscriber.subscription_expires_at &&
          new Date(subscriber.subscription_expires_at) <= now
        ) {
          skipped++;
          continue;
        }
        outgoingMessage = premiumMessage;
      } else if (subscriber.status === 'trial') {
        const daysLeft = daysUntil(subscriber.trial_ends_at);
        if (daysLeft != null && daysLeft < 0) {
          // Trial already over — webhook will flip them, but skip today.
          skipped++;
          continue;
        }
        outgoingMessage = premiumMessage + trialFooter(daysLeft);
      } else if (subscriber.status === 'free') {
        const count = subscriber.summary_count ?? 0;
        if (count < freeCap) {
          outgoingMessage = freeMessage + freeTierFooter(count, freeCap);
        } else {
          outgoingMessage = FREE_TIER_EXHAUSTED_MESSAGE;
          statusUpdate    = 'paused';
        }
      } else {
        skipped++;
        continue;
      }

      const result = await sendTemplateMessage(
        subscriber.phone,
        outgoingMessage,
        config.template_name
      );

      if (result.success) {
        await updateSubscriberSent(subscriber.id, subscriber.summary_count ?? 0);
        await logMessage(
          subscriber.id,
          subscriber.phone,
          outgoingMessage,
          'sent',
          result.messageId,
          null
        );
        sent++;

        if (statusUpdate) {
          await updateSubscriberStatus(subscriber.id, statusUpdate);
        }
      } else {
        await logMessage(
          subscriber.id,
          subscriber.phone,
          outgoingMessage,
          'failed',
          null,
          result.error
        );
        failed++;
      }

      await sleep(600);
    }

    console.log(
      `STOCKFLIK: Job complete. Sent: ${sent}, Failed: ${failed}, Skipped: ${skipped}`
    );
    return { success: true, sent, failed, skipped, total: allSubscribers.length };
  } catch (err) {
    console.error('STOCKFLIK: Unexpected error in runMorningSummary:', err.message);
    return { success: false, reason: err.message };
  }
}

module.exports = { runMorningSummary };
