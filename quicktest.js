require('dotenv').config();
const { createSubscription } = require('./services/razorpay');
 
createSubscription('test-id', { phone: '+919999999999', name: 'Test' }, {})
  .then(r => console.log('SUCCESS:', r.id))
  .catch(e => {
    console.log('ERROR MESSAGE:', e.message);
    console.log('FULL ERROR:', JSON.stringify(e, null, 2));
  });
 