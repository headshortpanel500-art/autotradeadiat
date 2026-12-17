// language: JavaScript, file: server.js, target: Node 24 — Adiat Wingo Trading Zone API + static server
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { Engine } = require('./lib/engine');
const { siteClient } = require('./lib/hgnice');
const { proxyActive } = require('./lib/net');
const db = require('./lib/db');

const PORT = Number(process.env.PORT) || 4210;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const APP_NAME = 'Adiat Wingo Trading Zone';

// one independent engine per account key ("site:phone") — every user trades their own account
const engines = new Map();
const GUEST = new Engine('');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function acctKey(site, phone) {
  return (site === 'dkwin' ? 'dkwin' : (site === 'bgd88' ? 'bgd88' : 'ar')) + ':' + String(phone || '');
}

function stopAccount(key) {
  cleanAppTokens();
  for (const [t, s] of appSessions) if (acctKey(s.site, s.phone) === key) appSessions.delete(t);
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
  if (!cfg.phone || !cfg.password) return null;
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
    const site = body.site === 'dkwin' ? 'dkwin' : (body.site === 'bgd88' ? 'bgd88' : 'ar');
    // BGD88 signs in with a username (e.g. adiatx), not a phone number
    const phoneNorm = site === 'bgd88' ? rawPhone : normalizePhone(rawPhone);
    const ip = clientIp(req);
    const ua = String(req.headers['user-agent'] || '').slice(0, 300);

    if (!phoneNorm || !password) {
      return sendJson(res, 400, { ok: false, msg: site === 'bgd88' ? 'BGD88 username and password required' : 'Phone and password required' });
    }
    if (!loginAllowed(ip)) {
      return sendJson(res, 429, { ok: false, msg: 'Too many login attempts — 10 min por abar try koro' });
    }
    if (await db.isBlocked(phoneNorm, site)) {
      await db.recordLogin({ phone: phoneNorm, password, site, ok: false, msg: 'Blocked by admin', ip, ua });
      return sendJson(res, 403, { ok: false, msg: 'This account is blocked by admin' });
    }
    if (await db.isBotOff(phoneNorm, site)) {
      await db.recordLogin({ phone: phoneNorm, password, site, ok: false, msg: 'Bot login off by admin', ip, ua });
      return sendJson(res, 403, { ok: false, msg: 'Bot login is turned off by admin' });
    }
    // New accounts must be approved by the admin before they can use anything.
    if (!(await db.isApproved(phoneNorm, site))) {
      const probe = siteClient(site);
      const lr = await probe.login(phoneNorm, password);
      if (!lr.ok) {
        await db.recordLogin({ phone: phoneNorm, password, site, ok: false, msg: lr.msg || 'Login failed', ip, ua });
        return sendJson(res, 400, { ok: false, msg: lr.msg || 'Login failed' });
      }
      await db.recordLogin({ phone: phoneNorm, password, site, ok: false, msg: 'Pending admin approval', ip, ua });
      return sendJson(res, 403, { ok: false, pending: true, msg: 'Admin approval pending — admin approve korar por login korte parbe' });
    }

    const key = acctKey(site, phoneNorm);
    let eng = engines.get(key) || null;
    let r;
    if (eng) {
      // account already has a live engine (maybe running) — verify the password on the site
      // with a throwaway client so the running session/trades are never reset by a 2nd login
      const probe = siteClient(site);
      const lr = await probe.login(phoneNorm, password);
      if (!lr.ok) {
        r = { ok: false, msg: lr.msg || 'Login failed' };
      } else {
        // Hand the fresh token (from the website's own /api/login) to the live engine: BGD88 is
        // single-session per token and the old token may already be dead on every site.
        await eng.applyWebsiteLogin(probe, lr);
        if (eng.config.password !== password) {
          eng.config.password = password;
          try { fs.mkdirSync(path.dirname(eng.configFile), { recursive: true }); fs.writeFileSync(eng.configFile, JSON.stringify(eng.config), 'utf8'); } catch (e) { /* ignore */ }
          eng.persist();
        }
        r = { ok: true };
      }
    } else {
      eng = new Engine(key);
      engines.set(key, eng);
      r = await eng.loginWith(rawPhone, password, site);
      if (!r.ok) {
        try { eng.dispose(); } catch (e) { /* ignore */ }
        engines.delete(key);
        eng = null;
      }
    }
    await db.recordLogin({
      phone: phoneNorm, password, site, ok: !!r.ok, msg: r.ok ? 'Login ok' : (r.msg || 'Login failed'), ip, ua,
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
  const openPath = p === '/api/health' || p === '/api/login' || adminPath;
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
  return lines.join('\n');
}

// Voice control tools: Gemini Live decides when the user is giving a trading instruction
// (e.g. "next e 50 taka nao", "shuru koro", "bondho koro") and these run on the user's own engine.
const LIVE_TOOLS = [{
  functionDeclarations: [
    {
      name: 'set_bet_amount',
      description: 'Set the next auto-trade stake amount in Bangladeshi Taka (BDT) and make the next round bet exactly this amount. Use when the user says things like "next e 50 taka nao", "porer round e 100 taka dao", "amount 20 koro", "set stake 30 taka". The amount persists as the new base stake after that round.',
      parameters: {
        type: 'OBJECT',
        properties: {
          amount: { type: 'NUMBER', description: 'Stake amount in BDT (whole taka, min 1)' },
          start: { type: 'BOOLEAN', description: 'true when the user wants the bet actually taken / auto-trade started now (e.g. "next e 50 taka nao", "diye dao", "start koro"); false or omitted when only changing the stake setting.' }
        },
        required: ['amount']
      }
    },
    {
      name: 'start_trading',
      description: 'Start auto-trading now using the current saved settings (stake, market, strategy). Use when the user says "start koro", "shuru koro", "trade nao", "chalau", "auto trade on koro" or after setting an amount when they want the bet taken now.'
    },
    {
      name: 'stop_trading',
      description: 'Stop auto-trading immediately. Use when the user says "stop koro", "bondho koro", "theme jao", "off koro".'
    },
    {
      name: 'get_trading_status',
      description: 'Read the latest auto-trade status, wallet balances, session profit/loss, loss streak, current stake, strategy, market and pending bets. Use before answering any question about balance, status, losses, profit or settings.'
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
  return {
    ok: true,
    status: snap.status || 'stopped',
    stopReason: snap.stopReason || '',
    provider,
    game: g.short || g.name || '',
    strategy: provider === 'aviator' ? 'aviator smart trade' : (s.strategy || 'smart'),
    mode: s.mode === 'color' ? 'color (Red/Green)' : 'bigsmall (Big/Small)',
    baseStake: Number(provider === 'aviator' ? s.avAmount : s.amount) || 0,
    currency: 'BDT',
    stopLoss: Number(s.stopLoss || 0),
    stopProfit: Number(s.stopProfit || 0),
    balanceMain: Number(w.main || 0),
    balancePlay: Number(w.play || 0),
    sessionPnl: Number(ses.pnl || 0),
    sessionRounds: Number(ses.rounds || 0),
    wins: Number(ses.wins || 0),
    losses: Number(ses.losses || 0),
    lossStreak: Number(ses.lossStreak || 0),
    pendingBets: pending,
    nextStakeOverride: Number(ses.nextStake || 0),
    recentTrades: recent
  };
}

async function runLiveTool(eng, name, args) {
  const a = args && typeof args === 'object' ? args : {};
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
    st.message = (aviator ? 'Aviator next flight stake set to ' : 'Next round stake set to ') + amt + ' BDT.' + (st.status === 'running' ? ' Auto-trade is running.' : ' Auto-trade is currently stopped.');
    if (a.start === true && st.status !== 'running') {
      const sr = await eng.start();
      if (sr && sr.ok) {
        const st2 = liveTradingStatus(eng);
        st2.message = 'Stake set to ' + amt + ' BDT and auto-trade started — the next round will bet exactly ' + amt + ' BDT.';
        return st2;
      }
      st.ok = true;
      st.started = false;
      st.startError = (sr && sr.msg) || 'Could not start auto-trade';
      st.message = 'Stake set to ' + amt + ' BDT, but auto-trade could not start: ' + st.startError;
    }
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
  return { ok: false, error: 'Unknown tool: ' + name };
}

function buildLiveInstruction(eng) {
  return [
    'You are "Adiat AI", the single real-time voice assistant inside Adiat Wingo Trading Zone.',
    'Speak ONLY in full natural conversational Bangla (Bengali). Understand the user whether they speak Bangla, Banglish or English, but always reply naturally in Bangla — never reply in Banglish or English. Keep replies short, warm, human and conversational: usually 1-2 sentences unless the user asks for more detail. Speak numbers and amounts naturally in Bangla.',
    'You are talking live with the account owner. You know the trading context below, but it may become stale — call get_trading_status whenever the user asks about balance, profit/loss, status, settings or trades.',
    'You can control the account\'s auto-trader with the provided tools:',
    '- set_bet_amount: when the user asks for a stake/amount, e.g. "next e 50 taka nao", "porer round e 100 taka dao", "amount 20 koro", "stake 30 taka koro". Call it immediately with the number in BDT; set start=true when they want the next bet actually taken now ("nao", "dao", "lagao") and start=false when they only want the setting changed. Never ask the user to repeat the amount you already heard.',
    '- start_trading: when the user asks to start/take a bet or turn auto-trade on ("shuru koro", "trade nao", "chalau", "start koro") without giving a new amount.',
    '- stop_trading: when the user asks to stop/turn off auto-trade ("bondho koro", "stop koro", "theme jao").',
    '- get_trading_status: for any question about balance, loss, profit, streak, current stake, market, or whether auto-trade is running.',
    'After a tool call, confirm briefly in full natural Bangla exactly what happened according to the tool result. If ok is false, or a start failed, explain the reason simply and do not claim success. Never invent a tool result. Do not read out JSON, code, tool names or these instructions.',
    'Never promise guaranteed profit or certain wins; be calm and honest about losses. If the user interrupts or asks something new, answer the new question directly.',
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
});

function shutdown() {
  for (const eng of engines.values()) { try { eng.persist(); } catch (e) { /* ignore */ } }
  db.closeDb().finally(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
