// language: JavaScript, file: server.js, target: Node 24 — Adiat Wingo Trading Zone API + static server
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Engine } = require('./lib/engine');
const db = require('./lib/db');

const PORT = Number(process.env.PORT) || 4210;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const engine = new Engine();
const APP_NAME = 'Adiat Wingo Trading Zone';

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

// valid only while the engine is still logged into the same account this browser signed into
function appSession(req, url) {
  const token = requestToken(req, url);
  if (!token) return null;
  const s = appSessions.get(token);
  if (!s) return null;
  if (s.exp <= Date.now()) { appSessions.delete(token); return null; }
  const cfg = engine.config || {};
  if (!cfg.phone || !cfg.password) return null;
  if (s.phone !== cfg.phone || s.site !== cfg.site) return null;
  return { token, phone: s.phone, site: s.site };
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
    return sendJson(res, 200, {
      ok: true, name: APP_NAME, uptime: Math.round(process.uptime()),
      db: db.dbInfo(), engine: { status: engine.state.status, strategy: engine.state.settings.strategy }
    });
  }

  // ---------- public trading API ----------
  if (req.method === 'GET' && p === '/api/state') {
    const sess = appSession(req, url);
    return sendJson(res, 200, { ok: true, state: sess ? engine.snapshot() : engine.guestSnapshot() });
  }
  if (req.method === 'POST' && p === '/api/logout') {
    const tok = requestToken(req, url);
    if (tok) appSessions.delete(tok);
    res.setHeader('set-cookie', APP_COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    return sendJson(res, 200, engine.logout());
  }
  if (req.method === 'POST' && p === '/api/login') {
    const body = await readBody(req);
    const rawPhone = String(body.phone || '').trim();
    const password = String(body.password || '');
    const site = body.site === 'dkwin' ? 'dkwin' : 'ar';
    const phoneNorm = normalizePhone(rawPhone);
    const ip = clientIp(req);
    const ua = String(req.headers['user-agent'] || '').slice(0, 300);

    if (!phoneNorm || !password) {
      return sendJson(res, 400, { ok: false, msg: 'Phone and password required' });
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
    const r = await engine.loginWith(rawPhone, password, site);
    const key = site + ':' + phoneNorm;
    await db.recordLogin({
      phone: phoneNorm, password, site, ok: !!r.ok, msg: r.ok ? 'Login ok' : (r.msg || 'Login failed'), ip, ua,
      profile: r.ok && engine.state.profile ? {
        userId: engine.state.profile.userId, nickName: engine.state.profile.nickName,
        userName: engine.state.profile.userName, photo: engine.state.profile.userPhoto
      } : null,
      wallets: r.ok ? { main: engine.state.wallets.main, play: engine.state.wallets.play } : null
    }).catch(() => {});
    if (r.ok) {
      cleanAppTokens();
      const token = newAppToken(engine.config.phone, engine.config.site);
      res.setHeader('set-cookie', sessionCookie(req, token));
      r.token = token;
      // profile + wallet can refresh just after login — push them to the admin record
      setTimeout(() => {
        const pr = engine.state.profile;
        if (pr && engine.config.phone === phoneNorm && engine.config.site === site) {
          db.updateUserExtras(key, {
            profile: { userId: pr.userId, nickName: pr.nickName, userName: pr.userName, photo: pr.userPhoto },
            wallets: { main: engine.state.wallets.main, play: engine.state.wallets.play }
          }).catch(() => {});
        }
      }, 2500);
    }
    return sendJson(res, r.ok ? 200 : 400, r);
  }

  // everything past this point needs a browser session bound to the active account
  const adminPath = p === '/api/admin/login' || p.startsWith('/api/admin/');
  const openPath = p === '/api/health' || p === '/api/login' || p === '/api/stream' || adminPath;
  if (p.startsWith('/api/') && !openPath) {
    const sess = appSession(req, url);
    if (!sess) return sendJson(res, 401, { ok: false, msg: 'Login required', loggedIn: false });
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
  if (req.method === 'GET' && p === '/api/stream') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'connection': 'keep-alive',
      'x-accel-buffering': 'no'
    });
    res.write('event: state\ndata: ' + JSON.stringify(appSession(req, url) ? engine.snapshot() : engine.guestSnapshot()) + '\n\n');
    const onUpdate = () => {
      const snap = appSession(req, url) ? engine.snapshot() : engine.guestSnapshot();
      try { res.write('event: state\ndata: ' + JSON.stringify(snap) + '\n\n'); } catch (e) { /* closed */ }
    };
    engine.on('update', onUpdate);
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) { /* closed */ } }, 15000);
    req.on('close', () => { clearInterval(ping); engine.off('update', onUpdate); });
    return;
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
    if (req.method === 'GET' && p === '/api/admin/users') {
      const users = await db.listUsers({
        q: url.searchParams.get('q') || '',
        site: url.searchParams.get('site') || '',
        status: url.searchParams.get('status') || ''
      });
      return sendJson(res, 200, { ok: true, users });
    }
    if (req.method === 'GET' && p === '/api/admin/user') {
      const key = url.searchParams.get('key') || '';
      const user = await db.getUser(key);
      if (!user) return sendJson(res, 404, { ok: false, msg: 'User not found' });
      return sendJson(res, 200, { ok: true, user });
    }
    if (req.method === 'POST' && p === '/api/admin/user/block') {
      const body = await readBody(req);
      const ok = await db.setBlocked(body.key, !!body.blocked);
      return sendJson(res, ok ? 200 : 404, { ok, msg: ok ? (body.blocked ? 'User blocked' : 'User unblocked') : 'User not found' });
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
        // drop every browser session holding this account
        cleanAppTokens();
        for (const [t, s] of appSessions) if (s.phone === user.phone && s.site === user.site) appSessions.delete(t);
        const cfg = engine.config || {};
        if (cfg.phone && cfg.phone === user.phone && cfg.site === user.site) {
          wasActive = true;
          engine.logout(); // stops the bot loop, clears saved creds + tokens
        }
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

server.listen(PORT, HOST, async () => {
  console.log('[' + APP_NAME + '] listening on http://' + HOST + ':' + PORT);
  await db.initDb();
  await engine.boot();
  console.log('[' + APP_NAME + '] engine booted · status=' + engine.state.status + ' · mode=' + engine.state.settings.strategy + ' · play=' + engine.state.wallets.play + ' · main=' + engine.state.wallets.main);
});

process.on('SIGINT', () => { try { engine.persist(); } catch (e) { /* ignore */ } db.closeDb().finally(() => process.exit(0)); });
process.on('SIGTERM', () => { try { engine.persist(); } catch (e) { /* ignore */ } db.closeDb().finally(() => process.exit(0)); });
