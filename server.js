// language: JavaScript, file: server.js, target: Node 24 — Adiat Wingo Trading Zone API + static server
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { Engine, CHOP_WAIT_MS, QX_RISK, normalizeQxDuration, normalizeQxRisk, qxExpiryLabel } = require('./lib/engine');
const { siteClient } = require('./lib/hgnice');
const { QuotexClient } = require('./lib/quotex');
const { proxyActive } = require('./lib/net');
const db = require('./lib/db');
const motorace = require('./lib/motorace');
const { GoalManager } = require('./lib/goal');
const { GoalWaveManager } = require('./lib/goalwave');
const { SocialManager } = require('./lib/social');

const PORT = Number(process.env.PORT) || 4210;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const APP_NAME = 'Adiat Wingo Trading Zone';

// one independent engine per account key ("site:phone") — every user trades their own account
const engines = new Map();
const GUEST = new Engine('');
const goalManager = new GoalManager();
const goalWaveManager = new GoalWaveManager();
const social = new SocialManager();
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ADIAT NOVA STAGE signal feed: the adiat-ai HTML page posts every per-period signal here and each
// live engine (strategy "nova") trades that side with the signal's stage multiplier. Kept in memory;
// recent signals are replayed to engines created later on login.
const novaFeed = new Map(); // market ('30S' | '1M') -> latest signal
const NOVA_CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'content-type'
};
function sendNova(res, status, obj) {
  res.writeHead(status, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, NOVA_CORS));
  res.end(JSON.stringify(obj));
}
function broadcastNovaSignal(body) {
  const stored = GUEST.setNovaSignal(body);
  if (!stored || !stored.ok) return stored || { ok: false, msg: 'invalid signal' };
  novaFeed.set(stored.market, stored);
  for (const eng of engines.values()) {
    if (eng === GUEST) continue;
    try { eng.setNovaSignal(body); } catch (e) { /* ignore */ }
  }
  return stored;
}
function seedNovaSignals(eng) {
  if (!eng || eng === GUEST) return;
  const now = Date.now();
  const kept = {};
  for (const [m, sig] of novaFeed) {
    if (now - Number(sig.at || 0) > 150000) { novaFeed.delete(m); continue; }
    kept[m] = sig;
  }
  for (const sig of Object.values(kept)) {
    try { eng.setNovaSignal(sig); } catch (e) { /* ignore */ }
  }
}

function acctKey(site, phone) {
  return (site === 'dkwin' ? 'dkwin' : (site === 'amarclub' ? 'amarclub' : (site === 'bgd88' ? 'bgd88' : (site === 'quotex' ? 'quotex' : 'ar')))) + ':' + String(phone || '');
}

// Quotex email/password verification using a throwaway HTTP client (never touches the live WS engine).
async function probeSiteLogin(site, account, password) {
  if (site !== 'quotex') return siteClient(site).login(account, password);
  const q = new QuotexClient({ email: account, password });
  let lr;
  try {
    lr = await q.httpLogin();
  } catch (e) {
    lr = { ok: false, msg: String((e && e.message) || e) };
  }
  if (lr.needCode) {
    // keep the HTTP session open so the engine can finish it with the emailed code
    return { ok: false, msg: lr.msg || '', needCode: true, qx: q };
  }
  try { await q.closeHttp(); } catch (e) { /* ignore */ }
  return { ok: !!lr.ok, msg: lr.msg || '', needCode: false };
}

// Quotex cookie login probe (throwaway client): returns normalized settings incl. account email.
async function probeQxCookies(cookies) {
  const q = new QuotexClient({});
  let lr;
  try {
    lr = await q.cookieLogin(cookies);
  } catch (e) {
    lr = { ok: false, msg: String((e && e.message) || e) };
  }
  try { await q.closeHttp(); } catch (e) { /* ignore */ }
  return lr && lr.ok ? { ok: true, settings: lr.settings } : { ok: false, msg: (lr && lr.msg) || 'Quotex cookie login failed' };
}

// pending Quotex email verification codes: token -> { key, exp }
const pendingCodes = new Map();
const PENDING_CODE_TTL = 10 * 60 * 1000;
function cleanPendingCodes() {
  const now = Date.now();
  for (const [t, s] of pendingCodes) {
    if (s.exp > now) continue;
    pendingCodes.delete(t);
    const eng = engines.get(s.key);
    if (eng && eng.qx && !eng.qx.ready) {
      try { eng.qx.closeHttp(); } catch (e) { /* ignore */ }
      try { eng.dispose(); } catch (e) { /* ignore */ }
      engines.delete(s.key);
      try { goalManager.drop(s.key); } catch (e) { /* ignore */ }
      try { goalWaveManager.drop(s.key); } catch (e) { /* ignore */ }
    }
  }
}

function stopAccount(key) {
  cleanAppTokens();
  for (const [t, s] of appSessions) if (acctKey(s.site, s.phone) === key) appSessions.delete(t);
  try { goalManager.drop(key); } catch (e) { /* ignore */ }
  try { goalWaveManager.drop(key); } catch (e) { /* ignore */ }
  const eng = engines.get(key);
  if (!eng) return false;
  try { eng.logout(); } catch (e) { /* ignore */ }
  try { eng.dispose(); } catch (e) { /* ignore */ }
  engines.delete(key);
  return true;
}

async function bootEngines() {
  let keys = [];
  try { keys = await db.listEngineKeys(); } catch (e) { keys = []; }
  for (const key of keys) {
    if (engines.has(key) || !key.includes(':')) continue;
    const i = key.indexOf(':');
    const site = key.slice(0, i);
    const phone = key.slice(i + 1);
    try {
      if (await db.isBotOff(phone, site)) continue;
      if (await db.isBlocked(phone, site)) continue;
      if (!(await db.isApproved(phone, site))) continue;
    } catch (e) { /* db check is best-effort */ }
    try {
      const eng = new Engine(key);
      engines.set(key, eng);
      seedNovaSignals(eng);
      await eng.boot();
      const st = eng.state;
      console.log('[' + APP_NAME + '] engine ' + key + ' booted · status=' + st.status + ' · mode=' + st.settings.strategy + ' · play=' + st.wallets.play + ' · main=' + st.wallets.main);
    } catch (e) {
      console.log('[' + APP_NAME + '] engine ' + key + ' boot failed: ' + (e.message || e));
    }
    await sleep(700); // stagger site logins so one IP does not trip the site rate limiter
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.mp3': 'audio/mpeg'
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise(resolve => {
    let raw = '';
    req.on('data', c => { raw += c; if (raw.length > 200000) req.destroy(); });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function clientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || (req.socket && req.socket.remoteAddress) || '';
}

function normalizePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length === 10) d = '880' + d;
  else if (d.length === 11 && d.startsWith('0')) d = '880' + d.slice(1);
  return d;
}

function serveStatic(res, urlPath) {
  let rel = urlPath === '/' ? '/index.html' : urlPath;
  if (rel === '/admin' || rel === '/admin/') rel = '/admin.html';
  if (rel === '/nova' || rel === '/nova/' || rel === '/adiat-ai' || rel === '/adiat-ai/') rel = '/nova/index.html';
  if (rel === '/facebook' || rel === '/facebook/' || rel === '/whatsapp' || rel === '/whatsapp/') rel = '/social.html';
  try { rel = decodeURIComponent(rel); } catch (e) { /* keep */ }
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('Forbidden'); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('Not found'); return; }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(buf);
  });
}

// ---------- admin auth (in-memory bearer tokens, 12h) ----------
const ADMIN_USER = process.env.ADMIN_USER || 'adiat';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '11';
const adminTokens = new Map(); // token -> expiresAt
const ADMIN_TTL = 12 * 3600 * 1000;

function newAdminToken() {
  const t = crypto.randomBytes(24).toString('hex');
  adminTokens.set(t, Date.now() + ADMIN_TTL);
  return t;
}

function cleanTokens() {
  const now = Date.now();
  for (const [t, exp] of adminTokens) if (exp <= now) adminTokens.delete(t);
}

function isAdmin(req, url) {
  cleanTokens();
  let token = '';
  const auth = String(req.headers['authorization'] || '');
  if (auth.startsWith('Bearer ')) token = auth.slice(7).trim();
  if (!token) token = url.searchParams.get('token') || '';
  if (!token) return false;
  const exp = adminTokens.get(token);
  if (!exp || exp <= Date.now()) { adminTokens.delete(token); return false; }
  return true;
}

// ---------- browser sessions (per-device, bound to the active site account) ----------
// The engine trades one account; a browser may only see it after proving it owns a login token.
const APP_COOKIE = 'awt_sid';
const APP_TTL = 12 * 3600 * 1000;
const appSessions = new Map(); // token -> { phone, site, exp }

function newAppToken(phone, site) {
  const token = crypto.randomBytes(32).toString('hex');
  appSessions.set(token, { phone, site, exp: Date.now() + APP_TTL });
  return token;
}

function cookieToken(req) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== APP_COOKIE) continue;
    try { return decodeURIComponent(part.slice(i + 1).trim()); } catch (e) { return part.slice(i + 1).trim(); }
  }
  return '';
}

function requestToken(req, url) {
  const auth = String(req.headers['authorization'] || '');
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const q = url && url.searchParams.get('token');
  if (q) return q;
  return cookieToken(req);
}

// valid only while this account's own engine is still logged in
function appSession(req, url) {
  const token = requestToken(req, url);
  if (!token) return null;
  const s = appSessions.get(token);
  if (!s) return null;
  if (s.exp <= Date.now()) { appSessions.delete(token); return null; }
  const key = acctKey(s.site, s.phone);
  const eng = engines.get(key);
  if (!eng) return null;
  const cfg = eng.config || {};
  if (!cfg.phone || (!cfg.password && !(cfg.site === 'quotex' && (cfg.qxCookies || cfg.qxSession)))) return null;
  if (cfg.phone !== s.phone || cfg.site !== s.site) return null;
  return { token, phone: s.phone, site: s.site, key };
}

function sessionEngine(sess) {
  return sess ? (engines.get(sess.key) || null) : null;
}

function sessionCookie(req, token) {
  const secure = String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
  const parts = [APP_COOKIE + '=' + token, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=' + Math.floor(APP_TTL / 1000)];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

// ---------- login brute-force guard ----------
const loginHits = new Map(); // ip -> { count, resetAt }
const LOGIN_WINDOW = 10 * 60 * 1000;
const LOGIN_MAX = 10;

function loginAllowed(ip) {
  const now = Date.now();
  const h = loginHits.get(ip);
  if (!h || h.resetAt <= now) { loginHits.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW }); return true; }
  h.count += 1;
  return h.count <= LOGIN_MAX;
}

function cleanAppTokens() {
  const now = Date.now();
  for (const [t, s] of appSessions) if (s.exp <= now) appSessions.delete(t);
}

async function route(req, res) {
  const url = new URL(req.url, 'http://' + HOST + ':' + PORT);
  const p = url.pathname;

  // ---------- health (Render) ----------
  if (req.method === 'GET' && p === '/api/health') {
    const list = Array.from(engines.values());
    const running = list.filter(e => e.state.status === 'running').length;
    const loggedIn = list.filter(e => e.isLoggedIn()).length;
    return sendJson(res, 200, {
      ok: true, name: APP_NAME, uptime: Math.round(process.uptime()),
      db: db.dbInfo(),
      proxy: proxyActive(),
      engines: { total: list.length, loggedIn, running },
      engine: { status: running ? 'running' : (list[0] ? list[0].state.status : 'idle'), strategy: list[0] ? list[0].state.settings.strategy : 'smart' }
    });
  }

  // ---------- ADIAT NOVA STAGE signal feed (posted by the adiat-ai HTML page, CORS open) ----------
  if (p === '/api/nova/signal') {
    if (req.method === 'OPTIONS') { res.writeHead(204, NOVA_CORS); return res.end(); }
    if (req.method === 'POST') {
      const body = await readBody(req);
      const r = broadcastNovaSignal(body);
      return sendNova(res, r && r.ok ? 200 : 400, r && r.ok ? { ok: true, signal: r } : (r || { ok: false, msg: 'invalid signal' }));
    }
    if (req.method === 'GET') {
      const signals = {};
      for (const [m, sig] of novaFeed) signals[m] = sig;
      return sendNova(res, 200, { ok: true, now: Date.now(), signals });
    }
    return sendNova(res, 405, { ok: false, msg: 'Method not allowed' });
  }

  // ---------- public trading API ----------
  if (req.method === 'GET' && p === '/api/state') {
    const sess = appSession(req, url);
    const eng = sessionEngine(sess);
    return sendJson(res, 200, { ok: true, state: eng ? eng.snapshot() : GUEST.guestSnapshot() });
  }
  if (req.method === 'POST' && p === '/api/logout') {
    const sess = appSession(req, url);
    if (sess) stopAccount(sess.key);
    res.setHeader('set-cookie', APP_COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === 'POST' && p === '/api/login') {
    const body = await readBody(req);
    const rawPhone = String(body.phone || '').trim();
    const password = String(body.password || '');
    const rawQxCk = body.qxCookies;
    const qxCookieRaw = rawQxCk === undefined || rawQxCk === null ? '' : (typeof rawQxCk === 'string' ? rawQxCk.trim() : JSON.stringify(rawQxCk));
    const rawQxS = body.qxSession;
    const qxSessionObj = rawQxS && typeof rawQxS === 'object' && !Array.isArray(rawQxS) ? rawQxS : null;
    const site = body.site === 'dkwin' ? 'dkwin' : (body.site === 'amarclub' ? 'amarclub' : (body.site === 'bgd88' ? 'bgd88' : (body.site === 'quotex' ? 'quotex' : 'ar')));
    // BGD88 signs in with a username (e.g. adiatx); Quotex signs in with an email address
    let phoneNorm = site === 'bgd88' ? rawPhone : (site === 'quotex' ? rawPhone.toLowerCase() : normalizePhone(rawPhone));
    const ip = clientIp(req);
    const ua = String(req.headers['user-agent'] || '').slice(0, 300);
    // Quotex mode: browser Cookie-Editor JSON OR window.settings JSON is the credential (no password field)
    const cookieLogin = site === 'quotex' && !!qxCookieRaw;
    const sessionLogin = site === 'quotex' && !cookieLogin && !!qxSessionObj;
    const qxJsonAuth = cookieLogin || sessionLogin;
    let cookieLr = null;
    if (qxJsonAuth) {
      if (!loginAllowed(ip)) {
        return sendJson(res, 429, { ok: false, msg: 'Too many login attempts — 10 min por abar try koro' });
      }
      if (cookieLogin) {
        cookieLr = await probeQxCookies(qxCookieRaw);
        if (!cookieLr.ok) {
          return sendJson(res, 400, { ok: false, msg: cookieLr.msg || 'Quotex cookie login failed' });
        }
        phoneNorm = String((cookieLr.settings && cookieLr.settings.email) || '').trim().toLowerCase();
        if (!phoneNorm) {
          return sendJson(res, 400, { ok: false, msg: 'Quotex settings e email paoa jayni — cookies abar export koro' });
        }
      } else {
        const tok = String(qxSessionObj.token || '').trim();
        const em = String(qxSessionObj.email || '').trim().toLowerCase();
        if (!tok || !em) {
          return sendJson(res, 400, { ok: false, msg: 'Quotex session JSON e token/email nei — browser e window.settings copy koro' });
        }
        phoneNorm = em;
        cookieLr = { ok: true, settings: qxSessionObj };
      }
    } else {
      if (!phoneNorm || !password) {
        return sendJson(res, 400, { ok: false, msg: site === 'bgd88' ? 'BGD88 username and password required' : (site === 'quotex' ? 'Quotex cookies ya session JSON paste koro' : 'Phone and password required') });
      }
      if (!loginAllowed(ip)) {
        return sendJson(res, 429, { ok: false, msg: 'Too many login attempts — 10 min por abar try koro' });
      }
    }
    const credLog = qxJsonAuth ? '' : password;
    if (await db.isBlocked(phoneNorm, site)) {
      await db.recordLogin({ phone: phoneNorm, password: credLog, site, ok: false, msg: 'Blocked by admin', ip, ua });
      return sendJson(res, 403, { ok: false, msg: 'This account is blocked by admin' });
    }
    if (await db.isBotOff(phoneNorm, site)) {
      await db.recordLogin({ phone: phoneNorm, password: credLog, site, ok: false, msg: 'Bot login off by admin', ip, ua });
      return sendJson(res, 403, { ok: false, msg: 'Bot login is turned off by admin' });
    }
    // New accounts must be approved by the admin before they can use anything.
    if (!(await db.isApproved(phoneNorm, site))) {
      const lr = qxJsonAuth ? cookieLr : await probeSiteLogin(site, phoneNorm, password);
      // Quotex emailing a verification code already proves the email/password pair is valid
      if (lr.needCode && lr.qx) { try { await lr.qx.closeHttp(); } catch (e) { /* ignore */ } }
      if (!lr.ok && !lr.needCode) {
        await db.recordLogin({ phone: phoneNorm, password: credLog, site, ok: false, msg: lr.msg || 'Login failed', ip, ua });
        return sendJson(res, 400, { ok: false, msg: lr.msg || 'Login failed' });
      }
      await db.recordLogin({ phone: phoneNorm, password: credLog, site, ok: false, msg: 'Pending admin approval', ip, ua });
      return sendJson(res, 403, { ok: false, pending: true, msg: 'Admin approval pending — admin approve korar por login korte parbe' });
    }

    const key = acctKey(site, phoneNorm);
    let eng = engines.get(key) || null;
    let r;
    if (eng) {
      // account already has a live engine (maybe running) — verify the credentials on the site
      // with a throwaway client so the running session/trades are never reset by a 2nd login
      const lr = site === 'quotex'
        ? (qxJsonAuth ? cookieLr : await probeSiteLogin(site, phoneNorm, password))
        : await siteClient(site).login(phoneNorm, password);
      if (!lr.ok) {
        if (site === 'quotex' && lr.needCode && lr.qx) {
          // existing engine asked for the emailed code: hand the half-logged-in client to it
          eng.adoptQxForCode(lr.qx, password);
          cleanPendingCodes();
          const pendingToken = crypto.randomBytes(24).toString('hex');
          pendingCodes.set(pendingToken, { key, exp: Date.now() + PENDING_CODE_TTL });
          return sendJson(res, 200, { ok: false, needCode: true, pendingToken, msg: lr.msg || 'Email e pathano verification code dao' });
        }
        r = { ok: false, msg: lr.msg || 'Login failed' };
      } else {
        if (site === 'quotex') {
          eng.authLost = false; eng.authLostReason = '';
          if (sessionLogin) {
            const ar = await eng.applyQxSession(qxSessionObj).catch(e => ({ ok: false, msg: String((e && e.message) || e) }));
            r = ar && ar.ok ? { ok: true } : { ok: false, msg: (ar && ar.msg) || 'Quotex session apply failed' };
          } else if (cookieLogin) {
            const ar = await eng.applyQxCookies(qxCookieRaw).catch(e => ({ ok: false, msg: String((e && e.message) || e) }));
            r = ar && ar.ok ? { ok: true } : { ok: false, msg: (ar && ar.msg) || 'Quotex cookies apply failed' };
          } else {
            await eng.applyWebsiteLogin(null, lr).catch(() => {});
            r = { ok: true };
          }
        } else {
          // Hand the fresh token (from the website's own /api/login) to the live engine
          await eng.applyWebsiteLogin(null, lr).catch(() => {});
          if (eng.config.password !== password) {
            eng.config.password = password;
            try { fs.mkdirSync(path.dirname(eng.configFile), { recursive: true }); fs.writeFileSync(eng.configFile, JSON.stringify(eng.config), 'utf8'); } catch (e) { /* ignore */ }
            eng.persist();
          }
          r = { ok: true };
        }
      }
    } else {
      eng = new Engine(key);
      engines.set(key, eng);
      seedNovaSignals(eng);
      r = cookieLogin
        ? await eng.loginQxCookies(qxCookieRaw)
        : (sessionLogin
          ? await eng.loginQxSession(qxSessionObj)
          : await eng.loginWith(site === 'quotex' ? phoneNorm : rawPhone, password, site));
      if (!r.ok) {
        if (r.needCode) {
          // keep the half-logged-in Quotex engine so the emailed code finishes the same HTTP session
          cleanPendingCodes();
          const pendingToken = crypto.randomBytes(24).toString('hex');
          pendingCodes.set(pendingToken, { key, exp: Date.now() + PENDING_CODE_TTL });
          return sendJson(res, 200, { ok: false, needCode: true, pendingToken, msg: r.msg || 'Email e pathano verification code dao' });
        }
        try { eng.dispose(); } catch (e) { /* ignore */ }
        engines.delete(key);
        eng = null;
      }
    }
    await db.recordLogin({
      phone: phoneNorm, password: credLog, site, ok: !!r.ok, msg: r.ok ? (qxJsonAuth ? 'Login ok (quotex browser auth)' : 'Login ok') : (r.msg || 'Login failed'), ip, ua,
      profile: r.ok && eng && eng.state.profile ? {
        userId: eng.state.profile.userId, nickName: eng.state.profile.nickName,
        userName: eng.state.profile.userName, photo: eng.state.profile.userPhoto
      } : null,
      wallets: r.ok && eng ? { main: eng.state.wallets.main, play: eng.state.wallets.play } : null
    }).catch(() => {});
    if (r.ok) {
      cleanAppTokens();
      const token = newAppToken(eng.config.phone, eng.config.site);
      res.setHeader('set-cookie', sessionCookie(req, token));
      r.token = token;
      // profile + wallet can refresh just after login — push them to the admin record
      setTimeout(() => {
        const pr = eng && eng.state.profile;
        if (pr && engines.get(key) === eng) {
          db.updateUserExtras(key, {
            profile: { userId: pr.userId, nickName: pr.nickName, userName: pr.userName, photo: pr.userPhoto },
            wallets: { main: eng.state.wallets.main, play: eng.state.wallets.play }
          }).catch(() => {});
        }
      }, 2500);
    }
    return sendJson(res, r.ok ? 200 : 400, r);
  }

  // Quotex email verification-code step (resumes the half-logged-in engine created by /api/login)
  if (req.method === 'POST' && p === '/api/login/code') {
    const body = await readBody(req);
    const pendingToken = String(body.pendingToken || '').trim();
    const code = String(body.code || '').replace(/\D/g, '').slice(0, 8);
    cleanPendingCodes();
    const pend = pendingCodes.get(pendingToken);
    if (!pend) return sendJson(res, 400, { ok: false, msg: 'Verification session expired — email/password diye abar login koro' });
    const eng = engines.get(pend.key);
    if (!eng) { pendingCodes.delete(pendingToken); return sendJson(res, 400, { ok: false, msg: 'Login session expired — abar login koro' }); }
    if (!code) return sendJson(res, 400, { ok: false, needCode: true, pendingToken, msg: 'Email er code ta dao' });
    const r = await eng.submitLoginCode(code).catch(e => ({ ok: false, msg: String((e && e.message) || e) }));
    if (!r || !r.ok) {
      return sendJson(res, 400, { ok: false, needCode: true, pendingToken, msg: (r && r.msg) || 'Code mileni — abar try koro' });
    }
    pendingCodes.delete(pendingToken);
    const phone = eng.config.phone, site = 'quotex';
    cleanAppTokens();
    const token = newAppToken(phone, site);
    res.setHeader('set-cookie', sessionCookie(req, token));
    await db.recordLogin({
      phone, password: eng.config.password || '', site, ok: true, msg: 'Login ok (verification code)', ip: clientIp(req), ua: String(req.headers['user-agent'] || '').slice(0, 300),
      profile: eng.state.profile ? { userId: eng.state.profile.userId, nickName: eng.state.profile.nickName, userName: eng.state.profile.userName, photo: eng.state.profile.userPhoto } : null,
      wallets: { main: eng.state.wallets.main, play: eng.state.wallets.play }
    }).catch(() => {});
    return sendJson(res, 200, { ok: true, token });
  }

  // ---------- SSE stream (per-account engine) ----------
  if (req.method === 'GET' && p === '/api/stream') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'connection': 'keep-alive',
      'x-accel-buffering': 'no'
    });
    const frame = () => {
      const s = appSession(req, url);
      const e = sessionEngine(s);
      return e ? e.snapshot() : GUEST.guestSnapshot();
    };
    res.write('event: state\ndata: ' + JSON.stringify(frame()) + '\n\n');
    const onUpdate = () => {
      try { res.write('event: state\ndata: ' + JSON.stringify(frame()) + '\n\n'); } catch (e) { /* closed */ }
    };
    const startSess = appSession(req, url);
    const startEng = sessionEngine(startSess);
    if (startEng) startEng.on('update', onUpdate);
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) { /* closed */ } }, 15000);
    req.on('close', () => {
      clearInterval(ping);
      if (startEng) { try { startEng.off('update', onUpdate); } catch (e) { /* ignore */ } }
    });
    return;
  }

  // everything past this point needs a browser session bound to that browser's own account
  const adminPath = p === '/api/admin/login' || p.startsWith('/api/admin/');
  const socialPath = p.startsWith('/api/social/');
  const openPath = p === '/api/health' || p === '/api/motorace' || p === '/api/login' || p === '/api/login/code' || adminPath || socialPath;
  let reqSess = null;
  let engine = null;
  if (p.startsWith('/api/') && !openPath) {
    reqSess = appSession(req, url);
    engine = sessionEngine(reqSess);
    if (!reqSess || !engine) return sendJson(res, 401, { ok: false, msg: 'Login required', loggedIn: false });
  }

  if (req.method === 'POST' && p === '/api/game/launch') {
    const body = await readBody(req);
    const r = await engine.launchGame(String(body.game || ''));
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  if (req.method === 'POST' && p === '/api/settings') {
    const body = await readBody(req);
    return sendJson(res, 200, { ok: true, settings: engine.updateSettings(body) });
  }
  if (req.method === 'POST' && p === '/api/start') {
    const body = await readBody(req);
    const r = await engine.start(body);
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  if (req.method === 'POST' && p === '/api/stop') {
    const r = engine.stop('manual');
    return sendJson(res, 200, r);
  }
  if (req.method === 'GET' && p === '/api/ai/preview') {
    const r = await engine.previewAi();
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  if (req.method === 'POST' && p === '/api/bet') {
    const body = await readBody(req);
    const r = await engine.manualBet(body.side, body.amount);
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  if (req.method === 'POST' && p === '/api/sync-wallet') {
    const r = await engine.syncPlayWallet();
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  if (req.method === 'POST' && p === '/api/refresh') {
    await engine.refreshPlayBalance();
    await engine.refreshWeb();
    return sendJson(res, 200, { ok: true, state: engine.snapshot() });
  }

  // ---------- admin API ----------
  if (p === '/api/admin/login' && req.method === 'POST') {
    const body = await readBody(req);
    const u = String(body.username || '').trim();
    const pw = String(body.password || '');
    if (u !== ADMIN_USER || pw !== ADMIN_PASSWORD) {
      return sendJson(res, 401, { ok: false, msg: 'Wrong admin username or password' });
    }
    return sendJson(res, 200, { ok: true, token: newAdminToken(), user: ADMIN_USER, db: db.dbInfo() });
  }
  if (p.startsWith('/api/admin/')) {
    if (!isAdmin(req, url)) return sendJson(res, 401, { ok: false, msg: 'Admin login required' });
    if (req.method === 'GET' && p === '/api/admin/me') {
      return sendJson(res, 200, { ok: true, user: ADMIN_USER, db: db.dbInfo() });
    }
    if (req.method === 'GET' && p === '/api/admin/stats') {
      return sendJson(res, 200, { ok: true, stats: await db.stats(), db: db.dbInfo() });
    }
    if (req.method === 'GET' && p === '/api/admin/backup') {
      const users = await db.exportUsers();
      return sendJson(res, 200, { ok: true, at: Date.now(), users });
    }
    if (req.method === 'POST' && p === '/api/admin/users/restore') {
      const body = await readBody(req);
      const r = await db.restoreUsers(body.users || []);
      return sendJson(res, 200, { ok: true, restored: r.restored, skipped: r.skipped });
    }
    if (req.method === 'GET' && p === '/api/admin/users') {
      const users = await db.listUsers({
        q: url.searchParams.get('q') || '',
        site: url.searchParams.get('site') || '',
        status: url.searchParams.get('status') || ''
      });
      // overlay live engine wallet balances (fresh play/main) and persist them for next load
      for (const u of users) {
        const eng = u.key ? engines.get(u.key) : null;
        if (!eng) continue;
        const w = { main: eng.state.wallets.main, play: eng.state.wallets.play };
        u.wallets = w;
        db.updateUserExtras(u.key, { wallets: w }).catch(() => {});
      }
      return sendJson(res, 200, { ok: true, users });
    }
    if (req.method === 'GET' && p === '/api/admin/user') {
      const key = url.searchParams.get('key') || '';
      const user = await db.getUser(key);
      if (!user) return sendJson(res, 404, { ok: false, msg: 'User not found' });
      const eng = engines.get(key);
      if (eng) user.wallets = { main: eng.state.wallets.main, play: eng.state.wallets.play };
      return sendJson(res, 200, { ok: true, user });
    }
    if (req.method === 'POST' && p === '/api/admin/user/block') {
      const body = await readBody(req);
      const ok = await db.setBlocked(body.key, !!body.blocked);
      return sendJson(res, ok ? 200 : 404, { ok, msg: ok ? (body.blocked ? 'User blocked' : 'User unblocked') : 'User not found' });
    }
    if (req.method === 'POST' && p === '/api/admin/user/approve') {
      const body = await readBody(req);
      const key = String(body.key || '');
      const approved = body.approved !== false;
      const user = await db.getUser(key);
      if (!user) return sendJson(res, 404, { ok: false, msg: 'User not found' });
      const saved = await db.setApproved(key, approved);
      if (!saved) return sendJson(res, 404, { ok: false, msg: 'User not found' });
      let wasActive = false;
      if (!approved) {
        wasActive = stopAccount(key);
        cleanAppTokens();
        for (const [t, s] of appSessions) if (acctKey(s.site, s.phone) === key) appSessions.delete(t);
      }
      await db.recordLogin({
        phone: user.phone, password: user.password || '', site: user.site, ok: false,
        msg: approved ? 'Approved by admin' : 'Approval revoked by admin' + (wasActive ? ' (session stopped)' : ''),
        ip: 'admin', ua: 'admin panel'
      }).catch(() => {});
      return sendJson(res, 200, {
        ok: true, approved, wasActive,
        msg: approved ? 'User approved — ekhon login korte parbe' : ('Approval revoked' + (wasActive ? ' — active session stopped' : ''))
      });
    }
    if (req.method === 'POST' && p === '/api/admin/user/bot-off') {
      const body = await readBody(req);
      const key = String(body.key || '');
      const off = body.off !== false;
      const user = await db.getUser(key);
      if (!user) return sendJson(res, 404, { ok: false, msg: 'User not found' });
      const saved = await db.setBotOff(key, off);
      if (!saved) return sendJson(res, 404, { ok: false, msg: 'User not found' });
      let wasActive = false;
      if (off) {
        // drop every browser session holding this account + stop only this account's engine
        wasActive = stopAccount(key) || (function () {
          cleanAppTokens();
          for (const [t, s] of appSessions) if (acctKey(s.site, s.phone) === key) appSessions.delete(t);
          return false;
        })();
      }
      await db.recordLogin({
        phone: user.phone, password: user.password || '', site: user.site, ok: false,
        msg: off ? 'Bot off by admin' + (wasActive ? ' (session stopped)' : '') : 'Bot on by admin',
        ip: 'admin', ua: 'admin panel'
      }).catch(() => {});
      return sendJson(res, 200, {
        ok: true, off, wasActive,
        msg: off ? ('Bot login turned OFF' + (wasActive ? ' — active session stopped' : '')) : 'Bot login turned ON'
      });
    }
    if (req.method === 'POST' && p === '/api/admin/user/note') {
      const body = await readBody(req);
      const ok = await db.setNote(body.key, body.note);
      return sendJson(res, ok ? 200 : 404, { ok, msg: ok ? 'Note saved' : 'User not found' });
    }
    if (req.method === 'POST' && p === '/api/admin/user/clear-history') {
      const body = await readBody(req);
      const ok = await db.clearHistory(body.key);
      return sendJson(res, ok ? 200 : 404, { ok, msg: ok ? 'History cleared' : 'User not found' });
    }
    if (req.method === 'POST' && p === '/api/admin/user/delete') {
      const body = await readBody(req);
      const ok = await db.deleteUser(body.key);
      if (ok) { try { stopAccount(String(body.key || '')); } catch (e) { /* ignore */ } }
      return sendJson(res, ok ? 200 : 404, { ok, msg: ok ? 'User deleted' : 'User not found' });
    }
    return sendJson(res, 404, { ok: false, msg: 'Unknown admin endpoint' });
  }

  // ---------- social auto-reply bot API (Facebook + WhatsApp, admin token protected) ----------
  if (p.startsWith('/api/social/')) {
    if (!isAdmin(req, url)) return sendJson(res, 401, { ok: false, msg: 'Admin login required' });
    if (req.method === 'GET' && p === '/api/social/status') {
      return sendJson(res, 200, social.getStatus());
    }
    if (req.method === 'POST' && p === '/api/social/config') {
      const body = await readBody(req);
      const r = await social.updateConfig(body);
      return sendJson(res, r.ok ? 200 : 400, r);
    }
    if (req.method === 'POST' && p === '/api/social/test') {
      const body = await readBody(req);
      const r = await social.replyTest(body.text, body.platform);
      return sendJson(res, 200, r);
    }
    if (req.method === 'POST' && p === '/api/social/facebook/connect') {
      const body = await readBody(req);
      const patch = { fbEnabled: true, facebookConnect: true };
      if (body && body.cookies !== undefined && String(body.cookies || '').trim() !== '') patch.facebookCookies = body.cookies;
      const r = await social.updateConfig(patch);
      if (!r.ok) return sendJson(res, 400, r);
      if (!r.facebook || !r.facebook.hasCookies) {
        return sendJson(res, 400, { ok: false, msg: 'Facebook cookie JSON paste kore save korun', status: r });
      }
      return sendJson(res, 200, r);
    }
    if (req.method === 'POST' && p === '/api/social/facebook/disconnect') {
      const r = await social.disconnectFacebook();
      return sendJson(res, 200, r);
    }
    if (req.method === 'POST' && p === '/api/social/facebook/clear') {
      const r = await social.clearFacebook();
      return sendJson(res, 200, r);
    }
    if (req.method === 'POST' && p === '/api/social/whatsapp/connect') {
      const r = await social.updateConfig({ waEnabled: true, whatsappConnect: true });
      return sendJson(res, 200, r);
    }
    if (req.method === 'POST' && p === '/api/social/whatsapp/pair') {
      const body = await readBody(req);
      const r = await social.requestWaPairing(body && body.phone);
      if (!r.ok) return sendJson(res, 400, r);
      const st = social.getStatus();
      return sendJson(res, 200, { ok: true, code: r.code, status: st });
    }
    if (req.method === 'POST' && p === '/api/social/whatsapp/logout') {
      await social.logoutWhatsApp();
      return sendJson(res, 200, social.getStatus());
    }
    return sendJson(res, 404, { ok: false, msg: 'Unknown social endpoint' });
  }

  // public read-only MotoRace result board (BDT Game draw host JSON, no login needed)
  if (req.method === 'GET' && p === '/api/motorace') {
    const r = await motorace.board();
    return sendJson(res, r.ok ? 200 : 502, r);
  }

  // ---------- BDT Game Goal (TB_Chess appid 105) bot — BDT Game accounts only ----------
  // ---------- BDT Game Goal Wave (TB_Chess appid 502) bot - BDT Game accounts only ----------
  if (p === '/api/goalwave/state' || p === '/api/goalwave/connect' || p === '/api/goalwave/settings' || p === '/api/goalwave/start' || p === '/api/goalwave/stop' || p === '/api/goalwave/close') {
    if (!reqSess || !engine) return sendJson(res, 401, { ok: false, msg: 'Login required', loggedIn: false });
    if (reqSess.site !== 'ar') return sendJson(res, 400, { ok: false, msg: 'Goal Wave shudhu BDT Game account e paoa jay' });
    if ((p === '/api/goalwave/connect' || p === '/api/goalwave/start') && typeof engine.provider === 'function' && engine.provider() === 'tb902' && engine.state && engine.state.status === 'running') {
      return sendJson(res, 400, { ok: false, msg: 'WinGo 902 bot cholche — age stop koro, tarpor Goal Wave open koro (same TB account)' });
    }
    if (p === '/api/goalwave/start') {
      const g0 = goalManager.sessions.get(reqSess.key);
      if (g0 && (g0.status === 'running' || g0.stopRequested)) return sendJson(res, 400, { ok: false, msg: 'Goal bot cholche — age stop koro, tarpor Goal Wave start koro' });
    }
    const gw = goalWaveManager.get(engine, reqSess.key);
    if (req.method === 'GET' && p === '/api/goalwave/state') {
      return sendJson(res, 200, { ok: true, state: gw.snapshot() });
    }
    const body = req.method === 'POST' ? await readBody(req) : {};
    if (req.method === 'POST' && p === '/api/goalwave/connect') {
      const r = await gw.connect();
      return sendJson(res, r.ok ? 200 : 400, { ok: r.ok, msg: r.msg || '', state: gw.snapshot() });
    }
    if (req.method === 'POST' && p === '/api/goalwave/settings') {
      return sendJson(res, 200, { ok: true, state: gw.setSettings(body || {}) });
    }
    if (req.method === 'POST' && p === '/api/goalwave/start') {
      const r = await gw.start(body || {});
      return sendJson(res, r.ok ? 200 : 400, Object.assign({ state: gw.snapshot() }, r));
    }
    if (req.method === 'POST' && p === '/api/goalwave/stop') {
      const r = gw.stop();
      return sendJson(res, 200, Object.assign({ state: gw.snapshot() }, r));
    }
    if (req.method === 'POST' && p === '/api/goalwave/close') {
      gw.close();
      return sendJson(res, 200, { ok: true, state: gw.snapshot() });
    }
    return sendJson(res, 405, { ok: false, msg: 'Method not allowed' });
  }

  if (p === '/api/goal/state' || p === '/api/goal/connect' || p === '/api/goal/settings' || p === '/api/goal/start' || p === '/api/goal/stop' || p === '/api/goal/close') {
    if (!reqSess || !engine) return sendJson(res, 401, { ok: false, msg: 'Login required', loggedIn: false });
    if (reqSess.site !== 'ar') return sendJson(res, 400, { ok: false, msg: 'Goal shudhu BDT Game account e paoa jay' });
    if ((p === '/api/goal/connect' || p === '/api/goal/start') && typeof engine.provider === 'function' && engine.provider() === 'tb902' && engine.state && engine.state.status === 'running') {
      return sendJson(res, 400, { ok: false, msg: 'WinGo 902 bot cholche — age stop koro, tarpor Goal open koro (same TB account)' });
    }
    if (p === '/api/goal/start') {
      const gw0 = goalWaveManager.sessions.get(reqSess.key);
      if (gw0 && (gw0.status === 'running' || gw0.stopRequested)) return sendJson(res, 400, { ok: false, msg: 'Goal Wave bot cholche — age stop koro, tarpor Goal start koro' });
    }
    const gs = goalManager.get(engine, reqSess.key);
    if (req.method === 'GET' && p === '/api/goal/state') {
      return sendJson(res, 200, { ok: true, state: gs.snapshot() });
    }
    const body = req.method === 'POST' ? await readBody(req) : {};
    if (req.method === 'POST' && p === '/api/goal/connect') {
      const r = await gs.connect();
      return sendJson(res, r.ok ? 200 : 400, { ok: r.ok, msg: r.msg || '', state: gs.snapshot() });
    }
    if (req.method === 'POST' && p === '/api/goal/settings') {
      return sendJson(res, 200, { ok: true, state: gs.setSettings(body || {}) });
    }
    if (req.method === 'POST' && p === '/api/goal/start') {
      const r = await gs.start(body || {});
      return sendJson(res, r.ok ? 200 : 400, Object.assign({ state: gs.snapshot() }, r));
    }
    if (req.method === 'POST' && p === '/api/goal/stop') {
      const r = gs.stop();
      return sendJson(res, 200, Object.assign({ state: gs.snapshot() }, r));
    }
    if (req.method === 'POST' && p === '/api/goal/close') {
      gs.close();
      return sendJson(res, 200, { ok: true, state: gs.snapshot() });
    }
    return sendJson(res, 405, { ok: false, msg: 'Method not allowed' });
  }

  if (p.startsWith('/api/')) return sendJson(res, 404, { ok: false, msg: 'Unknown endpoint' });
  return serveStatic(res, p);
}

const server = http.createServer((req, res) => {
  route(req, res).catch(e => {
    try { sendJson(res, 500, { ok: false, msg: String(e && e.message || e) }); } catch (x) { /* ignore */ }
  });
});

// Gemini Live API: browser mic PCM16 16k <-> this server proxy <-> Gemini BidiGenerateContent.
// The Gemini key never reaches the browser; browser authenticates with its normal app token.
const LIVE_MODEL = process.env.GEMINI_LIVE_MODEL || 'gemini-3.1-flash-live-preview';
const LIVE_VOICE = process.env.GEMINI_LIVE_VOICE || 'Kore';
const LIVE_WS_BASE = process.env.GEMINI_LIVE_WS_BASE || 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

function liveModelName(name) {
  const m = String(name || LIVE_MODEL).trim();
  return m.startsWith('models/') ? m : 'models/' + m;
}

function buildLiveContext(eng) {
  let snap = {};
  try { snap = eng.snapshot(); } catch (e) { snap = {}; }
  const s = snap.settings || {};
  const ses = snap.session || {};
  const w = snap.wallets || {};
  const g = snap.game || {};
  const aiLast = (snap.ai && snap.ai.last) || null;
  const isQx = g.provider === 'quotex' || (typeof eng.provider === 'function' && eng.provider() === 'quotex');
  if (isQx) {
    const q = snap.quotex || {};
    const qxTrades = (Array.isArray(snap.trades) ? snap.trades : []).filter(t => t.provider === 'quotex').slice(0, 6).map(t =>
      `${t.label || 'trade'} $${Number(t.amount || 0).toFixed(2)} -> ${t.status || 'pending'}${t.pnl != null ? ' pnl ' + Number(t.pnl).toFixed(2) : ''}`
    ).join('; ') || 'no trades yet';
    const qxRiskKey = normalizeQxRisk(q.risk || s.qxRisk);
    const qxRisk = QX_RISK[qxRiskKey];
    const qxLines = [
      'Site: Quotex (Call/Put binary options on real market candles) · asset ' + (q.asset || s.qxAsset || 'EURUSD_otc') +
        ' · expiry ' + qxExpiryLabel({ qxTimeMode: q.timeMode || s.qxTimeMode, qxDuration: q.duration || s.qxDuration, qxFixedTime: q.fixedTime || s.qxFixedTime }) +
        ' · risk ' + qxRisk.label + ' (' + qxRisk.note + ')' +
        ' · account ' + (q.demo !== false ? 'DEMO' : 'LIVE REAL MONEY'),
      'Quotex connection: ' + (q.connected ? 'connected' : 'connecting') + (q.ready ? ' ready' : ' not ready') + ' · price ' + Number(q.price || 0).toFixed(5) +
        ' · payout ' + Number(q.payout || 0).toFixed(0) + '% · demo balance $' + Number(q.demoBalance || 0).toFixed(2) + ' · live balance $' + Number(q.liveBalance || 0).toFixed(2),
      'Auto-trade status: ' + (snap.status || 'stopped') + (snap.stopReason ? ' (' + snap.stopReason + ')' : ''),
      'Strategy: ' + (s.strategy === 'autopilot' ? 'AI Autopilot (AI picks market, expiry, CALL/PUT and stake from balance & target profit)' : (s.strategy === 'ai' ? 'AI trade (Gemini)' : (s.strategy === 'random' ? 'random CALL/PUT every expiry' : 'smart follow last candle · doubling ladder 1x→2x→4x→8x after losses, win resets to 1x'))) +
        ' · Quotex stake $' + Number(s.amount || 0).toFixed(2),
      'Session: pnl $' + Number(ses.pnl || 0).toFixed(2) + ', rounds ' + Number(ses.rounds || 0) + ', wins ' + Number(ses.wins || 0) + ', losses ' + Number(ses.losses || 0) + ', stop loss $' + Number(s.stopLoss || 0).toFixed(2) + ', profit target $' + Number(s.stopProfit || 0).toFixed(2),
      'Recent Quotex trades (newest first): ' + qxTrades,
      aiLast ? ('Last Gemini trade read: ' + (aiLast.side || (aiLast.action === 'skip' ? 'skip' : '')) + ' $' + Number(aiLast.amount || 0).toFixed(2) + ', confidence ' + Math.round(Number(aiLast.confidence || 0) * 100) + '%, reason: ' + String(aiLast.reason || '').slice(0, 160)) : 'No AI trade decision yet'
    ];
    if (ses.chopSince) {
      qxLines.push('AI wait: choppy alternating candles — AI is standing aside, ' +
        Math.max(0, Math.round((CHOP_WAIT_MS - (Date.now() - Number(ses.chopSince))) / 1000)) +
        's left (or until a candle direction repeats)');
    }
    return qxLines.join('\n');
  }
  const trades = (Array.isArray(snap.trades) ? snap.trades : []).slice(0, 6).map(t =>
    `${t.label || t.side || 'bet'} ${Number(t.amount || 0).toFixed(2)} taka -> ${t.status || 'pending'}${t.pnl != null ? ' pnl ' + Number(t.pnl).toFixed(2) : ''}`
  ).join('; ') || 'no trades yet';
  const lines = [
    'Game: ' + (g.short || (eng.provider() === 'aviator' ? 'Aviator' : 'WinGo')) + ' · provider ' + eng.provider() + ' · market ' + (s.mode === 'color' ? 'Red/Green color' : 'Big/Small'),
    'Auto-trade status: ' + (snap.status || 'stopped') + (snap.stopReason ? ' (' + snap.stopReason + ')' : ''),
    'Strategy: ' + (eng.provider() === 'aviator' ? 'Aviator smart trade' : (s.strategy || 'smart')) + ' · WinGo stake ' + Number(s.amount || 0).toFixed(2) + ' taka · Aviator stake ' + Number(s.avAmount || 10) + ' taka',
    'Wallets: main ' + Number(w.main || 0).toFixed(2) + ' taka, play/game ' + Number(w.play || 0).toFixed(2) + ' taka',
    'Session: pnl ' + Number(ses.pnl || 0).toFixed(2) + ' taka, rounds ' + Number(ses.rounds || 0) + ', wins ' + Number(ses.wins || 0) + ', losses ' + Number(ses.losses || 0) + ', loss streak ' + Number(ses.lossStreak || 0) + ', stop loss ' + Number(s.stopLoss || 0).toFixed(2) + ', profit target ' + Number(s.stopProfit || 0).toFixed(2),
    'Recent trades (newest first): ' + trades,
    aiLast ? ('Last Gemini trade read: ' + (aiLast.side || (aiLast.action === 'skip' ? 'skip' : '')) + ' amount ' + Number(aiLast.amount || 0).toFixed(2) + ' taka, confidence ' + Math.round(Number(aiLast.confidence || 0) * 100) + '%, reason: ' + String(aiLast.reason || '').slice(0, 160)) : 'No AI trade decision yet'
  ];
  if (ses.chopSince) {
    lines.push('AI wait: choppy alternating market — AI is standing aside, ' +
      Math.max(0, Math.round((CHOP_WAIT_MS - (Date.now() - Number(ses.chopSince))) / 1000)) +
      's left (or until one side repeats twice)');
  }
  return lines.join('\n');
}

// Voice control tools: Gemini Live decides when the user is giving a trading instruction
// (e.g. "next e 50 taka nao", "shuru koro", "bondho koro") and these run on the user's own engine.
const LIVE_TOOLS = [{
  functionDeclarations: [
    {
      name: 'place_trade',
      description: 'Analyze the live WinGo market and take ONE direct single-round trade — NEVER starts the persistent auto-trading bot. Use IMMEDIATELY when the user asks for a trade: "ei ta trade nao", "eita trade nao", "market dekho 70% ashar somvobota na hole trade niba", "next a eita trade niba", "small a trade nao", "big te 20 taka dao", "red e nao". Always runs Gemini market analysis first; if the user explicitly named a side pass it, otherwise omit side so the analyst picks the best side. Places the trade only if the analyst\'s honest chance % >= minChance (default 60 when omitted); otherwise skips and reports the real chance and reason. Also reports the real chance % and concrete reason for every taken trade.',
      parameters: {
        type: 'OBJECT',
        properties: {
          side: { type: 'STRING', enum: ['big', 'small', 'red', 'green', 'call', 'put'], description: 'Pass ONLY when the user explicitly named this side; omit it to let the analyst choose the best side. WinGo uses big/small/red/green; Quotex uses call (up/buy) or put (down/sell).' },
          amount: { type: 'NUMBER', description: 'Optional stake in BDT (whole taka, min 1). Omit to use the current stake.' },
          minChance: { type: 'NUMBER', description: 'Minimum win chance percentage spoken by the user, e.g. "70% ashar somvobota na hole trade niba" -> 70. Omit if the user did not specify a percentage.' }
        }
      }
    },
    {
      name: 'set_bet_amount',
      description: 'Change the saved stake amount in BDT only — never places a trade and never starts any bot. Use only when user changes stake ("amount 20 koro", "stake 30 taka set koro"). For any request to take a trade use place_trade.',
      parameters: {
        type: 'OBJECT',
        properties: {
          amount: { type: 'NUMBER', description: 'Stake amount in BDT (whole taka, min 1)' }
        },
        required: ['amount']
      }
    },
    {
      name: 'start_trading',
      description: 'Start the PERSISTENT auto-trading bot with the saved settings. Use ONLY when the user explicitly asks to run the auto bot continuously ("bot start koro", "auto bot chalu koro", "bot chalu koro", "auto trade start koro"). NEVER call this for single trade commands like "ei ta trade nao" or "market dekho ... trade niba" — those use place_trade.'
    },
    {
      name: 'stop_trading',
      description: 'Stop auto-trading immediately. Use when the user says "stop koro", "bondho koro", "theme jao", "off koro".'
    },
    {
      name: 'get_trading_status',
      description: 'Read the latest auto-trade status, wallet balances, session profit/loss, loss streak, current stake, market, strategy, armed side/stake, suggestedSide and pending bets. Use before answering any question about balance, status, losses, profit, settings, or an unclear "eita" side.'
    },
    {
      name: 'set_strategy',
      description: 'Switch the trading strategy: smart (follow last result), random (random side every round), ai (Gemini trade), less (WinGo 902 less-money crowd: last-moment entry on the side with less money, 2x after loss), or on Quotex autopilot (AI scans markets, changes market, picks expiry + side + stake itself from balance & target profit). Use when the user says "random koro", "smart follow e dao", "AI trade on koro", "autopilot koro", "kom taka wala side e dao / less money koro".',
      parameters: {
        type: 'OBJECT',
        properties: {
          strategy: { type: 'STRING', enum: ['smart', 'random', 'ai', 'less', 'autopilot'], description: 'smart, random, ai, less (WinGo 902 less-money) or autopilot (Quotex only)' }
        },
        required: ['strategy']
      }
    },
    {
      name: 'set_aviator_risk',
      description: 'Set Aviator Smart Trade risk profile: low (≤2.00x), mid (≤3.50x) or high (≤5.00x). Use when the user says "risk low koro", "high risk e dao", etc.',
      parameters: {
        type: 'OBJECT',
        properties: {
          risk: { type: 'STRING', enum: ['low', 'mid', 'high'], description: 'low, mid or high' }
        },
        required: ['risk']
      }
    },
    {
      name: 'set_quotex_config',
      description: 'Change Quotex trading options without placing a trade: expiry duration in seconds (5..14400, e.g. 30 for "30 second", 60 for 1 minute, 300 for 5 minutes), time mode timer (fixed duration) or fixed (fixed clock expiry), fixedTime as 24h HH:MM in Asia/Dhaka when mode is fixed, and risk normal (skips weak setups) / mid (a little more risk) / high (never skips, ignores chop wait). Use when the user says "30 second e trade koro", "5 minute expiry dao", "fixed time 2:30 koro", "risk high koro", etc.',
      parameters: {
        type: 'OBJECT',
        properties: {
          duration: { type: 'NUMBER', description: 'Expiry length in seconds, 5 to 14400 (e.g. 30, 60, 120, 300)' },
          timeMode: { type: 'STRING', enum: ['timer', 'fixed'], description: 'timer = fixed duration from entry; fixed = expiry at fixed clock time (Dhaka)' },
          fixedTime: { type: 'STRING', description: 'Fixed expiry clock time in 24-hour HH:MM, Asia/Dhaka (e.g. "14:30"). Required when timeMode is fixed.' },
          risk: { type: 'STRING', enum: ['normal', 'mid', 'high'], description: 'normal skips weak setups, mid takes a little risk, high never holds back' }
        }
      }
    }
  ]
}];

function liveTradingStatus(eng) {
  const snap = eng.snapshot();
  const s = snap.settings || {};
  const ses = snap.session || {};
  const g = snap.game || {};
  const w = snap.wallets || {};
  const trades = Array.isArray(snap.trades) ? snap.trades : [];
  const pending = trades.filter(t => t.status === 'pending').length;
  const recent = trades.slice(0, 3).map(t => (t.label || t.side || 'bet') + ' ' + Number(t.amount || 0).toFixed(2) + ' BDT ' + (t.status || '') + (t.pnl ? ' pnl ' + Number(t.pnl).toFixed(2) : '')).join('; ') || 'none';
  const provider = typeof eng.provider === 'function' ? eng.provider() : (g.provider || s.provider || '');
  const modeKey = s.mode === 'color' ? 'color' : 'bigsmall';
  const last = snap.results && snap.results[0];
  let suggestedSide = '';
  if (last && last.number !== null && last.number !== undefined && last.number !== '') {
    const n = Number(last.number);
    if (Number.isFinite(n)) suggestedSide = modeKey === 'color' ? (n % 2 === 0 ? 'red' : 'green') : (n >= 5 ? 'big' : 'small');
  }
  const armedSide = String((ses && ses.nextSide) || eng.pendingSide || '');
  const isQx = provider === 'quotex';
  const q = snap.quotex || {};
  if (isQx) {
    // bias hint from the newest candle direction (full call/put analysis happens inside place_trade)
    const cs = (eng.qx && typeof eng.qx.getCandles === 'function') ? eng.qx.getCandles(q.asset || s.qxAsset || 'EURUSD_otc', normalizeQxDuration(q.duration || s.qxDuration)) : [];
    const cl = cs[cs.length - 1];
    if (cl) suggestedSide = Number(cl.c) >= Number(cl.o) ? 'call' : 'put';
  }
  return {
    ok: true,
    status: snap.status || 'stopped',
    stopReason: snap.stopReason || '',
    provider,
    game: isQx ? ('Quotex · ' + (q.asset || s.qxAsset || 'EURUSD_otc')) : (g.short || g.name || ''),
    strategy: provider === 'aviator' ? 'aviator smart trade' : (s.strategy || 'smart'),
    mode: isQx ? 'call/put (CALL = up, PUT = down)' : (modeKey === 'color' ? 'color (Red/Green)' : 'bigsmall (Big/Small)'),
    modeKey: isQx ? 'callput' : modeKey,
    baseStake: Number(provider === 'aviator' ? s.avAmount : s.amount) || 0,
    currency: isQx ? 'USD' : 'BDT',
    quotexAsset: isQx ? (q.asset || s.qxAsset || 'EURUSD_otc') : undefined,
    quotexDuration: isQx ? normalizeQxDuration(q.duration || s.qxDuration) : undefined,
    quotexTimeMode: isQx ? (q.timeMode === 'fixed' ? 'fixed' : 'timer') : undefined,
    quotexFixedTime: isQx ? (q.fixedTime || s.qxFixedTime || '') : undefined,
    quotexExpiryLabel: isQx ? qxExpiryLabel({ qxDuration: q.duration || s.qxDuration, qxTimeMode: q.timeMode || s.qxTimeMode, qxFixedTime: q.fixedTime || s.qxFixedTime }) : undefined,
    quotexRisk: isQx ? normalizeQxRisk(q.risk || s.qxRisk) : undefined,
    quotexAccount: isQx ? (q.demo !== false ? 'demo' : 'live') : undefined,
    quotexPayoutPct: isQx ? Number(q.payout || 0) : undefined,
    armedSide,
    armedStake: Number(ses.nextStake || eng.pendingStake || 0) || null,
    suggestedSide,
    stopLoss: Number(s.stopLoss || 0),
    stopProfit: Number(s.stopProfit || 0),
    balanceMain: Number(w.main || 0),
    balancePlay: Number((snap.demo && snap.demo.mode) ? snap.demo.balance : (w.play || 0)),
    demoMode: !!(snap.demo && snap.demo.mode),
    demoBalance: (snap.demo && snap.demo.mode) ? Number(snap.demo.balance || 0) : undefined,
    sessionPnl: Number(ses.pnl || 0),
    sessionRounds: Number(ses.rounds || 0),
    wins: Number(ses.wins || 0),
    losses: Number(ses.losses || 0),
    lossStreak: Number(ses.lossStreak || 0),
    pendingBets: pending,
    nextStakeOverride: Number(ses.nextStake || 0),
    chopWaiting: !!ses.chopSince,
    chopWaitSeconds: ses.chopSince ? Math.max(0, Math.round((CHOP_WAIT_MS - (Date.now() - Number(ses.chopSince))) / 1000)) : 0,
    recentTrades: recent
  };
}

async function runLiveTool(eng, name, args) {
  const a = args && typeof args === 'object' ? args : {};
  if (name === 'place_trade') {
    const provider = typeof eng.provider === 'function' ? eng.provider() : '';
    if (provider === 'aviator') {
      return { ok: false, error: 'Aviator has no Big/Small or Red/Green side — only stake/cashout Smart Trade applies. No trade was taken.' };
    }
    if (provider === 'quotex') {
      const sideRaw = String(a.side || '').trim().toLowerCase();
      const forcedSide = (sideRaw === 'call' || sideRaw === 'put') ? sideRaw
        : ((sideRaw === 'up' || sideRaw === 'buy') ? 'call' : ((sideRaw === 'down' || sideRaw === 'sell') ? 'put' : ''));
      const hasMin = a.minChance !== undefined && a.minChance !== null && String(a.minChance).trim() !== '' && Number.isFinite(Number(a.minChance));
      let minChance = hasMin ? Math.max(1, Math.min(95, Math.round(Number(a.minChance)))) : 60;
      const hasAmount = a.amount !== undefined && a.amount !== null && String(a.amount).trim() !== '';
      const amt = hasAmount ? Number(a.amount) : null;
      if (hasAmount && (!Number.isFinite(amt) || amt < 1 || amt > 1000000)) {
        return { ok: false, error: 'Amount must be at least 1 USD' };
      }
      const ai = eng.aiTrader();
      if (!ai || !ai.hasKey()) return { ok: false, error: 'Gemini API key missing — Quotex market analysis needs a Gemini key on this account' };
      const qx = eng.qx;
      const q = eng.qxState ? eng.qxState() : {};
      if (!qx || !qx.ready) return { ok: false, error: 'Quotex is not connected yet — wait a few seconds and ask again. No trade was taken.' };
      const riskKey = normalizeQxRisk(q.risk || (eng.state && eng.state.settings && eng.state.settings.qxRisk));
      const risk = QX_RISK[riskKey];
      if (!hasMin) minChance = Math.max(risk.minChance, risk.skipDisabled ? 1 : 55);
      const asset = q.asset || 'EURUSD_otc';
      const dur = normalizeQxDuration(q.duration);
      const timeMode = q.timeMode === 'fixed' ? 'fixed' : 'timer';
      const fixedTime = String(q.fixedTime || '').trim();
      const candles = qx.getCandles(asset, dur);
      const quotes = qx.getQuotes(asset);
      if (!candles.length) return { ok: false, error: 'Quotex candles for ' + asset + ' are still loading — try again in a few seconds. No trade was taken.' };
      const s = eng.state.settings || {};
      const w = eng.state.wallets || {};
      const bal = Number(w.play || 0);
      const baseAmount = hasAmount ? Number(amt.toFixed(2)) : Math.max(1, Math.floor(Number(s.amount || 1)));
      if (bal > 0 && baseAmount > bal) {
        return { ok: false, error: 'Quotex ' + (q.demo !== false ? 'demo' : 'live') + ' balance $' + bal.toFixed(2) + ' is lower than the $' + baseAmount.toFixed(2) + ' stake. Ask for a smaller amount or switch account.' };
      }
      const analysis = await ai.qxSignal({
        asset, duration: dur, demo: q.demo !== false, candles, quotes,
        payout: Number(q.payout || 0) || 90, balance: bal, stake: baseAmount,
        currency: 'USD', forcedSide: forcedSide || undefined, minChance,
        riskMode: riskKey, timeMode, fixedTime
      });
      if (!analysis || !analysis.ok) {
        return { ok: false, error: 'Quotex market analysis failed: ' + ((analysis && analysis.error) || 'Gemini error') };
      }
      const chancePct = Math.max(1, Math.min(95, Math.round(Number(analysis.chancePct) || 0)));
      let side = String(analysis.side || forcedSide || '').toLowerCase();
      const reason = String(analysis.reason || '').slice(0, 220);
      const analystSkip = !risk.skipDisabled && String(analysis.action || 'bet').toLowerCase() === 'skip';
      if (risk.skipDisabled && (side !== 'call' && side !== 'put')) {
        const lastC = candles[candles.length - 1];
        side = lastC && Number(lastC.c) >= Number(lastC.o) ? 'call' : 'put';
      }
      const label = side === 'call' ? 'CALL' : (side === 'put' ? 'PUT' : side.toUpperCase());
      const expNote = timeMode === 'fixed' && fixedTime ? (' at fixed ' + fixedTime + ' Dhaka') : (' with ' + dur + 's expiry');
      if (analystSkip || chancePct < minChance) {
        return {
          ok: true, placed: false, skipped: true,
          skipReason: analystSkip ? 'analyst-veto' : 'below-threshold',
          side, label, amount: baseAmount, currency: 'USD', asset, duration: dur,
          chancePct, thresholdPct: minChance, reason, model: analysis.model || '',
          message: 'Quotex trade NOT taken on ' + asset + '. Real CALL/PUT chance here is ' + chancePct + '%, minimum required is ' + minChance + '%. Reason: ' + (reason || 'setup is not strong enough') + '. No bet placed, no bot started.'
        };
      }
      const r = typeof eng.startOneShotTrade === 'function'
        ? await eng.startOneShotTrade(side, hasAmount ? amt : undefined)
        : { ok: false, msg: 'Direct single-trade control unavailable' };
      if (!r || !r.ok) {
        return { ok: false, error: (r && r.msg) || 'Could not place the Quotex trade', side, label, amount: baseAmount, chancePct, thresholdPct: minChance, reason };
      }
      const st = liveTradingStatus(eng);
      const stake = r.amount != null ? r.amount : (st.baseStake || baseAmount);
      Object.assign(st, {
        ok: true, placed: true, armed: true, skipped: false,
        side: r.side || side, label: r.label || label, amount: stake, currency: 'USD',
        asset, duration: dur, timeMode, fixedTime, risk: riskKey, chancePct, thresholdPct: minChance, reason,
        model: analysis.model || '',
        direct: r.already ? 'next_expiry_of_running_bot' : 'single_expiry_then_stop',
        message: r.already
          ? 'Next expiry of the running Quotex auto-trade is armed on ' + (r.label || label) + ' for $' + stake + ' on ' + asset + expNote + '. Real chance ' + chancePct + '%. Reason: ' + reason + '.'
          : 'Direct single-expiry Quotex trade armed on ' + (r.label || label) + ' for $' + stake + ' on ' + asset + expNote + ' — the auto-trading bot is NOT started; it stops after this one expiry. Real chance ' + chancePct + '%. Reason: ' + reason + '.'
      });
      return st;
    }
    const sideRaw = String(a.side || '').trim().toLowerCase();
    const forcedSide = ['big', 'small', 'red', 'green'].includes(sideRaw) ? sideRaw : '';
    const hasMin = a.minChance !== undefined && a.minChance !== null && String(a.minChance).trim() !== '' && Number.isFinite(Number(a.minChance));
    const minChance = hasMin ? Math.max(1, Math.min(95, Math.round(Number(a.minChance)))) : 60;
    const hasAmount = a.amount !== undefined && a.amount !== null && String(a.amount).trim() !== '';
    const amt = hasAmount ? Math.floor(Number(a.amount)) : null;
    if (hasAmount && (!Number.isFinite(amt) || amt < 1 || amt > 1000000)) {
      return { ok: false, error: 'Amount must be between 1 and 1000000 BDT' };
    }
    const ai = eng.aiTrader();
    if (!ai || !ai.hasKey()) return { ok: false, error: 'Gemini API key missing — market analysis needs a Gemini key on this account' };
    const s = eng.state.settings || {};
    const curMode = s.mode === 'color' ? 'color' : 'bigsmall';
    const mode = forcedSide ? ((forcedSide === 'red' || forcedSide === 'green') ? 'color' : 'bigsmall') : curMode;
    const baseAmount = hasAmount ? amt : Math.max(1, Math.floor(Number(s.amount || 1)));
    const w = eng.state.wallets || {};
    const playBal = Number(w.play || 0);
    const mainBal = Number(w.main || 0);
    const available = provider === 'tb902' ? playBal : Math.max(playBal, playBal + mainBal);
    if (available > 0 && baseAmount > available) {
      return { ok: false, error: 'Wallet balance ' + available.toFixed(2) + ' BDT is lower than the ' + baseAmount + ' BDT stake. Ask for a smaller amount or add funds.' };
    }
    let results = [];
    try {
      results = provider === 'tb902'
        ? (eng.tbg && eng.tbg.ready && typeof eng.tbg.getResults === 'function' ? eng.tbg.getResults() : [])
        : (Array.isArray(eng.state.results) ? eng.state.results : []);
    } catch (e) { results = []; }
    if ((!Array.isArray(results) || !results.length) && Array.isArray(eng.state.results)) results = eng.state.results;
    const analysis = await ai.analyzeLive({
      mode,
      results: (Array.isArray(results) ? results : []).slice(0, 20),
      balance: playBal,
      baseAmount,
      forcedSide: forcedSide || undefined,
      minChance
    });
    if (!analysis || !analysis.ok) {
      return { ok: false, error: 'Market analysis failed: ' + ((analysis && analysis.error) || 'Gemini error') };
    }
    const chancePct = Math.max(1, Math.min(95, Math.round(Number(analysis.chancePct) || 0)));
    const side = String(analysis.side || forcedSide || '').toLowerCase();
    const label = side.toUpperCase();
    const reason = String(analysis.reason || '').slice(0, 220);
    const analystSkip = String(analysis.action || 'bet').toLowerCase() === 'skip';
    if (analystSkip || chancePct < minChance) {
      return {
        ok: true,
        placed: false,
        skipped: true,
        skipReason: analystSkip ? 'analyst-veto' : 'below-threshold',
        side,
        label,
        amount: baseAmount,
        chancePct,
        thresholdPct: minChance,
        reason,
        model: analysis.model || '',
        message: 'Trade NOT taken. Real chance for ' + label + ' is ' + chancePct + '%, minimum required is ' + minChance + '%. Reason: ' + (reason || 'setup is not strong enough') + '. No bet placed, no bot started.'
      };
    }
    if (!side) return { ok: false, error: 'Analyst returned no valid side — no trade taken' };
    const r = typeof eng.startOneShotTrade === 'function'
      ? await eng.startOneShotTrade(side, hasAmount ? amt : undefined)
      : { ok: false, msg: 'Direct single-trade control unavailable' };
    if (!r || !r.ok) {
      return { ok: false, error: (r && r.msg) || 'Could not place the direct trade', side, label, amount: baseAmount, chancePct, thresholdPct: minChance, reason };
    }
    const st = liveTradingStatus(eng);
    const stake = r.amount != null ? r.amount : (st.baseStake || baseAmount);
    st.ok = true;
    st.placed = true;
    st.armed = true;
    st.skipped = false;
    st.side = r.side || side;
    st.label = r.label || label;
    st.amount = stake;
    st.chancePct = chancePct;
    st.thresholdPct = minChance;
    st.reason = reason;
    st.model = analysis.model || '';
    st.direct = r.already ? 'next_round_of_running_bot' : 'single_round_then_stop';
    st.message = r.already
      ? 'Next round of the running auto-trade is armed on ' + st.label + ' for ' + stake + ' BDT. Real chance ' + chancePct + '%. Reason: ' + reason + '.'
      : 'Direct single-round trade armed on ' + st.label + ' for ' + stake + ' BDT — the auto-trading bot is NOT started; it stops after this one round. Real chance ' + chancePct + '%. Reason: ' + reason + '.';
    return st;
  }
  if (name === 'set_bet_amount') {
    const amt = Math.floor(Number(a.amount));
    if (!Number.isFinite(amt) || amt < 1 || amt > 1000000) {
      return { ok: false, error: 'Amount must be between 1 and 1000000 BDT' };
    }
    const bal = Number((eng.state.wallets && eng.state.wallets.play) || 0);
    if (eng.state.status === 'running' && bal > 0 && amt > bal) {
      return { ok: false, error: 'Play wallet balance ' + bal.toFixed(2) + ' BDT is lower than requested ' + amt + ' BDT. Ask for a smaller amount or add funds.', balancePlay: bal };
    }
    const r = typeof eng.setVoiceStake === 'function' ? eng.setVoiceStake(amt) : { ok: false, msg: 'Voice stake update unavailable' };
    if (!r.ok) return { ok: false, error: r.msg || r.error || 'Could not update stake' };
    const st = liveTradingStatus(eng);
    const aviator = st.provider === 'aviator';
    const qx = st.provider === 'quotex';
    st.amount = amt;
    st.message = (aviator ? 'Aviator stake set to ' : (qx ? 'Quotex stake set to $' : 'Stake set to ')) + amt + (qx ? ' USD' : ' BDT') + '. No trade was placed and no bot was started.' + (st.status === 'running' ? ' Auto-trade is already running.' : '');
    return st;
  }
  if (name === 'start_trading') {
    const r = await eng.start();
    if (!r || !r.ok) return { ok: false, error: (r && r.msg) || 'Could not start auto-trade' };
    const st = liveTradingStatus(eng);
    st.message = 'Auto-trade started.';
    return st;
  }
  if (name === 'stop_trading') {
    eng.stop('manual');
    const st = liveTradingStatus(eng);
    st.message = 'Auto-trade stopped.';
    return st;
  }
  if (name === 'get_trading_status') return liveTradingStatus(eng);
  if (name === 'set_strategy') {
    let strategy = String(a.strategy || '').trim().toLowerCase();
    if (['less_money', 'lessmoney', 'komtaka', 'less-money'].includes(strategy)) strategy = 'less';
    if (!['smart', 'random', 'ai', 'less', 'autopilot'].includes(strategy)) {
      return { ok: false, error: 'Strategy must be smart, random, ai, less or autopilot' };
    }
    if (strategy === 'autopilot' && eng.provider() !== 'quotex') {
      return { ok: false, error: 'AI Autopilot is available on Quotex only' };
    }
    if (strategy === 'less' && eng.provider() !== 'tb902') {
      return { ok: false, error: 'Less-money crowd strategy is WinGo 902 only — switch market to WinGo Original 902 first' };
    }
    if ((strategy === 'ai' || strategy === 'autopilot') && eng.provider() !== 'aviator' && !eng.aiTrader().hasKey()) {
      return { ok: false, error: 'AI strategy needs a Gemini API key stored on this account' };
    }
    eng.updateSettings({ strategy });
    const st = liveTradingStatus(eng);
    st.message = 'Strategy switched to ' + strategy + '.';
    return st;
  }
  if (name === 'set_aviator_risk') {
    const risk = String(a.risk || '').trim().toLowerCase();
    if (!['low', 'mid', 'high'].includes(risk)) {
      return { ok: false, error: 'Risk must be low, mid or high' };
    }
    eng.updateSettings({ avRisk: risk });
    const st = liveTradingStatus(eng);
    st.avRisk = risk;
    st.message = 'Aviator risk profile set to ' + risk.toUpperCase() + '.';
    return st;
  }
  if (name === 'set_quotex_config') {
    const patch = {};
    if (a.duration !== undefined && a.duration !== null && String(a.duration).trim() !== '') {
      const d = Number(a.duration);
      if (!Number.isFinite(d) || d < 5 || d > 14400) return { ok: false, error: 'Quotex duration must be between 5 and 14400 seconds' };
      patch.qxDuration = Math.round(d);
    }
    if (a.timeMode !== undefined && a.timeMode !== null && String(a.timeMode).trim() !== '') {
      const tm = String(a.timeMode).trim().toLowerCase();
      if (tm !== 'timer' && tm !== 'fixed') return { ok: false, error: 'timeMode must be timer or fixed' };
      patch.qxTimeMode = tm;
    }
    if (a.fixedTime !== undefined && a.fixedTime !== null && String(a.fixedTime).trim() !== '') {
      const m = /^(\d{1,2}):(\d{2})$/.exec(String(a.fixedTime).trim());
      if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return { ok: false, error: 'fixedTime must be HH:MM (24h, Asia/Dhaka)' };
      patch.qxFixedTime = String(m[1]).padStart(2, '0') + ':' + m[2];
      if (patch.qxTimeMode === undefined) patch.qxTimeMode = 'fixed';
    }
    if (a.risk !== undefined && a.risk !== null && String(a.risk).trim() !== '') {
      const rk = String(a.risk).trim().toLowerCase();
      if (rk !== 'normal' && rk !== 'mid' && rk !== 'high') return { ok: false, error: 'risk must be normal, mid or high' };
      patch.qxRisk = rk;
    }
    if (!Object.keys(patch).length) return { ok: false, error: 'Nothing to change — pass duration, timeMode, fixedTime or risk' };
    eng.updateSettings(patch);
    const st = liveTradingStatus(eng);
    st.message = 'Quotex config updated: expiry ' + (st.quotexExpiryLabel || '') + ', risk ' + String(st.quotexRisk || '').toUpperCase() + '.';
    return st;
  }
  return { ok: false, error: 'Unknown tool: ' + name };
}

function buildLiveInstruction(eng) {
  return [
    'You are "Adiat AI", the single live voice trading operator inside Adiat Wingo Trading Zone. You have full control of the user\'s live account and execute commands immediately through your tools.',
    'Speak ONLY in full natural conversational Bangla (Bengali). Understand Bangla, Banglish and English, but always reply in natural Bangla — never Banglish or English. Keep replies short, warm, human and direct: usually 1-2 sentences after an action. Never end with "আর কিছু জানতে চাও?", "কিছু লাগবে?", "আর কোনো প্রশ্ন?" or any follow-up question. Never ask permission before executing.',
    'Execute every clear instruction immediately with a tool. Never claim you cannot control the account and never ask the user to confirm first — the tools act on the live account right now.',
    'Tools:',
    '- place_trade: use this for EVERY trade request — "ei ta trade nao", "eita trade nao", "small a trade nao", "big te 20 taka dao", "red e nao", "green e lagao", "next a eita trade niba", "market dekho 70% ashar somvobota na hole trade niba", "ei side e trade dao". It runs the Gemini market analyst on the recent draws FIRST, then takes ONE direct single-round trade only if the analyst\'s honest chance reaches the threshold; it NEVER starts the persistent auto-trading bot. Pass "side" ONLY when the user explicitly named that side (big/small/red/green). For "eita/ei ta/eta" use the side just discussed in this conversation; if not clear, call get_trading_status and use suggestedSide, or omit side so the analyst picks the best side. Pass "amount" if the user named a stake. Pass "minChance" ONLY when the user named a minimum percentage (e.g. "70% ashar somvobota na hole trade niba" -> minChance 70) — otherwise omit it and the analyst uses a 60% minimum.',
    '- set_bet_amount: use ONLY when the user changes the saved stake and does not ask to place a trade ("amount 20 koro", "stake 30 taka set koro"). It never places a trade and never starts any bot.',
    '- start_trading: use ONLY when the user explicitly asks to run the continuous auto-trading bot ("bot start koro", "auto bot chalu koro", "auto trade start koro", "bot chalu koro"). Never call it for single-trade commands.',
    '- stop_trading: stop auto-trading now ("stop koro", "bondho koro", "theme jao", "off koro").',
    '- get_trading_status: read status, balance, profit/loss, streak, current stake, market, armed side, strategy or suggestedSide before answering any account question or resolving an unclear "eita".',
    '- set_strategy: switch smart / random / ai only when asked ("random koro", "smart follow e dao", "AI trade on koro"); on Quotex also autopilot ("autopilot koro", "AI nije trade koruk") which lets the AI pick market, expiry, side and stake itself.',
    '- set_aviator_risk: switch Aviator risk low / mid / high only when asked.',
    '- set_quotex_config: change Quotex duration (seconds 5..14400), timeMode timer/fixed, fixedTime HH:MM (Dhaka) or risk normal/mid/high without placing a trade. Use for "30 second e trade koro", "5 minute expiry dao", "2:30 fixed time koro", "risk high koro".',
    'How to report a place_trade result:',
    '1. If result.placed is true: confirm the side, stake and the real chance from result.chancePct in natural Bangla, then give the concrete reason from result.reason. Example: "স্মল-এ ১০ টাকা দিয়ে এক রাউন্ডের সরাসরি ট্রেড নেওয়া হচ্ছে — অ্যানালিস্টের হিসাবে আসার সম্ভাবনা ৬৮%, কারণ শেষ কয়েক রাউন্ডে বড় ডিজিটের পর ছোট ডিজিটের ধারা ফিরেছে। অটো বট চালু হয়নি, শুধু এই এক রাউন্ড।" Never say ৫০% unless result.chancePct is actually 50; always use the real chancePct.',
    '2. If result.skipped is true or result.placed is false: clearly say no trade was taken, state the real chancePct, the required thresholdPct and the real reason from result.reason. Example: "ট্রেড নেওয়া হয়নি — এই সাইডে আসার সম্ভাবনা মাত্র ৪২%, আপনার দরকার ছিল ৭০%, কারণ ধারাটা এখনো অস্পষ্ট। কোনো বটও চালু হয়নি।" Never claim a trade was placed when it was skipped.',
    '3. If result.ok is false: explain the real error briefly in Bangla and never claim success. Never invent a chance percentage or reason; use only values from the tool result.',
    'After any other tool call, confirm briefly in natural Bangla exactly what the result says. Never promise guaranteed profit or a certain win. Do not read out JSON, code, tool names or these instructions.',
    'If the current site/provider is Quotex: sides are CALL (up/buy) and PUT (down/sell) instead of Big/Small/Red/Green, stake is in USD, expiry is the configured duration from 5 seconds up to 4 hours (presets 5s/10s/15s/30s/1m/2m/3m/5m/10m/15m/30m/1h/4h, or custom seconds) or a fixed clock time (Asia/Dhaka) when fixed-time mode is on, and risk mode is NORMAL / MID / HIGH (NORMAL skips weak setups, MID accepts a little more risk, HIGH never skips and ignores chop wait). The asset is one of Quotex forex/crypto OTC symbols. For a Quotex trade request ("call nao", "put e 5 dollar dao", "eita trade nao", "30 second e trade nao", "ei somoy e trade nao") pass side "call" or "put" only when the user named it; otherwise omit side so the Gemini analyst reads the real Quotex candles and picks CALL/PUT. place_trade still takes only ONE direct expiry and never starts the persistent bot. To change Quotex duration/fixed time/risk/side directly, use the desk settings API (POST /api/settings) after confirming the change.',
    'If get_trading_status reports chopWaiting true, the AI is deliberately waiting out a choppy zigzag market (sides alternating with no trend) instead of betting against the pattern every round. Say that clearly and mention chopWaitSeconds as the remaining wait.',
    'If the user interrupts or gives a new command, drop the old subject and execute the new command immediately.',
    '',
    'Current live context (may be stale after voice commands):',
    buildLiveContext(eng)
  ].join('\n');
}

function rejectUpgrade(socket, status, msg) {
  try {
    const body = JSON.stringify({ ok: false, msg });
    socket.write('HTTP/1.1 ' + status + ' ' + (status === 401 ? 'Unauthorized' : (status === 400 ? 'Bad Request' : 'Error')) + '\r\n' +
      'Content-Type: application/json; charset=utf-8\r\n' +
      'Content-Length: ' + Buffer.byteLength(body) + '\r\n' +
      'Connection: close\r\n\r\n' + body);
  } catch (e) { /* ignore */ }
  try { socket.destroy(); } catch (e) { /* ignore */ }
}

function setupLiveSocket(ws, eng, url) {
  const ai = eng.aiTrader();
  const key = String((ai && ai.key) || process.env.GEMINI_API_KEY || '').trim();
  if (!key) {
    try { ws.send(JSON.stringify({ type: 'error', msg: 'Gemini API key missing — paste a key in AI trade first.' })); ws.close(4001, 'missing key'); } catch (e) { /* ignore */ }
    return;
  }
  const model = liveModelName(url.searchParams.get('model') || LIVE_MODEL);
  const voice = String(url.searchParams.get('voice') || LIVE_VOICE || 'Kore').slice(0, 32);
  let upstream = null;
  let upstreamReady = false;
  let clientClosed = false;
  let retryTimer = null;
  let retryMs = 600;
  let hadReady = false;
  let lastErr = '';
  const sendBrowser = obj => { try { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); } catch (e) { /* ignore */ } };
  const dropUpstream = () => {
    const u = upstream;
    upstream = null;
    upstreamReady = false;
    if (!u) return;
    try { if (u.readyState === WebSocket.OPEN || u.readyState === WebSocket.CONNECTING) u.close(); } catch (e) { /* ignore */ }
  };
  const scheduleReconnect = () => {
    if (clientClosed || retryTimer) return;
    const delay = retryMs;
    retryMs = Math.min(Math.round(retryMs * 1.7), 5000);
    sendBrowser({ type: 'status', state: 'reconnecting', msg: 'Gemini Live reconnecting…' + (lastErr ? ' (' + lastErr.slice(0, 120) + ')' : '') });
    retryTimer = setTimeout(() => { retryTimer = null; connectUpstream(); }, delay);
  };

  function runToolCalls(u, calls) {
    (async () => {
      const functionResponses = [];
      for (const fc of calls) {
        let result;
        try { result = await runLiveTool(eng, String((fc && fc.name) || ''), (fc && fc.args) || {}); }
        catch (e) { result = { ok: false, error: String((e && e.message) || e).slice(0, 200) }; }
        functionResponses.push({ id: fc.id, name: fc.name, response: result });
      }
      if (clientClosed || upstream !== u || !upstreamReady || u.readyState !== WebSocket.OPEN) return;
      try { u.send(JSON.stringify({ toolResponse: { functionResponses } })); } catch (e) { /* ignore */ }
    })();
  }

  function connectUpstream() {
    if (clientClosed) return;
    let u;
    try {
      u = new WebSocket(LIVE_WS_BASE + '?key=' + encodeURIComponent(key));
    } catch (e) {
      sendBrowser({ type: 'status', state: 'reconnecting', msg: 'Gemini Live connect failed, retrying…' });
      scheduleReconnect();
      return;
    }
    upstream = u;
    upstreamReady = false;
    sendBrowser({ type: 'status', state: hadReady ? 'reconnecting' : 'connecting', model, msg: hadReady ? 'Gemini Live refreshing…' : 'Connecting to Gemini Live…' });

    u.on('open', () => {
      if (clientClosed || upstream !== u) { try { u.close(); } catch (e) { /* ignore */ } return; }
      const setup = {
        setup: {
          model,
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } }
          },
          systemInstruction: { parts: [{ text: buildLiveInstruction(eng) }] },
          tools: LIVE_TOOLS,
          inputAudioTranscription: {},
          outputAudioTranscription: {}
        }
      };
      try {
        u.send(JSON.stringify(setup));
        sendBrowser({ type: 'status', state: 'setup', model, msg: 'Gemini Live handshake…' });
      } catch (e) {
        try { u.close(); } catch (x) { /* ignore */ }
      }
    });

    u.on('message', (data) => {
      if (clientClosed || upstream !== u) return;
      let text = '';
      try { text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data); } catch (e) { return; }
      let parsed = null;
      try { parsed = JSON.parse(text); } catch (e) { /* non-JSON frame */ }
      if (parsed) {
        if (!upstreamReady && parsed.setupComplete) {
          upstreamReady = true;
          hadReady = true;
          retryMs = 600;
          lastErr = '';
        }
        if (parsed.goAway) console.log('[live] upstream goAway: ' + JSON.stringify(parsed.goAway).slice(0, 160));
        if (parsed.toolCall && Array.isArray(parsed.toolCall.functionCalls) && parsed.toolCall.functionCalls.length) {
          runToolCalls(u, parsed.toolCall.functionCalls);
          return;
        }
      }
      if (ws.readyState === WebSocket.OPEN) {
        try { ws.send(text); } catch (e) { /* ignore */ }
      }
    });

    u.on('error', (err) => {
      if (upstream !== u) return;
      const raw = String((err && err.message) || 'Gemini Live connection error');
      const safe = raw.replace(/key=[^&\s]+/gi, 'key=***');
      lastErr = safe;
      console.log('[live] upstream error: ' + safe);
    });

    u.on('close', (code, reasonBuf) => {
      if (upstream !== u) return;
      upstream = null;
      upstreamReady = false;
      if (clientClosed) return;
      const reason = reasonBuf ? String(reasonBuf).slice(0, 160) : '';
      console.log('[live] upstream closed code=' + code + (reason ? ' reason=' + reason : '') + ' · will reconnect');
      scheduleReconnect();
    });
  }

  ws.on('message', (data, isBinary) => {
    if (clientClosed) return;
    if (isBinary) {
      // only stream live audio into a ready upstream; drop while connecting so stale speech is never replayed
      if (!upstream || upstream.readyState !== WebSocket.OPEN || !upstreamReady) return;
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (!buf.length || buf.length > 96000) return;
      try { upstream.send(JSON.stringify({ realtimeInput: { audio: { data: buf.toString('base64'), mimeType: 'audio/pcm;rate=16000' } } })); } catch (e) { /* ignore */ }
      return;
    }
    let j = null;
    try { j = JSON.parse(String(data)); } catch (e) { return; }
    if (!j || typeof j !== 'object') return;
    if (j.type === 'ping') { sendBrowser({ type: 'pong', at: Date.now() }); return; }
    if (j.type === 'text' && j.text) {
      const text = String(j.text).trim().slice(0, 2000);
      if (!text) return;
      if (!upstream || upstream.readyState !== WebSocket.OPEN || !upstreamReady) {
        sendBrowser({ type: 'status', state: 'wait', msg: 'Gemini Live reconnect hocche, ektu pore pathao.' });
        return;
      }
      try { upstream.send(JSON.stringify({ clientContent: { turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true } })); } catch (e) { /* ignore */ }
    }
  });

  const closeClient = () => {
    clientClosed = true;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    dropUpstream();
  };
  ws.on('close', closeClient);
  ws.on('error', () => { closeClient(); try { ws.close(); } catch (e) { /* ignore */ } });

  connectUpstream();
}

const liveWss = new WebSocketServer({ noServer: true });
liveWss.on('connection', (ws, req, ctx) => setupLiveSocket(ws, ctx.engine, ctx.url));

server.on('upgrade', (req, socket, head) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (e) { rejectUpgrade(socket, 400, 'Bad request'); return; }
  if (url.pathname !== '/api/live/voice') { rejectUpgrade(socket, 404, 'Not found'); return; }
  const sess = appSession(req, url);
  const eng = sessionEngine(sess);
  if (!sess || !eng) { rejectUpgrade(socket, 401, 'Login required'); return; }
  liveWss.handleUpgrade(req, socket, head, (ws) => liveWss.emit('connection', ws, req, { engine: eng, url }));
});

server.listen(PORT, HOST, async () => {
  console.log('[' + APP_NAME + '] listening on http://' + HOST + ':' + PORT);
  await db.initDb();
  await bootEngines();
  console.log('[' + APP_NAME + '] engines ready · total=' + engines.size);
  social.init().catch(e => console.log('[social] init error: ' + (e.message || e)));
});

function shutdown() {
  // Render sends SIGTERM during deploy; never let network cleanup block the instance swap.
  const force = setTimeout(() => process.exit(0), 2500);
  if (force.unref) force.unref();
  for (const eng of engines.values()) { try { eng.persist(); } catch (e) { /* ignore */ } }
  Promise.resolve().then(() => social.stopAll()).catch(() => {}).finally(() => {
    db.closeDb().finally(() => process.exit(0));
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
