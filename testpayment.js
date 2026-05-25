require('dotenv').config();
const Razorpay = require('razorpay');

const razorpay = new Razorpay({
  key_id:     process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET
});

async function testRazorpay() {
  console.log('====================================');
  console.log('RAZORPAY TEST');
  console.log('====================================');

  // TEST 1 — Check keys exist
  console.log('\nTEST 1 — API Keys');
  console.log('Key ID:    ', process.env.RAZORPAY_KEY_ID   ? '✅ ' + process.env.RAZORPAY_KEY_ID   : '❌ Missing');
  console.log('Key Secret:', process.env.RAZORPAY_KEY_SECRET ? '✅ Present' : '❌ Missing');
  console.log('Plan ID:   ', process.env.RAZORPAY_PLAN_ID  ? '✅ ' + process.env.RAZORPAY_PLAN_ID  : '❌ Missing');

  // TEST 2 — Fetch plan
  console.log('\nTEST 2 — Fetch Plan from Razorpay');
  try {
    const plan = await razorpay.plans.fetch(process.env.RAZORPAY_PLAN_ID);
    console.log('✅ Plan found:', plan.id);
    console.log('   Name:  ', plan.item?.name);
    console.log('   Amount: ₹', (plan.item?.amount || 0) / 100);
    console.log('   Period:', plan.period);
  } catch(err) {
    console.log('❌ Plan fetch failed:', err.message);
  }

  // TEST 3 — Create subscription
  console.log('\nTEST 3 — Create Test Subscription');
  try {
    const sub = await razorpay.subscriptions.create({
      plan_id:         process.env.RAZORPAY_PLAN_ID,
      total_count:     1,
      quantity:        1,
      notes:           { phone: '+919322349860', name: 'Test User' }
    });
    console.log('✅ Subscription created:', sub.id);
    console.log('   Status:   ', sub.status);
    console.log('   Short URL:', sub.short_url);
    console.log('\n👉 Open this URL to test payment manually:');
    console.log(sub.short_url);
  } catch(err) {
    console.log('❌ Subscription failed:', err.message);
  }

  // TEST 4 — Create order
  console.log('\nTEST 4 — Create Test Order');
  try {
    const order = await razorpay.orders.create({
      amount:   120000,
      currency: 'INR',
      receipt:  'test_' + Date.now()
    });
    console.log('✅ Order created:', order.id);
    console.log('   Amount: ₹', order.amount / 100);
    console.log('   Status:', order.status);
  } catch(err) {
    console.log('❌ Order failed:', err.message);
  }

  console.log('\n====================================');
  console.log('TEST COMPLETE');
  console.log('====================================');
  process.exit();
}

testRazorpay();