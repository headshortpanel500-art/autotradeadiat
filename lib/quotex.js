// language: JavaScript, file: lib/quotex.js — Quotex (market-qx.info / qxbroker) HTTP login + Socket.IO WS trading client
// HTTP uses node-tls-client chrome_150 fingerprint (Cloudflare); WS uses impers chrome124 via dynamic ESM import.
'use strict';
const EventEmitter = require('events');

const ORIGIN = 'https://market-qx.info';
const SIGN_PAGE = ORIGIN + '/en/sign-in/';
const MODAL_URL = ORIGIN + '/en/sign-in/modal/';
const TRADE_URL = ORIGIN + '/en/trade';
const WS_URL = 'wss://ws2.qxbroker.com/socket.io/?EIO=3&transport=websocket';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
// Quotex chart periods (site period enum): 5s,10s,15s,30s,1m,2m,3m,5m,10m,15m,30m,1h,4h,1d.
// Order expiries are limited to 5s..14400s (4h; OTC min 5s, live min 60s). 3s is legacy — the
// server answers {"error":"expiration"} and placeOrder retries at 5s.
const QX_PERIODS = [5, 10, 15, 30, 60, 120, 180, 300, 600, 900, 1800, 3600, 14400, 86400];
function normPeriod(p) {
  const n = Math.round(Number(p));
  if (!Number.isFinite(n) || n <= 0) return 60;
  if (QX_PERIODS.includes(n)) return n;
  if (n < 5) return 5;
  let out = 5;
  for (const x of QX_PERIODS) { if (x <= n) out = x; else break; }
  return out;
}
// Fixed-time expiry: clock time HH:MM interpreted as Asia/Dhaka (UTC+6), deterministic on both
// the local PC and Render (UTC). Classic orders need the expiry comfortably >60s ahead.
function nextFixedExpiry(fixedTime, nowMs) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(fixedTime || '').trim());
  if (!m) return 0;
  const hh = Number(m[1]), mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return 0;
  const nowSec = Math.floor(Number(nowMs || Date.now()) / 1000);
  const BD = 6 * 3600;
  const bdNow = nowSec + BD;
  const dayStart = Math.floor(bdNow / 86400) * 86400;
  let target = dayStart + hh * 3600 + mm * 60 - BD;
  while (target < nowSec + 65) target += 86400;
  return target;
}

let tlsReady = null;
function tls() {
  if (!tlsReady) tlsReady = Promise.resolve().then(() => require('node-tls-client'));
  return tlsReady;
}

// Extract the balanced JSON object that follows `window.settings =` in the trade page.
function extractWindowSettings(html) {
  const s = String(html || '');
  const idx = s.search(/window\.settings\s*=\s*\{/);
  if (idx < 0) return null;
  const start = s.indexOf('{', idx);
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false, quote = '';
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === quote) inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'") { inStr = true; quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        const raw = s.slice(start, i + 1);
        try { return JSON.parse(raw); } catch (e) {
          // tolerate JS escapes / single quotes not expected in inline JSON
          try { return JSON.parse(raw.replace(/,(\s*[}\]])/g, '$1')); } catch (e2) { return null; }
        }
      }
    }
  }
  return null;
}

function normalizeSettings(raw) {
  const s = raw || {};
  const pick = (k, d) => (s[k] !== undefined && s[k] !== null ? s[k] : d);
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
  return {
    token: String(pick('token', '')),
    id: pick('id', ''),
    nickname: String(pick('nickname', '')),
    email: String(pick('email', '')),
    isDemo: !!Number(pick('isDemo', 0)) || pick('isDemo', 0) === '1' || pick('isDemo', 0) === true,
    demoBalance: num(pick('demoBalance', 0), 0),
    liveBalance: num(pick('liveBalance', 0), 0),
    currencyCode: String(pick('currencyCode', 'USD')),
    currencySymbol: String(pick('currencySymbol', '$')),
    minDealAmount: num(pick('minDealAmount', 1), 1),
    maxDealAmount: num(pick('maxDealAmount', 3000), 3000),
    onlyFastAllowed: !!pick('onlyFastAllowed', false),
    timeOffset: num(pick('timeOffset', 0), 0),
    raw: s
  };
}

function formHeaders(referer) {
  return {
    'content-type': 'application/x-www-form-urlencoded',
    'referer': referer,
    'origin': ORIGIN,
    'upgrade-insecure-requests': '1',
    'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'iframe',
    'sec-fetch-user': '?1',
    'cache-control': 'max-age=0'
  };
}

function hasKeepCode(html) {
  return /name=["']keep_code["']/i.test(String(html || ''));
}

function hasCodeError(html) {
  const s = String(html || '');
  const m = s.match(/class=["'][^"']*(?:error|auth__error|modal-sign__error)[^"']*["'][^>]*>([^<]{3,200})</i);
  return m ? m[1].replace(/\s+/g, ' ').trim() : '';
}

// Accepts a Cookie-Editor style JSON array (or object with .cookies, a {name:value} map or a raw
// "name=value; ..." header) and returns a clean Cookie header for market-qx.info plus the cookie list.
function normalizeCookies(input) {
  let arr = input;
  if (typeof input === 'string') {
    const s = input.trim();
    if (!s) return { header: '', list: [] };
    try { arr = JSON.parse(s); } catch (e) {
      if (/=/.test(s)) {
        const list = s.split(/;\s*/).map(part => {
          const i = part.indexOf('=');
          if (i <= 0) return null;
          const name = part.slice(0, i).trim();
          const value = part.slice(i + 1).trim();
          return name ? { name, value } : null;
        }).filter(Boolean);
        return { header: list.map(c => c.name + '=' + c.value).join('; '), list };
      }
      return { header: '', list: [] };
    }
  }
  if (arr && !Array.isArray(arr) && typeof arr === 'object') {
    if (Array.isArray(arr.cookies)) arr = arr.cookies;
    else if (arr.name && arr.value !== undefined) arr = [arr];
    else arr = Object.keys(arr).map(k => ({ name: k, value: String(arr[k]) }));
  }
  if (!Array.isArray(arr)) return { header: '', list: [] };
  const now = Date.now() / 1000;
  const map = new Map();
  for (const c of arr) {
    if (!c || typeof c !== 'object' || !c.name || c.value === undefined || c.value === null) continue;
    const domain = String(c.domain || 'market-qx.info').toLowerCase();
    if (!domain.endsWith('market-qx.info')) continue;
    const exp = Number(c.expirationDate);
    if (Number.isFinite(exp) && exp > 0 && exp < now) continue;
    map.set(String(c.name).trim(), String(c.value));
  }
  const list = Array.from(map, ([name, value]) => ({ name, value }));
  return { header: list.map(c => c.name + '=' + c.value).join('; '), list };
}

// ImpWS: impers AsyncWebSocket with manual impersonate + optional proxy (stock session token path is broken for proxies).
let impersMod = null;
async function getImpers() {
  if (!impersMod) impersMod = await import('impers');
  return impersMod;
}
async function connectImpWs(url, opts) {
  const impers = await getImpers();
  const { AsyncWebSocket, CurlOpt } = impers;
  class ImpWS extends AsyncWebSocket {
    static async connect(u, options = {}) {
      const ws = new ImpWS(u, options);
      if (options.impersonate) ws.curl.impersonate(options.impersonate, false);
      if (options.proxy) ws.curl.setOpt(CurlOpt.PROXY, options.proxy);
      await ws.performConnect();
      return ws;
    }
  }
  return ImpWS.connect(url, opts);
}

class QuotexClient extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.email = String(opts.email || '').trim();
    this.password = String(opts.password || '');
    this._session = null;       // node-tls-client Session during HTTP login
    this._token = '';           // form _token from sign-in page
    this._loginData = null;     // form data used for POST /sign-in/
    this.settings = null;       // normalized window.settings after login
    this.httpClosed = false;

    this.ws = null;
    this._reader = null;
    this._closedByUser = false;
    this._connecting = null;
    this.connected = false;
    this.authorized = false;
    this.ready = false;
    this.instruments = [];
    this.candles = new Map();   // `${asset}|${period}` -> [{t,o,h,l,c}]
    this.quotes = new Map();    // asset -> [{t,price}] recent
    this.balances = { liveBalance: 0, demoBalance: 0 };
    this.accountDemo = true;
    this._placeholder = '';
    this._chunks = [];
    this._pendingOrders = new Map(); // requestId -> {resolve, reject, timer}
    this._heartbeat = null;
    this.lastError = '';
    this.lastQuoteAt = 0;
    this.lastPayout = 0;
    if (opts.settings) this._applySettings(opts.settings);
  }

  _applySettings(raw) {
    const s = normalizeSettings(raw);
    this.settings = Object.assign({}, this.settings || {}, s);
    this.balances = { liveBalance: s.liveBalance, demoBalance: s.demoBalance };
    this.accountDemo = !!s.isDemo;
    return s;
  }

  async _httpSession(cookieHeader, proxy) {
    const p = await tls();
    await p.initTLS();
    const headers = {
      'user-agent': UA,
      'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9'
    };
    if (cookieHeader) headers.cookie = cookieHeader;
    const opts = { clientIdentifier: p.ClientIdentifier.chrome_150, timeout: 30000, headers };
    if (proxy) opts.proxy = proxy;
    return new p.Session(opts);
  }

  async _newHttpSession() {
    const proxy = String(process.env.SITE_PROXY || '').trim() || undefined;
    this._session = await this._httpSession('', proxy);
    return this._session;
  }

  async closeHttp() {
    this.httpClosed = true;
    const s = this._session;
    this._session = null;
    if (s) { try { await s.close(); } catch (e) { /* ignore */ } }
  }

  // Step 1: GET sign-in token, POST credentials. Returns {ok, needCode, settings, msg}.
  async httpLogin() {
    try {
      if (!this.email || !this.password) return { ok: false, msg: 'Quotex email and password required' };
      // Cloudflare can answer a transient 403 on the sign-in page: retry once on a fresh session
      let s = await this._newHttpSession();
      let r = await s.get(SIGN_PAGE);
      let page = await r.text();
      if (r.status === 403) {
        try { await s.close(); } catch (e) { /* ignore */ }
        await sleep(1200);
        s = await this._newHttpSession();
        r = await s.get(SIGN_PAGE);
        page = await r.text();
      }
      if (r.status !== 200) {
        return { ok: false, msg: 'Quotex sign-in page HTTP ' + r.status + (r.status === 403 ? ' — Cloudflare block, ektu pore try koro' : '') };
      }
      const m = page.match(/name=["']_token["'][^>]*value=["']([^"']+)["']/i) || page.match(/value=["']([^"']+)["'][^>]*name=["']_token["']/i);
      if (!m) return { ok: false, msg: 'Quotex sign-in token missing' };
      this._token = m[1];
      this._loginData = { _token: this._token, email: this.email, password: this.password, remember: '1' };
      r = await s.post(SIGN_PAGE, {
        headers: formHeaders(MODAL_URL),
        body: new URLSearchParams(this._loginData).toString()
      });
      const body = await r.text();
      return await this._afterLoginResponse(r, body);
    } catch (e) {
      this.lastError = e.message || String(e);
      return { ok: false, msg: 'Quotex login error: ' + this.lastError };
    }
  }

  // Cookie login (browser Cookie-Editor JSON): fetch /en/trade with the exported session cookies and
  // read window.settings (token, profile, demo/live balances). Tries SITE_PROXY first, then direct.
  async cookieLogin(input) {
    try {
      const ck = normalizeCookies(input);
      if (!ck.header) return { ok: false, msg: 'Quotex cookies JSON dao — market-qx.info cookies paste koro' };
      const names = ck.list.map(c => c.name);
      if (!names.includes('laravel_session') && !names.some(n => n.startsWith('remember_web_'))) {
        return { ok: false, msg: 'Quotex cookies e laravel_session nei — browser theke abar cookies export koro' };
      }
      const proxy = String(process.env.SITE_PROXY || '').trim() || undefined;
      const attempts = proxy ? [proxy, undefined] : [undefined];
      let lastStatus = 0;
      for (const px of attempts) {
        let s = null;
        try {
          s = await this._httpSession(ck.header, px);
          const r = await s.get(TRADE_URL);
          lastStatus = r.status;
          const body = await r.text();
          const set = extractWindowSettings(body);
          if (set && set.token) {
            this._applySettings(set);
            this._token = '';
            this._loginData = null;
            return { ok: true, settings: this.settings, cookies: ck.header, list: ck.list };
          }
        } catch (e) {
          this.lastError = e.message || String(e);
        } finally {
          if (s) { try { await s.close(); } catch (e) { /* ignore */ } }
        }
      }
      if (lastStatus === 403) return { ok: false, msg: 'Quotex Cloudflare 403 — ektu pore try koro ba cookies notun kore export koro' };
      return { ok: false, msg: 'Quotex cookies invalid ba expired — browser e login kore abar export koro' };
    } catch (e) {
      this.lastError = e.message || String(e);
      return { ok: false, msg: 'Quotex cookie login error: ' + this.lastError };
    }
  }

  async _afterLoginResponse(r, body) {
    if (r.status === 429) return { ok: false, msg: 'Quotex rate-limited login (429) — ektu pore try koro' };
    if (r.status === 403) return { ok: false, msg: 'Quotex Cloudflare blocked login (403) — ektu pore try koro' };
    const direct = extractWindowSettings(body);
    if (direct && direct.token) {
      this._applySettings(direct);
      return { ok: true, settings: this.settings };
    }
    // Quotex asks for an emailed PIN: the page carries a keep_code form (and public window.settings without token)
    if (hasKeepCode(body)) {
      const tm = body.match(/name=["']_token["'][^>]*value=["']([^"']+)["']/i) || body.match(/value=["']([^"']+)["'][^>]*name=["']_token["']/i);
      if (tm) this._token = tm[1];
      return { ok: false, needCode: true, msg: 'Quotex verification code pathano hoyeche — email er code boshao' };
    }
    if (direct) return { ok: false, msg: 'Quotex session token missing' };
    // form error or redirect page without inline settings: try the trade page in the same session
    const msg = hasCodeError(body) || (/invalid email or password/i.test(body) ? 'Invalid email or password' : '');
    if (msg) return { ok: false, msg: 'Quotex: ' + msg };
    // some responses redirect to /en/trade but the body lacks settings: fetch it explicitly
    try {
      const tr = await this._session.get(TRADE_URL);
      const tb = await tr.text();
      const set = extractWindowSettings(tb);
      if (set) {
        this._applySettings(set);
        if (!this.settings.token) return { ok: false, msg: 'Quotex session token missing' };
        return { ok: true, settings: this.settings };
      }
    } catch (e) { /* ignore */ }
    return { ok: false, msg: 'Quotex login failed — email/password check koro' };
  }

  // Step 2 (only when needCode): POST verification code on the same HTTP session.
  async submitCode(code) {
    const digits = String(code || '').replace(/\D/g, '');
    if (!digits) return { ok: false, msg: 'Verification code required' };
    try {
      const s = this._session || await this._newHttpSession();
      if (!this._loginData) return { ok: false, msg: 'Quotex login session expired — abar email/password diye login koro' };
      // The emailed-code page posts back to /en/sign-in/ with _token, email, password, remember, keep_code=1, code
      const data = {
        _token: this._token || this._loginData._token || '',
        email: this.email,
        password: this.password,
        remember: '1',
        keep_code: '1',
        code: digits
      };
      const fh = Object.assign({}, formHeaders(SIGN_PAGE), { 'sec-fetch-dest': 'document' });
      let r = await s.post(SIGN_PAGE, {
        headers: fh,
        body: new URLSearchParams(data).toString()
      });
      let body = await r.text();
      if (r.status === 429) return { ok: false, msg: 'Quotex rate-limited (429) — ektu pore try koro' };
      const direct = extractWindowSettings(body);
      if (direct && direct.token) {
        this._applySettings(direct);
        return { ok: true, settings: this.settings };
      }
      if (hasKeepCode(body)) {
        const tm = body.match(/name=["']_token["'][^>]*value=["']([^"']+)["']/i) || body.match(/value=["']([^"']+)["'][^>]*name=["']_token["']/i);
        if (tm) this._token = tm[1];
        const em = hasCodeError(body);
        return { ok: false, msg: 'Verification code invalid ba expired' + (em ? ' — ' + em : ' — notun code boshao') };
      }
      // follow redirect / trade page
      try {
        const tr = await s.get(TRADE_URL);
        const tb = await tr.text();
        const set = extractWindowSettings(tb);
        if (set && set.token) {
          this._applySettings(set);
          return { ok: true, settings: this.settings };
        }
      } catch (e) { /* ignore */ }
      return { ok: false, msg: 'Quotex verification failed — code check koro' };
    } catch (e) {
      return { ok: false, msg: 'Quotex verification error: ' + (e.message || e) };
    }
  }

  // ---------- WebSocket trading ----------
  _headers() {
    return {
      Origin: 'https://qxbroker.com',
      Referer: 'https://qxbroker.com/en/trade/',
      'Accept-Language': 'en-US,en;q=0.9'
    };
  }

  async connect() {
    if (this.ready && this.ws) return true;
    if (this._connecting) return this._connecting;
    this._closedByUser = false;
    this._connecting = (async () => {
      const proxy = String(process.env.SITE_PROXY || '').trim() || undefined;
      const attempts = proxy ? [proxy, undefined] : [undefined];
      let lastErr = '';
      for (const px of attempts) {
        try {
          const ws = await connectImpWs(WS_URL, { impersonate: 'chrome124', timeout: 20, headers: this._headers(), proxy: px });
          this.ws = ws;
          this.connected = true;
          this.authorized = false;
          this.ready = false;
          this._startReader();
          const t0 = Date.now();
          while (!this.ready && this.ws === ws && !this._closedByUser && Date.now() - t0 < 15000) await sleep(120);
          if (this.ready) return true;
          lastErr = this.lastError || 'authorization timeout';
          try { const p = ws.close(); if (p && p.catch) p.catch(() => {}); } catch (e) { /* ignore */ }
          if (this.ws === ws) { this.ws = null; this.connected = false; this.authorized = false; this.ready = false; }
          if (this._closedByUser) return false;
          await sleep(300);
        } catch (e) {
          lastErr = e.message || String(e);
          this.emit('error', 'connect: ' + lastErr);
          await sleep(300);
        }
      }
      this.lastError = lastErr || this.lastError || 'Quotex connect failed';
      return false;
    })().finally(() => { this._connecting = null; });
    return this._connecting;
  }

  async _send(text) {
    if (!this.ws) return false;
    try { await this.ws.sendStr(text); return true; } catch (e) { return false; }
  }

  _sendEvent(name, data) {
    return this._send('42' + JSON.stringify([name, data]));
  }

  _startReader() {
    const ws = this.ws;
    this._reader = (async () => {
      while (ws && this.ws === ws && !this._closedByUser) {
        let m;
        try {
          m = await ws.recv(1.2);
        } catch (e) {
          const msg = String((e && e.message) || e);
          if (/timeout/i.test(msg)) continue;
          break;
        }
        try { this._onFrame(m); } catch (e) { this.emit('error', 'frame: ' + (e.message || e)); }
      }
      if (this.ws === ws) {
        this.connected = false;
        this.authorized = false;
        this.ready = false;
        this._stopHeartbeat();
        this.ws = null;
        if (!this._closedByUser) this.emit('close');
      }
    })();
  }

  _stopHeartbeat() {
    if (this._heartbeat) { clearInterval(this._heartbeat); this._heartbeat = null; }
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this._heartbeat = setInterval(() => { this._send('42["tick"]').catch(() => {}); }, 12000);
    if (this._heartbeat.unref) this._heartbeat.unref();
  }

  _onFrame(m) {
    if (!m) return;
    if (m.type === 'binary') {
      let b = Buffer.from(m.data);
      if (b[0] === 0x04) b = b.subarray(1);
      if (!this._placeholder) return;
      this._chunks.push(b);
      const joined = Buffer.concat(this._chunks).toString('utf8');
      try {
        const parsed = JSON.parse(joined);
        const ph = this._placeholder;
        this._placeholder = '';
        this._chunks = [];
        this._onEvent(ph, parsed);
      } catch (e) { /* wait for more chunks */ }
      return;
    }
    let txt = '';
    try { txt = Buffer.from(m.data).toString('utf8'); } catch (e) { return; }
    if (!txt) return;
    if (txt.startsWith('0') && txt.length < 400) {
      // Engine.IO open -> authorize
      this._send('42["authorization",' + JSON.stringify({ session: (this.settings && this.settings.token) || '', isDemo: this.accountDemo ? 1 : 0, tournamentId: 0 }) + ']').catch(() => {});
      return;
    }
    if (txt === '2') { this._send('3').catch(() => {}); return; }
    if (txt === '3' || txt.startsWith('40')) return;
    if (txt.includes('"authorization/reject"') || txt.includes('s_authorization/reject')) {
      this.lastError = 'Quotex authorization rejected';
      this.emit('authfail', this.lastError);
      return;
    }
    const phMatch = txt.match(/^451-\["([^"]+)"/);
    if (phMatch && txt.includes('_placeholder')) {
      this._placeholder = phMatch[1];
      this._chunks = [];
      return;
    }
    if (txt.startsWith('42')) {
      let arr;
      try { arr = JSON.parse(txt.slice(2)); } catch (e) { return; }
      if (!Array.isArray(arr) || !arr.length) return;
      const name = String(arr[0]);
      const data = arr.length > 1 ? arr[1] : null;
      if (name === 's_authorization') {
        this.authorized = true;
        this._onAuthorized();
        return;
      }
      this._onEvent(name, data);
    }
  }

  _onAuthorized() {
    if (this.ready) return;
    this.ready = true;
    this._startHeartbeat();
    (async () => {
      await this._send('42["tick"]');
      await this._send('42["instruments/get"]');
      await this._send('42["settings/list"]');
      await this._send('42["orders/opened/list"]');
      await this._send('42["orders/closed/list"]');
      const cur = this.candlesKeyInfo();
      if (cur) await this.subscribeAsset(cur.asset, cur.period);
      this.emit('auth', { ready: true });
    })().catch(e => this.emit('error', 'authorized: ' + (e.message || e)));
  }

  candlesKeyInfo() {
    // engine calls subscribeAsset explicitly; keep optional current pair
    return this._cur || null;
  }

  async subscribeAsset(asset, period = 60) {
    const a = String(asset || 'EURUSD_otc');
    const p = normPeriod(period);
    this._cur = { asset: a, period: p };
    if (!this.ready) return false;
    await this._send('42["instruments/update",' + JSON.stringify({ asset: a, period: p }) + ']');
    // instruments/follow takes a plain string argument, not an object
    await this._send('42["instruments/follow","' + a + '"]');
    await this._send('42["chart_notification/get",' + JSON.stringify({ asset: a, version: '1.0.0' }) + ']');
    await this._send('42["depth/follow",' + JSON.stringify(a) + ']');
    this.requestCandles(a, p);
    return true;
  }

  requestCandles(asset, period = 60, offset = 60) {
    const a = String(asset || 'EURUSD_otc');
    const p = normPeriod(period);
    return this._send('42["history/load",' + JSON.stringify({ asset: a, index: 0, time: Math.floor(Date.now() / 1000), offset, period: p }) + ']');
  }

  getCandles(asset, period = 60) {
    return this.candles.get(String(asset) + '|' + normPeriod(period)) || [];
  }

  getQuotes(asset) {
    return this.quotes.get(String(asset)) || [];
  }

  _applyQuote(asset, ts, price) {
    if (!asset || !Number.isFinite(price)) return;
    const t = Number.isFinite(Number(ts)) ? Number(ts) : Date.now() / 1000;
    const arr = this.quotes.get(asset) || [];
    arr.push({ t, price });
    if (arr.length > 180) arr.shift();
    this.quotes.set(asset, arr);
    this.lastQuoteAt = Date.now();
    // fold quote into cached candles for every period we hold for this asset
    for (const key of this.candles.keys()) {
      if (!key.startsWith(asset + '|')) continue;
      const period = Number(key.slice(asset.length + 1)) || 60;
      const list = this.candles.get(key);
      if (!list || !list.length) continue;
      const bucket = Math.floor(t / period) * period;
      const last = list[list.length - 1];
      if (bucket > last.t) {
        list.push({ t: bucket, o: price, h: price, l: price, c: price });
        if (list.length > 240) list.shift();
      } else if (bucket === last.t) {
        last.c = price;
        if (price > last.h) last.h = price;
        if (price < last.l) last.l = price;
      }
    }
    this.emit('quote', { asset, t, price });
  }

  _onEvent(name, data) {
    // any f_* event is a server rejection: surface it and fail the matching placeOrder waiter fast
    if (String(name).startsWith('f_')) {
      const reqId = data && data.requestId !== undefined ? data.requestId : null;
      const msg = String((data && (data.error || data.message || data.msg)) || 'order rejected');
      this.emit('order_error', { name, msg, requestId: reqId, raw: data });
      this._failPending(reqId, msg);
      return;
    }
    switch (name) {
      case 'instruments/list': {
        const list = Array.isArray(data) ? data : (data && Array.isArray(data.list) ? data.list : []);
        this.instruments = list;
        this.emit('instruments', list);
        return;
      }
      case 'history/list/v2':
      case 'history/load':
      case 'chart_notification/get': {
        const asset = String((data && data.asset) || (this._cur && this._cur.asset) || '');
        if (asset && data) {
          const period = normPeriod((data && (data.period || data.period_time)) || (this._cur && this._cur.period) || 60);
          const key = asset + '|' + period;
          let out = [];
          if (Array.isArray(data.candles) && data.candles.length) {
            for (const c of data.candles) {
              if (!Array.isArray(c) || c.length < 5) continue;
              out.push({ t: Number(c[0]), o: Number(c[1]), h: Number(c[2]), l: Number(c[3]), c: Number(c[4]) });
            }
          } else if (Array.isArray(data.history) && data.history.length) {
            // history rows: [ts, price, dir?] — synthesize 1-point candles
            out = data.history.slice(-120).map(h => ({ t: Number(h[0]), o: Number(h[1]), h: Number(h[1]), l: Number(h[1]), c: Number(h[1]) }));
          }
          if (out.length) {
            out.sort((a, b) => a.t - b.t);
            this.candles.set(key, out.slice(-180));
            this.emit('candles', { asset, period, candles: this.candles.get(key) });
          }
        }
        return;
      }
      case 'quotes/stream':
      case 'quotes': {
        const rows = Array.isArray(data) ? data : [data];
        for (const row of rows) {
          if (Array.isArray(row) && row.length >= 3) this._applyQuote(String(row[0]), Number(row[1]), Number(row[2]));
          else if (row && typeof row === 'object' && row.asset) this._applyQuote(String(row.asset), Number(row.time || row.t || row.timestamp), Number(row.price || row.value));
        }
        return;
      }
      case 'depth/change': {
        if (Array.isArray(data) && data.length >= 2) {
          this.lastPayout = Number(data[1]) || this.lastPayout;
          this.emit('payout', { asset: String(data[0]), payout: this.lastPayout });
        }
        return;
      }
      case 's_balance/list': {
        if (data && typeof data === 'object') {
          if (data.liveBalance !== undefined) this.balances.liveBalance = r2(data.liveBalance);
          if (data.demoBalance !== undefined) this.balances.demoBalance = r2(data.demoBalance);
          if (this.settings) {
            this.settings.liveBalance = this.balances.liveBalance;
            this.settings.demoBalance = this.balances.demoBalance;
          }
          this.emit('balance', { liveBalance: this.balances.liveBalance, demoBalance: this.balances.demoBalance });
        }
        return;
      }
      case 's_balance': {
        // pushed after every settled deal: {"uid":..,"isDemo":1,"balance":9986}
        const bal = Number(data && data.balance);
        if (Number.isFinite(bal)) {
          const isDemo = Number(data && data.isDemo) === 1 || (data && data.isDemo === true);
          if (isDemo) this.balances.demoBalance = r2(bal);
          else this.balances.liveBalance = r2(bal);
          if (this.settings) {
            this.settings.liveBalance = this.balances.liveBalance;
            this.settings.demoBalance = this.balances.demoBalance;
          }
          this.emit('balance', { liveBalance: this.balances.liveBalance, demoBalance: this.balances.demoBalance, isDemo });
        }
        return;
      }
      case 'settings/list': {
        const list = Array.isArray(data) ? data : (data ? [data] : []);
        for (const row of list) {
          if (row && typeof row.settings === 'string') {
            try {
              const s = JSON.parse(row.settings);
              if (s && s.currentAsset && s.currentAsset.symbol) {
                const period = normPeriod(s.timePeriod || 60);
                this._cur = { asset: String(s.currentAsset.symbol), period };
                this.emit('active', this._cur);
              }
            } catch (e) { /* ignore */ }
          }
        }
        return;
      }
      case 'orders/open':
      case 'orders/opened':
      case 'orders/opened/list':
      case 'orders/close':
      case 'orders/closed':
      case 'orders/closed/list':
      case 's_orders/open':
      case 's_orders/close':
      case 'pending/create':
      case 'pending/opened':
      case 'order': {
        this._handleOrders(name, data);
        return;
      }
      default:
        this.emit('ws_event', { name, data });
    }
  }

  _failPending(reqId, msg) {
    if (reqId === null || reqId === undefined) return;
    for (const k of [Number(reqId), String(reqId)]) {
      const entry = this._pendingOrders.get(k);
      if (!entry) continue;
      clearTimeout(entry.timer);
      this._pendingOrders.delete(k);
      entry.resolve({ ok: false, msg, requestId: reqId });
      return;
    }
  }

  _handleOrders(name, data) {
    let list = [];
    if (Array.isArray(data)) list = data;
    else if (data && typeof data === 'object') {
      if (Array.isArray(data.deals)) list = data.deals;
      else if (data.ticket && typeof data.ticket === 'object') list = [data.ticket];
      else list = [data];
    }
    const closedEvent = /closed|close/.test(name);
    for (const o of list) {
      if (!o || typeof o !== 'object') continue;
      // error message payload without an order id
      if (!o.id && (o.error || o.message || o.msg)) {
        this.emit('order_error', { name, msg: String(o.error || o.message || o.msg), raw: o });
        continue;
      }
      if (!o.id) continue;
      const closed = closedEvent || o.status === 'closed' || (o.profit !== undefined && o.profit !== null && Number(o.profit) !== 0 && !/open/.test(name));
      const order = Object.assign({}, o, { _event: name, _closed: closed });
      if (!closed) {
        // resolve a pending placeOrder request if matched (by requestId or oldest waiter)
        let entry = null;
        let key = null;
        if (o.requestId !== undefined && this._pendingOrders.has(Number(o.requestId))) {
          key = Number(o.requestId);
          entry = this._pendingOrders.get(key);
        } else if (o.requestId !== undefined && this._pendingOrders.has(String(o.requestId))) {
          key = String(o.requestId);
          entry = this._pendingOrders.get(key);
        } else {
          const first = this._pendingOrders.entries().next();
          if (!first.done) { key = first.value[0]; entry = first.value[1]; }
        }
        if (entry) {
          clearTimeout(entry.timer);
          this._pendingOrders.delete(key);
          entry.resolve(order);
        }
        this.emit('order', order);
      } else {
        this.emit('order_close', order);
      }
    }
  }

  async setAccount(demo) {
    const d = !!demo;
    this.accountDemo = d;
    if (this.settings) this.settings.isDemo = d;
    if (this.ready) await this._sendEvent('account/change', { demo: d ? 1 : 0, tournamentId: 0 });
    return true;
  }

  // The server rejects orders for an inactive market row (instruments/list idx14 false) with
  // {"error":"open_time"} even when the payload is otherwise valid. Check it client-side first.
  _assetActive(asset) {
    const sym = String(asset || '');
    const rows = Array.isArray(this.instruments) ? this.instruments : [];
    for (const row of rows) {
      if (Array.isArray(row) && String(row[1]) === sym) return row[14] !== false;
    }
    return true; // not in the list yet: let the server decide
  }

  // Classic mode needs an absolute expiry epoch aligned to a minute boundary and more than
  // 60s ahead (a 48s-away boundary is rejected with open_time; 73s works).
  _classicExpiry(nowMs, duration = 60) {
    const ahead = Math.max(65, Math.round(Number(duration) || 60) + 1);
    return Math.ceil((Math.floor(nowMs / 1000) + ahead) / 60) * 60;
  }

  // Two server encodings, both verified against live orders:
  //   timer   → optionType 100, time = duration seconds (site default for OTC)
  //   classic → optionType 1,   time = absolute expiry epoch > 60s ahead (minute-aligned)
  // Order is accepted when the market is active. A 3s expiry is rejected with "expiration";
  // the shortest accepted is 5s, so a 3s request is retried at 5s and reported as adjusted.
  async placeOrder(opts = {}) {
    if (!this.ready) return { ok: false, msg: 'Quotex not connected' };
    const asset = String(opts.asset || 'EURUSD_otc');
    const amount = Number(opts.amount);
    if (!Number.isFinite(amount) || amount < 1) return { ok: false, msg: 'Invalid amount' };
    const direction = String(opts.direction || '').toLowerCase();
    if (direction !== 'call' && direction !== 'put') return { ok: false, msg: 'Direction must be call or put' };
    const isOtc = /_otc$/i.test(asset);
    let want = Math.round(Number(opts.duration));
    if (!Number.isFinite(want) || want < 1) want = 60;
    want = Math.max(3, Math.min(14400, want));
    const timeMode = opts.timeMode === 'fixed' ? 'fixed' : 'timer';
    const fixedTime = String(opts.fixedTime || '').trim();
    const fixedTs = timeMode === 'fixed' ? nextFixedExpiry(fixedTime) : 0;
    if (timeMode === 'fixed' && fixedTime && !fixedTs) {
      return { ok: false, code: 'bad_fixed_time', msg: 'Invalid fixed expiry time: ' + fixedTime + ' (use HH:MM)' };
    }
    const demo = opts.demo !== undefined ? !!opts.demo : this.accountDemo;
    if (demo !== this.accountDemo) await this.setAccount(demo);
    if (!this._assetActive(asset)) {
      return { ok: false, code: 'market_closed', msg: 'Market closed: ' + asset + ' is not active right now — pick an active market' };
    }
    // the server wants the asset followed before an order is accepted
    await this._send('42["instruments/follow","' + asset + '"]');
    await this._send('42["instruments/update",' + JSON.stringify({ asset, period: normPeriod(want) }) + ']');
    await sleep(120);
    const attempts = want < 5 ? [want, 5] : [want];
    let last = null;
    for (const dur of attempts) {
      // fixed-time orders go classic-first; timer orders prefer the site default (timer on OTC,
      // classic on live) and fall back to the other encoding only on a time/expiration rejection
      let modes;
      if (timeMode === 'fixed') modes = ['classic', 'timer'];
      else if (dur < 5) modes = ['timer'];
      else modes = isOtc ? ['timer', 'classic'] : ['classic', 'timer'];
      for (const mode of modes) {
        last = await this._placeOnce({ asset, amount, direction, duration: dur, demo, isOtc, mode, fixedTs });
        if (last.ok) {
          last.durationUsed = dur;
          last.adjusted = dur !== want;
          last.timeMode = timeMode;
          if (last.adjusted) last.note = 'Quotex accepted ' + dur + 's instead of ' + want + 's (minimum is 5s)';
          return last;
        }
        if (!/expiration|open_time/i.test(String(last.msg || ''))) return last;
      }
      if (dur >= 5) break;
    }
    if (last && !last.ok && /open_time/i.test(String(last.msg || ''))) {
      last.msg = 'open_time — market closed or open time rejected (pick an active market)';
    }
    return last || { ok: false, msg: 'Quotex order failed' };
  }

  async _placeOnce({ asset, amount, direction, duration, demo, isOtc, mode, fixedTs }) {
    const nowMs = Date.now();
    const timer = mode === 'timer';
    const optionType = timer ? 100 : 1;
    const expiryTs = timer
      ? Math.floor(nowMs / 1000) + duration
      : (fixedTs && fixedTs > Math.floor(nowMs / 1000) + 60 ? fixedTs : this._classicExpiry(nowMs, duration));
    const time = timer ? duration : expiryTs;
    const requestId = nowMs;
    // tick like the site's socket client does before opening the order; no settings/apply is sent
    await this._send('42["tick"]');
    const payload = {
      asset, amount, time, action: direction,
      isDemo: demo ? 1 : 0, tournamentId: 0, requestId, optionType
    };
    const confirmation = new Promise(resolve => {
      const timerId = setTimeout(() => {
        this._pendingOrders.delete(requestId);
        resolve({ ok: false, msg: 'Quotex order confirmation timeout', requestId });
      }, 10000);
      this._pendingOrders.set(requestId, {
        timer: timerId,
        resolve: order => {
          if (order && order.ok === false) return resolve(order);
          resolve({ ok: true, orderId: order.id, order, requestId, expiryTs, duration, mode });
        }
      });
    });
    await this._sendEvent('orders/open', payload);
    const res = await confirmation;
    if (res.ok) this.emit('open', res);
    return res;
  }

  async cancelOrder(ticket) {
    if (!ticket) return false;
    return this._sendEvent('orders/cancel', { ticket });
  }

  async demoRefill(amount) {
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0) return false;
    return this._sendEvent('demo/refill', n);
  }

  setSession(settings, email, password) {
    if (email) this.email = email;
    if (password) this.password = password;
    this._applySettings(settings);
  }

  async disconnect() {
    this._closedByUser = true;
    this._stopHeartbeat();
    for (const [, e] of this._pendingOrders) { clearTimeout(e.timer); e.resolve({ ok: false, msg: 'Disconnected', requestId: 0 }); }
    this._pendingOrders.clear();
    const ws = this.ws;
    this.ws = null;
    this.connected = false;
    this.authorized = false;
    this.ready = false;
    if (ws) { try { await ws.close(); } catch (e) { /* ignore */ } }
    await this.closeHttp();
  }
}

module.exports = { QuotexClient, extractWindowSettings, normalizeSettings, normalizeCookies, normPeriod, nextFixedExpiry, QX_PERIODS };
