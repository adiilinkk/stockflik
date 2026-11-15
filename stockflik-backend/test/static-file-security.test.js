'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// Importing the real app does not start workers or scheduled jobs. This test
// blocks dotenv file loading, binds only to an ephemeral loopback port, and
// makes no external requests.
const dotenvPath = require.resolve('dotenv');
require.cache[dotenvPath] = { exports: { config: () => ({ parsed: {} }) } };
const app = require('../server');

const publicPages = [
  ['/', 'stockflik-public.html'],
  ['/stockflik-public.html', 'stockflik-public.html'],
  ['/stockflik-public', 'stockflik-public.html'],
  ['/stockflik-portal.html', 'stockflik-portal.html'],
  ['/stockflik-portal', 'stockflik-portal.html'],
  ['/stockflik-admin.html', 'stockflik-admin.html'],
  ['/stockflik-admin', 'stockflik-admin.html'],
  ['/stockflik-legal.html', 'stockflik-legal.html'],
  ['/stockflik-legal', 'stockflik-legal.html'],
  ['/stockflik-stats.html', 'stockflik-stats.html'],
  ['/stockflik-stats', 'stockflik-stats.html'],
  ['/lighthouse-admin.html', 'lighthouse-admin.html'],
  ['/lighthouse-admin', 'lighthouse-admin.html'],
];

let server;
let baseUrl;

test.before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
});

async function get(pathname) {
  return fetch(`${baseUrl}${pathname}`, { redirect: 'manual' });
}

test('serves every approved public page at HTML and extensionless URLs', async () => {
  for (const [pathname, filename] of publicPages) {
    const response = await get(pathname);
    assert.equal(response.status, 200, pathname);
    assert.match(response.headers.get('content-type'), /^text\/html\b/, pathname);
    assert.equal(response.headers.get('cache-control'), 'public, max-age=0', pathname);
    const body = await response.text();
    assert.ok(body.length > 0, `${pathname} should return ${filename}`);
    if (pathname === '/') {
      assert.match(body, /<title>Stockflik .*First 101 Members<\/title>/);
    }
  }
});

test('serves the approved logo with its image content type', async () => {
  const response = await get('/logo_f.png');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^image\/png\b/);
  assert.ok(Number(response.headers.get('content-length')) > 0);
});

test('keeps the health API and WhatsApp webhook reachable', async () => {
  const health = await get('/health');
  assert.equal(health.status, 200);
  assert.equal((await health.json()).status, 'ok');

  const webhook = await fetch(`${baseUrl}/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(webhook.status, 401, 'webhook handler rejects the missing signature');
});

test('does not serve backend source, package files, test files, or migrations', async () => {
  const paths = [
    '/server.js',
    '/routes/auth.js',
    '/services/db.js',
    '/jobs/sendSummary.js',
    '/supabase_schema.sql',
    '/staging_setup.sql',
    '/telegram_delivery_migration.sql',
    '/package.json',
    '/test/',
    '/test/staging-safety.test.js',
    '/node_modules/',
    '/logo.png',
    '/logo1.png',
    '/missing.html',
    '/missing.png',
    '/server.js?path=stockflik-public.html',
  ];

  for (const pathname of paths) {
    const response = await get(pathname);
    assert.equal(response.status, 404, pathname);
  }
});

test('encoded traversal and alternate encoded paths cannot reach backend files', async () => {
  const paths = [
    '/%2e%2e/server.js',
    '/%2e%2e%2fserver.js',
    '/%252e%252e%252fserver.js',
    '/%2e%2e%5cserver.js',
    '/stockflik-public.html%2f..%2fserver.js',
  ];

  for (const pathname of paths) {
    const response = await get(pathname);
    assert.notEqual(response.status, 200, pathname);
    assert.doesNotMatch(await response.text(), /module\.exports\s*=\s*app/);
  }
});
