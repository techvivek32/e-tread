#!/usr/bin/env node
/**
 * NOVA E*TRADE proxy  —  the broker bridge.
 *
 * Replaces the IBKR pair (Java Client Portal Gateway :7175 + server-proxy.cjs :8002) with a
 * single Node service. E*TRADE is pure REST, so there is no gateway process to babysit:
 * no ssodh/init bridge, no Akamai header games, no "Address already in use" Java restarts.
 *
 * What it owns:
 *   - the OAuth 1.0a handshake (the one daily human step) and the encrypted token on disk
 *   - a keepalive that calls renew_access_token so the 2h inactivity timeout never bites
 *   - every signed call to E*TRADE, rate-limited and normalised
 *   - the synthetic bracket/OCO engine E*TRADE's API cannot provide
 *
 * SECURITY: this process can place real orders with real money. Every /api route except
 * /health and /api/status requires a valid Supabase JWT whose email is in ALLOWED_EMAILS.
 * It fails CLOSED — no ALLOWED_EMAILS, no access.
 *
 * Env: see .env.example
 */

'use strict';

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const path = require('path');

const { TokenStore } = require('./lib/token-store.cjs');
const { Throttle } = require('./lib/throttle.cjs');
const { EtradeClient, EtradeError } = require('./lib/etrade-client.cjs');
const { OcoWatcher } = require('./lib/oco-watcher.cjs');
const series = require('./lib/series.cjs');

// ------------------------------------------------------------------ configuration

const PORT = Number(process.env.PORT || 8005);
const ETRADE_ENV = (process.env.ETRADE_ENV || 'sandbox').toLowerCase(); // sandbox | production
const STATE_DIR = process.env.STATE_DIR || path.join(__dirname, '.state');
const RENEW_INTERVAL_MS = Number(process.env.RENEW_INTERVAL_MS || 90 * 60 * 1000); // < 2h
const OCO_INTERVAL_MS = Number(process.env.OCO_INTERVAL_MS || 5000);

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const ALLOWED_EMAILS = (process.env.ALLOWED_EMAILS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || '';

if (!ALLOWED_EMAILS.length) {
  console.error('FATAL: ALLOWED_EMAILS is empty. Refusing to start an open trading proxy.');
  process.exit(1);
}
if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  console.error('FATAL: SUPABASE_URL / SUPABASE_ANON_KEY required to verify callers.');
  process.exit(1);
}

const tokens = new TokenStore(path.join(STATE_DIR, 'etrade-token.enc.json'), process.env.ETRADE_TOKEN_KEY);
const throttle = new Throttle({
  rps: Number(process.env.ETRADE_RPS || 4),
  concurrency: Number(process.env.ETRADE_CONCURRENCY || 4),
});
const client = new EtradeClient({
  consumerKey: process.env.ETRADE_CONSUMER_KEY,
  consumerSecret: process.env.ETRADE_CONSUMER_SECRET,
  env: ETRADE_ENV,
  tokens,
  throttle,
});
const oco = new OcoWatcher({
  client,
  stateFile: path.join(STATE_DIR, 'brackets.json'),
  intervalMs: OCO_INTERVAL_MS,
});

/** The pending OAuth handshake lives in memory only — it is valid for minutes, not days. */
let pendingAuth = null;
// E*TRADE keeps a single pending authorisation per consumer key, and the
// request token in it is good for about five minutes.
const REQUEST_TOKEN_TTL_MS = 5 * 60_000;

// ----------------------------------------------------------------------- caller auth

const userCache = new Map(); // jwt -> { email, checkedAt }
const USER_CACHE_MS = 60 * 1000;

async function verifyCaller(req, res, next) {
  try {
    const header = req.get('authorization') || '';
    const jwt = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!jwt) return res.status(401).json({ error: 'missing bearer token' });

    const cached = userCache.get(jwt);
    if (cached && Date.now() - cached.checkedAt < USER_CACHE_MS) {
      req.userEmail = cached.email;
      return next();
    }

    const r = await fetch(`${SUPABASE_URL.replace(/\/$/, '')}/auth/v1/user`, {
      headers: { Authorization: `Bearer ${jwt}`, apikey: SUPABASE_ANON_KEY },
    });
    if (!r.ok) return res.status(401).json({ error: 'invalid session' });

    const user = await r.json();
    const email = String(user?.email || '').toLowerCase();
    if (!email || !ALLOWED_EMAILS.includes(email)) {
      return res.status(403).json({ error: 'not authorised for this broker instance' });
    }

    userCache.set(jwt, { email, checkedAt: Date.now() });
    req.userEmail = email;
    return next();
  } catch (e) {
    return res.status(401).json({ error: `auth check failed: ${e.message}` });
  }
}

// ------------------------------------------------------------------------- app setup

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use(
  cors({
    origin(origin, cb) {
      if (!origin) return cb(null, true); // curl / server-to-server
      if (!ALLOWED_ORIGINS.length || ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
      return cb(new Error(`origin not allowed: ${origin}`));
    },
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization'],
  })
);

/** Async route wrapper — turns EtradeError into a faithful HTTP status. */
const wrap = (fn) => (req, res) =>
  Promise.resolve(fn(req, res)).catch((e) => {
    const status = e instanceof EtradeError ? e.status || 502 : 500;
    console.error(`[proxy] ${req.method} ${req.path} -> ${status}:`, e.message);
    res.status(status).json({ error: e.message, code: e.code || null });
  });

const account = (req) => req.params.key || tokens.status().accountIdKey;

// ------------------------------------------------------------------------- routes

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'nova-etrade-proxy',
    etradeEnv: ETRADE_ENV,
    session: tokens.status().state,
    oco: oco.health(),
    throttle: throttle.stats(),
    series: series.stats(),
    uptimeSec: Math.floor(process.uptime()),
  });
});

/** Session state for the Topbar pill. Unauthenticated on purpose — it leaks nothing. */
app.get('/api/status', (_req, res) => {
  const s = tokens.status();
  res.json({
    state: s.state, // DISCONNECTED | EXPIRED | INACTIVE | CONNECTED
    etradeEnv: ETRADE_ENV,
    accountIdKey: s.accountIdKey || null,
    etDay: s.etDay || null,
    acquiredAt: s.acquiredAt || null,
    idleMs: s.idleMs ?? null,
    oco: oco.health(),
  });
});

// ---- OAuth: the one daily human step -------------------------------------------

app.post(
  '/api/auth/start',
  verifyCaller,
  wrap(async (_req, res) => {
    const who = _req.userEmail || 'unknown';
    const force = _req.body && _req.body.force === true;

    // CHECK BEFORE MINTING. Asking E*TRADE for a request token is itself what
    // kills the one before it, so a guard placed after the mint is a guard
    // placed after the damage.
    //
    // Three NOVA sign-ins share this one E*TRADE app. The log of a bad morning
    // reads: start, REPLACING 105s, start, REPLACING 358s, start, REPLACING
    // 399s -- one person pressing the button again because nothing happened,
    // every press destroying the page the last press had opened, and a fourth
    // start arriving from a different address entirely. Not one of those runs
    // reached a verifier. The three that DID work completed in 22, 30 and 29
    // seconds, so the five-minute token life was never the constraint here.
    // The contention was.
    if (pendingAuth && !force) {
      const ageMs = Date.now() - pendingAuth.startedAt;
      if (ageMs < REQUEST_TOKEN_TTL_MS && pendingAuth.who && pendingAuth.who !== who) {
        const waitS = Math.ceil((REQUEST_TOKEN_TTL_MS - ageMs) / 1000);
        return res.status(409).json({
          error:
            pendingAuth.who +
            ' started an E*TRADE authorisation ' + Math.round(ageMs / 1000) + 's ago and is most ' +
            'likely on the E*TRADE page right now. E*TRADE allows one at a time, so starting ' +
            'another takes their link away and leaves you both at "your authentication could ' +
            'not be completed". Give them about ' + waitS + 's to finish, then try again.',
        });
      }
    }

    const started = await client.startAuth();
    // The authorisation handshake was the one path with no trace at all: only
    // failures were logged, so a trader staring at E*TRADE's "authentication
    // could not be completed" page left nothing behind to tell us whether a
    // token had even been minted, which one, or whether a second tab had
    // replaced it moments later. Three short lines make the whole handshake
    // readable after the fact. The token tail identifies it without writing a
    // live credential to a log file.
    const tail = String(started.requestToken).slice(-10);
    if (pendingAuth) {
      const ageS = Math.round((Date.now() - pendingAuth.startedAt) / 1000);
      console.log(
        `[auth] REPLACING a pending authorisation from ${ageS}s ago (…${String(pendingAuth.requestToken).slice(-10)}) ` +
          '— whichever page it opened is now dead'
      );
    }
    pendingAuth = {
      requestToken: started.requestToken,
      requestTokenSecret: started.requestTokenSecret,
      startedAt: Date.now(),
      who,
    };
    console.log(`[auth] start -> request token …${tail} minted for ${_req.userEmail || 'unknown'}`);
    res.json({ authorizeUrl: started.authorizeUrl });
  })
);

app.post(
  '/api/auth/complete',
  verifyCaller,
  wrap(async (req, res) => {
    const verifier = String(req.body?.verifier || '').trim();
    if (!verifier) return res.status(400).json({ error: 'verifier (the 5-character code) is required' });
    if (!pendingAuth) return res.status(409).json({ error: 'no pending authorization — start again' });

    // E*TRADE's request token lasts about five minutes. Past that their own page
    // answers "Due to a logon delay or other issue, your authentication could not
    // be completed", which mentions no clock, so the failure arrives here looking
    // like a broken integration rather than a link that went stale while a tab sat
    // open. Say which it was.
    const ageMs = Date.now() - (pendingAuth.startedAt || 0);
    console.log(
      `[auth] complete -> code "${verifier}" against token …${String(pendingAuth.requestToken).slice(-10)}, ` +
        `minted ${Math.round(ageMs / 1000)}s ago`
    );
    let token, tokenSecret;
    try {
      ({ token, tokenSecret } = await client.completeAuth({ ...pendingAuth, verifier }));
    } catch (e) {
      if (ageMs > 5 * 60_000) {
        pendingAuth = null;
        throw new EtradeError(
          `That E*TRADE page was opened ${Math.round(ageMs / 60000)} minutes ago and their link only ` +
            'lasts about five. Press "Authorise on E*TRADE" for a fresh one and finish straight away.',
          { status: 410, code: 'REQUEST_TOKEN_STALE' }
        );
      }
      throw e;
    }
    pendingAuth = null;
    tokens.set({ token, tokenSecret });
    console.log('[auth] complete -> ACCESS TOKEN GRANTED');

    // Adopt the account now so nothing downstream has to guess (multi-account model).
    // The token is granted and stored at this point, so a failure listing accounts
    // must not report the connection as failed: on 2026-12-08 01:27 ET one gateway
    // 404 here showed "E*TRADE 404" for a session that served 200s seconds later,
    // and the second click got "no pending authorization". Adopt in the background.
    let accounts = [];
    let chosen = null;
    try {
      ({ accounts, chosen } = await adoptAccount());
    } catch (e) {
      console.warn(
        `[auth] connected, but listing accounts failed (${e.status || 'network'}): ` +
          `${String(e.message).slice(0, 100)} — retrying in the background`
      );
      adoptAccountLater();
    }

    console.log(`[proxy] connected to E*TRADE (${ETRADE_ENV}) as account ${chosen?.accountId || 'pending'}`);
    res.json({ ok: true, accounts, accountIdKey: chosen?.accountIdKey || null });
  })
);

/** List accounts and pin the one this proxy trades (env pin, else the first ACTIVE). */
async function adoptAccount() {
  const accounts = await client.listAccounts();
  const pinned = process.env.ETRADE_ACCOUNT_ID_KEY;
  const chosen = pinned
    ? accounts.find((a) => a.accountIdKey === pinned) || accounts[0]
    : accounts.find((a) => a.accountStatus === 'ACTIVE') || accounts[0];
  if (chosen) tokens.setAccountIdKey(chosen.accountIdKey);
  return { accounts, chosen: chosen || null };
}

/** Retry adoptAccount() every ADOPT_RETRY_MS (15s, up to 10 times) while connected with no account pinned. */
const ADOPT_RETRY_MS = Number(process.env.ADOPT_RETRY_MS || 15000);
let adoptTimer = null;
function adoptAccountLater(attempt = 1) {
  clearTimeout(adoptTimer);
  adoptTimer = setTimeout(async () => {
    const s = tokens.status();
    if ((s.state !== 'CONNECTED' && s.state !== 'INACTIVE') || s.accountIdKey) return;
    try {
      const { chosen } = await adoptAccount();
      console.log(`[auth] account adopted on background try ${attempt}: ${chosen?.accountId || 'none listed'}`);
    } catch (e) {
      if (attempt < 10) adoptAccountLater(attempt + 1);
      else console.error(`[auth] could not list accounts after ${attempt} background tries: ${String(e.message).slice(0, 100)}`);
    }
  }, ADOPT_RETRY_MS);
  adoptTimer.unref?.();
}

app.post(
  '/api/auth/renew',
  verifyCaller,
  wrap(async (_req, res) => {
    await client.renew();
    res.json({ ok: true, state: tokens.status().state });
  })
);

app.post(
  '/api/auth/logout',
  verifyCaller,
  wrap(async (_req, res) => {
    await client.revoke();
    tokens.clear();
    res.json({ ok: true });
  })
);

// ---- accounts -------------------------------------------------------------------

app.get('/api/accounts', verifyCaller, wrap(async (_req, res) => res.json(await client.listAccounts())));

app.get(
  '/api/accounts/:key/balance',
  verifyCaller,
  wrap(async (req, res) => res.json(await client.getBalance(account(req))))
);

app.get(
  '/api/accounts/:key/portfolio',
  verifyCaller,
  wrap(async (req, res) => res.json(await client.getPortfolio(account(req))))
);

app.get(
  '/api/accounts/:key/transactions',
  verifyCaller,
  wrap(async (req, res) =>
    res.json(await client.getTransactions(account(req), { days: Number(req.query.days) || 6 }))
  )
);

// ---- orders ---------------------------------------------------------------------

app.get(
  '/api/accounts/:key/orders',
  verifyCaller,
  wrap(async (req, res) => res.json(await client.listOrders(account(req), req.query)))
);

app.post(
  '/api/accounts/:key/orders/preview',
  verifyCaller,
  wrap(async (req, res) => res.json(await client.previewOrder(account(req), req.body)))
);

/**
 * One-shot submit: preview -> place -> VERIFY, plus an optional bracket registration.
 *
 * Verification is not optional. The gateway-ACK-but-never-landed failure (gotcha #1) cost a
 * real exit once on IBKR; the same discipline applies to any broker.
 */
app.post(
  '/api/accounts/:key/orders/submit',
  verifyCaller,
  wrap(async (req, res) => {
    const key = account(req);
    const { bracket, ...spec } = req.body || {};

    const preview = await client.previewOrder(key, spec);
    const placed = await client.placeOrder(key, preview);

    if (!placed.orderId) {
      return res.status(502).json({
        error: 'E*TRADE accepted the request but returned no orderId — treat as NOT placed',
        preview: preview.messages,
        placed: placed.messages,
      });
    }

    const verification = await client.verifyOrderLive(key, placed.orderId);

    let registered = null;
    if (bracket && verification.verified) {
      registered = oco.register({
        accountIdKey: key,
        symbol: spec.symbol,
        securityType: spec.securityType || 'EQ',
        product: spec.securityType === 'OPTN' ? spec : null,
        quantity: spec.quantity,
        positionSide: /^(BUY|BUY_OPEN)$/.test(spec.action) ? 'LONG' : 'SHORT',
        entryOrderId: placed.orderId,
        stopPrice: bracket.stopPrice,
        trailingPercent: bracket.trailingPercent,
        targetPrice: bracket.targetPrice,
      });
    }

    res.json({
      orderId: placed.orderId,
      clientOrderId: placed.clientOrderId,
      verified: verification.verified,
      verifyAttempts: verification.attempts,
      order: verification.order,
      estimatedCommission: preview.estimatedCommission,
      estimatedTotalAmount: preview.estimatedTotalAmount,
      messages: [...preview.messages, ...placed.messages],
      bracket: registered,
      // The UI must shout about this one — a false "order placed" is the expensive failure.
      warning: verification.verified
        ? null
        : 'ORDER NOT FOUND IN THE BROKER ORDER BOOK AFTER SUBMIT — verify manually before re-placing',
    });
  })
);

app.put(
  '/api/accounts/:key/orders/cancel',
  verifyCaller,
  wrap(async (req, res) => {
    const orderId = req.body?.orderId;
    if (!orderId) return res.status(400).json({ error: 'orderId required' });
    res.json(await client.cancelOrder(account(req), orderId));
  })
);

// ---- market data ----------------------------------------------------------------

app.get(
  '/api/market/quote',
  verifyCaller,
  wrap(async (req, res) => {
    const symbols = String(req.query.symbols || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!symbols.length) return res.status(400).json({ error: 'symbols required' });
    res.json(await client.getQuotes(symbols, { detailFlag: req.query.detailFlag || 'ALL' }));
  })
);

/**
 * Intraday candles, built from E*TRADE's own quotes as this server serves them.
 *
 * There is no third-party feed behind this. E*TRADE publishes no history endpoint, so the
 * alternative would have been a second data source that can disagree with the broker at the
 * exact moment a trader is acting on it. The response says where the data came from and how
 * far back it goes, so the UI can be honest about the gap instead of implying full history.
 */
app.get(
  '/api/market/chart',
  verifyCaller,
  wrap(async (req, res) => {
    const symbol = String(req.query.symbol || '').trim();
    if (!symbol) return res.status(400).json({ error: 'symbol required' });

    // Touch the quote so a first-time symbol starts recording immediately rather than
    // showing an empty chart until some other page happens to ask for it.
    await client.getQuotes([symbol]).catch(() => null);

    res.json(series.series(symbol, { limit: Number(req.query.limit) || undefined }));
  })
);

app.get(
  '/api/market/lookup/:q',
  verifyCaller,
  wrap(async (req, res) => res.json(await client.lookup(req.params.q)))
);

app.get(
  '/api/market/optionexpiredates',
  verifyCaller,
  wrap(async (req, res) => res.json(await client.optionExpireDates(req.query.symbol, req.query)))
);

app.get(
  '/api/market/optionchains',
  verifyCaller,
  wrap(async (req, res) => res.json(await client.optionChains(req.query.symbol, req.query)))
);

// ---- synthetic brackets ---------------------------------------------------------

app.get('/api/brackets', verifyCaller, (_req, res) => res.json({ health: oco.health(), brackets: oco.list() }));

app.post(
  '/api/brackets',
  verifyCaller,
  wrap(async (req, res) => {
    const b = req.body || {};
    // At least one leg must be asked for, otherwise there is nothing to manage.
    if (!b.symbol || !b.quantity || !b.positionSide) {
      return res.status(400).json({ error: 'symbol, quantity and positionSide are required' });
    }
    if (b.stopPrice == null && b.trailingPercent == null && b.targetPrice == null) {
      return res.status(400).json({ error: 'give at least one of stopPrice, trailingPercent or targetPrice' });
    }
    res.json(oco.register({ accountIdKey: b.accountIdKey || tokens.status().accountIdKey, ...b }));
  })
);

app.delete(
  '/api/brackets/:id',
  verifyCaller,
  wrap(async (req, res) => {
    const out = await oco.cancel(req.params.id);
    if (!out) return res.status(404).json({ error: 'bracket not found' });
    res.json(out);
  })
);

// -------------------------------------------------------------------------- keepalive

/**
 * E*TRADE kills an idle token after 2 hours. A normal trading day has gaps longer than that
 * (lunch, a quiet afternoon), so renew on a timer rather than hoping for traffic.
 * Nothing here can save a token past midnight ET — that needs the human.
 */
setInterval(async () => {
  const s = tokens.status();
  if (s.state === 'DISCONNECTED') return;
  if (s.state === 'EXPIRED') {
    console.warn('[keepalive] token expired at midnight ET — human re-authorization required');
    return;
  }
  try {
    await client.renew();
    console.log(`[keepalive] renewed (state=${tokens.status().state})`);
  } catch (e) {
    console.error('[keepalive] renew failed:', e.message);
  }
}, RENEW_INTERVAL_MS).unref?.();

// ------------------------------------------------------------------------------ boot

oco.start();

app.listen(PORT, '127.0.0.1', () => {
  console.log(`nova-etrade-proxy listening on 127.0.0.1:${PORT}  (E*TRADE ${ETRADE_ENV})`);
  console.log(`  session: ${tokens.status().state}`);
  console.log(`  origins: ${ALLOWED_ORIGINS.join(', ') || '(any)'}`);
  console.log(`  allowed: ${ALLOWED_EMAILS.join(', ')}`);
  // A session restored from disk without an account (its grant-time listing failed) adopts one now.
  const s = tokens.status();
  if ((s.state === 'CONNECTED' || s.state === 'INACTIVE') && !s.accountIdKey) adoptAccountLater();
});

process.on('SIGTERM', () => {
  oco.stop();
  tokens.persistNow();
  process.exit(0);
});
