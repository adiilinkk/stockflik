require('dotenv').config();
const { addSubscriber } = require('./services/db');
const { runMorningSummary } = require('./jobs/sendSummary');

async function main() {
  console.log('Adding subscriber...');
  await addSubscriber('+919322349860', 'Aditya', 'aditya@test.com');
  console.log('Subscriber added. Sending message now...');
  const result = await runMorningSummary();
  console.log('Done:', result);
  process.exit();
}

main();