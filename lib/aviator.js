// language: JavaScript, file: lib/aviator.js — Spribe Aviator SFS2X auto-bet / auto-cashout client
'use strict';
const zlib = require('zlib');
const crypto = require('crypto');
const EventEmitter = require('events');
const { siteFetch } = require('./net');

const T = { NULL: 0, BOOL: 1, BYTE: 2, SHORT: 3, INT: 4, LONG: 5, FLOAT: 6, DOUBLE: 7, UTF: 8, BOOL_ARR: 9, BYTE_ARR: 10, SHORT_ARR: 11, INT_ARR: 12, LONG_ARR: 13, FLOAT_ARR: 14, DOUBLE_ARR: 15, UTF_ARR: 16, ARR: 17, OBJ: 18 };

class Tag {
  constructor(type, value) { this.type = type; this.value = value; }
}
const num = v => new Tag(T.DOUBLE, Number(v));
const str = v => new Tag(T.UTF, String(v));
const byte = v => new Tag(T.BYTE, Number(v));
const short = v => new Tag(T.SHORT, Number(v));
const int = v => new Tag(T.INT, Number(v));
const obj = o => new Tag(T.OBJ, o);
const bool = v => new Tag(T.BOOL, !!v);

function encodeValue(bufs, tag) {
  if (!(tag instanceof Tag)) {
    if (tag === null || tag === undefined) tag = new Tag(T.NULL, null);
    else if (typeof tag === 'string') tag = str(tag);
    else if (typeof tag === 'boolean') tag = bool(tag);
    else if (typeof tag === 'number') tag = num(tag);
    else tag = obj(tag);
  }
  const t = tag.type;
  const v = tag.value;
  if (t === T.NULL) { bufs.push(Buffer.from([T.NULL])); return; }
  if (t === T.BOOL) { bufs.push(Buffer.from([T.BOOL, v ? 1 : 0])); return; }
  if (t === T.BYTE) { const b = Buffer.alloc(2); b[0] = T.BYTE; b.writeInt8(v, 1); bufs.push(b); return; }
  if (t === T.SHORT) { const b = Buffer.alloc(3); b[0] = T.SHORT; b.writeInt16BE(v, 1); bufs.push(b); return; }
  if (t === T.INT) { const b = Buffer.alloc(5); b[0] = T.INT; b.writeInt32BE(v, 1); bufs.push(b); return; }
  if (t === T.LONG) { const b = Buffer.alloc(9); b[0] = T.LONG; b.writeBigInt64BE(BigInt(Math.trunc(v)), 1); bufs.push(b); return; }
  if (t === T.DOUBLE) { const b = Buffer.alloc(9); b[0] = T.DOUBLE; b.writeDoubleBE(v, 1); bufs.push(b); return; }
  if (t === T.UTF) { const s = Buffer.from(String(v), 'utf8'); const h = Buffer.alloc(3); h[0] = T.UTF; h.writeUInt16BE(s.length, 1); bufs.push(h, s); return; }
  if (t === T.OBJ) {
    const entries = Array.isArray(v) ? v : Object.entries(v);
    const h = Buffer.alloc(3); h[0] = T.OBJ; h.writeInt16BE(entries.length, 1); bufs.push(h);
    for (const [k, val] of entries) {
      const kb = Buffer.from(String(k), 'utf8');
      const kl = Buffer.alloc(2); kl.writeUInt16BE(kb.length, 0);
      bufs.push(kl, kb);
      encodeValue(bufs, val);
    }
    return;
  }
  throw new Error('av codec: unsupported type ' + t);
}

function encodeValueBuf(tag) { const b = []; encodeValue(b, tag); return Buffer.concat(b); }

class Reader {
  constructor(buf) { this.b = buf; this.p = 0; }
  u8() { return this.b.readUInt8(this.p++); }
  i16() { const v = this.b.readInt16BE(this.p); this.p += 2; return v; }
  u16() { const v = this.b.readUInt16BE(this.p); this.p += 2; return v; }
  i32() { const v = this.b.readInt32BE(this.p); this.p += 4; return v; }
  f32() { const v = this.b.readFloatBE(this.p); this.p += 4; return v; }
  f64() { const v = this.b.readDoubleBE(this.p); this.p += 8; return v; }
  bytes(n) { const v = this.b.subarray(this.p, this.p + n); this.p += n; return v; }
  value() {
    const t = this.u8();
    switch (t) {
      case T.NULL: return null;
      case T.BOOL: return this.u8() === 1;
      case T.BYTE: return this.b.readInt8(this.p++);
      case T.SHORT: return new Tag(T.SHORT, this.i16());
      case T.INT: return new Tag(T.INT, this.i32());
      case T.LONG: { const v = this.b.readBigInt64BE(this.p); this.p += 8; return new Tag(T.LONG, v.toString()); }
      case T.FLOAT: return this.f32();
      case T.DOUBLE: return this.f64();
      case T.UTF: { const n = this.u16(); return this.bytes(n).toString('utf8'); }
      case T.BOOL_ARR: { const n = this.u16(); const a = []; for (let i = 0; i < n; i++) a.push(this.u8() === 1); return a; }
      case T.BYTE_ARR: { const n = this.i32(); return [...this.bytes(n)]; }
      case T.SHORT_ARR: { const n = this.u16(); const a = []; for (let i = 0; i < n; i++) a.push(this.i16()); return a; }
      case T.INT_ARR: { const n = this.u16(); const a = []; for (let i = 0; i < n; i++) a.push(this.i32()); return a; }
      case T.LONG_ARR: { const n = this.u16(); const a = []; for (let i = 0; i < n; i++) { a.push(this.b.readBigInt64BE(this.p).toString()); this.p += 8; } return a; }
      case T.FLOAT_ARR: { const n = this.u16(); const a = []; for (let i = 0; i < n; i++) a.push(this.f32()); return a; }
      case T.DOUBLE_ARR: { const n = this.u16(); const a = []; for (let i = 0; i < n; i++) a.push(this.f64()); return a; }
      case T.UTF_ARR: { const n = this.u16(); const a = []; for (let i = 0; i < n; i++) { const l = this.u16(); a.push(this.bytes(l).toString('utf8')); } return a; }
      case T.ARR: { const n = this.i16(); const a = []; for (let i = 0; i < n; i++) a.push(this.value()); return a; }
      case T.OBJ: return this.object();
      default: throw new Error('av codec: unknown SFS type ' + t + ' at ' + (this.p - 1));
    }
  }
  object() {
    const n = this.i16();
    const o = {};
    for (let i = 0; i < n; i++) {
      const kl = this.u16();
      const k = this.bytes(kl).toString('utf8');
      o[k] = this.value();
    }
    return o;
  }
}

function decodePacket(data) {
  const buf = Buffer.from(data);
  const flag = buf[0];
  const compressed = (flag & 0x20) > 0;
  const wide = (flag & 0x08) > 0;
  const len = wide ? buf.readUInt32BE(1) : buf.readUInt16BE(1);
  const off = 1 + (wide ? 4 : 2);
  const body = compressed ? zlib.inflateSync(buf.subarray(off, off + len)) : buf.subarray(off, off + len);
  const rd = new Reader(body);
  const type = rd.u8();
  if (type !== T.OBJ) throw new Error('av codec: expected OBJ, got ' + type);
  return rd.object();
}

function buildPacket(controller, action, params) {
  const content = encodeValueBuf(obj({ c: byte(controller), a: short(action), p: obj(params || {}) }));
  const h = Buffer.alloc(3);
  h[0] = 0x80;
  h.writeUInt16BE(content.length, 1);
  return Buffer.concat([h, content]);
}

function extRequest(cmd, params) {
  return buildPacket(1, 13, { c: str(cmd + 'Handler'), r: int(-1), p: obj(params || {}) });
}

// SFS typed values → plain JS
function plain(v) {
  if (v && typeof v === 'object' && typeof v.type === 'number' && 'value' in v) return plain(v.value);
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v)) o[k] = plain(v[k]);
    return o;
  }
  return v;
}

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const STAGE = { 1: 'BETTING', 2: 'FLYING', 3: 'WAITING' };

// Smart Trade risk profiles: target is chosen per round under the cap (never a fixed exact number).
// low ≈ 2x cap, mid ≈ 3.5x cap, high ≈ 5x cap ("5x er vitore" means strictly within the cap).
const RISK_PROFILES = {
  low: { key: 'low', label: 'Low', cap: 2.0, min: 1.35, hitRatio: 0.62 },
  mid: { key: 'mid', label: 'Mid', cap: 3.5, min: 1.9, hitRatio: 0.5 },
  high: { key: 'high', label: 'High', cap: 5.0, min: 2.4, hitRatio: 0.36 }
};
function normalizeRisk(raw) {
  const r = String(raw || '').toLowerCase();
  return RISK_PROFILES[r] ? r : 'mid';
}
// Pick this round's cashout target from recent crash history: the highest level under the risk cap
// that at least hitRatio of recent rounds reached, with a small jitter so it is never the same
// exact number every round. Always strictly <= cap and >= min.
function pickSmartTarget(risk, history, rng) {
  const p = RISK_PROFILES[normalizeRisk(risk)];
  const rand = typeof rng === 'function' ? rng : Math.random;
  const recent = (Array.isArray(history) ? history : [])
    .slice(0, 15)
    .map(x => Number(x && (x.maxMultiplier !== undefined ? x.maxMultiplier : x)) || 0)
    .filter(n => n > 0);
  let chosen;
  // strictly inside the cap: never the exact cap number, never fixed
  const ceil = Math.round((p.cap - 0.01) * 100) / 100;
  if (recent.length >= 4) {
    const need = Math.max(1, Math.ceil(recent.length * p.hitRatio));
    chosen = p.min;
    for (let t = ceil; t >= p.min - 1e-9; t -= 0.05) {
      const c = Math.round(t * 100) / 100;
      if (recent.filter(x => x >= c).length >= need) { chosen = c; break; }
    }
    const avg = recent.reduce((a, b) => a + Math.min(b, p.cap), 0) / recent.length;
    if (avg < p.min * 1.12) chosen = Math.max(p.min, chosen - 0.05);
    const jitter = (rand() - 0.5) * 0.14;
    chosen += jitter;
  } else {
    // not enough history yet: mid-band inside the cap
    chosen = p.min + (ceil - p.min) * (0.45 + rand() * 0.35);
  }
  let target = Math.min(ceil, Math.max(p.min, chosen));
  target = Math.round(target * 100) / 100;
  if (target > ceil) target = ceil;
  if (target < p.min) target = p.min;
  return target;
}

// One Aviator session per logged-in site account. Logs in to Spribe SFS2X with the site's
// GetGameUrl token, then auto-bets every round during the 5s betting window and cashes out
// at the configured target multiplier (server-side autoCashOut + local safety cashOut).
class AviatorClient extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.getGameUrl = opts.getGameUrl;
    this.ws = null;
    this.destroyed = false;
    this.connecting = false;
    this.connected = false;
    this.ready = false;
    this.stage = 3;
    this.roundId = 0;
    this.multiplier = 1;
    this.crashX = 0;
    this.timeLeft = 0;
    this.betStateEndTime = 0;
    this.serverTime = 0;
    this.balance = null;
    this.history = [];
    this.betCfg = null; // { amount, risk } while engine session is running
    this.pending = null; // bet request in flight
    this.active = null; // accepted bet for this round
    this.betRoundId = 0; // round we already tried to bet in
    this.planned = null; // { roundId, target, risk, amount } chosen for the current round
    this.roundMeta = {}; // roundId -> { target, won, ... } for history chips
    this.lastRound = null;
    this.settled = new Set();
    this.pingTimer = null;
    this.betTimer = null;
    this.emitAt = 0;
    this.lastErr = '';
  }

  setBetConfig(cfg) {
    if (!cfg) { this.betCfg = null; this.planned = null; this.clearBetTimer(); return; }
    const minBet = 1;
    const amount = Math.max(minBet, Math.round(Number(cfg.amount) || 10));
    const risk = normalizeRisk(cfg.risk);
    const prev = this.betCfg;
    this.betCfg = { amount, risk };
    // if we are mid-betting-window and have not bet this round yet, join this round
    if (this.ready && this.stage === 1 && this.roundId && this.betRoundId !== this.roundId && !this.active && !this.pending) {
      this.planRound(this.roundId);
      this.scheduleBet(120);
    } else if (this.planned && this.planned.roundId === this.roundId && (!prev || prev.risk !== risk || prev.amount !== amount)) {
      // not placed yet — refresh the plan for the same round with the new risk/stake
      if (!this.active && !this.pending && this.betRoundId !== this.roundId) this.planRound(this.roundId);
    }
    this.emit('update');
  }

  // Choose this round's cashout target under the active risk cap (Smart Trade).
  planRound(roundId) {
    if (!this.betCfg || !roundId) { this.planned = null; return null; }
    const amount = this.betCfg.amount;
    const risk = this.betCfg.risk;
    const target = pickSmartTarget(risk, this.history, Math.random);
    this.planned = { roundId, target, risk, amount, at: Date.now() };
    this.emit('plan', this.planned);
    this.emit('update');
    return this.planned;
  }

  clearBetTimer() {
    if (this.betTimer) { clearTimeout(this.betTimer); this.betTimer = null; }
  }

  scheduleBet(delay) {
    this.clearBetTimer();
    if (!this.betCfg || this.destroyed) return;
    this.betTimer = setTimeout(() => {
      this.betTimer = null;
      this.placeBet();
    }, delay == null ? 120 : delay);
  }

  send(packet) {
    if (this.ws && this.ws.readyState === 1) {
      try { this.ws.send(packet); return true; } catch (e) { /* socket gone */ }
    }
    return false;
  }

  request(cmd, params) {
    return this.send(extRequest(cmd, params));
  }

  connect() {
    if (this.destroyed) return Promise.resolve(false);
    if (this.connecting) return this.connectPromise || Promise.resolve(false);
    this.connecting = true;
    this.connectPromise = this._connect().catch(e => {
      this.lastErr = String(e && e.message || e);
      this.emit('error', this.lastErr);
      return false;
    }).finally(() => {
      this.connecting = false;
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  async _connect() {
    this.cleanupSocket();
    let urls;
    try {
      urls = await this.getGameUrl();
    } catch (e) {
      this.lastErr = 'GetGameUrl failed: ' + (e.message || e);
      throw new Error(this.lastErr);
    }
    if (!urls || !urls.url) throw new Error('Aviator launch URL missing');
    const u = new URL(urls.url);
    const q = u.searchParams;
    const operator = q.get('operator') || 'aaplay11';
    const user = q.get('user') || '';
    const token = q.get('token') || '';
    const currency = q.get('currency') || 'BDT';
    const lang = q.get('lang') || 'en';
    if (!user || !token) throw new Error('Aviator token missing from launch URL');

    let cfg;
    try {
      const res = await siteFetch('https://app-config.spribegaming.com/aviator/' + encodeURIComponent(operator), {
        headers: { 'user-agent': 'Mozilla/5.0', origin: 'https://aviator-next.spribegaming.com', referer: 'https://aviator-next.spribegaming.com/' }
      });
      cfg = await res.json();
    } catch (e) {
      throw new Error('Spribe config fetch failed: ' + (e.message || e));
    }
    const wsCfg = cfg && (cfg.ws || (Array.isArray(cfg.servers) && cfg.servers[0]));
    if (!wsCfg || !wsCfg.host) throw new Error('Spribe config missing ws host');
    const zone = wsCfg.zone || cfg.zone || '';
    const proto = wsCfg.useSSL === false ? 'ws' : 'wss';
    const wsUrl = proto + '://' + wsCfg.host + ':' + (wsCfg.port || (proto === 'wss' ? 443 : 80)) + '/BlueBox/websocket';

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = ok => { if (!settled) { settled = true; resolve(ok); } };
      const fail = err => { if (!settled) { settled = true; reject(err); } };
      let ws;
      try {
        ws = new WebSocket(wsUrl);
        ws.binaryType = 'arraybuffer';
      } catch (e) { fail(e); return; }
      this.ws = ws;
      const connectTimeout = setTimeout(() => { if (!this.ready) fail(new Error('Aviator login timeout')); }, 15000);

      ws.addEventListener('open', () => {
        const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';
        const deviceInfo = {
          os: 'Windows', osVersion: '10', browser: 'Chrome', browserVersion: '152', userAgent: ua,
          screenWidth: 1920, screenHeight: 1080, deviceType: 'desktop', isMobile: false, isTablet: false, isDesktop: true, language: 'en-US'
        };
        const login = {
          zn: str(zone),
          un: str(user + '&&' + operator),
          pw: str(''),
          p: obj({
            token: str(token),
            currency: str(currency),
            lang: str(lang),
            sessionToken: str(crypto.randomBytes(16).toString('hex')),
            platform: obj({
              deviceInfo: str(JSON.stringify(deviceInfo)),
              userAgent: str(JSON.stringify(ua)),
              deviceType: str('desktop')
            }),
            version: str('4.2.118-hotfix')
          })
        };
        this.send(buildPacket(0, 1, login));
      });

      ws.addEventListener('message', ev => {
        if (this.ws !== ws) return;
        let pk;
        try { pk = decodePacket(ev.data); } catch (e) { return; }
        const action = pk.a && typeof pk.a === 'object' ? Number(pk.a.value) : Number(pk.a);
        // login response (controller 0, action 1)
        if (action === 1 && (pk.c === 0 || pk.c === undefined)) {
          const p = plain(pk.p || {});
          if (p.ec) {
            clearTimeout(connectTimeout);
            const err = 'Aviator login error (code ' + p.ec + ')';
            this.lastErr = err;
            fail(new Error(err));
            try { ws.close(); } catch (e) { /* ignore */ }
            return;
          }
          this.connected = true;
          this.emit('login', { id: p.id });
          return;
        }
        if (action !== 13) return;
        const cp = pk.p || {};
        const cmd = cp.c;
        const data = plain(cp.p || {});
        this.onCommand(cmd, data);
        if (cmd === 'init' && !this.ready) {
          clearTimeout(connectTimeout);
          this.ready = true;
          this.emit('ready', this.getState());
          done(true);
        }
      });

      ws.addEventListener('error', () => {
        this.lastErr = 'Aviator socket error';
        if (!settled) { clearTimeout(connectTimeout); fail(new Error(this.lastErr)); }
      });

      ws.addEventListener('close', () => {
        clearTimeout(connectTimeout);
        this.cleanupSocket();
        this.connected = false;
        this.ready = false;
        this.emit('close');
        if (!settled) fail(new Error('Aviator socket closed during login'));
      });
    });
  }

  cleanupSocket() {
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    this.clearBetTimer();
    const ws = this.ws;
    this.ws = null;
    if (ws) { try { ws.close(); } catch (e) { /* ignore */ } }
  }

  startPing() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => { this.request('PING_REQUEST', {}); }, 15000);
  }

  onCommand(cmd, d) {
    if (!cmd) return;
    if (cmd === 'PING_RESPONSE') return;
    if (cmd === 'init') { this.onInit(d); return; }
    if (cmd === 'changeState') { this.onChangeState(d); return; }
    if (cmd === 'x') { this.onX(d); return; }
    if (cmd === 'roundChartInfo') { this.onRoundChart(d); return; }
    if (cmd === 'bet') { this.onBetResponse(d); return; }
    if (cmd === 'cashOut') { this.onCashOutResponse(d); return; }
    if (cmd === 'cancelBet') { if (this.pending) { this.pending = null; this.emit('update'); } return; }
    if (cmd === 'newBalance') {
      const bal = Number(d.newBalance !== undefined ? d.newBalance : d.balance);
      if (Number.isFinite(bal)) { this.balance = r2(bal); this.emit('balance', this.balance); this.emit('update'); }
      return;
    }
    // updateCurrentBets / updateCurrentCashOuts / onlinePlayers / chat etc. are not needed
  }

  onInit(d) {
    this.stage = Number(d.stageId) || 3;
    this.roundId = Number(d.roundId) || 0;
    this.multiplier = Number(d.currentMultiplier) || 1;
    this.crashX = 0;
    this.serverTime = Number(d.serverTime) || Date.now();
    this.betStateEndTime = Number(d.betStateEndTime) || 0;
    this.timeLeft = this.betStateEndTime ? Math.max(0, this.betStateEndTime - this.serverTime) : 0;
    if (d.user && d.user.balance !== undefined) this.balance = r2(d.user.balance);
    if (Array.isArray(d.roundsInfo)) {
      this.history = d.roundsInfo.slice(0, 25).map(x => ({ roundId: Number(x.roundId) || 0, maxMultiplier: Number(x.maxMultiplier) || 0 }));
    }
    if (Array.isArray(d.activeBets) && d.activeBets.length) {
      const mine = d.activeBets.find(b => b && (b.betId === 1 || b.betId === '1'));
      if (mine) {
        const amt = Number(mine.bet || mine.amount || 0);
        const tgt = Number(mine.autoCashOut || 0) || (this.planned ? this.planned.target : 2);
        this.active = {
          betId: Number(mine.betId) || 1, amount: amt, target: tgt, roundId: this.roundId,
          cashed: false, settled: false, winAmount: 0, cashMultiplier: 0, cashSentAt: 0, placedAt: Date.now()
        };
        this.betRoundId = this.roundId;
        this.planned = { roundId: this.roundId, target: tgt, risk: this.betCfg ? this.betCfg.risk : 'mid', amount: amt, at: Date.now() };
      }
    }
    this.startPing();
    this.emit('balance', this.balance);
    this.emit('history', this.history.slice());
    this.emit('update');
    if (this.stage === 1 && this.betCfg && !this.active && !this.pending && this.betRoundId !== this.roundId) {
      this.planRound(this.roundId);
      this.scheduleBet(150);
    }
  }

  onChangeState(d) {
    const ns = Number(d.newStateId) || 0;
    const rid = Number(d.roundId) || this.roundId;
    if (ns === 1) {
      // a brand-new round's betting window opened
      if (this.active && !this.active.settled && this.active.roundId !== rid) this.settleLoss(this.active, this.crashX);
      this.clearBetTimer();
      this.pending = null;
      this.roundId = rid;
      this.stage = 1;
      this.multiplier = 1;
      this.crashX = 0;
      this.serverTime = Number(d.serverTime) || Date.now();
      this.betStateEndTime = Number(d.betStateEndTime) || 0;
      this.timeLeft = Number(d.timeLeft) || (this.betStateEndTime ? Math.max(0, this.betStateEndTime - this.serverTime) : 0);
      this.emit('state', { stage: 1, roundId: rid, timeLeft: this.timeLeft });
      if (this.betCfg && this.betRoundId !== rid && !this.active) {
        this.planRound(rid);
        this.scheduleBet(150);
      } else {
        this.planned = null;
      }
    } else if (ns === 2) {
      this.clearBetTimer();
      this.roundId = rid || this.roundId;
      this.stage = 2;
      this.multiplier = 1;
      this.crashX = 0;
      this.timeLeft = 0;
      this.emit('state', { stage: 2, roundId: this.roundId, timeLeft: 0 });
    } else if (ns === 3) {
      this.clearBetTimer();
      this.roundId = rid || this.roundId;
      this.stage = 3;
      this.timeLeft = 0;
      this.planned = null;
      if (this.active && !this.active.settled) this.settleLoss(this.active, this.crashX);
      this.emit('state', { stage: 3, roundId: this.roundId, timeLeft: 0 });
    }
    this.emit('update');
  }

  onX(d) {
    const x = Number(d.x);
    if (Number.isFinite(x) && x > this.multiplier) this.multiplier = x;
    if (d.crashX !== undefined && d.crashX !== null) {
      const cx = Number(d.crashX);
      if (Number.isFinite(cx)) { this.crashX = cx; if (cx > this.multiplier) this.multiplier = cx; }
    }
    if (this.stage === 1) this.stage = 2;
    const a = this.active;
    if (a && !a.cashed && !a.settled && this.roundId === a.roundId && this.multiplier >= a.target) {
      const now = Date.now();
      // explicit cashOut safety net — autoCashOut is also sent with the bet and processed server-side
      if (now - (a.cashSentAt || 0) > 1500) {
        a.cashSentAt = now;
        this.request('cashOut', { betId: num(a.betId), currentTimestamp: num(now) });
      }
    }
    // throttle UI ticks (~10/s)
    const now = Date.now();
    if (now - this.emitAt > 100) { this.emitAt = now; this.emit('update'); }
    if (d.crashX !== undefined && d.crashX !== null) this.emit('crash', this.crashX);
  }

  onRoundChart(d) {
    const rid = Number(d.roundId) || this.roundId;
    const max = Number(d.maxMultiplier) || 0;
    const meta = this.roundMeta[rid];
    const entry = { roundId: rid, maxMultiplier: max };
    if (meta) { entry.target = meta.target; entry.won = meta.won; entry.multiplier = meta.multiplier; entry.pnl = meta.pnl; }
    this.history.unshift(entry);
    if (this.history.length > 25) this.history.length = 25;
    this.emit('history', this.history.slice());
    if (this.active && !this.active.settled && this.active.roundId === rid) {
      if (!this.active.cashed) this.settleLoss(this.active, max);
      else this.settleWinIfNeeded(this.active, max);
    }
    this.emit('update');
  }

  placeBet() {
    this.clearBetTimer();
    if (this.destroyed || !this.ready || !this.betCfg) return;
    if (this.stage !== 1 || !this.roundId) return;
    if (this.betRoundId === this.roundId || this.pending || this.active) return;
    const plan = (this.planned && this.planned.roundId === this.roundId) ? this.planned : this.planRound(this.roundId);
    if (!plan) return;
    const amount = this.betCfg.amount;
    const target = plan.target;
    if (this.balance !== null && Number(this.balance) < amount) {
      this.emit('betfail', { code: 402, msg: 'Not enough balance', balance: this.balance, amount });
      return;
    }
    this.betRoundId = this.roundId;
    const betId = 1;
    const payload = {
      bet: num(amount),
      clientSeed: str(crypto.randomBytes(10).toString('hex')),
      betId: num(betId),
      freeBet: bool(false),
      autoCashOut: num(target),
      isAutoBet: bool(true)
    };
    const pend = { betId, amount, target, roundId: this.roundId, at: Date.now() };
    this.pending = pend;
    this.emit('placing', pend);
    const ok = this.request('bet', payload);
    if (!ok) { this.pending = null; this.emit('betfail', { code: 0, msg: 'Socket not open', amount }); return; }
    // if the server never answers, allow a retry in the next round only
    const timer = setTimeout(() => {
      if (this.pending === pend) {
        this.pending = null;
        this.emit('betfail', { code: 0, msg: 'Bet request timeout', amount });
      }
    }, 4000);
    if (timer.unref) timer.unref();
  }

  onBetResponse(d) {
    const p = this.pending;
    this.pending = null;
    const code = Number(d.code);
    if (code === 200) {
      const betId = Number(d.betId) !== undefined && d.betId !== undefined ? Number(d.betId) : (p ? p.betId : 1);
      const amount = Number(d.bet) || (p ? p.amount : 0);
      const target = Number(d.autoCashOut) || (p ? p.target : (this.planned ? this.planned.target : 2));
      const roundId = p ? p.roundId : this.roundId;
      this.active = {
        betId, amount, target, roundId, cashed: false, settled: false,
        winAmount: 0, cashMultiplier: 0, cashSentAt: 0, placedAt: Date.now()
      };
      this.betRoundId = roundId;
      this.emit('bet', { ok: true, betId, amount, target, roundId });
      // if the round already took off and is past target (rare), cash out now
      if (this.multiplier >= target) {
        this.active.cashSentAt = Date.now();
        this.request('cashOut', { betId: num(betId), currentTimestamp: num(Date.now()) });
      }
    } else {
      const msg = d.errorMessage || d.msg || ('Bet rejected (code ' + code + ')');
      this.emit('betfail', { code, msg, amount: p ? p.amount : 0, roundId: p ? p.roundId : this.roundId });
    }
    this.emit('update');
  }

  onCashOutResponse(d) {
    const code = Number(d.code);
    const list = Array.isArray(d.cashouts) ? d.cashouts : [];
    const a = this.active;
    if (!a || a.settled) return;
    const mine = list.find(c => c && (Number(c.betId) === a.betId || String(c.betId) === String(a.betId)));
    if (code === 200 && mine) {
      const winAmount = Number(mine.winAmount !== undefined ? mine.winAmount : mine.win) || r2(a.amount * (Number(d.multiplier) || a.target));
      const mult = Number(d.multiplier) || Number(mine.multiplier) || this.multiplier || a.target;
      a.cashed = true;
      a.winAmount = r2(winAmount);
      a.cashMultiplier = mult;
      this.settleWinIfNeeded(a, this.crashX);
    }
    // non-200 cashOut (already cashed by server autoCashOut / too late) — round settle decides
    this.emit('update');
  }

  settleWinIfNeeded(a, crashX) {
    if (!a || a.settled) return;
    if (!a.cashed) return;
    a.settled = true;
    this.finishRound(a.roundId, {
      won: true, betId: a.betId, amount: a.amount, payout: a.winAmount,
      multiplier: a.cashMultiplier || a.target, target: a.target, crashX: crashX || this.crashX || 0
    });
  }

  settleLoss(a, crashX) {
    if (!a || a.settled) return;
    const cx = Number(crashX) || this.crashX || 0;
    // The bet was sent with autoCashOut = target. If the round reached the target but the
    // cashout response was missed, the server still paid at target — settle as a win, not a loss.
    if (cx >= a.target) {
      a.cashed = true;
      a.winAmount = r2(a.amount * a.target);
      a.cashMultiplier = a.target;
      a.settled = true;
      this.finishRound(a.roundId, {
        won: true, betId: a.betId, amount: a.amount, payout: a.winAmount,
        multiplier: a.target, target: a.target, crashX: cx, serverAuto: true
      });
      return;
    }
    a.settled = true;
    this.finishRound(a.roundId, {
      won: false, betId: a.betId, amount: a.amount, payout: 0,
      multiplier: 0, target: a.target, crashX: cx
    });
  }

  finishRound(roundId, res) {
    const key = String(roundId);
    if (this.settled.has(key)) return;
    this.settled.add(key);
    if (this.settled.size > 200) {
      const first = this.settled.values().next().value;
      this.settled.delete(first);
    }
    const pnl = r2((res.won ? res.payout : 0) - res.amount);
    const out = Object.assign({ roundId, pnl, at: Date.now() }, res);
    this.lastRound = out;
    this.roundMeta[roundId] = {
      target: res.target, won: res.won, multiplier: res.multiplier,
      crashX: res.crashX, pnl, amount: res.amount, payout: res.payout
    };
    const keys = Object.keys(this.roundMeta);
    if (keys.length > 100) delete this.roundMeta[keys[0]];
    // attach the round plan/result to the matching history chip (if already received)
    const h = this.history.find(x => String(x.roundId) === String(roundId));
    if (h) {
      h.target = res.target; h.won = res.won; h.multiplier = res.multiplier; h.crashX = res.crashX; h.pnl = pnl;
    }
    if (this.active && this.active.roundId === roundId) this.active = null;
    this.emit('round', out);
    this.emit('history', this.history.slice());
    this.emit('update');
  }

  disconnect() {
    this.destroyed = true;
    this.clearBetTimer();
    if (this.pending) { try { this.request('cancelBet', { betId: num(this.pending.betId) }); } catch (e) { /* ignore */ } }
    if (this.active && !this.active.settled && !this.active.cashed) {
      // pending bet stays protected by server-side autoCashOut; no new bets will be placed
    }
    this.betCfg = null;
    this.cleanupSocket();
    this.connected = false;
    this.ready = false;
    this.pending = null;
  }

  getState() {
    const a = this.active;
    const risk = this.betCfg ? this.betCfg.risk : null;
    const profile = risk ? RISK_PROFILES[risk] : null;
    return {
      connected: !!this.connected,
      ready: !!this.ready,
      stage: this.stage,
      stageName: STAGE[this.stage] || 'WAITING',
      roundId: this.roundId,
      multiplier: r2(this.multiplier || 1),
      crashX: r2(this.crashX || 0),
      timeLeft: Math.max(0, Math.round(this.timeLeft || 0)),
      balance: this.balance,
      amount: this.betCfg ? this.betCfg.amount : null,
      risk,
      riskLabel: profile ? profile.label : null,
      riskCap: profile ? profile.cap : null,
      plannedTarget: this.planned && this.planned.roundId === this.roundId ? this.planned.target : null,
      plannedRisk: this.planned ? this.planned.risk : risk,
      activeBet: a && !a.settled ? {
        betId: a.betId, amount: a.amount, target: a.target, roundId: a.roundId, cashed: !!a.cashed, winAmount: a.winAmount
      } : null,
      lastRound: this.lastRound,
      history: this.history.slice(0, 15),
      lastError: this.lastErr || ''
    };
  }
}

module.exports = { AviatorClient, RISK_PROFILES, pickSmartTarget, normalizeRisk };
