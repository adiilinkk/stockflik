# Stockflik Backend

Node.js service for Stockflik account management, payments, WhatsApp compatibility, and Telegram-first Indian pre-market briefings. Briefings are scheduled Monday through Friday at 8:15 AM Asia/Kolkata. NSE holidays are not detected.

## Runtime and setup

- Node.js 20 or later
- Supabase project; backend access uses a server-only `service_role` key
- Groq API key for AI interpretation
- 2Factor API key for production OTP delivery
- Razorpay keys and plan IDs for paid checkout
- Telegram bot token, username, and webhook secret for Telegram operation
- WhatsApp credentials only if retained WhatsApp features are enabled

Install and run locally:

```bash
npm install
cp .env.example .env
# Fill server-side values in .env
npm start
```

`PORT` is taken from the host environment (default 3000). `NODE_ENV` is not used for security gating; use `STOCKFLIK_STAGING=true` for the explicitly constrained staging mode.

## Environment variables

See `.env.example` for the full template. Important groups:

| Purpose | Variables |
|---|---|
| Database | `SUPABASE_URL`, `SUPABASE_KEY` (service role; never browser-visible) |
| AI | `GROQ_API_KEY` (model is currently hard-coded in `services/gemini.js`) |
| OTP | `TWOFACTOR_API_KEY` (not needed in staging mode) |
| Telegram | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, `TELEGRAM_WEBHOOK_SECRET`; optional `TELEGRAM_CHANNEL_ID` |
| Admin | `ADMIN_PASSWORD` |
| Payments | `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, annual and monthly plan IDs and amounts, total count, trial days |
| WhatsApp compatibility | `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_WEBHOOK_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`, optional `TEMPLATE_NAME` |
| Host/staging | `PORT`, `STOCKFLIK_STAGING`, optional `STAGING_TEST_OTP` |

`GEMINI_API_KEY` and `NSE_API_KEY` are not used by the current application. `TEST_PHONE` is read only by the legacy `test.js` integration script, which can contact providers and send a WhatsApp message; do not use that script for routine tests.

## Database setup and migration order

The service does not apply migrations automatically. Review each SQL file and the target project before applying it. Use a synthetic-data staging project first.

For a fresh database, run `supabase_schema.sql`, then apply required feature migrations in this order:

1. `otp_signup_concurrency_migration.sql` — creates pending signup and OTP rate-limit storage and RPCs. Required by signup.
2. `password_reset_otp_migration.sql` — password reset state, delivery queue, and RPCs.
3. `whatsapp_consent_migration.sql` — required for consent-aware WhatsApp routes and sender eligibility.
4. `telegram_delivery_migration.sql` — Telegram links, preferences, webhook deduplication, private delivery table, and core RPCs.
5. `telegram_durable_retry_migration.sql` — adds persisted private payloads and retry RPCs; requires step 4.
6. `referral_atomic_application_migration.sql` — atomic referral attribution and bonus update; requires the subscriber referral columns from the base schema.
7. `telegram_channel_delivery_migration.sql` — optional independent public-channel table and retry RPCs; requires Telegram channel delivery to be enabled.
8. `razorpay_webhook_durable_migration.sql` — durable webhook queue, retry leases, event-time subscription transitions, and admin metrics; apply after the base schema and before deploying this webhook worker.
9. `razorpay_webhook_reliability_followup_migration.sql` — apply after step 8; terminalizes expired tenth-attempt leases and adds explicit transition outcomes plus payment event idempotency. It preserves existing payment rows.

`staging_setup.sql` is a complete fresh, empty staging-database setup. Do not run it on an existing or production database. It includes the base schema, signup storage/concurrency, and RLS hardening; follow with password reset, WhatsApp consent, Telegram, retry, referral, optional channel, and Razorpay webhook migrations as listed above.

The base schema enables RLS and leaves client roles without policies. Backend operations require the service-role key. If a project previously applied an older `supabase_schema.sql` containing `allow_all_*` policies, those policies must be removed before deployment; rerunning the current base schema drops them. Verify RLS policies and service-role grants manually in Supabase after migration. The application never applies migrations automatically. Review and apply SQL manually to the intended database.

## Product flows

- Signup: request OTP, verify OTP, receive an authenticated session, activate free access, then connect Telegram and explicitly opt into briefings.
- Telegram account endpoints are authenticated. Link tokens are short-lived and one-use; connecting alone leaves briefing consent off.
- Private Telegram delivery is per subscriber. Public-channel delivery is optional and uses separate records, idempotency, and retries. Set `TELEGRAM_CHANNEL_ID` only when the bot is a channel administrator with posting permission.
- Razorpay subscription creation and verification require the signed-in subscriber session. Configure the Razorpay webhook at `/api/payment/webhook` with the matching webhook secret.
- WhatsApp endpoints remain for existing consent-aware compatibility and transactional integrations. Explicit WhatsApp consent is required; a transactional or account label never bypasses opt-out. WhatsApp is not the daily briefing product path.

## Staging safety

Set `STOCKFLIK_STAGING=true` only with the staging Supabase URL hard-coded in `services/stagingMode.js`; startup fails if the URL differs. Staging returns a synthetic OTP and disables payment, WhatsApp, outbound Telegram, and all scheduled jobs. Keep only synthetic accounts in that database. This mode validates web/API flows but does not exercise real OTP delivery, payments, Telegram delivery, or cron execution.

Do not enable the real providers in a test deployment until a separately approved, isolated test plan defines test accounts, provider credentials, and outbound recipients. The app does not configure Telegram webhooks or channel permissions for you.

## Scheduling and reliability

The cron expression is `15 8 * * 1-5` in `Asia/Kolkata`. Multiple app instances may each wake the job; database uniqueness and leases suppress duplicate subscriber/channel sends. Each process still performs its own market-data and AI generation, and the in-memory admin login session and default rate-limit stores are not shared across instances. Use one app instance for the admin UI unless shared session/rate-limit storage is added.

Private and channel definite delivery failures have bounded retries. Uncertain Telegram outcomes are not resent automatically to avoid duplicate messages. Razorpay webhooks are signature-checked and persisted under the unique provider event ID before acknowledgement. The database worker claims rows using leases, retries failures with exponential backoff, and recovers stale processing leases after restart. Authenticated `GET /api/admin/payment-health` exposes aggregate pending/failed counts, oldest pending event, old pending subscription claims, and last successful processing time without returning payloads.

The existing Razorpay abstraction fetches individual subscriptions but does not enumerate provider subscriptions. For a `pending:<uuid>` claim older than 15 minutes, first search Razorpay Dashboard subscriptions by `notes.subscriber_id`. After verifying the provider ID, subscriber note, configured plan and status, an authenticated admin can use the Payment Health panel's **Verify and link pending claim** action (or `POST /api/admin/payment-reconcile/link-pending`). The server fetches that provider subscription again, revalidates owner and plan, compare-and-sets only the exact pending claim, and requeues matching failed webhook events. It never creates a replacement subscription or clears a claim. If no provider subscription exists, first confirm absence in Razorpay, then an authorized operator may call `public.release_pending_razorpay_claim_after_absence_check(subscriber_uuid, exact_pending_claim, true)` in the reviewed database procedure and record the verification/action in the support audit. The function requires a claim older than 15 minutes and an intact previous-binding snapshot; it will refuse older legacy claims without that snapshot, which require a separately reviewed manual investigation. If provider state is ambiguous, leave the claim reserved and escalate. The service still cannot automatically enumerate Razorpay subscriptions or determine provider absence.

## Tests

Run the mocked backend suite without provider or database credentials:

```bash
node --test test/*.test.js
```

Do not use `node test.js` as a release test: it performs live integration checks and may send a WhatsApp message if `TEST_PHONE` is set. Avoid real production API/database configuration during test execution.

## Public endpoints

- `GET /health`
- `POST /api/auth/request-otp`, `POST /api/auth/verify-otp`, `POST /api/auth/login`
- `POST /api/payment/webhook` (Razorpay signed raw-body webhook; requires `x-razorpay-event-id`)
- `POST /api/telegram/webhook` (Telegram secret-token authenticated webhook)
- WhatsApp webhook is mounted at `/` for Meta verification and signed events.

All other account, payment, preference, and admin operations have route-level authentication as implemented in their routers. The browser pages are served from a fixed allowlist; backend source and migration files are not public static assets.
