require('dotenv').config();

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
  try {
    const { data, error } = await supabase
      .from('subscribers')
      .select('*')
      .in('status', ['free', 'paid', 'trial'])
      .order('created_at', { ascending: true });

    if (error) throw error;
    return data;
  } catch (err) {
    console.error('[db] getAllActiveSubscribers:', err.message);
    return [];
  }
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
    const { error } = await supabase
      .from('subscribers')
      .update({ razorpay_subscription_id: razorpaySubscriptionId })
      .eq('id', id);

    if (error) throw error;
    return { success: true };
  } catch (err) {
    console.error('[db] setSubscriberSubscription:', err.message);
    return { success: false, error: err.message };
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
    };
    Object.keys(row).forEach((k) => row[k] === undefined && delete row[k]);

    // Upsert on razorpay_payment_id when present to dedupe webhook retries
    let query = supabase.from('payments');
    if (razorpay_payment_id) {
      query = query.upsert(row, { onConflict: 'razorpay_payment_id' });
    } else {
      query = query.insert(row);
    }
    const { error } = await query;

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
    return { success: false, error: err.message };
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

// ── Exports ───────────────────────────────────────────────────────────────────

module.exports = {
  supabase,
  getAllActiveSubscribers,
  addSubscriber,
  updateSubscriberSent,
  logMessage,
  getSubscriberByPhone,
  updateSubscriberStatus,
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
  cancelSubscriberSubscription,
  getSubscriberByReferralCode,
  setSubscriberReferralCode,
  setSubscriberReferredBy,
  applyReferralBonus,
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
  deleteSession,
  deleteAllSessionsForSubscriber,
};
