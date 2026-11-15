# Stockflik Backend

AI-powered Indian stock market insights delivered privately over Telegram, with the existing WhatsApp integration retained. Built with Node.js, Supabase, Google Gemini, and messaging APIs.

---

## What It Does

- Sends daily AI-generated market summaries (NIFTY 50, top gainers/losers, sector trends) to opted-in Telegram chats every weekday at 8:15 AM IST
- Handles subscriptions and payments via Razorpay
- Responds to WhatsApp chat commands (STATUS, LATEST, STOP, HELP, etc.)
- AI-powered chat replies for stock-related questions using Gemini

---

## Prerequisites

- Node.js v18 or higher
- A [Supabase](https://supabase.com) project
- A [Meta WhatsApp Business](https://developers.facebook.com/docs/whatsapp) app with a phone number
- A [Google AI Studio](https://aistudio.google.com) API key (Gemini)
- A [Razorpay](https://razorpay.com) account

---

## Setup

### 1. Install dependencies

```bash
cd stockflik-backend
npm install
```

### 2. Set up environment variables

Copy `.env.example` to `.env` and fill in all values:

```bash
cp .env.example .env
```

| Variable | Where to get it |
|---|---|
| `GEMINI_API_KEY` | [Google AI Studio](https://aistudio.google.com/app/apikey) |
| `WHATSAPP_TOKEN` | Meta App Dashboard → WhatsApp → API Setup → Temporary or Permanent Token |
| `WHATSAPP_PHONE_NUMBER_ID` | Meta App Dashboard → WhatsApp → API Setup → Phone Number ID |
| `WHATSAPP_WEBHOOK_VERIFY_TOKEN` | Random webhook handshake token; set the same value in Meta and Railway |
| `WHATSAPP_APP_SECRET` | Meta App Secret used to validate webhook request signatures |
| `SUPABASE_URL` | Supabase project → Settings → API → Project URL |
| `SUPABASE_KEY` | Supabase project → Settings → API → `service_role` key (not anon) |
| `RAZORPAY_KEY_ID` | Razorpay Dashboard → Settings → API Keys |
| `RAZORPAY_KEY_SECRET` | Razorpay Dashboard → Settings → API Keys |
| `RAZORPAY_WEBHOOK_SECRET` | Razorpay Dashboard → Settings → Webhooks → Secret |
| `ADMIN_PASSWORD` | Choose a strong password for the admin API |
| `TEST_PHONE` | Your WhatsApp number in E.164 format, e.g. `919876543210` |
| `PORT` | `3000` (default) |

### 3. Run the Supabase schema

1. Go to your Supabase project → **SQL Editor**
2. Open `supabase_schema.sql`
3. Paste the entire contents and click **Run**

This creates the `subscribers`, `market_summaries`, `whatsapp_logs`, and `payments` tables with indexes, triggers, and RLS policies.

> **Important:** Use the `service_role` key in `SUPABASE_KEY` — it bypasses RLS so the backend has full access.

### 4. Configure WhatsApp Webhook

In the Meta App Dashboard:

1. Go to **WhatsApp → Configuration → Webhook**
2. Set **Callback URL** to: `https://yourdomain.com/` (the webhook is mounted at the application root)
3. Set **Verify Token** to the same value as `WHATSAPP_WEBHOOK_VERIFY_TOKEN` in Railway
4. Subscribe to the **messages** webhook field

Set `WHATSAPP_WEBHOOK_VERIFY_TOKEN` and `WHATSAPP_APP_SECRET` in the Railway service's Variables. Never place their values in source control or logs.

### WhatsApp consent and message policy

All WhatsApp categories require explicit recorded consent that discloses briefings, relevant account updates, and occasional promotional/referral messages. Unknown consent is denied, and STOP suppresses every category; a transactional or account label never bypasses opt-out. New users may leave the signup checkbox unchecked. Existing users can manage consent in the account portal or reply START/STOP in WhatsApp.

| Category | Current senders | Consent | Template and 24-hour window |
|---|---|---|---|
| Marketing/promotional | Referral and winback sequences; admin test message | Explicit opt-in whose wording specifically includes promotional/referral messages; STOP always suppresses | Use an approved marketing template outside the customer-service window. Current free-form messages have no window check and may be rejected by Meta outside the window. |
| Daily briefing | Weekday morning summary | Explicit WhatsApp opt-in; eligible free, paid, or unexpired trial status | Uses the configured approved briefing template, including outside the window. Verify the configured template is approved in Meta before enabling production delivery. |
| Transactional/payment | Payment failed/halted notices, trial warnings/conversion, admin payment link | Explicit WhatsApp opt-in; STOP always suppresses; payment processing itself is independent of message delivery | Use an approved utility template outside the window. Current senders use free-form text and do not track the last inbound message, so delivery outside the window is not guaranteed. |
| Account/security | Signup welcome/onboarding; no separate WhatsApp login-security sender found | Explicit WhatsApp opt-in; STOP always suppresses | Use an approved authentication or utility template outside the window. The current welcome sender is free-form and is not window-aware. OTP verification currently uses the existing non-WhatsApp OTP provider. |

For local development, use [ngrok](https://ngrok.com):
```bash
ngrok http 3000
# Use the https URL as your webhook callback
```

### 5. Configure Razorpay Webhook

In the Razorpay Dashboard:

1. Go to **Settings → Webhooks → Add New Webhook**
2. Set **Webhook URL** to: `https://yourdomain.com/api/webhook/razorpay`
3. Select events: `payment.captured`, `payment.failed`
4. Copy the **Secret** to `RAZORPAY_WEBHOOK_SECRET` in `.env`

---

## Running the Server

```bash
# Production
node server.js

# Development (with auto-reload via nodemon)
npm run dev
```

The server starts on the port defined in `.env` (default: 3000).

**Cron jobs start automatically:**
- Daily market summary → Mon–Fri at 3:45 PM IST
- Expiry reminders → Daily at 10:00 AM IST

---

## Running Tests

Make sure your `.env` is filled in and the Supabase schema has been applied, then:

```bash
node test.js
```

The test suite checks:
1. All required environment variables are set
2. Supabase connection and all tables exist
3. NSE market data APIs return valid data
4. Gemini generates a summary and chat reply
5. WhatsApp message parsing works correctly
6. The HTTP server starts and `/health` returns 200

If `TEST_PHONE` is set in `.env`, a live WhatsApp message will be sent to that number.

---

## API Reference

### Subscribe

| Method | Endpoint | Description |
|---|---|---|
| POST | `/api/subscribe/create-order` | Create a Razorpay order |
| POST | `/api/subscribe/verify-payment` | Verify payment and activate subscription |
| GET | `/api/subscribe/status?phone=91XXXXXXXXXX` | Check subscription status |
| POST | `/api/subscribe/unsubscribe` | Deactivate a subscription |

**Create Order — Request Body:**
```json
{ "phone": "919876543210", "name": "Rahul Sharma", "plan": "monthly" }
```

Plans: `monthly` (₹99) or `annual` (₹999)

### Admin (requires `x-admin-password` header)

| Method | Endpoint | Description |
|---|---|---|
| GET | `/api/admin/stats` | Platform statistics |
| GET | `/api/admin/subscribers` | List all subscribers (paginated) |
| POST | `/api/admin/trigger-summary` | Manually trigger the daily summary job |
| POST | `/api/admin/broadcast` | Send a custom message to all active subscribers |
| GET | `/api/admin/market-snapshot` | Live market data snapshot |
| GET | `/api/admin/latest-summary` | Fetch the latest stored summary |

**Broadcast — Request Body:**
```json
{ "message": "Your custom WhatsApp message here" }
```

### Webhooks

| Method | Endpoint | Description |
|---|---|---|
| GET | `/api/webhook/whatsapp` | Meta webhook verification |
| POST | `/api/webhook/whatsapp` | Incoming WhatsApp messages & status updates |
| POST | `/api/webhook/razorpay` | Razorpay payment events |

### Health Check

```
GET /health
```

---

## WhatsApp Commands for Subscribers

Subscribers can send these keywords to the WhatsApp number:

| Command | Action |
|---|---|
| `HELP` | Show available commands |
| `STATUS` | Check subscription status and days remaining |
| `LATEST` | Get the latest market summary |
| `RENEW` | Get a renewal link |
| `STOP` / `UNSUBSCRIBE` | Deactivate subscription |
| Any question | AI-powered stock market chat reply |

---

## Project Structure

```
stockflik-backend/
├── server.js              # Express app entry point, middleware, route mounting
├── .env.example           # Environment variable template
├── package.json
├── supabase_schema.sql    # Full database schema — run once in Supabase SQL Editor
├── test.js                # End-to-end test suite
├── services/
│   ├── db.js              # Supabase client and all database helper functions
│   ├── marketData.js      # NSE market data fetching (NIFTY, gainers, sectors)
│   ├── gemini.js          # Google Gemini AI — summary and chat generation
│   └── whatsapp.js        # WhatsApp Business API — send messages, parse webhooks
├── jobs/
│   └── sendSummary.js     # Cron jobs — daily summary broadcast, expiry reminders
└── routes/
    ├── subscribe.js        # Subscription and payment routes
    ├── admin.js            # Admin-only routes (password protected)
    └── webhook.js          # WhatsApp and Razorpay webhook handlers
```

---

## Deployment

### Railway / Render / Fly.io

1. Push the `stockflik-backend/` folder to a GitHub repository
2. Connect it to Railway/Render/Fly.io
3. Add all environment variables from `.env` in the dashboard
4. Deploy — the platform will run `node server.js`

### Self-hosted (Ubuntu/VPS)

```bash
# Install Node.js 20
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs

# Install PM2 for process management
npm install -g pm2

# Clone/upload the project, then:
cd stockflik-backend
npm install
cp .env.example .env   # fill in values
pm2 start server.js --name stockflik
pm2 save
pm2 startup
```

### Nginx Reverse Proxy (optional)

```nginx
server {
    listen 80;
    server_name yourdomain.com;

    location / {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_cache_bypass $http_upgrade;
    }
}
```

Use Certbot for SSL: `sudo certbot --nginx -d yourdomain.com`

## Telegram private delivery (staging rollout)

Set `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME` and `TELEGRAM_WEBHOOK_SECRET` in the hosting environment. Use a random `TELEGRAM_WEBHOOK_SECRET` of 32–256 letters, digits, underscores or hyphens. The webhook endpoint is `/api/telegram/webhook`; configure Telegram's `X-Telegram-Bot-Api-Secret-Token` with the same secret only during a separately approved rollout. Never commit or log these values.

Apply `telegram_delivery_migration.sql` manually only after confirming the target Supabase project is staging and contains synthetic/test subscriber accounts. This implementation does not execute migrations or configure a live webhook. Account linking creates a short-lived hashed token, and connecting alone does not enable briefings; the user must explicitly enable them in the account portal or bot.

In `STOCKFLIK_STAGING` mode Telegram outbound delivery and scheduled jobs are disabled. Use mocked API tests before any controlled staging delivery test. The summary scheduler remains weekdays at 8:15 AM Asia/Kolkata.
