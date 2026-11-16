require('dotenv').config();

const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const ws = require('ws');

// Lazy singleton — only created on first use so missing env vars don't crash at import
let _supabase = null;

function getSupabase() {
  if (!_supabase) {
    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_KEY) {
      throw new Error('SUPABASE_URL and SUPABASE_KEY must be set in .env');
    }
    _supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
      realtime: { transport: ws },
    });
  }
  return _supabase;
}

// Backwards-compatible export so other files using `supabase` directly still work
const supabase = new Proxy({}, {
  get(_, prop) {
    return getSupabase()[prop];
  },
});

// ── 1. getAllActiveSubscribers ─────────────────────────────────────────────────

async function getAllActiveSubscribers() {
  const { data, error } = await supabase
    .from('subscribers')
    .select('*')
    .in('status', ['free', 'paid', 'trial'])
    .order('created_at', { ascending: true });

  if (error) throw error;
  return data || [];
}

async function getWhatsAppConsentsForSubscribers(subscriberIds) {
  if (!Array.isArray(subscriberIds) || subscriberIds.length === 0) return [];
  const { data, error } = await supabase
    .from('whatsapp_consents')
    .select('subscriber_id, consent_status, consent_source, consent_at, opt_out_at, opt_out_source')
    .in('subscriber_id', subscriberIds);
  if (error) throw error;
  return data || [];
}

async function getWhatsAppConsentBySubscriberId(subscriberId) {
  const { data, error } = await supabase
    .from('whatsapp_consents')
    .select('subscriber_id, consent_status, consent_source, consent_at, opt_out_at, opt_out_source')
    .eq('subscriber_id', subscriberId)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

async function setWhatsAppConsent(phone, consentStatus, source, messageId = crypto.randomUUID(), occurredAt = new Date()) {
  const { data, error } = await supabase.rpc('set_whatsapp_consent', {
    p_phone: phone,
    p_consent_status: consentStatus,
    p_source: source,
    p_message_id: messageId,
    p_occurred_at: new Date(occurredAt).toISOString(),
  });
  if (error) throw error;
  return data === true;
}

// ── 2. addSubscriber ──────────────────────────────────────────────────────────

async function addSubscriber(phone, name, email) {
  try {
    const existing = await getSubscriberByPhone(phone);
    if (existing && existing.status !== 'deleted') {
      return { success: false, error: 'already_subscribed' };
    }

    const { data, error } = await supabase
      .from('subscribers')
      .upsert(
        { phone, name, email, status: 'free' },
        { onConflict: 'phone' }
      )
      .select()
      .single();

    if (error) throw error;
    return { success: true, data };
  } catch (err) {
    console.error('[db] addSubscriber:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 3. updateSubscriberSent ───────────────────────────────────────────────────

async function updateSubscriberSent(id, currentCount) {
  try {
    const { error } = await supabase
      .from('subscribers')
      .update({
        last_sent: new Date().toISOString(),
        summary_count: currentCount + 1,
      })
      .eq('id', id);

    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] updateSubscriberSent:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 4. logMessage ─────────────────────────────────────────────────────────────

async function logMessage(subscriberId, phone, message, status, whatsappMessageId, errorMessage) {
  try {
    const { error } = await supabase
      .from('message_logs')
      .insert({
        subscriber_id:       subscriberId,
        phone,
        message,
        status,
        whatsapp_message_id: whatsappMessageId,
        error_message:       errorMessage,
      });

    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] logMessage:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 5. getSubscriberByPhone ───────────────────────────────────────────────────

async function getSubscriberByPhone(phone) {
  try {
    const { data, error } = await supabase
      .from('subscribers')
      .select('*')
      .eq('phone', phone)
      .single();

    // PGRST116 = no rows found — not a real error
    if (error && error.code !== 'PGRST116') throw error;
    return data || null;
  } catch (err) {
    console.error('[db] getSubscriberByPhone:', err.message);
    return null;
  }
}

// ── 6. updateSubscriberStatus ─────────────────────────────────────────────────

async function updateSubscriberStatus(id, status) {
  try {
    const { error } = await supabase
      .from('subscribers')
      .update({ status })
      .eq('id', id);

    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] updateSubscriberStatus:', err.message);
    return { success: false, error: err.message };
  }
}

// Atomically activate free access only for a newly verified OTP subscriber.
async function activateNewSubscriber(id) {
  const { data, error } = await supabase
    .from('subscribers')
    .update({ status: 'free' })
    .eq('id', id)
    .eq('status', 'new')
    .select('*')
    .maybeSingle();

  if (error) throw error;
  return data || null;
}

// ── 7. getAllSubscribers ───────────────────────────────────────────────────────

async function getAllSubscribers(statusFilter, searchQuery) {
  try {
    let query = supabase
      .from('subscribers')
      .select('*')
      .neq('status', 'deleted')
      .order('created_at', { ascending: false });

    if (statusFilter) {
      query = query.eq('status', statusFilter);
    }

    if (searchQuery) {
      const q = `%${searchQuery}%`;
      query = query.or(`phone.ilike.${q},name.ilike.${q}`);
    }

    const { data, error } = await query;
    if (error) throw error;
    return data;
  } catch (err) {
    console.error('[db] getAllSubscribers:', err.message);
    return [];
  }
}

// ── 8. getStats ───────────────────────────────────────────────────────────────

async function getStats() {
  try {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const [totalRes, paidRes, freeRes, pausedRes, sentTodayRes] = await Promise.all([
      supabase
        .from('subscribers')
        .select('*', { count: 'exact', head: true })
        .neq('status', 'deleted'),

      supabase
        .from('subscribers')
        .select('*', { count: 'exact', head: true })
        .eq('status', 'paid'),

      supabase
        .from('subscribers')
        .select('*', { count: 'exact', head: true })
        .eq('status', 'free'),

      supabase
        .from('subscribers')
        .select('*', { count: 'exact', head: true })
        .eq('status', 'paused'),

      supabase
        .from('message_logs')
        .select('*', { count: 'exact', head: true })
        .eq('status', 'sent')
        .gte('sent_at', todayStart.toISOString()),
    ]);

    return {
      total:      totalRes.count    ?? 0,
      subscribed: paidRes.count     ?? 0,
      free_tier:  freeRes.count     ?? 0,
      paused:     pausedRes.count   ?? 0,
      sent_today: sentTodayRes.count ?? 0,
    };
  } catch (err) {
    console.error('[db] getStats:', err.message);
    return { total: 0, subscribed: 0, free_tier: 0, paused: 0, sent_today: 0 };
  }
}

// ── 9. getRecentActivity ──────────────────────────────────────────────────────

async function getRecentActivity(limit = 10) {
  try {
    const { data, error } = await supabase
      .from('message_logs')
      .select(`
        id,
        phone,
        message,
        status,
        whatsapp_message_id,
        error_message,
        sent_at,
        subscribers ( name, phone )
      `)
      .order('sent_at', { ascending: false })
      .limit(limit);

    if (error) throw error;
    return data;
  } catch (err) {
    console.error('[db] getRecentActivity:', err.message);
    return [];
  }
}

// ── 10. getSummaries ──────────────────────────────────────────────────────────

async function getSummaries(limit = 20, offset = 0) {
  try {
    const { data, error } = await supabase
      .from('message_logs')
      .select('*')
      .order('sent_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) throw error;
    return data;
  } catch (err) {
    console.error('[db] getSummaries:', err.message);
    return [];
  }
}

// ── 11. getAnalytics ──────────────────────────────────────────────────────────

async function getAnalytics() {
  try {
    // Date boundaries
    const now = new Date();
    const day14Ago = new Date(now); day14Ago.setDate(now.getDate() - 13); day14Ago.setHours(0, 0, 0, 0);
    const day30Ago = new Date(now); day30Ago.setDate(now.getDate() - 29); day30Ago.setHours(0, 0, 0, 0);

    const [logsRes, subscribersRes, totalLogsRes, sentLogsRes, paidRes] = await Promise.all([
      // All message logs in last 14 days
      supabase
        .from('message_logs')
        .select('sent_at, status')
        .gte('sent_at', day14Ago.toISOString()),

      // All subscribers in last 30 days
      supabase
        .from('subscribers')
        .select('created_at')
        .gte('created_at', day30Ago.toISOString())
        .neq('status', 'deleted')
        .order('created_at', { ascending: true }),

      // Total log count
      supabase
        .from('message_logs')
        .select('*', { count: 'exact', head: true }),

      // Sent log count
      supabase
        .from('message_logs')
        .select('*', { count: 'exact', head: true })
        .eq('status', 'sent'),

      // Paid count (for MRR)
      supabase
        .from('subscribers')
        .select('*', { count: 'exact', head: true })
        .eq('status', 'paid'),
    ]);

    // daily_sends — last 14 days
    const dailyMap = {};
    for (let i = 0; i < 14; i++) {
      const d = new Date(day14Ago);
      d.setDate(day14Ago.getDate() + i);
      const key = d.toISOString().split('T')[0];
      dailyMap[key] = { date: key, total: 0, success: 0, failed: 0 };
    }
    for (const log of logsRes.data || []) {
      const key = log.sent_at.split('T')[0];
      if (dailyMap[key]) {
        dailyMap[key].total++;
        if (log.status === 'sent')   dailyMap[key].success++;
        if (log.status === 'failed') dailyMap[key].failed++;
      }
    }
    const daily_sends = Object.values(dailyMap);

    // subscriber_growth — last 30 days, cumulative
    const growthMap = {};
    for (let i = 0; i < 30; i++) {
      const d = new Date(day30Ago);
      d.setDate(day30Ago.getDate() + i);
      growthMap[d.toISOString().split('T')[0]] = 0;
    }
    let cumulative = 0;
    for (const sub of subscribersRes.data || []) {
      const key = sub.created_at.split('T')[0];
      if (growthMap[key] !== undefined) growthMap[key]++;
    }
    const subscriber_growth = Object.entries(growthMap).map(([date, newCount]) => {
      cumulative += newCount;
      return { date, count: cumulative };
    });

    const total_sent   = totalLogsRes.count ?? 0;
    const sent_count   = sentLogsRes.count  ?? 0;
    const success_rate = total_sent > 0 ? Math.round((sent_count / total_sent) * 100) : 0;
    const mrr          = (paidRes.count ?? 0) * 100;

    return { daily_sends, subscriber_growth, total_sent, success_rate, mrr };
  } catch (err) {
    console.error('[db] getAnalytics:', err.message);
    return {
      daily_sends:        [],
      subscriber_growth:  [],
      total_sent:         0,
      success_rate:       0,
      mrr:                0,
    };
  }
}

// ── 12. getConfig ─────────────────────────────────────────────────────────────

async function getConfig() {
  try {
    const { data, error } = await supabase
      .from('configs')
      .select('key, value');

    if (error) throw error;

    return (data || []).reduce((acc, row) => {
      acc[row.key] = row.value;
      return acc;
    }, {});
  } catch (err) {
    console.error('[db] getConfig:', err.message);
    return {};
  }
}

// ── 13. saveConfig ────────────────────────────────────────────────────────────

async function saveConfig(keyValueObject) {
  try {
    const rows = Object.entries(keyValueObject).map(([key, value]) => ({
      key,
      value: String(value),
      updated_at: new Date().toISOString(),
    }));

    const { error } = await supabase
      .from('configs')
      .upsert(rows, { onConflict: 'key' });

    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] saveConfig:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 14. getWebhookLogs ────────────────────────────────────────────────────────

async function getWebhookLogs(limit = 50) {
  try {
    const { data, error } = await supabase
      .from('whatsapp_webhooks')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(limit);

    if (error) throw error;
    return data;
  } catch (err) {
    console.error('[db] getWebhookLogs:', err.message);
    return [];
  }
}

// ── 15. logWebhook ────────────────────────────────────────────────────────────

async function logWebhook(messageId, phone, eventType, status, rawPayload) {
  try {
    const { error } = await supabase
      .from('whatsapp_webhooks')
      .insert({
        message_id:  messageId,
        phone,
        event_type:  eventType,
        status,
        raw_payload: rawPayload,
      });

    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] logWebhook:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 16. deleteSubscriber ──────────────────────────────────────────────────────

async function deleteSubscriber(id) {
  try {
    const { error } = await supabase
      .from('subscribers')
      .update({ status: 'deleted' })
      .eq('id', id);

    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] deleteSubscriber:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 17. getSubscriberById ─────────────────────────────────────────────────────

async function getSubscriberById(id) {
  try {
    const { data, error } = await supabase
      .from('subscribers')
      .select('*')
      .eq('id', id)
      .single();

    if (error && error.code !== 'PGRST116') throw error;
    return data || null;
  } catch (err) {
    console.error('[db] getSubscriberById:', err.message);
    return null;
  }
}

// ── 18. getSubscriberBySubscriptionId ─────────────────────────────────────────

async function getSubscriberBySubscriptionId(razorpaySubscriptionId) {
  try {
    const { data, error } = await supabase
      .from('subscribers')
      .select('*')
      .eq('razorpay_subscription_id', razorpaySubscriptionId)
      .single();

    if (error && error.code !== 'PGRST116') throw error;
    return data || null;
  } catch (err) {
    console.error('[db] getSubscriberBySubscriptionId:', err.message);
    return null;
  }
}

// ── 19. setSubscriberSubscription ─────────────────────────────────────────────
// Stores the Razorpay subscription_id on the subscriber at creation time so we
// can resolve webhook events back to the subscriber.

async function setSubscriberSubscription(id, razorpaySubscriptionId) {
  try {
    const { data, error } = await supabase
      .from('subscribers')
      .update({ razorpay_subscription_id: razorpaySubscriptionId })
      .eq('id', id)
      .is('razorpay_subscription_id', null)
      .select('id')
      .maybeSingle();

    if (error) throw error;
    return { success: Boolean(data), conflict: !data };
  } catch (err) {
    console.error('[db] setSubscriberSubscription:', err.message);
    return { success: false, error: err.message };
  }
}

// Reserve the subscriber's subscription slot before making a provider request.
// The sentinel is compare-and-set so concurrent creates cannot both proceed.
async function claimSubscriberSubscription(id, expectedSubscriptionId, claimId, planType, previousPlanType = null) {
  try {
    let query = supabase
      .from('subscribers')
      .update({ razorpay_subscription_id: claimId, plan_type: planType, razorpay_claimed_at: new Date().toISOString(),
        razorpay_previous_subscription_id: expectedSubscriptionId, razorpay_previous_plan_type: previousPlanType,
        razorpay_claim_snapshot_captured: true })
      .eq('id', id);
    query = expectedSubscriptionId == null
      ? query.is('razorpay_subscription_id', null)
      : query.eq('razorpay_subscription_id', expectedSubscriptionId);
    const { data, error } = await query.select('id').maybeSingle();
    if (error) throw error;
    return { success: Boolean(data), conflict: !data };
  } catch (err) {
    console.error('[db] claimSubscriberSubscription:', err.message);
    return { success: false, error: err.message };
  }
}

async function completeSubscriberSubscriptionClaim(id, claimId, razorpaySubscriptionId) {
  try {
    const { data, error } = await supabase
      .from('subscribers')
      .update({ razorpay_subscription_id: razorpaySubscriptionId, razorpay_claimed_at: null,
        razorpay_previous_subscription_id: null, razorpay_previous_plan_type: null, razorpay_claim_snapshot_captured: false })
      .eq('id', id)
      .eq('razorpay_subscription_id', claimId)
      .select('id')
      .maybeSingle();
    if (error) throw error;
    return Boolean(data);
  } catch (err) {
    console.error('[db] completeSubscriberSubscriptionClaim:', err.message);
    return false;
  }
}

async function releaseSubscriberSubscriptionClaim(id, claimId, previousSubscriptionId, previousPlanType) {
  try {
    const { data, error } = await supabase
      .from('subscribers')
      .update({ razorpay_subscription_id: previousSubscriptionId, plan_type: previousPlanType, razorpay_claimed_at: null,
        razorpay_previous_subscription_id: null, razorpay_previous_plan_type: null, razorpay_claim_snapshot_captured: false })
      .eq('id', id)
      .eq('razorpay_subscription_id', claimId)
      .select('id')
      .maybeSingle();
    if (error) throw error;
    return Boolean(data);
  } catch (err) {
    console.error('[db] releaseSubscriberSubscriptionClaim:', err.message);
    return false;
  }
}

// A verified Checkout callback may be replayed. Only the first callback may
// move the subscriber into trial or reset the trial end date.
async function activateTrialForSubscription(id, razorpaySubscriptionId, trialEndsAt) {
  try {
    const { data, error } = await supabase
      .from('subscribers')
      .update({ status: 'trial', trial_ends_at: new Date(trialEndsAt).toISOString() })
      .eq('id', id)
      .eq('razorpay_subscription_id', razorpaySubscriptionId)
      .neq('status', 'trial')
      .neq('status', 'paid')
      .neq('status', 'deleted')
      .select('id')
      .maybeSingle();
    if (error) throw error;
    return Boolean(data);
  } catch (err) {
    console.error('[db] activateTrialForSubscription:', err.message);
    return false;
  }
}

// ── 20. markSubscriberPaid ────────────────────────────────────────────────────
// Flips status to 'paid' and sets expiry. expiresAt is a Date or ISO string.

async function markSubscriberPaid(id, razorpayPaymentId, expiresAt) {
  try {
    const { error } = await supabase
      .from('subscribers')
      .update({
        status:              'paid',
        razorpay_payment_id: razorpayPaymentId,
        paid_at:             new Date().toISOString(),
        subscription_expires_at: new Date(expiresAt).toISOString(),
      })
      .eq('id', id);

    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] markSubscriberPaid:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 21. markSubscriberUnpaid ──────────────────────────────────────────────────
// Called on subscription.cancelled / .halted — daily cron will skip from next run.

async function markSubscriberUnpaid(id) {
  try {
    const { error } = await supabase
      .from('subscribers')
      .update({ status: 'paused', paused_at: new Date().toISOString() })
      .eq('id', id);

    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] markSubscriberUnpaid:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 22. recordPayment ─────────────────────────────────────────────────────────

async function recordPayment({
  subscriber_id,
  phone,
  razorpay_order_id,
  razorpay_payment_id,
  razorpay_subscription_id,
  amount,
  currency,
  status,
  payment_method,
  event_type,
  raw_payload,
  webhook_event_id,
}) {
  try {
    const row = {
      subscriber_id,
      phone,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_subscription_id,
      amount,
      currency: currency || 'INR',
      status,
      payment_method,
      event_type,
      raw_payload,
      webhook_event_id,
    };
    Object.keys(row).forEach((k) => row[k] === undefined && delete row[k]);

    if (razorpay_payment_id || webhook_event_id) {
      const { data, error } = await supabase.rpc('record_razorpay_payment_v2', { p_payment: row });
      if (error) throw error;
      if (data !== true) throw new Error('Payment ID is already associated with a different subscriber');
      return { success: true };
    }
    const { error } = await supabase.from('payments').insert(row);
    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] recordPayment:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 23. countRecentOtps ───────────────────────────────────────────────────────
// Counts OTPs created in the last `windowMinutes` for a given phone.

async function countRecentOtps(phone, windowMinutes = 60) {
  try {
    const since = new Date(Date.now() - windowMinutes * 60 * 1000).toISOString();
    const { count, error } = await supabase
      .from('otps')
      .select('id', { count: 'exact', head: true })
      .eq('phone', phone)
      .gte('created_at', since);

    if (error) throw error;
    return count ?? 0;
  } catch (err) {
    console.error('[db] countRecentOtps:', err.message);
    return 0;
  }
}

// ── 24. deleteOtpsForPhone ────────────────────────────────────────────────────

async function deleteOtpsForPhone(phone) {
  try {
    const { error } = await supabase.from('otps').delete().eq('phone', phone);
    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] deleteOtpsForPhone:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 25. createOtp ─────────────────────────────────────────────────────────────

async function createOtp(phone, otp, expiresAt) {
  try {
    const { data, error } = await supabase
      .from('otps')
      .insert({
        phone,
        otp,
        expires_at: new Date(expiresAt).toISOString(),
      })
      .select()
      .single();

    if (error) throw error;
    return { success: true, data };
  } catch (err) {
    console.error('[db] createOtp:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 26. findValidOtp ──────────────────────────────────────────────────────────

async function findValidOtp(phone, otp) {
  try {
    const { data, error } = await supabase
      .from('otps')
      .select('*')
      .eq('phone', phone)
      .eq('otp', otp)
      .gte('expires_at', new Date().toISOString())
      .order('created_at', { ascending: false })
      .limit(1);

    if (error) throw error;
    return Array.isArray(data) && data.length ? data[0] : null;
  } catch (err) {
    console.error('[db] findValidOtp:', err.message);
    return null;
  }
}

// ── 27. deleteOtpById ─────────────────────────────────────────────────────────

async function deleteOtpById(id) {
  try {
    const { error } = await supabase.from('otps').delete().eq('id', id);
    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] deleteOtpById:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 28. createSubscriberIfMissing ─────────────────────────────────────────────
// Used on OTP verify — never overwrites existing records.

async function createSubscriberIfMissing(phone) {
  try {
    const existing = await getSubscriberByPhone(phone);
    if (existing) return { success: true, data: existing, created: false };

    const { data, error } = await supabase
      .from('subscribers')
      .insert({ phone, status: 'new' })
      .select()
      .single();

    if (error) throw error;
    return { success: true, data, created: true };
  } catch (err) {
    console.error('[db] createSubscriberIfMissing:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 29. updateSubscriberProfile ───────────────────────────────────────────────

async function updateSubscriberProfile(phone, fields) {
  try {
    const allowed = {};
    if (fields.name  !== undefined) allowed.name  = fields.name;
    if (fields.email !== undefined) allowed.email = fields.email;
    if (Object.keys(allowed).length === 0) return { success: true };

    const { error } = await supabase
      .from('subscribers')
      .update(allowed)
      .eq('phone', phone);

    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] updateSubscriberProfile:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 30. upsertTrialSubscriber ─────────────────────────────────────────────────
// After /verify-subscription with a valid signature: subscriber starts trial.

async function upsertTrialSubscriber({
  phone,
  name,
  email,
  razorpay_subscription_id,
  trial_ends_at,
}) {
  try {
    const update = {
      status:                   'trial',
      razorpay_subscription_id: razorpay_subscription_id || null,
      trial_ends_at:            trial_ends_at ? new Date(trial_ends_at).toISOString() : null,
    };
    if (name  !== undefined && name  !== null) update.name  = name;
    if (email !== undefined && email !== null) update.email = email;

    const existing = await getSubscriberByPhone(phone);
    if (existing) {
      const { data, error } = await supabase
        .from('subscribers')
        .update(update)
        .eq('id', existing.id)
        .select()
        .single();
      if (error) throw error;
      return { success: true, data };
    }

    const { data, error } = await supabase
      .from('subscribers')
      .insert({ phone, ...update })
      .select()
      .single();
    if (error) throw error;
    return { success: true, data };
  } catch (err) {
    console.error('[db] upsertTrialSubscriber:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 31. setSubscriberTrial ────────────────────────────────────────────────────

async function setSubscriberTrial(id, trialEndsAt) {
  try {
    const { error } = await supabase
      .from('subscribers')
      .update({
        status:        'trial',
        trial_ends_at: trialEndsAt ? new Date(trialEndsAt).toISOString() : null,
      })
      .eq('id', id);

    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] setSubscriberTrial:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 32. getRecentMessagesForPhone ─────────────────────────────────────────────

async function getRecentMessagesForPhone(phone, limit = 5) {
  try {
    const { data, error } = await supabase
      .from('message_logs')
      .select('id, message, status, sent_at')
      .eq('phone', phone)
      .order('sent_at', { ascending: false })
      .limit(limit);

    if (error) throw error;
    return data || [];
  } catch (err) {
    console.error('[db] getRecentMessagesForPhone:', err.message);
    return [];
  }
}

// ── 33. getPaymentsForPhone ───────────────────────────────────────────────────

async function getPaymentsForPhone(phone, limit = 20) {
  try {
    // Resolve subscriber first so we can also query by subscriber_id
    const subscriber = await getSubscriberByPhone(phone);
    if (!subscriber) return [];

    const { data, error } = await supabase
      .from('payments')
      .select('id, amount, currency, status, razorpay_payment_id, razorpay_subscription_id, event_type, created_at')
      .or(`subscriber_id.eq.${subscriber.id},phone.eq.${phone}`)
      .order('created_at', { ascending: false })
      .limit(limit);

    if (error) throw error;
    return data || [];
  } catch (err) {
    console.error('[db] getPaymentsForPhone:', err.message);
    return [];
  }
}

// ── 34. logRequest ────────────────────────────────────────────────────────────

async function logRequest({ endpoint, method, ip, phone, status_code, note }) {
  try {
    const { error } = await supabase
      .from('request_logs')
      .insert({
        endpoint,
        method,
        ip,
        phone,
        status_code,
        note,
      });
    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] logRequest:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 35. logWebhookEvent ───────────────────────────────────────────────────────

async function logWebhookEvent({ event_type, payload, processed = false }) {
  try {
    const { error } = await supabase
      .from('webhook_events')
      .insert({ event_type, payload, processed });
    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] logWebhookEvent:', err.message);
    return { success: false, error: err.message };
  }
}

async function enqueueRazorpayWebhookEvent({ eventId, eventType, payload }) {
  const { data, error } = await supabase.rpc('enqueue_razorpay_webhook_event', {
    p_provider_event_id: eventId, p_event_type: eventType, p_payload: payload,
  });
  if (error) throw error;
  return { success: true, inserted: Boolean(data?.inserted), id: data?.id || null };
}

async function claimRazorpayWebhookEvents(limit = 10) {
  const { data, error } = await supabase.rpc('claim_razorpay_webhook_events', { p_limit: limit });
  if (error) throw error;
  return data || [];
}

async function finishRazorpayWebhookEvent(id, status, errorMessage = null, claimToken = null) {
  const { data, error } = await supabase.rpc('finish_razorpay_webhook_event', {
    p_event_id: id, p_status: status, p_error: errorMessage, p_claim_token: claimToken,
  });
  if (error) throw error;
  return Boolean(data);
}

async function renewRazorpayWebhookEvent(id, claimToken) {
  const { data, error } = await supabase.rpc('renew_razorpay_webhook_event', { p_event_id: id, p_claim_token: claimToken });
  if (error) throw error;
  return data === true;
}

async function getRazorpayWebhookMetrics() {
  const { data, error } = await supabase.rpc('get_razorpay_webhook_metrics');
  if (error) throw error;
  return data || {};
}

async function applyRazorpaySubscriptionState({ subscriberId, subscriptionId, state, eventAt, trialEndsAt, paymentId, expiresAt }) {
  const { data, error } = await supabase.rpc('apply_razorpay_subscription_state_v2', {
    p_subscriber_id: subscriberId, p_subscription_id: subscriptionId, p_state: state,
    p_event_at: eventAt, p_trial_ends_at: trialEndsAt || null,
    p_payment_id: paymentId || null, p_expires_at: expiresAt || null,
  });
  if (error) throw error;
  return { success: true, applied: data === 'applied', outcome: data };
}

async function reconcilePendingRazorpaySubscription({ subscriberId, expectedClaim, subscriptionId }) {
  const { data, error } = await supabase.rpc('reconcile_pending_razorpay_subscription', {
    p_subscriber_id: subscriberId, p_expected_claim: expectedClaim, p_subscription_id: subscriptionId,
  });
  if (error) throw error;
  return data || { linked: false, requeued: 0 };
}

// ── 36. cancelSubscriberSubscription ──────────────────────────────────────────

async function cancelSubscriberSubscription(id) {
  try {
    const { error } = await supabase
      .from('subscribers')
      .update({ status: 'paused', paused_at: new Date().toISOString() })
      .eq('id', id);
    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] cancelSubscriberSubscription:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 37. getSubscriberByReferralCode ───────────────────────────────────────────

async function getSubscriberByReferralCode(code) {
  try {
    if (!code) return null;
    const { data, error } = await supabase
      .from('subscribers')
      .select('*')
      .eq('referral_code', String(code).toUpperCase())
      .maybeSingle();

    if (error && error.code !== 'PGRST116') throw error;
    return data || null;
  } catch (err) {
    console.error('[db] getSubscriberByReferralCode:', err.message);
    return null;
  }
}

// ── 38. setSubscriberReferralCode ─────────────────────────────────────────────

async function setSubscriberReferralCode(id, code) {
  try {
    const { error } = await supabase
      .from('subscribers')
      .update({ referral_code: code })
      .eq('id', id);
    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] setSubscriberReferralCode:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 39. applyReferralBonus ────────────────────────────────────────────────────
// Adds 30 days to the referrer's trial_ends_at and subscription_expires_at
// (whichever applies) and increments total_referred.

async function applyReferralBonus(referrerId) {
  try {
    const referrer = await getSubscriberById(referrerId);
    if (!referrer) return { success: false, error: 'referrer_not_found' };

    const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
    const update = {
      total_referred: (referrer.total_referred ?? 0) + 1,
    };

    if (referrer.trial_ends_at) {
      const base = Math.max(new Date(referrer.trial_ends_at).getTime(), Date.now());
      update.trial_ends_at = new Date(base + THIRTY_DAYS_MS).toISOString();
    }

    if (referrer.subscription_expires_at) {
      const base = Math.max(new Date(referrer.subscription_expires_at).getTime(), Date.now());
      update.subscription_expires_at = new Date(base + THIRTY_DAYS_MS).toISOString();
    }

    // If they have neither (e.g. on free tier), grant a 30-day trial outright.
    if (!referrer.trial_ends_at && !referrer.subscription_expires_at) {
      update.trial_ends_at = new Date(Date.now() + THIRTY_DAYS_MS).toISOString();
      update.status        = 'trial';
    }

    const { error } = await supabase
      .from('subscribers')
      .update(update)
      .eq('id', referrerId);
    if (error) throw error;
    return { success: true, applied: update };
  } catch (err) {
    console.error('[db] applyReferralBonus:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 40. setSubscriberReferredBy ───────────────────────────────────────────────

async function setSubscriberReferredBy(subscriberId, referrerCode) {
  try {
    const { error } = await supabase
      .from('subscribers')
      .update({ referred_by: String(referrerCode).toUpperCase() })
      .eq('id', subscriberId);
    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] setSubscriberReferredBy:', err.message);
    return { success: false, error: err.message };
  }
}

// The RPC commits referral assignment and the referrer's bonus together.
// A retry returns already_applied after the first transaction has committed.
async function applySubscriberReferral(subscriberId, referrerCode) {
  try {
    const { data, error } = await supabase.rpc('apply_subscriber_referral', {
      p_subscriber_id: subscriberId,
      p_referral_code: String(referrerCode || '').toUpperCase(),
    });
    if (error) throw error;
    return { success: data === 'applied', status: data || 'failed' };
  } catch (err) {
    console.error('[db] applySubscriberReferral:', err.message);
    return { success: false, status: 'failed', error: err.message };
  }
}

// ── 41. countReferralsThisMonth ───────────────────────────────────────────────

async function countReferralsThisMonth(referrerCode) {
  try {
    const now   = new Date();
    const start = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
    const { count, error } = await supabase
      .from('subscribers')
      .select('id', { count: 'exact', head: true })
      .eq('referred_by', String(referrerCode).toUpperCase())
      .gte('created_at', start);
    if (error) throw error;
    return count ?? 0;
  } catch (err) {
    console.error('[db] countReferralsThisMonth:', err.message);
    return 0;
  }
}

// ── 42. findTrialsExpiringInWindow ────────────────────────────────────────────
// Returns trial subscribers whose trial_ends_at falls within the half-day
// window centred on (now + targetDays * 24h), and whose `sentFlagField` is null
// so we don't re-send.

async function findTrialsExpiringInWindow(targetDays, sentFlagField) {
  try {
    const DAY = 24 * 60 * 60 * 1000;
    const center = Date.now() + targetDays * DAY;
    const from   = new Date(center - 12 * 60 * 60 * 1000).toISOString();
    const to     = new Date(center + 12 * 60 * 60 * 1000).toISOString();

    const { data, error } = await supabase
      .from('subscribers')
      .select('*')
      .eq('status', 'trial')
      .gte('trial_ends_at', from)
      .lte('trial_ends_at', to)
      .is(sentFlagField, null)
      .limit(500);
    if (error) throw error;
    return data || [];
  } catch (err) {
    console.error('[db] findTrialsExpiringInWindow:', err.message);
    return [];
  }
}

// ── 43. findExpiredTrials ─────────────────────────────────────────────────────

async function findExpiredTrials() {
  try {
    const { data, error } = await supabase
      .from('subscribers')
      .select('*')
      .eq('status', 'trial')
      .lt('trial_ends_at', new Date().toISOString())
      .limit(500);
    if (error) throw error;
    return data || [];
  } catch (err) {
    console.error('[db] findExpiredTrials:', err.message);
    return [];
  }
}

// ── 44. findPausedForWinback ──────────────────────────────────────────────────
// Subscribers paused at least `daysAgo` ago, who haven't received a win-back.

async function findPausedForWinback(daysAgo = 7) {
  try {
    const cutoff = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await supabase
      .from('subscribers')
      .select('*')
      .eq('status', 'paused')
      .lte('paused_at', cutoff)
      .is('winback_sent_at', null)
      .limit(500);
    if (error) throw error;
    return data || [];
  } catch (err) {
    console.error('[db] findPausedForWinback:', err.message);
    return [];
  }
}

// ── 45. findReadyForReferralMessage ───────────────────────────────────────────
// Subscribers who signed up >= 3 days ago, are on trial/paid, and haven't
// received the referral nudge yet.

async function findReadyForReferralMessage(daysSinceSignup = 3) {
  try {
    const cutoff = new Date(Date.now() - daysSinceSignup * 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await supabase
      .from('subscribers')
      .select('*')
      .in('status', ['trial', 'paid'])
      .lte('created_at', cutoff)
      .is('referral_message_sent_at', null)
      .limit(500);
    if (error) throw error;
    return data || [];
  } catch (err) {
    console.error('[db] findReadyForReferralMessage:', err.message);
    return [];
  }
}

// ── 46. markSequenceSent ──────────────────────────────────────────────────────
// Generic stamp for any sequence-tracker timestamp column.

async function markSequenceSent(id, field) {
  try {
    const allowed = new Set([
      'welcome_sent_at',
      'trial_warning_3d_sent_at',
      'trial_warning_1d_sent_at',
      'referral_message_sent_at',
      'winback_sent_at',
      'converted_sent_at',
    ]);
    if (!allowed.has(field)) {
      return { success: false, error: `disallowed field: ${field}` };
    }
    const { error } = await supabase
      .from('subscribers')
      .update({ [field]: new Date().toISOString() })
      .eq('id', id);
    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] markSequenceSent:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 47. setSubscriberStatusOnly ───────────────────────────────────────────────
// Lightweight status update without touching paused_at.

async function setSubscriberStatusOnly(id, status) {
  return updateSubscriberStatus(id, status);
}

// ── 48. getSubscriberByEmail ──────────────────────────────────────────────────

async function getSubscriberByEmail(email) {
  try {
    if (!email) return null;
    const { data, error } = await supabase
      .from('subscribers')
      .select('*')
      .ilike('email', email)
      .limit(1);
    if (error) throw error;
    return Array.isArray(data) && data.length ? data[0] : null;
  } catch (err) {
    console.error('[db] getSubscriberByEmail:', err.message);
    return null;
  }
}

// ── 49. createSubscriberWithPassword ──────────────────────────────────────────

async function createSubscriberWithPassword({ phone, email, name, passwordHash }) {
  try {
    const { data, error } = await supabase
      .from('subscribers')
      .insert({
        phone,
        email,
        name,
        password_hash: passwordHash,
        status:        'new',
      })
      .select()
      .single();
    if (error) throw error;
    return { success: true, data };
  } catch (err) {
    console.error('[db] createSubscriberWithPassword:', err.message);
    return { success: false, error: err.message, errorCode: err.code || null };
  }
}

// ── 50. setSubscriberPassword ─────────────────────────────────────────────────

async function setSubscriberPassword(id, passwordHash) {
  try {
    const { error } = await supabase
      .from('subscribers')
      .update({ password_hash: passwordHash })
      .eq('id', id);
    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] setSubscriberPassword:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 51. createSession ─────────────────────────────────────────────────────────

async function createSession(subscriberId, token, expiresAt) {
  try {
    const { error } = await supabase
      .from('sessions')
      .insert({
        token,
        subscriber_id: subscriberId,
        expires_at:    new Date(expiresAt).toISOString(),
        last_used_at:  new Date().toISOString(),
      });
    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] createSession:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 52. getSessionByToken ─────────────────────────────────────────────────────

async function getSessionByToken(token) {
  try {
    if (!token) return null;
    const { data, error } = await supabase
      .from('sessions')
      .select('token, subscriber_id, expires_at')
      .eq('token', token)
      .maybeSingle();
    if (error && error.code !== 'PGRST116') throw error;
    if (!data) return null;
    if (new Date(data.expires_at).getTime() < Date.now()) {
      // Expired — best-effort delete and treat as missing.
      deleteSession(token).catch(() => {});
      return null;
    }
    // Update last_used_at in the background; never block the request.
    supabase
      .from('sessions')
      .update({ last_used_at: new Date().toISOString() })
      .eq('token', token)
      .then(() => {})
      .catch(() => {});
    return data;
  } catch (err) {
    console.error('[db] getSessionByToken:', err.message);
    return null;
  }
}

// ── 53. deleteSession ─────────────────────────────────────────────────────────

async function deleteSession(token) {
  try {
    if (!token) return { success: true };
    const { error } = await supabase
      .from('sessions')
      .delete()
      .eq('token', token);
    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] deleteSession:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 54. deleteAllSessionsForSubscriber ────────────────────────────────────────

async function deleteAllSessionsForSubscriber(subscriberId) {
  try {
    const { error } = await supabase
      .from('sessions')
      .delete()
      .eq('subscriber_id', subscriberId);
    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] deleteAllSessionsForSubscriber:', err.message);
    return { success: false, error: err.message };
  }
}

// ── 55. getPublicStats ────────────────────────────────────────────────────────

async function getPublicStats() {
  try {
    const now           = new Date();
    const todayStart    = new Date(now); todayStart.setHours(0, 0, 0, 0);
    const sevenDaysAgo  = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

    const [briefsTodayRes, sentLastWeekRes, totalLastWeekRes, activeRes] = await Promise.all([
      supabase
        .from('message_logs')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'sent')
        .gte('sent_at', todayStart.toISOString()),

      supabase
        .from('message_logs')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'sent')
        .gte('sent_at', sevenDaysAgo.toISOString()),

      supabase
        .from('message_logs')
        .select('id', { count: 'exact', head: true })
        .gte('sent_at', sevenDaysAgo.toISOString()),

      supabase
        .from('subscribers')
        .select('id', { count: 'exact', head: true })
        .in('status', ['paid', 'trial']),
    ]);

    const briefs_today    = briefsTodayRes.count   ?? 0;
    const sent_week       = sentLastWeekRes.count  ?? 0;
    const total_week      = totalLastWeekRes.count ?? 0;
    const delivery_rate   = total_week > 0 ? Math.round((sent_week / total_week) * 100) : 100;

    return {
      briefs_sent_today: briefs_today,
      delivery_rate,
      total_subscribers: activeRes.count ?? 0,
      avg_send_time:     '8:14 AM IST',
      uptime:            '99.1%',
    };
  } catch (err) {
    console.error('[db] getPublicStats:', err.message);
    return {
      briefs_sent_today: 0,
      delivery_rate:     0,
      total_subscribers: 0,
      avg_send_time:     '8:14 AM IST',
      uptime:            '99.1%',
    };
  }
}

// ── 49. bulkUpdateStatus ──────────────────────────────────────────────────────

async function bulkUpdateStatus(ids, status) {
  try {
    if (!Array.isArray(ids) || ids.length === 0) {
      return { success: false, error: 'ids must be a non-empty array' };
    }

    const { data, error } = await supabase
      .from('subscribers')
      .update({ status })
      .in('id', ids)
      .select('id');

    if (error) throw error;
    return { success: true, count: data.length };
  } catch (err) {
    console.error('[db] bulkUpdateStatus:', err.message);
    return { success: false, error: err.message };
  }
}
// ── Pending signup / OTP helpers ─────────────────────────────────────────────

async function getPendingSignupByPhone(phone) {
  const { data, error } = await supabase
    .from('pending_signups')
    .select('*')
    .eq('phone', phone)
    .maybeSingle();

  if (error) throw error;
  return data || null;
}

async function savePendingSignup(signup) {
  const { data, error } = await supabase
    .from('pending_signups')
    .upsert(signup, { onConflict: 'phone' })
    .select()
    .single();

  if (error) throw error;
  return data;
}
async function getPendingSignupByEmail(email) {
  const { data, error } = await supabase
    .from('pending_signups')
    .select('*')
    .ilike('email', email)
    .maybeSingle();

  if (error) throw error;
  return data || null;
}
async function deletePendingSignupByPhone(phone) {
  const { error } = await supabase
    .from('pending_signups')
    .delete()
    .eq('phone', phone);

  if (error) throw error;
  return true;
}

// Strict lookups for authentication flows: unlike the legacy helpers above,
// database errors must not be mistaken for a missing account.
async function getSubscriberByPhoneStrict(phone) {
  const { data, error } = await supabase.from('subscribers').select('*').eq('phone', phone).maybeSingle();
  if (error) throw error;
  return data || null;
}

async function getSubscriberByEmailStrict(email) {
  const { data, error } = await supabase.from('subscribers').select('*').ilike('email', email).limit(1);
  if (error) throw error;
  return Array.isArray(data) && data.length ? data[0] : null;
}

// Compare-and-swap attempt increment. Only one concurrent request can advance
// a given count; the caller retries after a lost race.
async function incrementPendingSignupAttempts(phone, sessionId, expected) {
  const { data, error } = await supabase.from('pending_signups')
    .update({ otp_verify_attempts: expected + 1, updated_at: new Date().toISOString() })
    .eq('phone', phone).eq('otp_session_id', sessionId)
    .eq('otp_verify_attempts', expected).is('verify_claim_id', null)
    .select('phone').maybeSingle();
  if (error) throw error;
  return !!data;
}

async function reserveSignupOtpRequest(phone, lockId) {
  const { data, error } = await supabase.rpc('reserve_signup_otp_request', {
    p_phone: phone,
    p_lock_id: lockId,
  });
  if (error) throw error;
  return Array.isArray(data) ? data[0] : data;
}

async function releaseSignupOtpRequest(phone, lockId) {
  const { error } = await supabase.rpc('release_signup_otp_request', {
    p_phone: phone,
    p_lock_id: lockId,
  });
  if (error) throw error;
  return true;
}

async function cancelSignupOtpRequest(phone, lockId) {
  const { error } = await supabase.rpc('cancel_signup_otp_request', {
    p_phone: phone,
    p_lock_id: lockId,
  });
  if (error) throw error;
  return true;
}

async function claimPendingSignup(phone, sessionId, claimId) {
  const now = new Date();
  // Leave time before the five-minute OTP expiry for a crashed verification
  // claim to be taken over while that same OTP is still valid.
  const claimCutoff = new Date(now.getTime() - 2 * 60 * 1000).toISOString();
  const { data, error } = await supabase.from('pending_signups')
    .update({ verify_claim_id: claimId, verify_claimed_at: now.toISOString(), updated_at: now.toISOString() })
    .eq('phone', phone).eq('otp_session_id', sessionId)
    .gt('otp_expires_at', now.toISOString()).lt('otp_verify_attempts', 5)
    .or(`verify_claim_id.is.null,verify_claimed_at.lt.${claimCutoff}`)
    .select().maybeSingle();
  if (error) throw error;
  return data || null;
}

async function releasePendingSignupClaim(phone, sessionId, claimId) {
  const { error } = await supabase.from('pending_signups')
    .update({ verify_claim_id: null, verify_claimed_at: null, updated_at: new Date().toISOString() })
    .eq('phone', phone).eq('otp_session_id', sessionId).eq('verify_claim_id', claimId);
  if (error) throw error;
  return true;
}

async function deleteClaimedPendingSignup(phone, sessionId, claimId) {
  const { error } = await supabase.from('pending_signups').delete()
    .eq('phone', phone).eq('otp_session_id', sessionId).eq('verify_claim_id', claimId);
  if (error) throw error;
  return true;
}

async function deletePendingSignupBySession(phone, sessionId) {
  const { error } = await supabase.from('pending_signups').delete()
    .eq('phone', phone).eq('otp_session_id', sessionId).is('verify_claim_id', null);
  if (error) throw error;
  return true;
}

// Password recovery state is intentionally separate from pending signup state.
async function getPasswordResetRequest(phone) {
  const { data, error } = await supabase
    .from('password_reset_requests')
    .select('phone, subscriber_id, otp_session_id, expires_at, attempt_count')
    .eq('phone', phone)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

async function reservePasswordResetRequest(phone, lockId) {
  const { data, error } = await supabase.rpc('reserve_password_reset_request', {
    p_phone: phone,
    p_lock_id: lockId,
  });
  if (error) throw error;
  return Array.isArray(data) ? data[0] : data;
}

async function releasePasswordResetRequest(phone, lockId) {
  const { error } = await supabase.rpc('release_password_reset_request', {
    p_phone: phone,
    p_lock_id: lockId,
  });
  if (error) throw error;
  return true;
}

async function cancelPasswordResetRequest(phone, lockId) {
  const { error } = await supabase.rpc('cancel_password_reset_request', {
    p_phone: phone,
    p_lock_id: lockId,
  });
  if (error) throw error;
  return true;
}

async function enqueuePasswordResetDelivery(phone, requestId) {
  const { data, error } = await supabase.rpc('enqueue_password_reset_delivery', {
    p_phone: phone,
    p_request_id: requestId,
  });
  if (error) throw error;
  return data === true;
}

async function claimPasswordResetDelivery() {
  const { data, error } = await supabase.rpc('claim_password_reset_delivery');
  if (error) throw error;
  return Array.isArray(data) ? data[0] || null : data || null;
}

async function finishPasswordResetDelivery(queueId, result) {
  const { error } = await supabase.rpc('finish_password_reset_delivery', {
    p_request_id: queueId,
    p_result: result,
  });
  if (error) throw error;
  return true;
}

async function savePasswordResetRequest(phone, subscriberId, otpSessionId, expiresAt) {
  const { data, error } = await supabase.rpc('save_password_reset_request', {
    p_phone: phone,
    p_subscriber_id: subscriberId,
    p_otp_session_id: otpSessionId,
    p_expires_at: new Date(expiresAt).toISOString(),
  });
  if (error) throw error;
  return data === true;
}

async function reservePasswordResetAttempt(phone, otpSessionId) {
  const { data, error } = await supabase.rpc('reserve_password_reset_attempt', {
    p_phone: phone,
    p_otp_session_id: otpSessionId,
  });
  if (error) throw error;
  return data == null ? null : Number(data);
}

async function releasePasswordResetAttempt(phone, otpSessionId, attemptNumber) {
  const { error } = await supabase.rpc('release_password_reset_attempt', {
    p_phone: phone,
    p_otp_session_id: otpSessionId,
    p_attempt_number: attemptNumber,
  });
  if (error) throw error;
  return true;
}

async function completePasswordReset(phone, otpSessionId, passwordHash) {
  const { data, error } = await supabase.rpc('complete_password_reset', {
    p_phone: phone,
    p_otp_session_id: otpSessionId,
    p_password_hash: passwordHash,
  });
  if (error) throw error;
  return data === true;
}

// Telegram delivery persistence uses a dedicated schema and service-role RPCs.
async function createTelegramLinkToken(tokenHash, subscriberId, expiresAt) {
  const { data, error } = await supabase.rpc('create_telegram_link_token', {
    p_token_hash: tokenHash, p_subscriber_id: subscriberId, p_expires_at: expiresAt,
  });
  if (error) throw error;
  return data === true;
}

async function consumeTelegramLinkToken(updateId, tokenHash, telegramUserId, chatId) {
  const { data, error } = await supabase.rpc('consume_telegram_link_token', {
    p_update_id: updateId, p_token_hash: tokenHash,
    p_telegram_user_id: telegramUserId, p_chat_id: chatId,
  });
  if (error) throw error;
  return data;
}

async function processTelegramCommand(updateId, telegramUserId, chatId, action) {
  const { data, error } = await supabase.rpc('process_telegram_command', {
    p_update_id: updateId, p_telegram_user_id: telegramUserId, p_chat_id: chatId, p_action: action,
  });
  if (error) throw error;
  return data;
}

async function setTelegramPreference(subscriberId, action) {
  const { data, error } = await supabase.rpc('set_telegram_preference', {
    p_subscriber_id: subscriberId, p_action: action,
  });
  if (error) throw error;
  return data;
}

async function getTelegramState(subscriberId) {
  const [connection, preference] = await Promise.all([
    supabase.from('telegram_connections').select('connected_at, disconnected_at')
      .eq('subscriber_id', subscriberId).maybeSingle(),
    supabase.from('telegram_preferences').select('briefing_enabled, paused_at')
      .eq('subscriber_id', subscriberId).maybeSingle(),
  ]);
  if (connection.error) throw connection.error;
  if (preference.error) throw preference.error;
  return {
    connected: Boolean(connection.data && !connection.data.disconnected_at),
    connected_at: connection.data?.connected_at || null,
    briefing_enabled: Boolean(preference.data?.briefing_enabled),
    paused_at: preference.data?.paused_at || null,
  };
}

async function getTelegramRecipients(subscriberIds) {
  if (!Array.isArray(subscriberIds) || !subscriberIds.length) return [];
  const [connections, preferences] = await Promise.all([
    supabase.from('telegram_connections').select('subscriber_id, telegram_user_id, chat_id, disconnected_at')
      .in('subscriber_id', subscriberIds),
    supabase.from('telegram_preferences').select('subscriber_id, briefing_enabled')
      .in('subscriber_id', subscriberIds),
  ]);
  if (connections.error) throw connections.error;
  if (preferences.error) throw preferences.error;
  const prefById = new Map((preferences.data || []).map((p) => [p.subscriber_id, p]));
  return (connections.data || []).map((c) => ({
    subscriber_id: c.subscriber_id,
    chat_id: c.chat_id,
    connected: !c.disconnected_at,
    briefing_enabled: Boolean(prefById.get(c.subscriber_id)?.briefing_enabled),
  }));
}

async function getTelegramRecipient(subscriberId) {
  const rows = await getTelegramRecipients([subscriberId]);
  return rows[0] || null;
}

async function getTelegramAdminSubscribers(ids) {
  let query = supabase.from('subscribers')
    .select('id, name, status, summary_count, trial_ends_at, subscription_expires_at')
    .neq('status', 'deleted');
  if (Array.isArray(ids)) query = query.in('id', ids);
  const { data, error } = await query.order('created_at', { ascending: false });
  if (error) throw error;
  return data || [];
}

async function reserveTelegramDelivery(subscriberId, messageType, idempotencyKey, messageText = null, postSendStatus = null) {
  const { data, error } = await supabase.rpc('reserve_telegram_delivery_v2', {
    p_subscriber_id: subscriberId, p_message_type: messageType, p_idempotency_key: idempotencyKey,
    p_message_text: messageText, p_post_send_status: postSendStatus,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.delivery_id || !row?.lease_token) return null;
  return {
    id: Number(row.delivery_id),
    leaseToken: row.lease_token,
    attemptNumber: Number(row.attempt_number),
  };
}

async function claimDueTelegramRetries(limit = 25) {
  const { data, error } = await supabase.rpc('claim_due_telegram_retries', {
    p_limit: Math.min(Math.max(Number(limit) || 25, 1), 100),
  });
  if (error) throw error;
  return (data || []).map((row) => ({
    id: Number(row.delivery_id),
    subscriberId: row.subscriber_id,
    idempotencyKey: row.idempotency_key,
    messageText: row.message_text,
    postSendStatus: row.post_send_status,
    leaseToken: row.lease_token,
    attemptNumber: Number(row.attempt_number),
  }));
}

async function finishTelegramDelivery(logId, leaseToken, status, messageIds, errorMessage) {
  const { data, error } = await supabase.rpc('finish_telegram_delivery', {
    p_log_id: logId, p_lease_token: leaseToken, p_status: status,
    p_message_ids: messageIds || [], p_error_message: errorMessage || null,
  });
  if (error) throw error;
  return data === true;
}

async function renewTelegramDeliveryLease(logId, leaseToken) {
  const { data, error } = await supabase.rpc('renew_telegram_delivery_lease', {
    p_log_id: logId, p_lease_token: leaseToken,
  });
  if (error) throw error;
  return data === true;
}

async function completeTelegramSummaryDelivery(logId, leaseToken, messageIds, postSendStatus = null) {
  const { data, error } = await supabase.rpc('complete_telegram_summary_delivery_v2', {
    p_log_id: logId, p_lease_token: leaseToken, p_message_ids: messageIds || [],
    p_post_send_status: postSendStatus,
  });
  if (error) throw error;
  return data === true;
}

async function logTelegramDelivery(subscriberId, messageType, status, errorMessage = null, messageIds = []) {
  const { data, error } = await supabase.rpc('log_telegram_delivery', {
    p_subscriber_id: subscriberId, p_message_type: messageType,
    p_status: status, p_error_message: errorMessage, p_message_ids: messageIds,
  });
  if (error) throw error;
  return data;
}

async function getTelegramDeliveryHistory(limit = 100) {
  const { data, error } = await supabase.from('telegram_delivery_logs')
    .select('id, subscriber_id, message_type, status, error_message, created_at, sent_at')
    .order('created_at', { ascending: false }).limit(Math.min(Math.max(Number(limit) || 100, 1), 250));
  if (error) throw error;
  return data || [];
}

async function reserveTelegramChannelDelivery(idempotencyKey, messageText) {
  const { data, error } = await supabase.rpc('reserve_telegram_channel_delivery', {
    p_idempotency_key: idempotencyKey, p_message_text: messageText,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.delivery_id || !row?.lease_token) return null;
  return { id: Number(row.delivery_id), leaseToken: row.lease_token, attemptNumber: Number(row.attempt_number) };
}

async function claimDueTelegramChannelRetries(limit = 5) {
  const { data, error } = await supabase.rpc('claim_due_telegram_channel_retries', {
    p_limit: Math.min(Math.max(Number(limit) || 5, 1), 25),
  });
  if (error) throw error;
  return (data || []).map((row) => ({
    id: Number(row.delivery_id), idempotencyKey: row.idempotency_key,
    messageText: row.message_text, leaseToken: row.lease_token, attemptNumber: Number(row.attempt_number),
  }));
}

async function finishTelegramChannelDelivery(logId, leaseToken, status, messageIds = [], errorMessage = null) {
  const { data, error } = await supabase.rpc('finish_telegram_channel_delivery', {
    p_log_id: logId, p_lease_token: leaseToken, p_status: status,
    p_message_ids: messageIds || [], p_error_message: errorMessage || null,
  });
  if (error) throw error;
  return data === true;
}

async function renewTelegramChannelDeliveryLease(logId, leaseToken) {
  const { data, error } = await supabase.rpc('renew_telegram_channel_delivery_lease', {
    p_log_id: logId, p_lease_token: leaseToken,
  });
  if (error) throw error;
  return data === true;
}

async function getTelegramChannelDeliveryHistory(limit = 50) {
  const { data, error } = await supabase.from('telegram_channel_delivery_logs')
    .select('id, status, error_message, created_at, sent_at, attempt_count')
    .order('created_at', { ascending: false }).limit(Math.min(Math.max(Number(limit) || 50, 1), 250));
  if (error) throw error;
  return data || [];
}

async function getAdminDashboardData() {
  const [subscribers, paid, free, connections, preferences, deliveries] = await Promise.all([
    supabase.from('subscribers').select('id', { count: 'exact', head: true }).neq('status', 'deleted'),
    supabase.from('subscribers').select('id', { count: 'exact', head: true }).eq('status', 'paid')
      .or(`subscription_expires_at.is.null,subscription_expires_at.gt.${new Date().toISOString()}`),
    supabase.from('subscribers').select('id', { count: 'exact', head: true }).eq('status', 'free'),
    supabase.from('telegram_connections').select('subscriber_id', { count: 'exact', head: true }).is('disconnected_at', null),
    supabase.from('telegram_preferences').select('subscriber_id', { count: 'exact', head: true }).eq('briefing_enabled', true),
    supabase.from('telegram_delivery_logs').select('id, subscriber_id, status, message_type, idempotency_key, error_message, created_at, sent_at, subscribers(name)').eq('message_type', 'daily_briefing').order('created_at', { ascending: false }).limit(250),
  ]);
  for (const result of [subscribers, paid, free, connections, preferences, deliveries]) if (result.error) throw result.error;
  const logs = deliveries.data || [];
  let channelLogs = [];
  let channelAvailable = true;
  try {
    const channelResult = await supabase.from('telegram_channel_delivery_logs')
      .select('id, status, error_message, created_at, sent_at, attempt_count')
      .order('created_at', { ascending: false }).limit(250);
    if (channelResult.error) throw channelResult.error;
    channelLogs = channelResult.data || [];
  } catch {
    channelAvailable = false;
  }
  const lastDeliveryAt = logs[0]?.created_at || null;
  const lastIdempotencyKey = logs[0]?.idempotency_key || null;
  const lastRun = lastIdempotencyKey ? logs.filter((row) => row.idempotency_key === lastIdempotencyKey) : [];
  const istNow = new Date(Date.now() + 330 * 60 * 1000);
  const nextIst = new Date(istNow);
  nextIst.setUTCHours(8, 15, 0, 0);
  if (nextIst <= istNow) nextIst.setUTCDate(nextIst.getUTCDate() + 1);
  while ([0, 6].includes(nextIst.getUTCDay())) nextIst.setUTCDate(nextIst.getUTCDate() + 1);
  return {
    subscribers: { total: subscribers.count, paid: paid.count, free: free.count },
    telegram: { connected: connections.count, briefing_opt_ins: preferences.count,
      successful: logs.filter((r) => r.status === 'sent').length, failed: logs.filter((r) => r.status === 'failed').length,
      last_recorded_delivery_at: lastDeliveryAt, last_result: lastRun.length ? { successful: lastRun.filter((r) => r.status === 'sent').length, failed: lastRun.filter((r) => r.status === 'failed').length, pending: lastRun.filter((r) => ['pending', 'unknown'].includes(r.status)).length } : null,
      recent: logs.slice(0, 50),
    },
    channel: { available: channelAvailable,
      successful: channelLogs.filter((r) => r.status === 'sent').length,
      failed: channelLogs.filter((r) => r.status === 'failed').length,
      recent: channelLogs.slice(0, 50),
    },
    scheduler: { schedule: 'Weekdays at 8:15 AM Asia/Kolkata', next_execution_at: new Date(nextIst.getTime() - 330 * 60 * 1000).toISOString(), health: 'unavailable', health_reason: 'The scheduler does not persist runtime health.' },
  };
}
// ── Exports ───────────────────────────────────────────────────────────────────

module.exports = {
  supabase,
  getAllActiveSubscribers,
  getWhatsAppConsentsForSubscribers,
  getWhatsAppConsentBySubscriberId,
  setWhatsAppConsent,
  addSubscriber,
  updateSubscriberSent,
  logMessage,
  getSubscriberByPhone,
  updateSubscriberStatus,
  activateNewSubscriber,
  getAllSubscribers,
  getStats,
  getRecentActivity,
  getSummaries,
  getAnalytics,
  getConfig,
  saveConfig,
  getWebhookLogs,
  logWebhook,
  deleteSubscriber,
  bulkUpdateStatus,
  getSubscriberById,
  getSubscriberBySubscriptionId,
  setSubscriberSubscription,
  claimSubscriberSubscription,
  completeSubscriberSubscriptionClaim,
  releaseSubscriberSubscriptionClaim,
  activateTrialForSubscription,
  markSubscriberPaid,
  markSubscriberUnpaid,
  recordPayment,
  countRecentOtps,
  deleteOtpsForPhone,
  createOtp,
  findValidOtp,
  deleteOtpById,
  createSubscriberIfMissing,
  updateSubscriberProfile,
  upsertTrialSubscriber,
  setSubscriberTrial,
  getRecentMessagesForPhone,
  getPaymentsForPhone,
  logRequest,
  logWebhookEvent,
  enqueueRazorpayWebhookEvent,
  claimRazorpayWebhookEvents,
  finishRazorpayWebhookEvent,
  renewRazorpayWebhookEvent,
  getRazorpayWebhookMetrics,
  applyRazorpaySubscriptionState,
  reconcilePendingRazorpaySubscription,
  cancelSubscriberSubscription,
  getSubscriberByReferralCode,
  setSubscriberReferralCode,
  setSubscriberReferredBy,
  applyReferralBonus,
  applySubscriberReferral,
  countReferralsThisMonth,
  findTrialsExpiringInWindow,
  findExpiredTrials,
  findPausedForWinback,
  findReadyForReferralMessage,
  markSequenceSent,
  setSubscriberStatusOnly,
  getPublicStats,
  getSubscriberByEmail,
  createSubscriberWithPassword,
  setSubscriberPassword,
  createSession,
  getSessionByToken,
  getPendingSignupByPhone,
  getPendingSignupByEmail,
  savePendingSignup,
  deletePendingSignupByPhone,
  getSubscriberByPhoneStrict,
  getSubscriberByEmailStrict,
  incrementPendingSignupAttempts,
  reserveSignupOtpRequest,
  releaseSignupOtpRequest,
  cancelSignupOtpRequest,
  claimPendingSignup,
  releasePendingSignupClaim,
  deleteClaimedPendingSignup,
  deletePendingSignupBySession,
  getPasswordResetRequest,
  reservePasswordResetRequest,
  releasePasswordResetRequest,
  cancelPasswordResetRequest,
  enqueuePasswordResetDelivery,
  claimPasswordResetDelivery,
  finishPasswordResetDelivery,
  reservePasswordResetAttempt,
  releasePasswordResetAttempt,
  completePasswordReset,
  createTelegramLinkToken,
  consumeTelegramLinkToken,
  processTelegramCommand,
  setTelegramPreference,
  getTelegramState,
  getTelegramRecipients,
  getTelegramRecipient,
  getTelegramAdminSubscribers,
  reserveTelegramDelivery,
  claimDueTelegramRetries,
  finishTelegramDelivery,
  renewTelegramDeliveryLease,
  completeTelegramSummaryDelivery,
  logTelegramDelivery,
  getTelegramDeliveryHistory,
  reserveTelegramChannelDelivery,
  claimDueTelegramChannelRetries,
  finishTelegramChannelDelivery,
  renewTelegramChannelDeliveryLease,
  getTelegramChannelDeliveryHistory,
  getAdminDashboardData,
  deleteSession,
  deleteAllSessionsForSubscriber,
};
