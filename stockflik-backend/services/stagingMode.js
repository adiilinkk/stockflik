const STAGING_SUPABASE_URL = 'https://dqwyafjkawusildyairv.supabase.co';
const STAGING_OTP_SESSION_PREFIX = 'stockflik-staging:';

function isStagingMode() {
  return String(process.env.STOCKFLIK_STAGING || '').toLowerCase() === 'true';
}

function validateStagingConfiguration() {
  if (!isStagingMode()) return;

  const configuredUrl = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  if (configuredUrl !== STAGING_SUPABASE_URL) {
    throw new Error('STOCKFLIK_STAGING requires SUPABASE_URL to match the configured staging project.');
  }

  const testOtp = process.env.STAGING_TEST_OTP;
  if (testOtp !== undefined && !/^\d{4,8}$/.test(testOtp)) {
    throw new Error('STAGING_TEST_OTP must contain 4 to 8 digits.');
  }
}

function getStagingTestOtp() {
  if (!isStagingMode()) throw new Error('The staging test OTP is unavailable outside staging mode.');
  return process.env.STAGING_TEST_OTP || '123456';
}

function assertPaymentsEnabled() {
  if (isStagingMode()) throw new Error('Payment processing is disabled in staging mode.');
}

function registerScheduledJobs(cron, jobs) {
  if (isStagingMode()) return false;
  for (const job of jobs) cron.schedule(job.expression, job.handler, job.options);
  return true;
}

module.exports = {
  STAGING_SUPABASE_URL,
  STAGING_OTP_SESSION_PREFIX,
  isStagingMode,
  validateStagingConfiguration,
  getStagingTestOtp,
  assertPaymentsEnabled,
  registerScheduledJobs,
};
