require('dotenv').config();
const { sendTextMessage } = require('./services/whatsapp');

async function main() {
  console.log('Sending text message...');
  const result = await sendTextMessage('+919322349860', 
    '🏮 Stockflik Test\n\nGlobal markets strong today — S&P 500 +1.25%, Nasdaq +1.63%. GIFT Nifty at 23,764 (+0.47%). Expect positive opening. India VIX at 18.64.\n\nHappy trading! 📈'
  );
  console.log('Result:', result);
  process.exit();
}

main();