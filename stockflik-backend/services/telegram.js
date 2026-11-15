require('dotenv').config();

const { isStagingMode } = require('./stagingMode');
const db = require('./db');
const { isTelegramSubscriptionEligible } = require('./telegramEligibility');

const TELEGRAM_MESSAGE_LIMIT = 4096;
const TELEGRAM_API_ROOT = 'https://api.telegram.org';
const TELEGRAM_LEASE_RENEW_INTERVAL_MS = 60 * 1000;

function createTelegramLeaseKeeper(claim, renewLease, {
  intervalMs = TELEGRAM_LEASE_RENEW_INTERVAL_MS,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  let active = true;
  let inFlight = null;
  let renewalFailed = false;
  const timer = setIntervalFn(() => {
    if (!active || inFlight) return;
    inFlight = Promise.resolve()
      .then(() => renewLease(claim.id, claim.leaseToken))
      .then((renewed) => { if (!renewed) renewalFailed = true; })
      .catch(() => { renewalFailed = true; })
      .finally(() => { inFlight = null; });
  }, intervalMs);
  timer?.unref?.();
  return {
    isHealthy: () => !renewalFailed,
    async stop() {
      if (!active) return;
      active = false;
      clearIntervalFn(timer);
      if (inFlight) await inFlight;
    },
  };
}

function safePlainText(value) {
  return String(value ?? '')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1 ($2)')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/\*/g, '');
}

function splitTelegramMessage(value, limit = TELEGRAM_MESSAGE_LIMIT) {
  const text = safePlainText(value);
  if (!text) return [' '];
  const chars = Array.from(text);
  const chunks = [];
  while (chars.length) {
    let length = Math.min(limit, chars.length);
    if (length < chars.length) {
      const boundary = chars.slice(0, length).lastIndexOf(' ');
      if (boundary > Math.floor(limit * 0.6)) length = boundary + 1;
    }
    chunks.push(chars.splice(0, length).join(''));
  }
  return chunks;
}

function createTelegramService({ fetchImpl = global.fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), stagingCheck = isStagingMode } = {}) {
  let lastRequestAt = 0;
  async function sendMessage(chatId, message, options = {}) {
    if (stagingCheck()) return { success: false, skipped: true, outcome: 'skipped', error: 'telegram_disabled_in_staging', messageIds: [] };
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) {
      return { success: false, outcome: 'definite_failure', error: 'telegram_not_configured', messageIds: [] };
    }
    if (!fetchImpl) return { success: false, outcome: 'definite_failure', error: 'fetch_unavailable', messageIds: [] };
    if (!/^\d+$/.test(String(chatId))) return { success: false, outcome: 'definite_failure', error: 'invalid_private_chat', messageIds: [] };

    const messageIds = [];
    const chunks = splitTelegramMessage(message);
    let requestInFlight = false;
    try {
      for (let i = 0; i < chunks.length; i++) {
        if (options.beforeSend && !(await options.beforeSend())) {
          return {
            success: false,
            skipped: true,
            outcome: messageIds.length ? 'partial' : 'skipped',
            error: 'recipient_not_eligible',
            messageIds,
          };
        }
        const payload = { chat_id: String(chatId), text: chunks[i] };
        if (options.reply_markup && i === chunks.length - 1) payload.reply_markup = options.reply_markup;
        let response;
        let body;
        for (let attempt = 0; attempt < 2; attempt++) {
          const sinceLastRequest = Date.now() - lastRequestAt;
          if (lastRequestAt && sinceLastRequest < 40) await sleep(40 - sinceLastRequest);
          lastRequestAt = Date.now();
          requestInFlight = true;
          response = await fetchImpl(`${TELEGRAM_API_ROOT}/bot${token}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(15000),
          });
          requestInFlight = false;
          body = await response.json().catch(() => ({}));
          if (response.ok && body.ok) break;
          const retryAfter = Number(body?.parameters?.retry_after);
          if (Number(response.status) === 429 && attempt === 0) {
            await sleep(Math.min(Math.max(retryAfter || 1, 1), 30) * 1000);

            if (options.beforeSend && !(await options.beforeSend())) {
              return {
                success: false,
                skipped: true,
                outcome: messageIds.length ? 'partial' : 'skipped',
                error: 'recipient_not_eligible',
                messageIds,
              };
            }

            continue;
          }
          return {
            success: false,
            outcome: messageIds.length ? 'partial'
              : Number(response.status) >= 400 && Number(response.status) < 500 && body?.ok !== true
                ? 'definite_failure' : 'uncertain',
            error: `telegram_api_error_${Number(response.status) || 'unknown'}`,
            description: typeof body?.description === 'string' ? body.description.slice(0, 300) : null,
            retryAfter: Number.isFinite(retryAfter) ? retryAfter : null,
            messageIds,
          };
        }
        if (!response?.ok || !body?.ok || !body?.result?.message_id) {
          return {
            success: false,
            outcome: messageIds.length ? 'partial' : 'uncertain',
            error: 'telegram_api_invalid_response',
            messageIds,
          };
        }
        messageIds.push(String(body.result.message_id));
      }
      return { success: true, outcome: 'sent', messageId: messageIds[0] || null, messageIds };
    } catch (error) {
      return {
        success: false,
        outcome: requestInFlight || messageIds.length ? 'uncertain' : 'definite_failure',
        error: error.name === 'TimeoutError' || error.name === 'AbortError' ? 'telegram_timeout' : 'telegram_transport_error',
        messageIds,
      };
    }
  }

  async function sendToSubscriber(subscriberId, message, options = {}) {
    const purpose = options.purpose || 'daily_briefing';
    const checkEligibility = async () => {
      const [subscriber, recipient] = await Promise.all([
        db.getSubscriberById(subscriberId), db.getTelegramRecipient(subscriberId),
      ]);
      if (!subscriber || subscriber.status === 'deleted' || !recipient?.connected || !recipient.briefing_enabled) return false;
      if (!['daily_briefing', 'admin_custom'].includes(purpose) || !isTelegramSubscriptionEligible(subscriber, Date.now())) return false;
      return recipient;
    };
    try {
      const recipient = await checkEligibility();
      if (!recipient) return { success: false, skipped: true, outcome: 'skipped', error: 'recipient_not_eligible', messageIds: [] };
      return await sendMessage(recipient.chat_id, message, {
        ...options,
        beforeSend: async () => Boolean(await checkEligibility()) &&
          (typeof options.shouldContinue !== 'function' || Boolean(await options.shouldContinue())),
      });
    } catch (error) {
      return { success: false, outcome: 'definite_failure', error: 'eligibility_check_failed', messageIds: [] };
    }
  }

  return { sendMessage, sendToSubscriber };
}

const service = createTelegramService();
module.exports = {
  ...service,
  createTelegramService,
  createTelegramLeaseKeeper,
  splitTelegramMessage,
  safePlainText,
  TELEGRAM_MESSAGE_LIMIT,
  TELEGRAM_LEASE_RENEW_INTERVAL_MS,
};
