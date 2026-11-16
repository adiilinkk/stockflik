'use strict';

const { sendToChannel, createTelegramLeaseKeeper } = require('../services/telegram');
const {
  reserveTelegramChannelDelivery,
  finishTelegramChannelDelivery,
  renewTelegramChannelDeliveryLease,
} = require('../services/db');

function formatPercent(value) {
  if (value === null || value === undefined || (typeof value !== 'number' && typeof value !== 'string') || (typeof value === 'string' && value.trim() === '')) return 'unavailable';
  const number = Number(value);
  if (!Number.isFinite(number)) return 'unavailable';
  return `${number > 0 ? '+' : ''}${number.toFixed(2)}%`;
}

function currentSourceTime(value, now = Date.now()) {
  const time = Date.parse(value || '');
  return Number.isFinite(time) && time <= now + 5 * 60_000 && now - time <= 72 * 60 * 60_000;
}

function buildPublicTelegramBriefing(marketData, date = new Date()) {
  const day = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric',
  }).format(date);
  const global = marketData?.global || {};
  const now = date.getTime();
  const rows = [
    ['S&P 500', global.sp500], ['Nasdaq', global.nasdaq], ['Nikkei', global.nikkei],
  ].filter(([, item]) => currentSourceTime(item?.as_of, now) && formatPercent(item?.change_pct) !== 'unavailable');
  if (!rows.length) return null;
  return [
    `Stockflik Public Market Brief · ${day}`,
    `Data retrieved: ${marketData?.fetched_at || 'timestamp unavailable'}`,
    '',
    'Verified global market moves (source timestamp shown):',
    ...rows.map(([name, item]) => `${name} ${formatPercent(item.change_pct)} · ${item.as_of}`),
    '',
    'General market information only. Not investment advice.',
  ].join('\n');
}

async function deliverTelegramChannelBriefing(message, idempotencyKey, dependencies = {}) {
  const reserve = dependencies.reserve || reserveTelegramChannelDelivery;
  const finish = dependencies.finish || finishTelegramChannelDelivery;
  const renew = dependencies.renew || renewTelegramChannelDeliveryLease;
  const send = dependencies.send || sendToChannel;
  const createKeeper = dependencies.createKeeper || createTelegramLeaseKeeper;
  let claim;
  let keeper;
  let result;
  try {
    claim = await reserve(idempotencyKey, message);
    if (!claim) return { status: 'already_claimed_or_complete' };
    keeper = createKeeper(claim, renew);
    result = await send(message, { shouldContinue: () => keeper?.isHealthy() === true });
    await keeper.stop();
    keeper = null;

    if (result?.success) {
      const finalized = await finish(claim.id, claim.leaseToken, 'sent', result.messageIds || (result.messageId ? [result.messageId] : []), null);
      return { status: finalized ? 'sent' : 'unknown' };
    }
    const status = result?.outcome === 'uncertain' || result?.outcome === 'partial'
      ? 'unknown' : result?.skipped ? 'skipped' : 'failed';
    const finalized = await finish(claim.id, claim.leaseToken, status, result?.messageIds || [], result?.error || 'Telegram channel delivery failed');
    return { status: finalized ? status : 'unknown', error: result?.error };
  } catch (error) {
    if (claim) {
      try {
        const status = result?.outcome === 'definite_failure' ? 'failed' : 'unknown';
        await finish(claim.id, claim.leaseToken, status, result?.messageIds || [], result?.error || 'telegram_channel_delivery_error');
        return { status, error: result?.error || 'telegram_channel_delivery_error' };
      } catch {
        console.error('[telegram-channel] Could not finalize delivery record.');
      }
    }
    console.error('[telegram-channel] Delivery could not be reserved or finalized.');
    return { status: 'failed', error: 'telegram_channel_delivery_unavailable' };
  } finally {
    if (keeper) await keeper.stop().catch(() => {});
  }
}

module.exports = { buildPublicTelegramBriefing, deliverTelegramChannelBriefing, formatPercent, currentSourceTime };
