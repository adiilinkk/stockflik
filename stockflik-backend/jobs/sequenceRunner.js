const {
  findTrialsExpiringInWindow,
  findExpiredTrials,
  findPausedForWinback,
  findReadyForReferralMessage,
  markSequenceSent,
  setSubscriberStatusOnly,
  countReferralsThisMonth,
} = require('../services/db');
const {
  sendTrialWarning,
  sendReferralMessage,
  sendWinbackMessage,
} = require('../services/sequences');
const { sleep } = require('../services/whatsapp');
const { ensureReferralCode } = require('../routes/auth');

const SEND_DELAY_MS = 600;

// ── runHourlyTrialCheck ───────────────────────────────────────────────────────
// 1. 3-day trial warnings
// 2. 1-day trial warnings
// 3. Auto-expire passed trials (status 'trial' → 'paused')
// 4. 3-day post-signup referral nudge

async function runHourlyTrialCheck() {
  const startedAt = new Date().toISOString();
  console.log('[seq] hourly trial check started at', startedAt);

  let warned3d = 0;
  let warned1d = 0;
  let expired  = 0;
  let referred = 0;

  try {
    // ── 3-day warning ────────────────────────────────────────────────────────
    const trials3d = await findTrialsExpiringInWindow(3, 'trial_warning_3d_sent_at');
    for (const sub of trials3d) {
      const r = await sendTrialWarning(sub.phone, 3);
      if (r && r.success) {
        await markSequenceSent(sub.id, 'trial_warning_3d_sent_at');
        warned3d++;
      }
      await sleep(SEND_DELAY_MS);
    }

    // ── 1-day warning ────────────────────────────────────────────────────────
    const trials1d = await findTrialsExpiringInWindow(1, 'trial_warning_1d_sent_at');
    for (const sub of trials1d) {
      const r = await sendTrialWarning(sub.phone, 1);
      if (r && r.success) {
        await markSequenceSent(sub.id, 'trial_warning_1d_sent_at');
        warned1d++;
      }
      await sleep(SEND_DELAY_MS);
    }

    // ── Auto-expire trials whose end date has passed ────────────────────────
    const expiredTrials = await findExpiredTrials();
    for (const sub of expiredTrials) {
      await setSubscriberStatusOnly(sub.id, 'paused');
      expired++;
    }

    // ── 3-day referral nudge ────────────────────────────────────────────────
    const referralCandidates = await findReadyForReferralMessage(3);
    for (const sub of referralCandidates) {
      const code = await ensureReferralCode(sub);
      if (!code) continue;
      const refCount = await countReferralsThisMonth(code);
      const r = await sendReferralMessage(sub.phone, code, refCount);
      if (r && r.success) {
        await markSequenceSent(sub.id, 'referral_message_sent_at');
        referred++;
      }
      await sleep(SEND_DELAY_MS);
    }

    console.log(
      `[seq] hourly done — warn3d:${warned3d} warn1d:${warned1d} expired:${expired} referrals:${referred}`
    );
    return { success: true, warned3d, warned1d, expired, referred };
  } catch (err) {
    console.error('[seq] runHourlyTrialCheck error:', err.message);
    return { success: false, error: err.message };
  }
}

// ── runDailyWinback ───────────────────────────────────────────────────────────

async function runDailyWinback() {
  const startedAt = new Date().toISOString();
  console.log('[seq] daily win-back started at', startedAt);

  let sent = 0;

  try {
    const paused = await findPausedForWinback(7);
    for (const sub of paused) {
      const r = await sendWinbackMessage(sub.phone);
      if (r && r.success) {
        await markSequenceSent(sub.id, 'winback_sent_at');
        sent++;
      }
      await sleep(SEND_DELAY_MS);
    }
    console.log(`[seq] win-back done — sent:${sent}`);
    return { success: true, sent };
  } catch (err) {
    console.error('[seq] runDailyWinback error:', err.message);
    return { success: false, error: err.message };
  }
}

module.exports = {
  runHourlyTrialCheck,
  runDailyWinback,
};
