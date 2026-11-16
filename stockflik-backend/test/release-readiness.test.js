'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

test('base schema leaves RLS client roles denied and preserves config on safe reruns', () => {
  const sql = read('supabase_schema.sql');
  assert.match(sql, /alter table sessions\s+enable row level security/i);
  assert.doesNotMatch(sql, /create policy "allow_all_/i);
  assert.match(sql, /drop policy if exists "allow_all_subscribers"/i);
  assert.match(sql, /on conflict \(key\) do nothing/i);
});

test('signup concurrency migration provisions and locks down pending signups before altering them', () => {
  const sql = read('otp_signup_concurrency_migration.sql');
  assert.match(sql, /create table if not exists public\.pending_signups/i);
  assert.match(sql, /create unique index if not exists pending_signups_email_unique/i);
  assert.match(sql, /alter table public\.pending_signups enable row level security/i);
  assert.match(sql, /revoke all on public\.pending_signups from public, anon, authenticated/i);
  assert.match(sql, /create or replace function public\.reserve_signup_otp_request\(p_phone text, p_lock_id uuid\)/i);
});

test('current database RPC names exist in their ordered migration files', () => {
  const migrations = {
    apply_subscriber_referral: 'referral_atomic_application_migration.sql',
    reserve_signup_otp_request: 'otp_signup_concurrency_migration.sql',
    reserve_password_reset_request: 'password_reset_otp_migration.sql',
    set_whatsapp_consent: 'whatsapp_consent_migration.sql',
    create_telegram_link_token: 'telegram_delivery_migration.sql',
    reserve_telegram_delivery_v2: 'telegram_durable_retry_migration.sql',
    reserve_telegram_channel_delivery: 'telegram_channel_delivery_migration.sql',
  };
  for (const [functionName, file] of Object.entries(migrations)) {
    assert.match(read(file), new RegExp(`function public\\.${functionName}\\(`, 'i'), `${functionName} migration exists`);
  }
});

