'use strict';

function validatePhone(phone) {
  return /^\+91[6-9]\d{9}$/.test(String(phone));
}

function isWhatsAppRecipientEligible(subscriber, consent, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const purpose = options.purpose || 'summary';

  if (!subscriber || !validatePhone(subscriber.phone)) return false;
  if (consent?.consent_status !== 'opted_in' || !consent.consent_source || !consent.consent_at) return false;

  const consentAt = Date.parse(consent.consent_at);
  const optedOutAt = consent.opt_out_at ? Date.parse(consent.opt_out_at) : NaN;
  if (!Number.isFinite(consentAt) || (Number.isFinite(optedOutAt) && optedOutAt > consentAt)) return false;

  if (purpose === 'summary') {
    if (!['free', 'paid', 'trial'].includes(subscriber.status)) return false;
    if (subscriber.status === 'paid' && subscriber.subscription_expires_at) {
      const expiresAt = Date.parse(subscriber.subscription_expires_at);
      if (!Number.isFinite(expiresAt) || expiresAt <= now.getTime()) return false;
    }
    if (subscriber.status === 'trial' && subscriber.trial_ends_at) {
      const trialEndsAt = Date.parse(subscriber.trial_ends_at);
      if (!Number.isFinite(trialEndsAt) || trialEndsAt <= now.getTime()) return false;
    }
    return true;
  }

  if (purpose === 'admin') {
    return ['free', 'paid', 'trial', 'paused'].includes(subscriber.status);
  }

  if (purpose === 'notification') {
    return ['new', 'free', 'paid', 'trial', 'paused'].includes(subscriber.status);
  }

  return false;
}

function filterEligibleWhatsAppRecipients(subscribers, consents, options = {}) {
  const consentBySubscriberId = new Map((consents || []).map((consent) => [consent.subscriber_id, consent]));
  return (subscribers || []).filter((subscriber) =>
    isWhatsAppRecipientEligible(subscriber, consentBySubscriberId.get(subscriber.id), options)
  );
}

module.exports = { isWhatsAppRecipientEligible, filterEligibleWhatsAppRecipients };
