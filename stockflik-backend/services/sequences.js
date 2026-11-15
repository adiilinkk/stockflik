const { sendTextMessage } = require('./whatsapp');

// All sequence messages route through the same WhatsApp text sender so failures
// surface consistently and message logging stays uniform.

// ── 1. sendWelcomeMessage ─────────────────────────────────────────────────────
// Fires immediately after the first OTP verification.

async function sendWelcomeMessage(phone, name) {
  if (!phone) return { success: false, error: 'phone_required' };

  const trimmedName = (name && String(name).trim()) ? String(name).trim() : '';
  const greeting    = trimmedName ? `Welcome to Stockflik ${trimmedName}! 🎉` : 'Welcome to Stockflik! 🎉';

  const message =
    `${greeting}\n\n` +
    `Your 10-day free trial starts now.\n\n` +
    `Your first brief arrives tomorrow at 8:15 AM IST.\n\n` +
    `Here's what you will receive every morning:\n` +
    `🌐 Global market cues\n` +
    `📊 Nifty key levels\n` +
    `🏭 3 sectors/stocks to watch\n` +
    `⚠️ What to avoid\n` +
    `📍 Key Nifty level for the day\n\n` +
    `Save this number now so you don't miss it.\n\n` +
    `Questions? Just reply to this message.\n` +
    `— Stockflik 📈`;

  return sendTextMessage(phone, message, 'account_security');
}

// ── 2. sendTrialWarning ───────────────────────────────────────────────────────
// daysLeft is rounded up — see jobs/sequenceRunner for the windowed cron logic.

async function sendTrialWarning(phone, daysLeft) {
  if (!phone) return { success: false, error: 'phone_required' };

  const days = Math.max(1, parseInt(daysLeft, 10) || 1);
  const dayWord = days === 1 ? 'day' : 'days';

  const message =
    `⏰ ${days} ${dayWord} left on your Stockflik trial.\n\n` +
    `After that your ₹1,200/year plan continues automatically.\n\n` +
    `To manage your subscription: stockflik.com/account\n` +
    `To cancel: reply STOP\n\n` +
    `— Stockflik 📈`;

  return sendTextMessage(phone, message, 'transactional');
}

// ── 3. sendTrialConverted ─────────────────────────────────────────────────────
// Fires on the first `subscription.charged` event after trial.

async function sendTrialConverted(phone, nextRenewalDate, amountPaise) {
  if (!phone) return { success: false, error: 'phone_required' };

  const next = nextRenewalDate ? new Date(nextRenewalDate) : null;
  const nextLabel = next && !isNaN(next.getTime())
    ? next.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })
    : 'in 1 year';

  const rupees = amountPaise && Number(amountPaise) > 0
    ? (Number(amountPaise) / 100).toFixed(0)
    : '1,200';

  const message =
    `✅ Your Stockflik subscription is active!\n\n` +
    `₹${rupees} charged for full year access.\n` +
    `Next renewal: ${nextLabel}\n\n` +
    `Thank you for trusting us with your mornings. 🙏\n\n` +
    `Manage account: stockflik.com/account\n` +
    `— Stockflik 📈`;

  return sendTextMessage(phone, message, 'transactional');
}

// ── 4. sendReferralMessage ────────────────────────────────────────────────────
// Fires 3 days after subscribing.

async function sendReferralMessage(phone, referralCode, referralsThisMonth = 0) {
  if (!phone)        return { success: false, error: 'phone_required' };
  if (!referralCode) return { success: false, error: 'referral_code_required' };

  const code = String(referralCode).toUpperCase();
  const count = Number.isFinite(Number(referralsThisMonth)) ? Number(referralsThisMonth) : 0;

  const message =
    `📈 Enjoying Stockflik?\n\n` +
    `Share with a trader friend and both get 1 month free:\n` +
    `stockflik.com/ref/${code}\n\n` +
    `Your referral code: ${code}\n` +
    `Referrals this month: ${count}\n\n` +
    `— Stockflik 📈`;

  return sendTextMessage(phone, message, 'marketing');
}

// ── 5. sendWinbackMessage ─────────────────────────────────────────────────────
// Fired by daily 9 AM cron for subscribers paused 7+ days.

async function sendWinbackMessage(phone) {
  if (!phone) return { success: false, error: 'phone_required' };

  const message =
    `📈 *We miss you on Stockflik*\n\n` +
    `Markets have moved. Don't let mornings pass without a plan.\n\n` +
    `Restart your daily brief — first 10 days free:\n` +
    `👉 stockflik.com/account\n\n` +
    `Reply STOP if you'd rather not hear from us again.\n\n` +
    `— Stockflik 📈`;

  return sendTextMessage(phone, message, 'marketing');
}

module.exports = {
  sendWelcomeMessage,
  sendTrialWarning,
  sendTrialConverted,
  sendReferralMessage,
  sendWinbackMessage,
};
