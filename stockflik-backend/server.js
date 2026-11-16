require('dotenv').config();
const { isStagingMode, validateStagingConfiguration, registerScheduledJobs } = require('./services/stagingMode');
try {
  validateStagingConfiguration();
} catch (err) {
  console.error(`[startup] ${err.message}`);
  process.exit(1);
}
const path = require('path');
const express    = require('express');
const cors       = require('cors');
const helmet     = require('helmet');
const morgan     = require('morgan');
const cron       = require('node-cron');
const rateLimit  = require('express-rate-limit');

const subscribeRouter    = require('./routes/subscribe');
const adminRouter        = require('./routes/admin');
const { router: webhookRouter } = require('./routes/webhook');
const statsRouter        = require('./routes/stats');
const { router: paymentRouter, webhookHandler: razorpayWebhookHandler } = require('./routes/payment');
const { router: authRouter, referralRouter } = require('./routes/auth');
const { router: telegramRouter } = require('./routes/telegram');
const { logRequest }     = require('./services/db');
const { startPasswordResetWorker } = require('./services/passwordResetWorker');
const { start: startTelegramRetryWorker } = require('./services/telegramRetryWorker');
const { start: startTelegramChannelRetryWorker } = require('./services/telegramChannelRetryWorker');
const razorpayWebhookWorker = require('./services/razorpayWebhookWorker');
const { runMorningSummary }   = require('./jobs/sendSummary');
const {
  runHourlyTrialCheck,
  runDailyWinback,
} = require('./jobs/sequenceRunner');

const app  = express();
const PORT = process.env.PORT || 3000;

if (isStagingMode()) {
  console.log('[startup] STOCKFLIK_STAGING enabled; 2Factor, WhatsApp, scheduled jobs, and payment integrations are disabled.');
  console.log('[startup] Telegram delivery is also disabled.');
}

// Trust the first hop (load balancer / reverse proxy) so req.ip + rate-limit
// keys see the real client IP, not the LB.
app.set('trust proxy', 1);

// ── Security headers ──────────────────────────────────────────────────────────
// CSP disabled because Razorpay Checkout JS needs to inject inline scripts +
// external iframes that strict CSP blocks. Helmet defaults cover everything else.

app.use(
  helmet({
    contentSecurityPolicy: false,
  })
);

// ── CORS — allowlist ──────────────────────────────────────────────────────────

const CORS_ALLOWLIST = new Set([
  'https://stockflik.com',
  'https://www.stockflik.com',
  'https://stockfliklive-production.up.railway.app',
  'https://stockflik-production-693384b0.up.railway.app',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
]);
if (isStagingMode()) CORS_ALLOWLIST.add('http://127.0.0.1:3101');

app.use(
  cors({
    origin(origin, cb) {
      // Allow no-origin requests (curl, server-to-server, mobile webview).
      if (!origin) return cb(null, true);
      if (CORS_ALLOWLIST.has(origin)) return cb(null, true);
      return cb(new Error(`CORS: origin ${origin} not allowed`));
    },
    credentials: true,
  })
);
app.use(morgan('dev'));

// ── Razorpay webhook — needs raw body for HMAC, mount BEFORE express.json ────

app.post(
  '/api/payment/webhook',
  ...(isStagingMode() ? [(req, res) => res.status(503).json({ success: false, error: 'Payments are disabled in staging mode.' })] : []),
  express.raw({ type: 'application/json' }),
  razorpayWebhookHandler
);

// ── Body parsing + body size limit (10kb) ────────────────────────────────────

app.use(express.json({
  limit: '10kb',
  verify(req, res, buffer) {
    if (req.path === '/' || req.path === '/webhook') req.rawBody = Buffer.from(buffer);
  },
}));
app.use(express.urlencoded({ extended: false, limit: '10kb' }));

// ── Content-Type validation for POST routes ──────────────────────────────────
// We don't enforce this on the webhook (already handled above with raw body).

app.use((req, res, next) => {
  if (req.method !== 'POST' && req.method !== 'PUT') return next();
  // Path is already past express.raw — webhook handled separately.
  const ct = req.headers['content-type'] || '';
  // Body-less POST is fine (e.g., send-now)
  const hasBody = req.headers['content-length'] && req.headers['content-length'] !== '0';
  if (hasBody && !ct.toLowerCase().includes('application/json')) {
    return res.status(415).json({ error: 'Unsupported Media Type — use application/json' });
  }
  next();
});

// ── Rate limiters ─────────────────────────────────────────────────────────────

const rl = (windowMs, max, label) =>
  rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders:   false,
    message:         { error: `Too many requests (${label}). Please try again later.` },
  });

const signupLimiter    = rl(60 * 60 * 1000,       5, 'auth/signup');
const loginLimiter     = rl(15 * 60 * 1000,      10, 'auth/login');
const subscribeLimiter = rl(15 * 60 * 1000,       5, 'subscribe');
const paymentLimiter   = rl(15 * 60 * 1000,      10, 'payment');
const adminLimiter     = rl(15 * 60 * 1000,      20, 'admin');
const authLimiter      = rl(15 * 60 * 1000,      30, 'auth');
const passwordResetRequestLimiter = rl(60 * 60 * 1000, 5, 'password reset request');
const passwordResetVerifyLimiter  = rl(15 * 60 * 1000, 10, 'password reset verification');
const telegramAccountLimiter = rl(15 * 60 * 1000, 20, 'telegram account settings');

// Targeted signup/login limiters take precedence by mount order.
app.use('/api/auth/request-otp', signupLimiter);
app.use('/api/auth/verify-otp', loginLimiter);
app.use('/api/auth/login', loginLimiter);
app.use('/api/auth/password-reset/request-otp', passwordResetRequestLimiter);
app.use('/api/auth/password-reset/verify-otp', passwordResetVerifyLimiter);
app.use('/api/auth', authLimiter);

// ── Health check (no rate limit) ─────────────────────────────────────────────

app.get('/health', (req, res) => {
  res.json({
    status:  'ok',
    service: 'Stockflik Backend',
    time:    new Date().toISOString(),
  });
});

// ── Payment audit logger — applies to all /api/payment/* requests ────────────
// Runs after express.json so we can capture phone from body if present.

app.use('/api/payment', (req, res, next) => {
  if (isStagingMode()) return res.status(503).json({ success: false, error: 'Payments are disabled in staging mode.' });
  const xfwd = req.headers['x-forwarded-for'];
  const ip   = (typeof xfwd === 'string' && xfwd.length)
    ? xfwd.split(',')[0].trim()
    : req.ip || null;

  res.on('finish', () => {
    const phone = req.body?.phone || req.params?.phone || null;
    logRequest({
      endpoint:    `/api/payment${req.path}`,
      method:      req.method,
      ip,
      phone,
      status_code: res.statusCode,
      note:        null,
    }).catch((err) => console.error('[server] payment audit log error:', err.message));
  });
  next();
});

// ── Routes ────────────────────────────────────────────────────────────────────

app.use('/api/auth',     authRouter);
app.use('/api/referral', authLimiter, referralRouter);
app.use('/api/stats',    statsRouter);
app.use('/api/admin',    adminLimiter, adminRouter);
app.use('/api/payment',  paymentLimiter, paymentRouter);
app.use('/api/subscribe', subscribeLimiter, subscribeRouter);
app.use('/api/telegram/link', telegramAccountLimiter);
app.use('/api/telegram/preferences', telegramAccountLimiter);
app.use('/api/telegram', telegramRouter);
// Public pages are served only from this fixed allowlist. Request paths never
// participate in filesystem path construction.
const PUBLIC_ROOT = path.resolve(__dirname);
const PUBLIC_FILES = Object.freeze({
  '/': 'stockflik-public.html',
  '/stockflik-public.html': 'stockflik-public.html',
  '/stockflik-public': 'stockflik-public.html',
  '/stockflik-portal.html': 'stockflik-portal.html',
  '/stockflik-portal': 'stockflik-portal.html',
  '/stockflik-admin.html': 'stockflik-admin.html',
  '/stockflik-admin': 'stockflik-admin.html',
  '/stockflik-legal.html': 'stockflik-legal.html',
  '/stockflik-legal': 'stockflik-legal.html',
  '/stockflik-stats.html': 'stockflik-stats.html',
  '/stockflik-stats': 'stockflik-stats.html',
  '/logo_f.png': 'logo_f.png',
});

function sendPublicFile(req, res, next) {
  // Preserve Meta's verification handshake on GET /.
  if (req.path === '/' && req.query['hub.mode']) return next();

  const filename = PUBLIC_FILES[req.path];
  if (!filename) return next();

  const filePath = path.resolve(PUBLIC_ROOT, filename);
  const relativePath = path.relative(PUBLIC_ROOT, filePath);
  if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) return next();

  return res.sendFile(filePath, { maxAge: 0 }, (err) => {
    if (err) next(err);
  });
}

app.get(Object.keys(PUBLIC_FILES), sendPublicFile);

app.use('/',             webhookRouter);

// ── Global error handler ──────────────────────────────────────────────────────

app.use((err, req, res, next) => {
  if (err && /CORS/.test(err.message)) {
    return res.status(403).json({ error: err.message });
  }
  console.error(`[error] ${req.method} ${req.path}:`, err.message);
  res.status(500).json({ error: 'Internal server error' });
});

// ── Cron job — weekdays 8:15 AM IST ──────────────────────────────────────────

function startServer() {
  if (!isStagingMode()) razorpayWebhookWorker.start();
const jobsStarted = registerScheduledJobs(cron, [
  {
    expression: '15 8 * * 1-5',
    handler: async () => {
      try { await runMorningSummary(); }
      catch (err) { console.error('[cron] runMorningSummary failed:', err.message); }
    },
    options: { timezone: 'Asia/Kolkata' },
  },
  {
    expression: '0 * * * *',
    handler: async () => {
      try { await runHourlyTrialCheck(); }
      catch (err) { console.error('[cron] runHourlyTrialCheck failed:', err.message); }
    },
    options: { timezone: 'Asia/Kolkata' },
  },
  {
    expression: '0 9 * * *',
    handler: async () => {
      try { await runDailyWinback(); }
      catch (err) { console.error('[cron] runDailyWinback failed:', err.message); }
    },
    options: { timezone: 'Asia/Kolkata' },
  },
]);

// Recovery OTP requests are processed from the service-role-only database queue.
// A database claim ensures only one app instance handles each queued request.
startPasswordResetWorker();
if (jobsStarted) {
  startTelegramRetryWorker();
  if (String(process.env.TELEGRAM_CHANNEL_ID || '').trim()) startTelegramChannelRetryWorker();
}

if (jobsStarted) {
  console.log('Cron jobs scheduled:');
  console.log('  · Morning summary  — weekdays 8:15 AM IST');
  console.log('  · Trial/seq check  — hourly on the hour IST');
  console.log('  · Win-back         — daily 9:00 AM IST');
} else {
  console.log('[startup] Cron jobs disabled in staging mode.');
}

// ── Start server ──────────────────────────────────────────────────────────────

app.listen(PORT, isStagingMode() ? '127.0.0.1' : '0.0.0.0', () => {
  console.log('====================================');
  console.log('STOCKFLIK BACKEND RUNNING');
  console.log(`Port: ${PORT}`);
  console.log(`Admin password: ${process.env.ADMIN_PASSWORD ? '[set]' : '[NOT SET]'}`);
  console.log('Cron: Weekdays 8:15 AM IST');
  console.log('====================================');
});
}

if (require.main === module) startServer();
module.exports = app;
