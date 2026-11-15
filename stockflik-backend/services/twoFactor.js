
const axios = require('axios');
const { isStagingMode, getStagingTestOtp, STAGING_OTP_SESSION_PREFIX } = require('./stagingMode');

const BASE_URL = 'https://2factor.in/API/V1';

function getApiKey() {
  const key = process.env.TWOFACTOR_API_KEY;
  if (!key) throw new Error('2Factor API key is not configured');
  return key;
}

async function sendOtp(phone) {
  if (isStagingMode()) {
    return { sessionId: `${STAGING_OTP_SESSION_PREFIX}${Date.now()}:${require('crypto').randomUUID()}` };
  }
  const url = `${BASE_URL}/${encodeURIComponent(getApiKey())}/SMS/${encodeURIComponent(phone)}/AUTOGEN`;

  const { data } = await axios.get(url, { timeout: 15000 });

  if (data?.Status !== 'Success' || !data?.Details) {
    throw new Error(data?.Details || 'OTP delivery failed');
  }

  return { sessionId: String(data.Details) };
}

async function verifyOtp(sessionId, otp) {
  if (!/^\d{4,8}$/.test(String(otp))) return false;

  if (isStagingMode()) {
    return String(sessionId || '').startsWith(STAGING_OTP_SESSION_PREFIX)
      && String(otp) === getStagingTestOtp();
  }

  const url = `${BASE_URL}/${encodeURIComponent(getApiKey())}/SMS/VERIFY/${encodeURIComponent(sessionId)}/${encodeURIComponent(otp)}`;

  const { data } = await axios.get(url, { timeout: 15000 });

  return data?.Status === 'Success' && data?.Details === 'OTP Matched';
}

module.exports = { sendOtp, verifyOtp };
