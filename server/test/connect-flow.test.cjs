/**
 * Connect flow against a fake E*TRADE and a fake Supabase, through the real proxy.
 *
 * Run: node test/connect-flow.test.cjs
 *
 * Reproduces 2026-12-08 01:27 ET: the access token was granted, then the very next call
 * (GET /v1/accounts/list) got E*TRADE's bare Tomcat "HTTP Status 404 – Not Found" page, the
 * proxy answered the connect with "E*TRADE 404", and the trader's second click got "no pending
 * authorization" — although the session was live and served 200s seconds later.
 *
 * The real etrade-proxy.cjs is started in-process on a spare port with global fetch stubbed for
 * api.etrade.com and the Supabase user endpoint only; calls to the proxy itself use real fetch.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 18000 + Math.floor(Math.random() * 1000);
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'etrade-connect-test-'));
Object.assign(process.env, {
  PORT: String(PORT),
  ETRADE_ENV: 'production',
  STATE_DIR: STATE,
  ETRADE_TOKEN_KEY: 'test-passphrase-0123456789abcdef',
  ETRADE_CONSUMER_KEY: 'ck',
  ETRADE_CONSUMER_SECRET: 'cs',
  SUPABASE_URL: 'http://supabase.test',
  SUPABASE_ANON_KEY: 'anon',
  ALLOWED_EMAILS: 'trader@test',
  RENEW_INTERVAL_MS: '3600000',
  OCO_INTERVAL_MS: '3600000',
  ADOPT_RETRY_MS: '300',
});
process.chdir(STATE); // no .env here, so dotenv cannot override the above

const TOMCAT_404 =
  '<!doctype html><html lang="en"><head><title>HTTP Status 404 – Not Found</title></head>' +
  '<body><h1>HTTP Status 404 – Not Found</h1></body></html>';
const ACCOUNTS = {
  AccountListResponse: {
    Accounts: { Account: [{ accountId: '456366713', accountIdKey: 'KEY1', accountStatus: 'ACTIVE', accountDesc: 'Brokerage' }] },
  },
};
// what /v1/accounts/list answers, in order; past the end it keeps answering OK
let accountsScript = [];
let accountsCalls = 0;
const realFetch = global.fetch;
global.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith('http://127.0.0.1')) return realFetch(url, opts);
  if (u.startsWith('http://supabase.test/auth/v1/user')) return new Response(JSON.stringify({ email: 'trader@test' }), { status: 200 });
  if (u.includes('/oauth/request_token')) return new Response('oauth_token=RT&oauth_token_secret=RTS&oauth_callback_confirmed=true', { status: 200 });
  if (u.includes('/oauth/access_token')) return new Response('oauth_token=AT&oauth_token_secret=ATS', { status: 200 });
  if (u.includes('/v1/accounts/list')) {
    const step = accountsScript[accountsCalls++] || 'ok';
    if (step === 'tomcat404') return new Response(TOMCAT_404, { status: 404, headers: { 'content-type': 'text/html' } });
    if (step === 'json404') return new Response(JSON.stringify({ Error: { code: 100, message: 'no accounts' } }), { status: 404 });
    return new Response(JSON.stringify(ACCOUNTS), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  throw new Error('unexpected fetch in test: ' + u);
};

const quiet = { log: console.log, warn: console.warn, error: console.error };
const logs = [];
console.log = (...a) => logs.push(a.join(' '));
console.warn = (...a) => logs.push(a.join(' '));
console.error = (...a) => logs.push(a.join(' '));
// Today's live state: a session granted earlier and restored from disk, with no account pinned
// because its grant-time listing failed. The proxy must adopt one on boot so every device can load
// positions (the mobile app has no account key of its own; it takes it from /api/status).
const { TokenStore } = require('../lib/token-store.cjs');
new TokenStore(path.join(STATE, 'etrade-token.enc.json'), process.env.ETRADE_TOKEN_KEY).set({ token: 'AT0', tokenSecret: 'ATS0' });
accountsScript = ['tomcat404'];
require('../etrade-proxy.cjs');

const call = async (method, p, body) => {
  const r = await realFetch(`http://127.0.0.1:${PORT}${p}`, {
    method,
    headers: { Authorization: 'Bearer jwt', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => null) };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    quiet.log('  PASS  ' + name);
  } catch (e) {
    quiet.log('  FAIL  ' + name + '\n        ' + e.message);
    quiet.log('        proxy log: ' + logs.slice(-6).join(' | '));
    process.exitCode = 1;
  }
}
async function connect(script) {
  accountsScript = script;
  accountsCalls = 0;
  await call('POST', '/api/auth/logout').catch(() => {});
  const s = await call('POST', '/api/auth/start');
  assert.strictEqual(s.status, 200, 'start ' + JSON.stringify(s.json));
  return call('POST', '/api/auth/complete', { verifier: 'MOA75' });
}

(async () => {
  await sleep(300); // listen

  await test('a restored session with no account adopts one after boot (what the mobile app needs)', async () => {
    let st = await call('GET', '/api/status');
    assert.strictEqual(st.json.state, 'CONNECTED');
    assert.strictEqual(st.json.accountIdKey, null, 'starts without an account');
    await sleep(900);
    st = await call('GET', '/api/status');
    assert.strictEqual(st.json.accountIdKey, 'KEY1', '/api/status now hands every device the account');
    assert.strictEqual(accountsCalls, 2, 'one gateway 404, retried, then the list');
  });

  await test('one gateway 404 on the accounts list right after the grant: connect succeeds, account adopted', async () => {
    const c = await connect(['tomcat404']);
    assert.strictEqual(c.status, 200, 'complete ' + JSON.stringify(c.json));
    assert.strictEqual(c.json.ok, true);
    assert.strictEqual(c.json.accountIdKey, 'KEY1');
    assert.strictEqual(accountsCalls, 2, 'the gateway 404 is retried once');
    const st = await call('GET', '/api/status');
    assert.strictEqual(st.json.state, 'CONNECTED');
    assert.strictEqual(st.json.accountIdKey, 'KEY1');
  });

  await test('a second Connect click after success is still a clear 409, not a crash', async () => {
    const again = await call('POST', '/api/auth/complete', { verifier: 'MOA75' });
    assert.strictEqual(again.status, 409);
    assert.match(again.json.error, /no pending authorization/);
  });

  await test('gateway 404 on every retry: connect still reports connected, account adopted in the background', async () => {
    const c = await connect(['tomcat404', 'tomcat404', 'tomcat404']);
    assert.strictEqual(c.status, 200, 'complete ' + JSON.stringify(c.json));
    assert.strictEqual(c.json.ok, true);
    assert.strictEqual(c.json.accountIdKey, null);
    let st = await call('GET', '/api/status');
    assert.strictEqual(st.json.state, 'CONNECTED');
    assert.strictEqual(st.json.accountIdKey, null);
    await sleep(900);
    st = await call('GET', '/api/status');
    assert.strictEqual(st.json.accountIdKey, 'KEY1', 'background adoption pins the account');
    assert.ok(logs.some((l) => /account adopted on background try 1/.test(l)), 'logs the background adoption');
  });

  await test('a JSON 404 is a real answer: not retried, connect still succeeds, background adopts later', async () => {
    const c = await connect(['json404']);
    assert.strictEqual(c.status, 200, 'complete ' + JSON.stringify(c.json));
    assert.strictEqual(accountsCalls, 1, 'JSON 404 is not retried in-line');
    await sleep(900);
    const st = await call('GET', '/api/status');
    assert.strictEqual(st.json.accountIdKey, 'KEY1');
  });

  await test('a data GET that hits the gateway 404 once returns its data', async () => {
    accountsScript = ['tomcat404'];
    accountsCalls = 0;
    const r = await call('GET', '/api/accounts');
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(r.json[0].accountIdKey, 'KEY1');
    assert.strictEqual(accountsCalls, 2);
  });

  quiet.log(`\n${passed} passed`);
  process.chdir(os.tmpdir());
  try { fs.rmSync(STATE, { recursive: true, force: true }); } catch (_) {}
  process.exit(process.exitCode || 0);
})().catch((e) => {
  quiet.error(e);
  process.exit(1);
});
