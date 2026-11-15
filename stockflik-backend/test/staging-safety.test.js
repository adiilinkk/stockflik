const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const axios = require('axios');

const stagingMode = require('../services/stagingMode');
const twoFactor = require('../services/twoFactor');
const whatsapp = require('../services/whatsapp');
const razorpay = require('../services/razorpay');

const originalEnv = { ...process.env };
function setMode(staging, extra = {}) {
  process.env.STOCKFLIK_STAGING = staging ? 'true' : 'false';
  process.env.SUPABASE_URL = staging ? stagingMode.STAGING_SUPABASE_URL : 'https://production.example';
  delete process.env.STAGING_TEST_OTP;
  Object.assign(process.env, extra);
}

test.after(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

test('staging flag enables strict staging configuration and test OTP', () => {
  setMode(true, { STAGING_TEST_OTP: '654321' });
  assert.equal(stagingMode.isStagingMode(), true);
  assert.doesNotThrow(() => stagingMode.validateStagingConfiguration());
  assert.equal(stagingMode.getStagingTestOtp(), '654321');
});

test('production mode remains off and cannot access staging test OTP', () => {
  setMode(false, { STAGING_TEST_OTP: '654321' });
  assert.equal(stagingMode.isStagingMode(), false);
  assert.doesNotThrow(() => stagingMode.validateStagingConfiguration());
  assert.throws(() => stagingMode.getStagingTestOtp(), /unavailable outside staging/);
});

test('WhatsApp senders never call axios in staging', async () => {
  setMode(true);
  const originalPost = axios.post;
  let calls = 0;
  axios.post = async () => { calls++; throw new Error('unexpected network call'); };
  try {
    assert.equal((await whatsapp.sendTextMessage('+911234567890', 'test')).skipped, true);
    assert.equal((await whatsapp.sendTemplateMessage('+911234567890', 'test')).skipped, true);
    assert.equal(calls, 0);
  } finally { axios.post = originalPost; }
});

test('2Factor sender is synthetic in staging; production still uses mocked provider', async () => {
  const originalGet = axios.get;
  let calls = 0;
  axios.get = async () => { calls++; return { data: { Status: 'Success', Details: 'provider-session' } }; };
  try {
    setMode(true, { STAGING_TEST_OTP: '246810' });
    const stageSession = await twoFactor.sendOtp('919876543210');
    assert.equal(stageSession.sessionId.startsWith(stagingMode.STAGING_OTP_SESSION_PREFIX), true);
    assert.equal(await twoFactor.verifyOtp(stageSession.sessionId, '246810'), true);
    assert.equal(await twoFactor.verifyOtp(stageSession.sessionId, '000000'), false);
    assert.equal(calls, 0);

    setMode(false, { TWOFACTOR_API_KEY: 'mock-provider-key' });
    assert.deepEqual(await twoFactor.sendOtp('919876543210'), { sessionId: 'provider-session' });
    assert.equal(calls, 1);
  } finally { axios.get = originalGet; }
});

test('scheduler registers production jobs but none in staging', () => {
  const calls = [];
  const cron = { schedule: (...args) => calls.push(args) };
  setMode(true);
  assert.equal(stagingMode.registerScheduledJobs(cron, [{ expression: '* * * * *', handler() {} }]), false);
  assert.equal(calls.length, 0);
  setMode(false);
  assert.equal(stagingMode.registerScheduledJobs(cron, [{ expression: '* * * * *', handler() {} }]), true);
  assert.equal(calls.length, 1);
});

test('payment service is blocked in staging and allowed to proceed in production', async () => {
  const originalPlanId = process.env.RAZORPAY_PLAN_ID;
  delete process.env.RAZORPAY_PLAN_ID;
  setMode(true);
  try {
    await assert.rejects(razorpay.createSubscription('subscriber'), /disabled in staging/);
    setMode(false);
    await assert.rejects(razorpay.createSubscription('subscriber'), /RAZORPAY_PLAN_ID must be set/);
  } finally {
    if (originalPlanId === undefined) delete process.env.RAZORPAY_PLAN_ID;
    else process.env.RAZORPAY_PLAN_ID = originalPlanId;
  }
});

test('server refuses a non-staging Supabase URL without printing credentials', () => {
  const result = spawnSync(process.execPath, ['server.js'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 10000,
    env: {
      ...process.env,
      STOCKFLIK_STAGING: 'true',
      SUPABASE_URL: 'https://production.example',
      SUPABASE_KEY: 'DO_NOT_PRINT_THIS_KEY',
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /requires SUPABASE_URL to match/);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /DO_NOT_PRINT_THIS_KEY/);
});

test('staging server starts with cron disabled and binds its configured local port', async () => {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      STOCKFLIK_STAGING: 'true',
      SUPABASE_URL: stagingMode.STAGING_SUPABASE_URL,
      SUPABASE_KEY: 'STAGING_TEST_KEY_SHOULD_NOT_APPEAR',
      PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let output = '';
  const stop = () => { if (!child.killed) child.kill(); };
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('staging server did not start in time')), 10000);
      child.stdout.on('data', (chunk) => {
        output += chunk.toString();
        if (output.includes('STOCKFLIK BACKEND RUNNING')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.stderr.on('data', (chunk) => { output += chunk.toString(); });
      child.once('error', (err) => { clearTimeout(timer); reject(err); });
      child.once('exit', (code) => {
        if (!output.includes('STOCKFLIK BACKEND RUNNING')) {
          clearTimeout(timer);
          reject(new Error(`staging server exited before listening (${code})`));
        }
      });
    });
    assert.match(output, /Cron jobs disabled in staging mode/);
    assert.match(output, /2Factor, WhatsApp, scheduled jobs, and payment integrations are disabled/);
    assert.doesNotMatch(output, /STAGING_TEST_KEY_SHOULD_NOT_APPEAR/);
  } finally {
    stop();
  }
});
