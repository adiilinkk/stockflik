const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const publicHtml = fs.readFileSync(path.join(root, 'stockflik-public.html'), 'utf8');
const portalHtml = fs.readFileSync(path.join(root, 'stockflik-portal.html'), 'utf8');
const legalHtml = fs.readFileSync(path.join(root, 'stockflik-legal.html'), 'utf8');
const statsHtml = fs.readFileSync(path.join(root, 'stockflik-stats.html'), 'utf8');

test('public messaging promises weekday Telegram delivery and explains the complete opt-in journey', () => {
  assert.match(publicHtml, /Your daily Indian stock market intelligence briefing, delivered directly to your Telegram at 8:15 AM IST on weekdays/i);
  assert.match(publicHtml, /verify your phone by OTP[\s\S]*?connect Telegram[\s\S]*?explicitly enable/i);
  assert.match(publicHtml, /up to 10 sends/i);
  assert.match(publicHtml, /active paid or trial subscription/i);
  assert.doesNotMatch(publicHtml, /WhatsApp|founding spots|101 founding|96\.2%|>VERIFIED<|What investors say/i);
  assert.doesNotMatch(publicHtml, /sf_spots_taken|testiTrack|suWhatsappConsent/i);
});

test('subscriber portal reflects backend Telegram state and offers explicit connect, opt-in, pause, resume and disconnect actions', () => {
  assert.match(portalHtml, /api\('\/api\/telegram\/preferences'\)/);
  assert.match(portalHtml, /api\('\/api\/telegram\/link', \{ method: 'POST' \}\)/);
  for (const action of ['activate', 'pause', 'resume', 'disconnect']) {
    assert.match(portalHtml, /api\(`\/api\/telegram\/preferences\/\$\{action\}`/);
    assert.match(portalHtml, new RegExp(`updateTelegramPreference\\('${action}'\\)`));
  }
  assert.match(portalHtml, /window\.confirm\('Disconnect Telegram\?/);
  assert.match(portalHtml, /data\.connected/);
  assert.match(portalHtml, /data\.briefing_enabled/);
  assert.match(portalHtml, /data\.paused_at/);
  assert.match(portalHtml, /Check connection status/);
});

test('all account Telegram APIs remain authenticated and preference changes require an explicit action', () => {
  const { router } = require('../routes/telegram');
  const { requireAuth } = require('../routes/auth');
  const expected = [
    ['post', '/link'], ['get', '/preferences'], ['post', '/preferences/:action'],
  ];
  for (const [method, routePath] of expected) {
    const layer = router.stack.find((item) => item.route?.path === routePath && item.route.methods[method]);
    assert.ok(layer, `${method.toUpperCase()} ${routePath} exists`);
    assert.equal(layer.route.stack[0].handle, requireAuth, `${method.toUpperCase()} ${routePath} requires auth`);
  }
  assert.match(legalHtml, /connect your account and explicitly enable briefings/i);
  assert.match(legalHtml, /8:15 AM IST on weekdays/i);
  assert.match(statsHtml, /Delivery history and execution metrics are not published/i);
  assert.doesNotMatch(statsHtml, /api\/stats\/public|99\.1%|8:14 AM IST|1,000s of traders/i);
});

test('Telegram preference endpoint rejects unsupported actions and stores supported user choices', async () => {
  const db = require('../services/db');
  const { router } = require('../routes/telegram');
  const oldSet = db.setTelegramPreference;
  const oldGet = db.getTelegramState;
  const actions = [];
  let state = { connected: true, briefing_enabled: false, paused_at: null };
  db.setTelegramPreference = async (_subscriberId, action) => {
    actions.push(action);
    if (action === 'invalid') return 'invalid';
    state = action === 'pause'
      ? { connected: true, briefing_enabled: false, paused_at: '2026-11-16T00:00:00Z' }
      : action === 'disconnect'
        ? { connected: false, briefing_enabled: false, paused_at: '2026-11-16T00:01:00Z' }
        : { connected: true, briefing_enabled: true, paused_at: null };
    return 'updated';
  };
  db.getTelegramState = async () => state;
  const layer = router.stack.find((item) => item.route?.path === '/preferences/:action' && item.route.methods.post);
  const handler = layer.route.stack.at(-1).handle;
  const invoke = async (action) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    await handler({ params: { action }, subscriber: { id: 'sub-1' } }, res);
    return res;
  };
  try {
    assert.equal((await invoke('invalid')).statusCode, 400);
    for (const action of ['activate', 'pause', 'resume', 'disconnect']) {
      const res = await invoke(action);
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.state, state);
    }
    assert.deepEqual(actions, ['activate', 'pause', 'resume', 'disconnect']);
  } finally {
    db.setTelegramPreference = oldSet;
    db.getTelegramState = oldGet;
  }
});
