const express = require('express');
const crypto  = require('crypto');

const {
  getSubscriberByPhone,
  getSubscriberById,
  getSubscriberByEmail,
  createSubscriberWithPassword,
  setSubscriberPassword,
  updateSubscriberProfile,
  getRecentMessagesForPhone,
  getPaymentsForPhone,
  logRequest,
  getSubscriberByReferralCode,
  setSubscriberReferralCode,
  setSubscriberReferredBy,
  applyReferralBonus,
  markSequenceSent,
  createSession,
  getSessionByToken,
  deleteSession,
} = require('../services/db');
const { validatePhone }      = require('../services/whatsapp');
const { sendWelcomeMessage } = require('../services/sequences');

const router = express.Router();

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// ── Password hashing (Node built-in scrypt — no native deps) ────────────────
// Stored format: `scrypt$<N>$<saltHex>$<hashHex>` so we can rotate params later.

const SCRYPT_N    = 16384;
const SCRYPT_r    = 8;
const SCRYPT_p    = 1;
const SCRYPT_LEN  = 64;

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, SCRYPT_LEN, {
    N: SCRYPT_N, r: SCRYPT_r, p: SCRYPT_p,
  });
  return `scrypt$${SCRYPT_N}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'scrypt') return false;
  const N = parseInt(parts[1], 10) || SCRYPT_N;
  const salt = Buffer.from(parts[2], 'hex');
  const expected = Buffer.from(parts[3], 'hex');
  let actual;
  try {
    actual = crypto.scryptSync(String(password), salt, expected.length, {
      N, r: SCRYPT_r, p: SCRYPT_p,
    });
  } catch {
    return false;
  }
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

// ── Token + referral helpers ─────────────────────────────────────────────────

function generateSessionToken() {
  return 'sk_' + crypto.randomBytes(32).toString('hex');
}

const REFERRAL_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateReferralCode() {
  const bytes = crypto.randomBytes(6);
  let code = '';
  for (let i = 0; i < 6; i++) code += REFERRAL_ALPHABET[bytes[i] % REFERRAL_ALPHABET.length];
  return code;
}

async function generateUniqueReferralCode(maxAttempts = 6) {
  for (let i = 0; i < maxAttempts; i++) {
    const code = generateReferralCode();
    const existing = await getSubscriberByReferralCode(code);
    if (!existing) return code;
  }
  return generateReferralCode() + crypto.randomBytes(1).toString('hex').toUpperCase();
}

async function ensureReferralCode(subscriber) {
  if (!subscriber) return null;
  if (subscriber.referral_code) return subscriber.referral_code;
  const code = await generateUniqueReferralCode();
  await setSubscriberReferralCode(subscriber.id, code);
  subscriber.referral_code = code;
  return code;
}

// ── Request helpers ──────────────────────────────────────────────────────────

function clientIp(req) {
  const xfwd = req.headers['x-forwarded-for'];
  if (typeof xfwd === 'string' && xfwd.length) return xfwd.split(',')[0].trim();
  return req.ip || req.socket?.remoteAddress || null;
}

function tokenFromHeader(req) {
  const auth = req.headers['authorization'];
  if (!auth) return null;
  const trimmed = String(auth).trim();
  if (trimmed.toLowerCase().startsWith('bearer ')) return trimmed.slice(7).trim();
  return trimmed;
}

function sanitizeSubscriber(s) {
  if (!s) return null;
  return {
    id:                       s.id,
    phone:                    s.phone,
    name:                     s.name || null,
    email:                    s.email || null,
    status:                   s.status,
    summary_count:            s.summary_count ?? 0,
    trial_ends_at:            s.trial_ends_at || null,
    subscription_expires_at:  s.subscription_expires_at || null,
    razorpay_subscription_id: s.razorpay_subscription_id || null,
    referral_code:            s.referral_code || null,
    total_referred:           s.total_referred ?? 0,
    plan_type:                s.plan_type || null,
    created_at:               s.created_at,
  };
}

// Input normalisation
function normalizePhone(raw) {
  if (!raw) return null;
  let s = String(raw).trim().replace(/\s+/g, '');
  if (/^[6-9]\d{9}$/.test(s)) return '+91' + s;
  if (/^91[6-9]\d{9}$/.test(s)) return '+' + s;
  if (/^\+91[6-9]\d{9}$/.test(s)) return s;
  return null;
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

function passwordIssue(password) {
  if (typeof password !== 'string') return 'Password is required';
  if (password.length < 8)  return 'Password must be at least 8 characters';
  if (password.length > 128) return 'Password is too long';
  if (!/\d/.test(password))  return 'Password must contain a number';
  if (!/[A-Za-z]/.test(password)) return 'Password must contain a letter';
  return null;
}

// ── Auth middleware ──────────────────────────────────────────────────────────
// Looks up the bearer token in the sessions table, attaches the subscriber row.

async function requireAuth(req, res, next) {
  const token = tokenFromHeader(req);
  if (!token) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  const session = await getSessionByToken(token);
  if (!session) {
    return res.status(401).json({ success: false, error: 'Session expired. Please sign in again.' });
  }
  const subscriber = await getSubscriberById(session.subscriber_id);
  if (!subscriber || subscriber.status === 'deleted') {
    return res.status(401).json({ success: false, error: 'Account not found' });
  }
  req.session    = session;
  req.subscriber = subscriber;
  req.token      = token;
  next();
}

// ── POST /api/auth/signup ─────────────────────────────────────────────────────

router.post('/signup', async (req, res) => {
  const ip = clientIp(req);
  try {
    const { phone, email, password, confirm_password, name } = req.body || {};

    const normPhone = normalizePhone(phone);
    if (!normPhone) {
      return res.status(400).json({ success: false, error: 'Enter a valid 10-digit Indian mobile number' });
    }
    if (!isValidEmail(email)) {
      return res.status(400).json({ success: false, error: 'Enter a valid email address' });
    }
    const pwIssue = passwordIssue(password);
    if (pwIssue) {
      return res.status(400).json({ success: false, error: pwIssue });
    }
    if (confirm_password !== undefined && String(password) !== String(confirm_password)) {
      return res.status(400).json({ success: false, error: 'Passwords do not match' });
    }

    // Block duplicates on phone OR email.
    const existingByPhone = await getSubscriberByPhone(normPhone);
    if (existingByPhone && existingByPhone.status !== 'deleted') {
      return res.status(409).json({
        success: false,
        error:   'An account with this phone number already exists. Try signing in.',
      });
    }
    const existingByEmail = await getSubscriberByEmail(email.trim());
    if (existingByEmail && existingByEmail.status !== 'deleted') {
      return res.status(409).json({
        success: false,
        error:   'An account with this email already exists. Try signing in.',
      });
    }

    const passwordHash = hashPassword(password);
    const created = await createSubscriberWithPassword({
      phone:        normPhone,
      email:        email.trim(),
      name:         name ? String(name).trim().slice(0, 80) : null,
      passwordHash,
    });
    if (!created.success) {
      return res.status(500).json({ success: false, error: 'Could not create account' });
    }

    await ensureReferralCode(created.data);

    // Welcome message — fire and forget so signup doesn't block on WhatsApp.
    if (created.data.phone) {
      sendWelcomeMessage(created.data.phone, created.data.name)
        .then((r) => {
          if (r && r.success) markSequenceSent(created.data.id, 'welcome_sent_at');
        })
        .catch((err) => console.error('[auth] welcome message error:', err.message));
    }

    const token     = generateSessionToken();
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    await createSession(created.data.id, token, expiresAt);

    await logRequest({
      endpoint: '/api/auth/signup', method: 'POST', ip, phone: normPhone,
      status_code: 200, note: 'signup',
    });

    return res.json({
      success:    true,
      token,
      expires_at: expiresAt.toISOString(),
      subscriber: sanitizeSubscriber(created.data),
    });
  } catch (err) {
    console.error('[auth] /signup error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal error' });
  }
});

// ── POST /api/auth/login ──────────────────────────────────────────────────────
// Body: { identifier, password } — identifier is phone OR email.

router.post('/login', async (req, res) => {
  const ip = clientIp(req);
  try {
    const { identifier, phone, email, password } = req.body || {};

    // Prefer explicit identifier; fall back to phone or email fields if given.
    const raw = identifier || phone || email;
    if (!raw) {
      return res.status(400).json({ success: false, error: 'Phone or email required' });
    }
    if (typeof password !== 'string' || password.length === 0) {
      return res.status(400).json({ success: false, error: 'Password required' });
    }

    // Locate subscriber by email if it looks like one, else by phone.
    let subscriber = null;
    if (String(raw).includes('@')) {
      subscriber = await getSubscriberByEmail(String(raw).trim());
    } else {
      const normPhone = normalizePhone(raw);
      if (!normPhone) {
        return res.status(400).json({ success: false, error: 'Invalid phone or email' });
      }
      subscriber = await getSubscriberByPhone(normPhone);
    }

    if (!subscriber || subscriber.status === 'deleted' || !subscriber.password_hash) {
      await logRequest({
        endpoint: '/api/auth/login', method: 'POST', ip,
        phone:    subscriber?.phone || null,
        status_code: 401, note: 'unknown_account_or_no_password',
      });
      return res.status(401).json({ success: false, error: 'Invalid credentials' });
    }

    if (!verifyPassword(password, subscriber.password_hash)) {
      await logRequest({
        endpoint: '/api/auth/login', method: 'POST', ip,
        phone: subscriber.phone,
        status_code: 401, note: 'bad_password',
      });
      return res.status(401).json({ success: false, error: 'Invalid credentials' });
    }

    const token     = generateSessionToken();
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    await createSession(subscriber.id, token, expiresAt);

    await logRequest({
      endpoint: '/api/auth/login', method: 'POST', ip,
      phone: subscriber.phone,
      status_code: 200, note: 'login_ok',
    });

    return res.json({
      success:    true,
      token,
      expires_at: expiresAt.toISOString(),
      subscriber: sanitizeSubscriber(subscriber),
    });
  } catch (err) {
    console.error('[auth] /login error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal error' });
  }
});

// ── POST /api/auth/logout ─────────────────────────────────────────────────────

router.post('/logout', requireAuth, async (req, res) => {
  try {
    await deleteSession(req.token);
    return res.json({ success: true });
  } catch (err) {
    console.error('[auth] /logout error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal error' });
  }
});

// ── GET /api/auth/me ──────────────────────────────────────────────────────────

router.get('/me', requireAuth, async (req, res) => {
  return res.json({ success: true, subscriber: sanitizeSubscriber(req.subscriber) });
});

// ── POST /api/auth/update-profile ─────────────────────────────────────────────

router.post('/update-profile', requireAuth, async (req, res) => {
  try {
    const { name, email } = req.body || {};

    if (email !== undefined && email !== null && email !== '') {
      if (!isValidEmail(email)) {
        return res.status(400).json({ success: false, error: 'Invalid email' });
      }
      // Block changing email to one already used by another account.
      const other = await getSubscriberByEmail(email.trim());
      if (other && other.id !== req.subscriber.id) {
        return res.status(409).json({ success: false, error: 'Email is already in use' });
      }
    }
    if (name !== undefined && name !== null && String(name).length > 80) {
      return res.status(400).json({ success: false, error: 'Name too long' });
    }

    const result = await updateSubscriberProfile(req.subscriber.phone, { name, email });
    if (!result.success) {
      return res.status(500).json({ success: false, error: result.error || 'Update failed' });
    }
    return res.json({ success: true });
  } catch (err) {
    console.error('[auth] /update-profile error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal error' });
  }
});

// ── POST /api/auth/change-password ───────────────────────────────────────────

router.post('/change-password', requireAuth, async (req, res) => {
  try {
    const { current_password, new_password } = req.body || {};
    if (!verifyPassword(current_password, req.subscriber.password_hash)) {
      return res.status(401).json({ success: false, error: 'Current password is incorrect' });
    }
    const pwIssue = passwordIssue(new_password);
    if (pwIssue) {
      return res.status(400).json({ success: false, error: pwIssue });
    }
    const next = hashPassword(new_password);
    const r = await setSubscriberPassword(req.subscriber.id, next);
    if (!r.success) {
      return res.status(500).json({ success: false, error: 'Could not update password' });
    }
    return res.json({ success: true });
  } catch (err) {
    console.error('[auth] /change-password error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal error' });
  }
});

// ── GET /api/auth/recent-briefs ──────────────────────────────────────────────

router.get('/recent-briefs', requireAuth, async (req, res) => {
  try {
    const messages = await getRecentMessagesForPhone(req.subscriber.phone, 5);
    return res.json({ success: true, messages });
  } catch (err) {
    console.error('[auth] /recent-briefs error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal error' });
  }
});

// ── GET /api/auth/payments ───────────────────────────────────────────────────

router.get('/payments', requireAuth, async (req, res) => {
  try {
    const payments = await getPaymentsForPhone(req.subscriber.phone, 20);
    return res.json({ success: true, payments });
  } catch (err) {
    console.error('[auth] /payments error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal error' });
  }
});

// ── Referral routes (mounted separately at /api/referral) ────────────────────

const referralRouter = express.Router();

referralRouter.get('/:code', async (req, res) => {
  try {
    const code = String(req.params.code || '').toUpperCase().trim();
    if (!/^[A-Z0-9]{4,16}$/.test(code)) {
      return res.json({ valid: false });
    }
    const referrer = await getSubscriberByReferralCode(code);
    if (!referrer || referrer.status === 'deleted') {
      return res.json({ valid: false });
    }
    return res.json({
      valid:         true,
      referrer_name: referrer.name || null,
    });
  } catch (err) {
    console.error('[auth] GET /referral/:code error:', err.message);
    return res.status(500).json({ valid: false, error: 'Internal error' });
  }
});

referralRouter.post('/apply', async (req, res) => {
  try {
    const { phone, referral_code } = req.body || {};

    const normPhone = normalizePhone(phone);
    if (!normPhone) {
      return res.status(400).json({ success: false, error: 'Invalid phone' });
    }
    if (!referral_code || typeof referral_code !== 'string') {
      return res.status(400).json({ success: false, error: 'referral_code required' });
    }

    const code = referral_code.toUpperCase().trim();
    const subscriber = await getSubscriberByPhone(normPhone);
    if (!subscriber || subscriber.status === 'deleted') {
      return res.status(404).json({ success: false, error: 'Subscriber not found' });
    }

    const referrer = await getSubscriberByReferralCode(code);
    if (!referrer) {
      return res.status(404).json({ success: false, error: 'Invalid referral code' });
    }
    if (referrer.id === subscriber.id) {
      return res.status(400).json({ success: false, error: 'Cannot refer yourself' });
    }
    if (subscriber.referred_by) {
      return res.status(409).json({
        success: false,
        error:   'Referral already applied to this account',
      });
    }

    await setSubscriberReferredBy(subscriber.id, code);
    const bonus = await applyReferralBonus(referrer.id);
    if (!bonus.success) {
      return res.status(500).json({ success: false, error: 'Could not apply bonus' });
    }

    return res.json({
      success: true,
      bonus:   '1 month free added',
    });
  } catch (err) {
    console.error('[auth] /referral/apply error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal error' });
  }
});

module.exports = {
  router,
  referralRouter,
  requireAuth,
  hashPassword,
  verifyPassword,
  generateUniqueReferralCode,
  ensureReferralCode,
};
