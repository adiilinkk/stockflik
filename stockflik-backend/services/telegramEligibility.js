'use strict';

function expiryIsEligible(value, now = Date.now()) {
  // Legacy rows without an expiry are intentionally treated as non-expiring.
  if (value === null || value === undefined || value === '') return true;
  if (typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) {
    return false;
  }

  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  const calendarDate = new Date(Date.UTC(year, month - 1, day));
  if (calendarDate.getUTCFullYear() !== year ||
      calendarDate.getUTCMonth() !== month - 1 ||
      calendarDate.getUTCDate() !== day) return false;
  return parsed > (now instanceof Date ? now.getTime() : Number(now));
}

function isTelegramSubscriptionEligible(subscriber, now = Date.now()) {
  if (!subscriber) return false;
  if (subscriber.status === 'free') return true;
  if (subscriber.status === 'paid') return expiryIsEligible(subscriber.subscription_expires_at, now);
  if (subscriber.status === 'trial') return expiryIsEligible(subscriber.trial_ends_at, now);
  return false;
}

function isTelegramBriefingEligible(subscriber, telegramState, now = Date.now()) {
  return isTelegramSubscriptionEligible(subscriber, now) &&
    Boolean(telegramState?.connected && telegramState?.briefing_enabled);
}

module.exports = { expiryIsEligible, isTelegramSubscriptionEligible, isTelegramBriefingEligible };
