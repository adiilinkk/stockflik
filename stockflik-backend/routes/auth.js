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
  getPendingSignupByPhone,
  getPendingSignupByEmail,
  savePendingSignup,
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
  reservePasswordResetAttempt,
  releasePasswordResetAttempt,
  completePasswordReset,
} = require('../services/db');
const { validatePhone }      = require('../services/whatsapp');
const { sendWelcomeMessage } = require('../services/sequences');
const { sendOtp, verifyOtp } = require('../services/twoFactor');
const { isStagingMode, getStagingTestOtp } = require('../services/stagingMode');

const router = express.Router();

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const PASSWORD_RESET_VERIFY_RESPONSE = {
  success: true,
  message: 'If your verification was valid, password recovery is processing. Please try signing in shortly.',
};
const passwordResetTasks = new Set();

async function processPasswordResetVerification(normPhone, otp, newPassword) {
  try {
    const reset = await getPasswordResetRequest(normPhone);
    if (!reset || new Date(reset.expires_at).getTime() <= Date.now() || Number(reset.attempt_count) >= 5) return;

    // Reserve the verification attempt before calling the provider so
    // concurrent requests cannot exceed the five-attempt limit.
    const attempt = await reservePasswordResetAttempt(normPhone, reset.otp_session_id);
    if (!attempt) return;

    let matched;
    try {
      matched = await verifyOtp(reset.otp_session_id, otp);
    } catch {
      console.error('[auth] password reset OTP verification provider failed.');
      await releasePasswordResetAttempt(normPhone, reset.otp_session_id, attempt).catch(() => {});
      return;
    }

    if (!matched) return;
    const passwordHash = hashPassword(newPassword);
    await completePasswordReset(normPhone, reset.otp_session_id, passwordHash);
  } catch {
    console.error('[auth] password reset completion failed.');
  }
}

function schedulePasswordResetVerification(normPhone, otp, newPassword) {
  let task;
  task = new Promise((resolve) => setImmediate(resolve))
    .then(() => processPasswordResetVerification(normPhone, otp, newPassword))
    .finally(() => passwordResetTasks.delete(task));
  passwordResetTasks.add(task);
}

async function waitForPasswordResetTasks() {
  while (passwordResetTasks.size) await Promise.all([...passwordResetTasks]);
}

function passwordResetRequestResponse() {
  const response = { success: true, message: 'If an account exists for this number, an OTP will be sent.' };
  // Staging may expose the synthetic OTP only in explicitly enabled staging mode.
  // Staging must contain synthetic/test accounts only; verify this manually before use.
  if (isStagingMode()) {
    response.staging_only = true;
    response.test_otp = getStagingTestOtp();
  }
  return response;
}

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

// ── POST /api/auth/request-otp ────────────────────────────────────────────────

router.post('/request-otp', async (req, res) => {
  const ip = clientIp(req);

  try {
    const { phone, email, password, confirm_password, name } = req.body || {};

    const normPhone = normalizePhone(phone);
    const normEmail = String(email || '').trim().toLowerCase();

    if (!normPhone) {
      return res.status(400).json({ success: false, error: 'Enter a valid Indian mobile number' });
    }
    if (!isValidEmail(normEmail)) {
      return res.status(400).json({ success: false, error: 'Enter a valid email address' });
    }
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
      return res.status(400).json({ success: false, error: 'Enter your name (up to 80 characters)' });
    }

    const pwIssue = passwordIssue(password);
    if (pwIssue) {
      return res.status(400).json({ success: false, error: pwIssue });
    }
    if (password !== confirm_password) {
      return res.status(400).json({ success: false, error: 'Passwords do not match' });
    }

    // Do not allow duplicate accounts, including previously deleted accounts.
    const existingPhone = await getSubscriberByPhoneStrict(normPhone);
    if (existingPhone) {
      return res.status(409).json({ success: false, error: 'An account with this phone already exists. Try signing in.' });
    }

    const existingEmail = await getSubscriberByEmailStrict(normEmail);
    if (existingEmail) {
      return res.status(409).json({ success: false, error: 'An account with this email already exists. Try signing in.' });
    }

    const pendingByEmail = await getPendingSignupByEmail(normEmail);
    if (pendingByEmail && pendingByEmail.phone !== normPhone) {
      return res.status(409).json({ success: false, error: 'This email is already being used for another pending registration.' });
    }

    const reservationId = crypto.randomUUID();
    const reservation = await reserveSignupOtpRequest(normPhone, reservationId);
    if (!reservation?.allowed) {
      const retryAfter = Math.max(1, Number(reservation?.retry_after_seconds) || 60);
      const messages = {
        busy: 'An OTP request is already in progress. Please try again shortly.',
        cooldown: 'Please wait before requesting another OTP.',
        hourly_limit: 'OTP limit reached. Please try again after one hour.'
      };
      const error = messages[reservation?.reason] || 'Could not process the OTP request. Please try again later.';
      return res.status(429).json({ success: false, error, retry_after_seconds: retryAfter });
    }

    let smsDelivered = false;
    try {
      let otpResult;
      try {
        otpResult = await sendOtp(normPhone.replace(/^\+/, ''));
        smsDelivered = true;
      } catch (err) {
        console.error('[auth] OTP delivery failed:', err.message);
        return res.status(502).json({ success: false, error: 'Could not send OTP. Please try again later.' });
      }

      const now = new Date();
      const passwordHash = hashPassword(password);
      await savePendingSignup({
        phone: normPhone,
        email: normEmail,
        name: name.trim(),
        password_hash: passwordHash,
        otp_session_id: otpResult.sessionId,
        otp_expires_at: new Date(now.getTime() + 5 * 60 * 1000).toISOString(),
        otp_requests_count: reservation.request_count,
        last_otp_sent_at: now.toISOString(),
        otp_verify_attempts: 0,
        verify_claim_id: null,
        verify_claimed_at: null,
        updated_at: now.toISOString()
      });

      await logRequest({
        endpoint: '/api/auth/request-otp', method: 'POST', ip, phone: normPhone,
        status_code: 200, note: 'OTP requested'
      });
      if (isStagingMode()) {
        return res.json({ success: true, staging_only: true, test_otp: getStagingTestOtp(), message: 'STAGING ONLY: Use the displayed test OTP. No SMS was sent.' });
      }
      return res.json({ success: true, message: 'OTP sent to your mobile number.' });
    } finally {
      const finishReservation = smsDelivered ? releaseSignupOtpRequest : cancelSignupOtpRequest;
      await finishReservation(normPhone, reservationId).catch((err) => {
        console.error('[auth] OTP request reservation release failed:', err.message);
      });
    }

  } catch (err) {
    console.error('[auth] /request-otp error:', err.message);
    return res.status(500).json({ success: false, error: 'Could not process registration.' });
  }
});


// ── POST /api/auth/verify-otp ─────────────────────────────────────────────────

router.post('/verify-otp', async (req, res) => {
  const ip = clientIp(req);
  let claimedPending = null;
  let claimId = null;

  try {
    const normPhone = normalizePhone(req.body?.phone);
    const otp = String(req.body?.otp || '').trim();

    if (!normPhone || !/^\d{4,8}$/.test(otp)) {
      return res.status(400).json({ success: false, error: 'Enter a valid phone number and OTP.' });
    }

    let pending = await getPendingSignupByPhone(normPhone);

    if (!pending) {
      return res.status(400).json({ success: false, error: 'No pending registration found. Please request a new OTP.' });
    }

    if (new Date(pending.otp_expires_at).getTime() <= Date.now()) {
      await deletePendingSignupBySession(normPhone, pending.otp_session_id);
      return res.status(400).json({ success: false, error: 'OTP expired. Please request a new one.' });
    }

    let attempts = Number(pending.otp_verify_attempts || 0);

    if (attempts >= 5) {
      await deletePendingSignupBySession(normPhone, pending.otp_session_id);
      return res.status(429).json({ success: false, error: 'Too many incorrect attempts. Please request a new OTP.' });
    }

    let matched;
    try {
      matched = await verifyOtp(pending.otp_session_id, otp);
    } catch (err) {
      console.error('[auth] OTP verification service failed:', err.message);
      return res.status(502).json({ success: false, error: 'OTP verification is temporarily unavailable.' });
    }

    if (!matched) {
      // CAS retries prevent concurrent bad guesses from losing increments.
      let incremented = false;
      for (let retry = 0; retry < 5 && !incremented; retry++) {
        incremented = await incrementPendingSignupAttempts(normPhone, pending.otp_session_id, attempts);
        if (!incremented) {
          const refreshed = await getPendingSignupByPhone(normPhone);
          if (!refreshed) break;
          if (refreshed.otp_session_id !== pending.otp_session_id) {
            return res.status(409).json({ success: false, error: 'A newer OTP was requested. Enter the latest code.' });
          }
          attempts = Number(refreshed.otp_verify_attempts || 0);
        }
      }
      if (!incremented) return res.status(429).json({ success: false, error: 'Please try again.' });
      const nextAttempts = attempts + 1;

      if (nextAttempts >= 5) {
        await deletePendingSignupBySession(normPhone, pending.otp_session_id);
        return res.status(429).json({ success: false, error: 'Too many incorrect attempts. Please request a new OTP.' });
      }

      return res.status(400).json({
        success: false,
        error: `Incorrect OTP. ${5 - nextAttempts} attempts remaining.`
      });
    }

    claimId = crypto.randomUUID();
    claimedPending = await claimPendingSignup(normPhone, pending.otp_session_id, claimId);
    if (!claimedPending) {
      return res.status(409).json({ success: false, error: 'This OTP is no longer current or is already being verified.' });
    }
    pending = claimedPending;

    // Recheck account uniqueness before creating the subscriber.
    const existingPhone = await getSubscriberByPhoneStrict(normPhone);
    const existingEmail = await getSubscriberByEmailStrict(pending.email);

    if (existingPhone || existingEmail) {
      await deleteClaimedPendingSignup(normPhone, pending.otp_session_id, claimId);
      claimedPending = null;
      return res.status(409).json({ success: false, error: 'An account with these details already exists. Please sign in.' });
    }

    const created = await createSubscriberWithPassword({
      phone: normPhone,
      email: pending.email,
      name: pending.name,
      passwordHash: pending.password_hash
    });

    if (!created.success) {
      if (created.errorCode === '23505') {
        await deleteClaimedPendingSignup(normPhone, pending.otp_session_id, claimId);
        claimedPending = null;
        return res.status(409).json({ success: false, error: 'An account with these details already exists. Please sign in.' });
      }
      await releasePendingSignupClaim(normPhone, pending.otp_session_id, claimId);
      claimedPending = null;
      console.error('[auth] subscriber creation failed:', created.error);
      return res.status(500).json({ success: false, error: 'Could not create your account. Please try again.' });
    }

    await ensureReferralCode(created.data);

    // Remove only the exact OTP registration this request claimed.
    await deleteClaimedPendingSignup(normPhone, pending.otp_session_id, claimId);
    claimedPending = null;

    const token = generateSessionToken();
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

    const session = await createSession(created.data.id, token, expiresAt);

    if (!session || !session.success) {
      return res.status(500).json({
        success: false,
        error: 'Your account was created, but automatic login failed. Please sign in.'
      });
    }

    if (created.data.phone && !isStagingMode()) {
      sendWelcomeMessage(created.data.phone, created.data.name)
        .then((r) => {
          if (r && r.success) markSequenceSent(created.data.id, 'welcome_sent_at');
        })
        .catch((err) => console.error('[auth] welcome message error:', err.message));
    }

    await logRequest({
      endpoint: '/api/auth/verify-otp',
      method: 'POST',
      ip,
      phone: normPhone,
      status_code: 200,
      note: 'OTP verified and signup completed'
    });

    return res.json({
      success: true,
      token,
      expires_at: expiresAt.toISOString(),
      subscriber: sanitizeSubscriber(created.data)
    });

  } catch (err) {
    if (claimedPending && claimId) {
      await releasePendingSignupClaim(claimedPending.phone, claimedPending.otp_session_id, claimId).catch(() => {});
    }
    console.error('[auth] /verify-otp error:', err.message);
    return res.status(500).json({ success: false, error: 'Could not complete registration.' });
  }
});

router.post('/signup', (req, res) => {
  return res.status(410).json({
    success: false,
    error: 'Direct signup is disabled. Please register with mobile OTP.'
  });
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

// ── OTP password recovery ─────────────────────────────────────────────────────

router.post('/password-reset/request-otp', async (req, res) => {
  const normPhone = normalizePhone(req.body?.phone);
  if (!normPhone) {
    return res.status(400).json({ success: false, error: 'Enter a valid Indian mobile number.' });
  }

  const requestId = crypto.randomUUID();
  let reservation;
  try {
    reservation = await reservePasswordResetRequest(normPhone, requestId);
    if (!reservation?.allowed) {
      return res.status(429).json({
        success: false,
        error: 'Please wait before requesting another reset code.',
        retry_after_seconds: Math.max(1, Number(reservation?.retry_after_seconds) || 60),
      });
    }

    let queued = false;
    try {
      queued = await enqueuePasswordResetDelivery(normPhone, requestId);
    } catch (err) {
      // Do not log phone numbers, account lookup results, or provider details.
      console.error('[auth] password reset request could not be queued.');
    } finally {
      const finish = queued ? releasePasswordResetRequest : cancelPasswordResetRequest;
      await finish(normPhone, requestId).catch((err) => {
        console.error('[auth] password reset request reservation cleanup failed.');
      });
    }

    return res.status(202).json(passwordResetRequestResponse());
  } catch (err) {
    console.error('[auth] password reset request processing failed.');
    return res.status(500).json({ success: false, error: 'Could not process the request. Please try again.' });
  }
});

router.post('/password-reset/verify-otp', async (req, res) => {
  const normPhone = normalizePhone(req.body?.phone);
  const otp = String(req.body?.otp || '').trim();
  const newPassword = req.body?.new_password;

  if (!normPhone || !/^\d{4,8}$/.test(otp) || passwordIssue(newPassword)) {
    return res.status(202).json(PASSWORD_RESET_VERIFY_RESPONSE);
  }

  // Respond before touching recovery state; request timing cannot disclose
  // whether a reset row or subscriber exists. Secrets remain process-local.
  schedulePasswordResetVerification(normPhone, otp, newPassword);
  return res.status(202).json(PASSWORD_RESET_VERIFY_RESPONSE);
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
  waitForPasswordResetTasks,
  generateUniqueReferralCode,
  ensureReferralCode,
};
