// language: JavaScript, file: lib/goalwave.js, target: BDT Game TB_Chess Goal Wave (appid 502, wss://qpapi.tbgameloader.com)
// 3-lane penalty-shootout survival ladder: place bet (cmd 96 ope 0), pick lane L/M/R (ope 3 pos_list [lane]),
// survive a wave => multiplier x1.5 (first wave x fee factor (1000-dt)/1000), keeper saves gs[pos]=="1" => stake lost,
// cash out any open round (ope 2) up to mwm cap. Live crowd totals per lane arrive in push 97 `bd[3]`.
'use strict';
const { encodeFrame, decodeFrame } = require('./tbg');
const { getProxyDispatcher } = require('./net');

const APP_ID = 502;
const VERSION = '1.2.0';
const LANES = ['L', 'M', 'R'];
const LANE_NAMES = ['Left', 'Middle', 'Right'];
const WAVE_STEP_MUL = 1.5; // WaveGoalMyBetViewCell.spmul
const DEFAULTS = {
  strategy: 'ai',            // ai (Gemini global) | random | smart (history) | crowd (live bd)
  side: 'auto',              // auto | L | M | R (fixed lane override)
  crowd: 'off',              // off | follow (more bettors / bashi dik) | fade (fewer bettors / biporit dik)
  step: 0,                   // 0 = auto target, 1..10 = waves to survive before auto cashout (Step / Prediction)
  stake: 1,
  stopLoss: 0, stopProfit: 0, maxBets: 0,
  fast: true
};
const FAST_GAP_MS = 70;
const SLOW_GAP_MS = 260;
const MIN_LEAD_SEC = 1.2;      // never fire an order with less than this much window left
const CROWD_MIN_MS = 700;      // let lane crowd totals build before picking
const CROWD_MAX_MS = 2600;

const ERRORS = {
  '-1': 'socket timeout',
  9: 'not logged in',
  18: 'wrong command parameter',
  33: 'not enough balance / cooldown (2s)',
  45: 'user not exist',
  46: 'server maintenance',
  60: 'kicked / login error',
  67: 'bet amount out of range',
  68: 'bet amount out of range',
  76: 'game room is full',
  81: 'check seed error',
  82: 'bet rejected for this round',
  83: 'bet does not exist or already settled',
  84: 'operation rejected / already resolved',
  86: 'max bets reached',
  87: 'bet lost / record cleared',
  88: 'bet window closed'
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const clampInt = (v, lo, hi) => {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
};

function errText(code, fallback) {
  const c = Number(code);
  if (ERRORS[c]) return ERRORS[c] + ' (error ' + c + ')';
  if (Number(code) > 0) return 'Goal Wave error ' + code + (fallback ? ' · ' + fallback : '');
  return fallback || 'Goal Wave request failed';
}

// WaveGoal client MathFloor(x, 2) truncates to 2 decimals; doCalaMul = MathFloor(pow(1.5, step) * getDT())
const trunc2 = n => {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return (v < 0 ? -1 : 1) * (Math.floor(Math.abs(v) * 100 + 1e-9) / 100);
};
function waveMul(dt, step) {
  const s = Math.max(0, Math.floor(Number(step) || 0));
  const fee = (1000 - (Number(dt) || 0)) / 1000;
  return trunc2(Math.pow(WAVE_STEP_MUL, s) * fee);
}
function wavePayout(stake, dt, step, mwm) {
  const m = waveMul(dt, step);
  const raw = Number(stake) * m;
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  const capped = mwm ? Math.min(Number(mwm), raw) : raw;
  return trunc2(capped);
}
// Largest wave count whose payout still fits under the table cap mwm.
function maxWaveStep(stake, dt, mwm) {
  const cap = Number(mwm) || 0;
  const bm = Number(stake) || 0;
  if (!(cap > 0) || !(bm > 0)) return 12;
  for (let n = 1; n <= 60; n++) {
    if (waveMul(dt, n) * bm > cap) return Math.max(1, n - 1);
  }
  return 60;
}
function laneIndex(v) {
  if (typeof v === 'number' && v >= 0 && v <= 2) return Math.floor(v);
  const s = String(v == null ? '' : v).trim().toUpperCase();
  if (s === '0' || s === 'L' || s === 'LEFT') return 0;
  if (s === '1' || s === 'M' || s === 'C' || s === 'MID' || s === 'MIDDLE' || s === 'CENTER') return 1;
  if (s === '2' || s === 'R' || s === 'RIGHT') return 2;
  return -1;
}
function normBd(bd) {
  if (!Array.isArray(bd)) return null;
  const arr = [Number(bd[0]) || 0, Number(bd[1]) || 0, Number(bd[2]) || 0];
  return arr;
}
// gs is a comma string like "0,1,0": "1" = keeper saved that lane (pick loses); "0" = open (pick survives).
function parseGs(gs) {
  if (Array.isArray(gs)) return gs.map(x => (x === 1 || x === '1' || x === true) ? '1' : '0');
  const s = String(gs == null ? '' : gs).trim();
  if (!s) return null;
  const parts = s.split(',').map(x => x.trim());
  if (parts.length < 3) return null;
  return parts.slice(0, 3).map(x => (x === '1' || x === 'true') ? '1' : '0');
}

// ---------- WebSocket client (same framing as lib/tbg.js) ----------
class GoalWaveClient {
  constructor(opts = {}) {
    this.getGameUrl = opts.getGameUrl || null;
    this.onBalance = opts.onBalance || (() => {});
    this.onPushError = opts.onPushError || (() => {});
    this.onStatus = opts.onStatus || (() => {});
    this.onCrowd = opts.onCrowd || (() => {});
    this.appid = APP_ID;
    this.ws = null;
    this.ses = 1;
    this.pending = new Map();
    this.connected = false;
    this.loggedIn = false;
    this.balance = null;
    this.uid = 0;
    this.userName = '';
    this.init = { im: 1, am: 2000, mwm: 200000, dt: 30 };
    // worker / room binding discovered during the 26 -> 5 -> 27 -> 81 handshake
    this.binding = { game_id: APP_ID, config_id: '', room_id: '', worker_id: '', worker_type: '' };
    this.raw = { rd: '', rbd: '', cd: '' }; // raw (non-stringified) ids echoed back in cmd 96
    this.state = {
      rd: '', rbd: '', cd: '', sta: 0, tl: 0, ttl: 0,
      im: 1, am: 2000, mwm: 200000, dt: 30, mul: 1,
      gs: '', bd: null, tbc: 0, tbm: 0, prl: null
    };
    this.lastError = '';
    this.lastRxAt = 0;
    this._connecting = false;
    this._connectPromise = null;
  }

  async connect() {
    if (this.ws && this.connected && this.loggedIn) return true;
    if (this._connecting) return this._connectPromise;
    this._connecting = true;
    this._connectPromise = this._connect().finally(() => { this._connecting = false; });
    return this._connectPromise;
  }

  async _connect() {
    if (!this.getGameUrl) { this.lastError = 'game URL provider missing'; return false; }
    this._cleanupSocket();
    let info;
    try {
      info = await this.getGameUrl();
    } catch (e) {
      this.lastError = 'game url: ' + (e && e.message ? e.message : e);
      return false;
    }
    if (!info || !info.url || !info.wsBase) { this.lastError = 'game url unavailable'; return false; }

    try {
      const dispatcher = getProxyDispatcher();
      const ws = dispatcher
        ? new (require('undici').WebSocket)(info.wsBase, { dispatcher })
        : new WebSocket(info.wsBase);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('ws open timeout')), 12000);
        ws.onopen = () => { clearTimeout(t); resolve(); };
        ws.onerror = ev => { clearTimeout(t); reject(new Error('ws error ' + (ev && ev.message ? ev.message : ''))); };
      });
    } catch (e) {
      this.lastError = 'socket: ' + (e && e.message ? e.message : e);
      this._cleanupSocket();
      return false;
    }

    this.connected = true;
    this.lastRxAt = Date.now();
    this.ws.onmessage = ev => this._onFrame(ev.data);
    this.ws.onclose = () => {
      this.connected = false;
      this.loggedIn = false;
      this.ws = null;
    };
    this.ws.onerror = () => { /* close follows */ };

    try {
      const token = info.token || '';
      const lg = await this.request(2, { app_id: this.appid, token, version: VERSION }, 10000);
      if (lg.error) throw new Error('login: ' + errText(lg.error, lg.msg));
      if (lg.balance !== undefined && lg.balance !== null) this.setBalance(lg.balance, false);
      this.uid = Number(lg.uid || 0);
      this.userName = String(lg.user_name || '');
      this.loggedIn = true;

      // 26 system config -> room_list[0] gives worker binding
      const cfg = await this.request(26, { app_id: this.appid }, 9000);
      if (cfg.error) throw new Error('config: ' + errText(cfg.error, cfg.msg));
      const room = (Array.isArray(cfg.room_list) && cfg.room_list[0]) || {};
      const b = this.binding;
      b.game_id = room.game_id || APP_ID;
      b.config_id = room.config_id != null ? room.config_id : '';
      b.room_id = room.room_id != null ? room.room_id : '';
      b.worker_id = room.worker_id != null ? room.worker_id : '';
      b.worker_type = room.worker_type != null ? room.worker_type : '';

      // 5 my game status: if already seated in this app keep that room binding
      const st = await this.request(5, {}, 6000);
      if (st && !st.error && st.app_id === this.appid && (st.is_in_game || st.is_in_group)) {
        if (st.game_id) b.game_id = st.game_id;
        if (st.room_id != null) b.room_id = st.room_id;
        if (st.worker_id != null) b.worker_id = st.worker_id;
        if (st.worker_type != null) b.worker_type = st.worker_type;
      }
      // 27 worker info when not fully bound yet
      if (!b.room_id || !b.worker_id || !b.worker_type) {
        const srv = await this.request(27, { app_id: this.appid, game_id: b.game_id, config_id: b.config_id }, 7000);
        if (srv && !srv.error && srv.room_id) {
          b.room_id = srv.room_id;
          if (srv.worker_id != null) b.worker_id = srv.worker_id;
          if (srv.worker_type != null && srv.worker_type !== 0) b.worker_type = srv.worker_type;
        }
      }
      if (b.worker_type === '' || b.worker_type == null) b.worker_type = 1;
      if (b.worker_id === '' || b.worker_id == null) b.worker_id = 0;

      // 81 enter room (is_full)
      const enter = await this.request(81, {
        app_id: this.appid, room_id: b.room_id, worker_id: b.worker_id, worker_type: b.worker_type, is_full: true
      }, 10000);
      if (enter.error) throw new Error('enter: ' + errText(enter.error, enter.msg));
      this.applyRoom(enter);
      this.lastError = '';
      return true;
    } catch (e) {
      this.lastError = String(e && e.message ? e.message : e);
      this._cleanupSocket();
      return false;
    }
  }

  applyRoom(r) {
    const i = r || {};
    const s = this.state;
    if (i.rd !== undefined && i.rd !== null && i.rd !== '') { s.rd = String(i.rd); this.raw.rd = i.rd; }
    if (i.rbd !== undefined && i.rbd !== null && i.rbd !== '') { s.rbd = String(i.rbd); this.raw.rbd = i.rbd; }
    if (i.cd !== undefined && i.cd !== null && i.cd !== '') { s.cd = String(i.cd); this.raw.cd = i.cd; }
    if (i.sta !== undefined) s.sta = Number(i.sta) || 0;
    for (const k of ['tl', 'ttl', 'im', 'am', 'mwm', 'dt', 'mul', 'tbc', 'tbm']) {
      if (i[k] !== undefined && i[k] !== null && Number.isFinite(Number(i[k]))) s[k] = Number(i[k]);
    }
    if (i.gs !== undefined && i.gs !== null) s.gs = String(i.gs);
    if (Array.isArray(i.bd)) s.bd = normBd(i.bd);
    if (i.prl !== undefined) s.prl = i.prl;
    if (i.balance !== undefined && i.balance !== null) this.setBalance(i.balance, false);
    this.init = { im: s.im, am: s.am, mwm: s.mwm, dt: s.dt };
  }

  setBalance(v, notify = true) {
    const n = r2(v);
    if (this.balance === n) return;
    this.balance = n;
    if (notify) this.onBalance(n);
  }

  _cleanupSocket() {
    this.connected = false;
    this.loggedIn = false;
    for (const [, p] of this.pending) { try { p.reject(new Error('disconnected')); } catch (e) { /* ignore */ } }
    this.pending.clear();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try { ws.onopen = null; ws.onmessage = null; ws.onclose = null; ws.onerror = null; } catch (e) { /* ignore */ }
      try { ws.close(); } catch (e) { /* ignore */ }
    }
  }

  disconnect() {
    this._cleanupSocket();
  }

  request(cmd, payload, timeout = 9000) {
    return new Promise(resolve => {
      if (!this.ws || !this.connected) return resolve({ error: -1, errorText: 'socket not connected' });
      this.ses = this.ses >= 9999 ? 1 : this.ses + 1;
      const id = this.ses;
      const obj = Object.assign({ cmd, ses: id }, payload || {});
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ error: -1, errorText: 'timeout cmd ' + cmd });
      }, timeout);
      this.pending.set(id, v => { clearTimeout(timer); resolve(v); });
      try {
        this.ws.send(encodeFrame(obj));
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        resolve({ error: -1, errorText: String(e && e.message || e) });
      }
    });
  }

  // ---- room operations (cmd 96) ----
  _opHeader(extra) {
    const s = this.state;
    const b = this.binding;
    return Object.assign({
      cmd: 96, app_id: this.appid, game_id: b.game_id || APP_ID,
      room_id: this.raw.rd !== '' ? this.raw.rd : (s.rd || b.room_id),
      room_record_id: this.raw.rbd !== '' ? this.raw.rbd : s.rbd,
      config_id: this.raw.cd !== '' ? this.raw.cd : (s.cd || b.config_id)
    }, extra || {});
  }

  async bet(amount, bx = 1) {
    const r = await this.request(96, this._opHeader({ ope_type: 0, count: r2(amount), bet_index: bx, bdx: bx }), 10000);
    if (!r.error) {
      if (r.balance !== undefined && r.balance !== null) this.setBalance(r.balance);
      if (r.im !== undefined) this.state.im = Number(r.im);
      if (r.am !== undefined) this.state.am = Number(r.am);
      if (r.mwm !== undefined) this.state.mwm = Number(r.mwm);
      if (r.dt !== undefined) this.state.dt = Number(r.dt);
    }
    return r;
  }

  async select(brd, posList, bx = 1) {
    const list = (Array.isArray(posList) ? posList : [posList]).map(p => clampInt(p, 0, 2)).slice(0, 1);
    const r = await this.request(96, this._opHeader({
      ope_type: 3, bet_record_id: brd, pos_list: list, bet_index: bx, bdx: bx
    }), 10000);
    if (!r.error && r.balance !== undefined && r.balance !== null) this.setBalance(r.balance);
    return r;
  }

  async cashout(brd, bx = 1) {
    const r = await this.request(96, this._opHeader({
      ope_type: 2, bet_record_id: brd, bet_index: bx, bdx: bx
    }), 10000);
    if (!r.error && r.balance !== undefined && r.balance !== null) this.setBalance(r.balance);
    return r;
  }

  async refreshBalance() {
    const r = await this.request(4, {}, 6000);
    if (r && !r.error && r.balance !== undefined && r.balance !== null) this.setBalance(r.balance, true);
    return r;
  }

  async resultList(count = 20) {
    const b = this.binding;
    const r = await this.request(95, {
      game_id: b.game_id || APP_ID, config_id: this.state.cd || b.config_id, count
    }, 8000);
    if (r.error || !Array.isArray(r.list)) return [];
    const out = [];
    for (const row of r.list) {
      try {
        const j = typeof row === 'string' ? JSON.parse(row) : row;
        if (!j) continue;
        out.push({
          rbd: String(j.rbd !== undefined ? j.rbd : (j.rd !== undefined ? j.rd : '')),
          gs: String(j.gs || ''),
          mul: Number(j.mul) || 0,
          bd: Array.isArray(j.bd) ? normBd(j.bd) : null
        });
      } catch (e) { /* skip malformed history row */ }
    }
    return out.filter(x => x.gs);
  }

  async replayList(page = 1, limit = 20) {
    const b = this.binding;
    const r = await this.request(103, { game_id: b.game_id || APP_ID, page, limit }, 8000);
    if (r.error || !Array.isArray(r.list)) return [];
    return r.list;
  }

  _onFrame(data) {
    this.lastRxAt = Date.now();
    let txt = '';
    try {
      txt = typeof data === 'string' ? data : decodeFrame(data);
    } catch (e) { return; }
    let j = null;
    try { j = JSON.parse(txt); } catch (e) { return; }
    if (!j || j.cmd === undefined) return;
    if (j.ses && this.pending.has(j.ses)) {
      const fn = this.pending.get(j.ses);
      this.pending.delete(j.ses);
      fn(j);
      return;
    }
    this._onPush(j);
  }

  _onPush(j) {
    const s = this.state;
    const cmd = Number(j.cmd);
    if (cmd === 51) {
      if (j.balance !== undefined && j.balance !== null) this.setBalance(j.balance, true);
      return;
    }
    if (cmd === 84) {
      // status change push (sta 1 open / 2 shoot / 3 settled / 4 wave interim)
      s.sta = Number(j.sta) || 0;
      if (j.rbd != null && j.rbd !== '') { s.rbd = String(j.rbd); this.raw.rbd = j.rbd; }
      if (j.cd != null && j.cd !== '') { s.cd = String(j.cd); this.raw.cd = j.cd; }
      if (j.rd != null && j.rd !== '') { s.rd = String(j.rd); this.raw.rd = j.rd; }
      const now = Date.now();
      if (s.sta === 1) {
        for (const k of ['tl', 'ttl', 'im', 'am', 'mwm', 'dt', 'mul', 'tbc', 'tbm']) {
          if (j[k] !== undefined && j[k] !== null && Number.isFinite(Number(j[k]))) s[k] = Number(j[k]);
        }
        if (j.wrt) s.wrt = j.wrt;
        s.gs = '';
        s.bd = null; // fresh round crowd resets; push 97 fills it live
        this.init = { im: s.im, am: s.am, mwm: s.mwm, dt: s.dt };
      } else if (s.sta === 2) {
        for (const k of ['tl', 'ttl', 'mul']) {
          if (j[k] !== undefined && j[k] !== null && Number.isFinite(Number(j[k]))) s[k] = Number(j[k]);
        }
        if (j.gs != null) s.gs = String(j.gs);
        if (j.prl !== undefined) s.prl = j.prl;
        if (Array.isArray(j.bd)) s.bd = normBd(j.bd);
      } else if (s.sta === 3) {
        if (j.ss) s.ss = String(j.ss);
        if (j.mul !== undefined && j.mul !== null) s.mul = Number(j.mul);
        if (j.gs != null) s.gs = String(j.gs);
        if (Array.isArray(j.bd)) s.bd = normBd(j.bd);
        if (!s.rd && j.rd) s.rd = String(j.rd);
      }
      this.onStatus(Object.assign({ at: now }, s));
      return;
    }
    if (cmd === 97) {
      // live per-lane crowd totals (bd[3]) for the current room_record_id
      if (j.rbd == null || j.rbd === '' || String(j.rbd) === String(s.rbd)) {
        if (Array.isArray(j.bd)) s.bd = normBd(j.bd);
        if (j.tbc !== undefined) s.tbc = Number(j.tbc) || 0;
        if (j.tbm !== undefined) s.tbm = Number(j.tbm) || 0;
        this.onCrowd({ rbd: s.rbd, bd: s.bd, tbc: s.tbc, tbm: s.tbm });
      }
      return;
    }
    if (cmd === 85) {
      if (j.mul !== undefined) s.mul = Number(j.mul) || 0;
      return;
    }
    if (cmd === 60 || cmd === 69 || cmd === 50) {
      this.onPushError('push ' + cmd + ': ' + errText(j.error || cmd, j.msg || ''));
    }
  }
}

// ---------- per-account Goal Wave bot session ----------
class GoalWaveSession {
  constructor(key, engine) {
    this.key = key;
    this.engine = engine;
    this.client = null;
    this.status = 'idle'; // idle | running (stopRequested => stopping)
    this.stopRequested = false;
    this.disposed = false;
    this.settings = Object.assign({}, DEFAULTS);
    this.init = { im: 1, am: 2000, mwm: 200000, dt: 30 };
    this.balance = null;
    this.bet = null;        // active bet record spanning waves
    this.lastBet = null;
    this.stats = { bets: 0, wins: 0, losses: 0, pnl: 0, startBalance: 0, startedAt: 0 };
    this.history = [];      // own settled bets, newest first
    this.gsList = [];       // recent round outcomes [{ rbd, gs, bd }], newest first
    this.results = new Map();
    this.replay = [];
    this.logs = [];
    this.ai = { lastReason: '', lastModel: '', lastAt: 0, lastError: '' };
    this.lastError = '';
    this.updatedAt = Date.now();
    this.loopTask = null;
    this.usedRounds = new Map(); // rbd -> 'bet' so we never double-bet the same round
    this.watch = { rbd: '', at: 0 };
  }

  log(level, msg) {
    this.logs.push({ at: Date.now(), level, msg: String(msg || '').slice(0, 240) });
    if (this.logs.length > 120) this.logs.splice(0, this.logs.length - 120);
    this.updatedAt = Date.now();
  }

  ensureClient() {
    if (!this.engine || typeof this.engine.webCall !== 'function') throw new Error('Login required');
    if (!this.client) {
      this.client = new GoalWaveClient({
        getGameUrl: async () => {
          const r = await this.engine.webCall('GetGameUrl', {
            vendorCode: 'TB_Chess', gameCode: String(APP_ID),
            returnUrl: (this.engine.web && this.engine.web.origin) || 'https://hgnice.bet', deviceType: 1
          });
          const j = r.json || {};
          if (j.code !== 0 || !j.data || !j.data.url) throw new Error(j.msg || ('GetGameUrl HTTP ' + r.status));
          const u = new URL(j.data.url);
          let wsBase = '';
          const gep = u.searchParams.get('gep');
          if (gep) {
            try {
              const g = JSON.parse(Buffer.from(gep, 'base64').toString('utf8'));
              wsBase = (g.gl || [])[0] || '';
            } catch (e) { /* gep malformed */ }
          }
          return { url: j.data.url, appid: APP_ID, token: u.searchParams.get('token') || '', wsBase };
        },
        onBalance: b => {
          this.balance = b;
          this.updatedAt = Date.now();
        },
        onStatus: st => {
          this._onStatus(st);
        },
        onCrowd: c => {
          if (c && c.bd) this.updatedAt = Date.now();
        },
        onPushError: msg => {
          this.lastError = msg;
          this.log('error', msg);
        }
      });
    }
    return this.client;
  }

  _onStatus(st) {
    if (!st) return;
    if (st.im !== undefined) this.init.im = Number(st.im);
    if (st.am !== undefined) this.init.am = Number(st.am);
    if (st.mwm !== undefined) this.init.mwm = Number(st.mwm);
    if (st.dt !== undefined) this.init.dt = Number(st.dt);
    if (st.rbd && st.rbd !== this.watch.rbd) this.watch = { rbd: String(st.rbd), at: Date.now() };
    if (st.sta === 2 || st.sta === 3) {
      const g = parseGs(st.gs);
      if (g) this._recordResult(st.rbd, g.join(','), st.bd || null);
    }
    this.updatedAt = Date.now();
  }

  _recordResult(rbd, gs, bd) {
    const key = String(rbd || '');
    if (!key) return;
    const prev = this.results.get(key);
    if (prev && prev.gs) return;
    const arr = parseGs(gs);
    if (!arr) return;
    const rec = { rbd: key, gs: arr.join(','), at: Date.now() };
    this.results.set(key, rec);
    this.gsList.unshift({ rbd: key, gs: rec.gs, bd: bd || null });
    if (this.gsList.length > 80) this.gsList.length = 80;
    this.updatedAt = Date.now();
  }

  async connect() {
    try {
      const c = this.ensureClient();
      const ok = await c.connect();
      if (!ok) {
        this.lastError = c.lastError || 'Goal Wave connect failed';
        this.log('error', this.lastError);
        return { ok: false, msg: this.lastError };
      }
      this.applyClientState(c);
      await this.refreshHistory();
      if (!this.logs.length || !this.logs.some(l => l.msg.indexOf('Goal Wave connected') >= 0 && Date.now() - l.at < 3000)) {
        const s = c.state;
        this.log('system', 'Goal Wave connected · wallet ' + (c.balance != null ? c.balance : '?') + ' · im ' + s.im + ' · am ' + s.am + ' · max win x' + s.mwm + ' · fee ' + (Number(s.dt) / 10) + '%');
      }
      this.lastError = '';
      this.updatedAt = Date.now();
      return { ok: true, msg: '' };
    } catch (e) {
      this.lastError = String(e && e.message || e);
      this.log('error', this.lastError);
      return { ok: false, msg: this.lastError };
    }
  }

  applyClientState(c) {
    if (!c) return;
    if (c.balance !== null && c.balance !== undefined) this.balance = r2(c.balance);
    if (c.state) {
      this.init = { im: Number(c.state.im || 1), am: Number(c.state.am || 2000), mwm: Number(c.state.mwm || 200000), dt: Number(c.state.dt || 30) };
    }
  }

  async refreshHistory() {
    const c = this.client;
    if (!c || !c.connected || !c.loggedIn) return;
    const list = await c.resultList(30).catch(() => []);
    for (const row of list) {
      if (!row.rbd || !row.gs) continue;
      this._recordResult(row.rbd, row.gs, row.bd);
      this.replay.push({
        at: Date.now(), rbd: row.rbd, gs: row.gs, mul: row.mul, bd: row.bd, source: 'result'
      });
    }
    if (this.replay.length > 40) this.replay.length = 40;
    this.updatedAt = Date.now();
  }

  close() {
    if (this.status === 'running' || this.stopRequested) return; // never drop socket mid-bet
    if (this.client) this.client.disconnect();
    this.updatedAt = Date.now();
  }

  dispose() {
    this.disposed = true;
    this.stopRequested = true;
    if (this.client) { try { this.client.disconnect(); } catch (e) { /* ignore */ } }
  }

  setSettings(input) {
    const i = input || {};
    const s = this.settings;
    if (i.strategy !== undefined) {
      const st = String(i.strategy || '').toLowerCase();
      if (st === 'ai' || st === 'ai-global' || st === 'global' || st === 'aiglobal') s.strategy = 'ai';
      else if (st === 'random' || st === 'rand') s.strategy = 'random';
      else if (st === 'smart' || st === 'smart-follow' || st === 'follow') s.strategy = 'smart';
      else if (st === 'crowd' || st === 'crowdwave' || st === 'crowd-wave') s.strategy = 'crowd';
    }
    if (i.side !== undefined) {
      const side = String(i.side || '').trim();
      const idx = laneIndex(side);
      s.side = idx >= 0 ? LANES[idx] : 'auto';
    }
    if (i.crowd !== undefined) {
      const cw = String(i.crowd || '').toLowerCase();
      if (cw === 'follow' || cw === 'more' || cw === 'bashi' || cw === 'max') s.crowd = 'follow';
      else if (cw === 'fade' || cw === 'fewer' || cw === 'biporit' || cw === 'olpo' || cw === 'min' || cw === 'reverse') s.crowd = 'fade';
      else s.crowd = 'off';
    }
    if (i.step !== undefined) s.step = clampInt(i.step, 0, 10);
    if (i.stake !== undefined) {
      const v = Number(i.stake);
      if (Number.isFinite(v) && v > 0) s.stake = Math.max(0.01, r2(v));
    }
    if (i.stopLoss !== undefined) {
      const v = Number(i.stopLoss);
      if (Number.isFinite(v) && v >= 0) s.stopLoss = r2(v);
    }
    if (i.stopProfit !== undefined) {
      const v = Number(i.stopProfit);
      if (Number.isFinite(v) && v >= 0) s.stopProfit = r2(v);
    }
    if (i.maxBets !== undefined) s.maxBets = clampInt(i.maxBets, 0, 100000);
    if (i.fast !== undefined) s.fast = !!i.fast;
    this.updatedAt = Date.now();
    return this.snapshot();
  }

  // ---------- prediction / strategy ----------
  // Blocked ("1" = keeper save) rate per lane from recent rounds, newest first.
  laneRates() {
    const counts = [0, 0, 0];
    let samples = 0;
    for (const h of this.gsList.slice(0, 30)) {
      const arr = parseGs(h.gs);
      if (!arr) continue;
      samples += 1;
      for (let i = 0; i < 3; i++) if (arr[i] === '1') counts[i] += 1;
    }
    return { rates: counts.map(c => (samples ? c / samples : 0)), counts, samples };
  }

  historyPick() {
    const { rates } = this.laneRates();
    // pick lane with the lowest recent save rate; tie-break with light rotation so not always L
    const seed = (this.stats.bets + this.gsList.length) % 3;
    let best = 0;
    let bestScore = -Infinity;
    for (let i = 0; i < 3; i++) {
      const score = (1 - rates[i]) + (((i + seed) % 3) * 0.001);
      if (score > bestScore) { bestScore = score; best = i; }
    }
    return best;
  }

  crowdPick(bd) {
    const arr = normBd(bd);
    if (!arr || (arr[0] + arr[1] + arr[2]) <= 0) return -1;
    const mode = this.settings.crowd === 'fade' ? 'fade' : 'follow';
    let best = 0;
    for (let i = 1; i < 3; i++) {
      if (mode === 'follow') { if (arr[i] > arr[best]) best = i; }
      else { if (arr[i] < arr[best]) best = i; }
    }
    return best;
  }

  // candidate lane order: crowd-sorted when crowd mode is on, otherwise history-safety
  smartPick(bd) {
    const { rates } = this.laneRates();
    const arr = normBd(bd);
    const hasCrowd = !!arr && (arr[0] + arr[1] + arr[2]) > 0;
    const crowd = this.settings.crowd;
    if (crowd !== 'off' && hasCrowd) {
      const order = [0, 1, 2].sort((a, b) => (crowd === 'fade' ? arr[a] - arr[b] : arr[b] - arr[a]) || (rates[a] - rates[b]));
      return order[0];
    }
    return this.historyPick();
  }

  randomPick() {
    return Math.floor(Math.random() * 3);
  }

  async aiPick(st, step, targetStep) {
    let ai = null;
    try { ai = this.engine && typeof this.engine.aiTrader === 'function' ? this.engine.aiTrader() : null; } catch (e) { ai = null; }
    if (!ai || !ai.hasKey()) { this.ai.lastError = 'no api key'; return null; }
    const models = Array.isArray(ai.models) && ai.models.length ? ai.models.slice(0, 3) : [];
    if (!models.length) { this.ai.lastError = 'no model'; return null; }
    const bd = normBd(st.bd);
    const recent = this.gsList.slice(0, 12).map(h => `${h.rbd}: ${h.gs}`).join('\n') || 'no history yet';
    const s = this.settings;
    const prompt = [
      'You are picking the next lane for "Goal Wave", a 3-lane penalty survival ladder (TB_Chess 502).',
      'Every wave the keeper saves exactly one lane. gs is 3 flags left,center,right: "1" = saved lane (a pick there LOSES the stake), "0" = open lane (a pick there survives and multiplies the bet).',
      'You pick ONE lane: L(0), M(1), or R(2). Surviving a wave multiplies by 1.5x (first wave includes the fee factor); losing wipes the whole bet. After `target` survived waves the bet auto-cashes out.',
      `Wallet: ${r2(this.balance)} · stake: ${this.effectiveStake()} · waves survived this bet: ${step}/${targetStep} · session P&L: ${r2(this.stats.pnl)} · stopLoss: ${s.stopLoss} · stopProfit: ${s.stopProfit}`,
      'Live crowd totals on lanes (taka): ' + (bd ? `L=${bd[0]} M=${bd[1]} R=${bd[2]}` : 'not published yet') +
        ' · crowd mode: ' + (s.crowd === 'follow' ? 'FOLLOW heavier lane (bashi dik)' : (s.crowd === 'fade' ? 'FADE lighter lane (biporit dik)' : 'off')),
      'Recent waves (newest first, 1=saved lane):\n' + recent,
      'Reply STRICT JSON only: {"pos":0-2 or "L"/"M"/"R","target":1-5,"reason":"short Banglish line max 10 words"}'
    ].join('\n');
    const errors = [];
    const out = await new Promise(resolve => {
      let pending = models.length;
      let done = false;
      for (const model of models) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => { try { ctrl.abort(); } catch (e) { /* ignore */ } }, 9000);
        Promise.resolve().then(() => ai.callModel(model, prompt, ctrl.signal, true)).then(r => {
          clearTimeout(timer);
          if (done) return;
          if (!r || !r.ok || !r.text) { errors.push(model + ': ' + ((r && r.msg) || 'empty')); return; }
          const parsed = parseWaveAi(r.text);
          if (!parsed) { errors.push(model + ': unparsable'); return; }
          done = true;
          this.ai.lastModel = model;
          this.ai.lastAt = Date.now();
          this.ai.lastReason = parsed.reason || '';
          this.ai.lastError = '';
          resolve(parsed);
        }).catch(e => {
          clearTimeout(timer);
          errors.push(model + ': ' + (e && e.name === 'AbortError' ? 'timeout' : (e && e.message || String(e))));
        }).finally(() => {
          pending -= 1;
          if (pending === 0 && !done) resolve(null);
        });
      }
    });
    if (!out) { this.ai.lastError = errors.join(' | ') || 'no answer'; return null; }
    return out;
  }

  effectiveStake() {
    const s = this.settings;
    const im = Number(this.init.im || 1);
    const am = Number(this.init.am || 2000);
    let stake = r2(s.stake || im);
    if (!(stake > 0)) stake = im;
    if (stake < im) stake = im;
    if (stake > am) stake = am;
    return r2(stake);
  }

  targetStepFor(st, stake) {
    const cap = maxWaveStep(stake, this.init.dt, this.init.mwm);
    let t = this.settings.step > 0 ? this.settings.step : 2;
    if (this.settings.step <= 0 && this.lastBet) {
      // auto: after a loss come back with a quick 1-wave shot, after a win push to 2
      t = this.lastBet.won ? 2 : 1;
    }
    return clampInt(t, 1, Math.max(1, Math.min(10, cap)));
  }

  // Decide lane + target step for a fresh bet or a continuation wave.
  async pickPos(st, existingBet) {
    const stake = existingBet ? existingBet.stake : this.effectiveStake();
    const cap = maxWaveStep(stake, this.init.dt, this.init.mwm);
    const stepNow = existingBet ? existingBet.steps : 0;
    const target = existingBet ? existingBet.targetStep : this.targetStepFor(st, stake);
    if (existingBet && stepNow >= target) return { pos: -1, target, reason: 'target step reached' };
    if (existingBet && wavePayout(stake, this.init.dt, stepNow, this.init.mwm) >= Number(this.init.mwm || 0)) {
      return { pos: -1, target, reason: 'max win cap reached' };
    }
    const s = this.settings;
    // FIXED SIDE (RL/M/R option) always wins over prediction strategy
    const fixed = laneIndex(s.side);
    if (s.side !== 'auto' && fixed >= 0) {
      return { pos: fixed, target, reason: 'fixed side ' + LANES[fixed] };
    }
    const strat = s.strategy;
    if (strat === 'random') {
      return { pos: this.randomPick(), target, reason: 'random lane' };
    }
    if (strat === 'crowd') {
      const cp = this.crowdPick(st.bd);
      if (cp >= 0) return { pos: cp, target, reason: 'crowd ' + (s.crowd === 'fade' ? 'fade (olpo jon)' : 'follow (onek jon)') + ' → ' + LANES[cp] };
      return { pos: this.smartPick(st.bd), target, reason: 'crowd bd nei → history lane ' + LANES[this.smartPick(st.bd)] };
    }
    if (strat === 'smart') {
      const p = this.smartPick(st.bd);
      return { pos: p, target, reason: 'smart lane ' + LANES[p] + (s.crowd !== 'off' && normBd(st.bd) ? ' (' + s.crowd + ' crowd)' : '') };
    }
    // AI Global
    const ap = await this.aiPick(st, stepNow, target);
    if (ap) {
      let pos = laneIndex(ap.pos);
      if (pos < 0) pos = this.smartPick(st.bd);
      // hard overrides still apply on top of AI
      if (s.crowd !== 'off' && normBd(st.bd) && (s.crowd === 'follow' || s.crowd === 'fade')) {
        const cp = this.crowdPick(st.bd);
        if (cp >= 0) pos = cp;
      }
      let newTarget = target;
      if (!existingBet && s.step <= 0 && ap.target) newTarget = clampInt(ap.target, 1, Math.max(1, Math.min(10, cap)));
      if (existingBet) newTarget = existingBet.targetStep;
      return { pos, target: newTarget, reason: 'AI: ' + (ap.reason || 'global read') };
    }
    const fallback = this.smartPick(st.bd);
    return { pos: fallback, target, reason: 'AI fallback (' + (this.ai.lastError || 'no key') + ') → lane ' + LANES[fallback] };
  }

  // Should we wait a little inside the wave window so live crowd bd has built up?
  crowdWaitMs(st) {
    const needsCrowd = this.settings.strategy === 'crowd' || this.settings.crowd !== 'off';
    if (!needsCrowd) return 0;
    const now = Date.now();
    if (this.watch.rbd !== st.rbd) this.watch = { rbd: st.rbd, at: now };
    const elapsed = now - this.watch.at;
    if (elapsed >= CROWD_MAX_MS) return 0;
    const bd = normBd(st.bd);
    if (bd && (bd[0] + bd[1] + bd[2]) > 0 && elapsed >= CROWD_MIN_MS) return 0;
    const tl = Number(st.tl) || 0;
    const ttl = Number(st.ttl) || 0;
    if (ttl && tl > 0 && tl <= Math.max(2.0, ttl * 0.35)) return 0;
    if (tl > 0 && tl <= MIN_LEAD_SEC + 0.6) return 0;
    // sleep in short slices so a status flip is noticed quickly
    const remainToMax = Math.max(120, CROWD_MAX_MS - elapsed);
    const remainToTl = tl > 0 ? Math.max(120, (tl - Math.max(2.0, ttl * 0.35)) * 1000) : remainToMax;
    return Math.min(remainToMax, remainToTl, 900);
  }

  _canAct(st) {
    return !!(st && st.sta === 1 && st.rbd && (Number(st.tl) || 0) >= MIN_LEAD_SEC);
  }

  async _placeBet(st) {
    const c = this.client;
    const stake = this.effectiveStake();
    const bal = Number(c.balance !== null && c.balance !== undefined ? c.balance : (this.balance || 0));
    if (bal < stake) throw new Error('Balance kom — stake ' + stake + ' taka, wallet ' + bal);
    const cp = await this.pickPos(st, null);
    if (cp.pos < 0) return null;
    const r = await c.bet(stake, 1);
    if (r.error) {
      this.lastError = 'bet: ' + errText(r.error, r.msg);
      this.log('error', this.lastError);
      if ([33, 45, 60, 69, 46].includes(Number(r.error))) throw new Error(this.lastError);
      return null;
    }
    const brd = String(r.brd !== undefined ? r.brd : (r.bet_record_id !== undefined ? r.bet_record_id : (r.bid !== undefined ? r.bid : '')));
    if (!brd) throw new Error('bet: server ' + 'brd' + ' nei (reply ' + JSON.stringify(r).slice(0, 120) + ')');
    this.usedRounds.set(String(st.rbd), 'bet');
    const bet = {
      brd, stake, steps: 0, pos: null, picks: [], round: String(st.rbd), lastRbd: String(st.rbd),
      targetStep: cp.target, mul: 1, payout: 0, reason: cp.reason, startedAt: Date.now(),
      selectedFor: '', evaluated: false, lost: false, won: false, cashoutRm: 0,
      gs: '', balanceBefore: bal
    };
    this.bet = bet;
    this.updatedAt = Date.now();
    this.log('trade', 'Goal Wave bet ' + brd + ' · stake ' + stake + ' · target step ' + cp.target + ' · ' + cp.reason);
    // pick lane right after the bet inside the same open window
    const sr = await c.select(brd, cp.pos, 1);
    if (sr.error) {
      this.lastError = 'select: ' + errText(sr.error, sr.msg);
      this.log('error', this.lastError);
      return bet;
    }
    bet.pos = cp.pos;
    bet.picks.push(cp.pos);
    bet.selectedFor = String(st.rbd);
    bet.round = String(st.rbd);
    bet.lastRbd = String(st.rbd);
    this.updatedAt = Date.now();
    this.log('trade', 'Goal Wave pick ' + LANES[cp.pos] + ' (' + LANE_NAMES[cp.pos].toLowerCase() + ') · wave ' + (bet.steps + 1) + ' · round ' + st.rbd);
    return bet;
  }

  _settleLoss(bet, reason) {
    const pnl = -r2(bet.stake);
    this.stats.bets += 1;
    this.stats.losses += 1;
    this.stats.pnl = r2(this.stats.pnl + pnl);
    const rec = {
      at: Date.now(), brd: bet.brd, stake: bet.stake, steps: bet.steps, targetStep: bet.targetStep,
      pos: bet.pos, picks: bet.picks.slice(), gs: bet.gs || '', won: false, rm: 0, pnl,
      reason: reason || bet.reason, source: 'own'
    };
    this.history.unshift(rec);
    if (this.history.length > 60) this.history.length = 60;
    this.lastBet = rec;
    this.log('loss', 'Goal Wave LOSS · ' + LANES[bet.pos] + ' saved · waves ' + bet.steps + '/' + bet.targetStep + ' · -' + r2(bet.stake).toFixed(2) + ' · P&L ' + (this.stats.pnl >= 0 ? '+' : '') + this.stats.pnl.toFixed(2));
    this.bet = null;
    this.updatedAt = Date.now();
    return rec;
  }

  _settleCashout(bet, rm, reason) {
    const payout = r2(rm);
    const pnl = r2(payout - bet.stake);
    const won = pnl > 0;
    this.stats.bets += 1;
    if (won) this.stats.wins += 1; else this.stats.losses += 1;
    this.stats.pnl = r2(this.stats.pnl + pnl);
    const rec = {
      at: Date.now(), brd: bet.brd, stake: bet.stake, steps: bet.steps, targetStep: bet.targetStep,
      pos: bet.pos, picks: bet.picks.slice(), gs: bet.gs || '', won, rm: payout, pnl,
      reason: reason || bet.reason, source: 'own'
    };
    this.history.unshift(rec);
    if (this.history.length > 60) this.history.length = 60;
    this.lastBet = rec;
    this.log(won ? 'win' : 'loss', 'Goal Wave CASHOUT · waves ' + bet.steps + '/' + bet.targetStep + ' · rm ' + payout.toFixed(2) + ' · P&L ' + (pnl >= 0 ? '+' : '') + pnl.toFixed(2) + ' · wallet ' + r2(this.balance).toFixed(2));
    this.bet = null;
    this.updatedAt = Date.now();
    return rec;
  }

  async _doCashout(st) {
    const c = this.client;
    const bet = this.bet;
    if (!bet) return;
    const r = await c.cashout(bet.brd, 1);
    if (r.error) {
      const code = Number(r.error);
      this.lastError = 'cashout: ' + errText(code, r.msg);
      this.log('error', this.lastError);
      if (code === 83 || code === 87 || code === 84) {
        // server no longer holds the bet: re-sync wallet, treat as wallet delta if known
        const b = await c.refreshBalance().catch(() => null);
        const after = Number(c.balance);
        let rm = 0;
        if (Number.isFinite(after) && Number.isFinite(bet.balanceBefore)) rm = Math.max(0, r2(after - bet.balanceBefore + bet.stake));
        this._settleCashout(bet, rm, this.lastError);
      }
      return;
    }
    const rm = Number(r.rm !== undefined ? r.rm : r.win);
    this._settleCashout(bet, Number.isFinite(rm) ? rm : wavePayout(bet.stake, this.init.dt, bet.steps, this.init.mwm), 'target step');
    await c.refreshBalance().catch(() => {});
  }

  // One pass of the state machine. Returns ms to sleep before next pass.
  async _tick() {
    const c = this.client;
    if (!c || !c.connected || !c.loggedIn) {
      const cr = await this.connect();
      if (!cr.ok) return 700;
      return 120;
    }
    const st = c.state;
    const s = this.settings;

    // 1) active bet evaluation on shoot / settle pushes (once per round_record_id)
    if (this.bet && !this.bet.evaluated && (st.sta === 2 || st.sta === 3) && st.gs) {
      const g = parseGs(st.gs);
      if (g && String(st.rbd) === String(this.bet.round) && String(st.rbd) !== String(this.bet.evalRbd || '') && this.bet.pos != null) {
        this.bet.gs = g.join(',');
        this.bet.evaluated = true;
        this.bet.evalRbd = String(st.rbd);
        if (g[this.bet.pos] === '1') {
          this.bet.lost = true;
          this._settleLoss(this.bet, 'lane ' + LANES[this.bet.pos] + ' saved');
          return 60;
        }
        // survived this wave
        this.bet.steps += 1;
        this.bet.mul = waveMul(this.init.dt, this.bet.steps);
        this.bet.payout = wavePayout(this.bet.stake, this.init.dt, this.bet.steps, this.init.mwm);
        this.bet.evaluated = false; // re-arm for next wave's gs (same brd)
        this.bet.lastRbd = String(st.rbd);
        this.log('trade', 'Goal Wave SURVIVED wave ' + this.bet.steps + '/' + this.bet.targetStep + ' · ' + LANES[this.bet.pos] + ' open · mult ' + this.bet.mul + 'x · cashout ' + this.bet.payout.toFixed(2));
        this.updatedAt = Date.now();
        return 60;
      }
    }

    // 2) no active bet: open one when a fresh round window is open
    if (!this.bet) {
      if (this.stopRequested) return -1;
      if (this._canAct(st) && !this.usedRounds.has(String(st.rbd))) {
        const cut = Math.max(0, Number(st.tl) - MIN_LEAD_SEC);
        if (cut > 0) {
          const wait = this.crowdWaitMs(st);
          if (wait > 0) return wait;
          // still open & same round after waiting?
          if (!this._canAct(c.state) || String(c.state.rbd) !== String(st.rbd)) return 30;
          await this._placeBet(c.state);
        }
      }
      return s.fast !== false ? FAST_GAP_MS : SLOW_GAP_MS;
    }

    // 3) active bet, waiting for next open wave
    const bet = this.bet;
    if (st.sta === 1 && st.rbd && String(st.rbd) !== String(bet.selectedFor || '')) {
      // new wave window opened with our bet record still alive
      const cap = maxWaveStep(bet.stake, this.init.dt, this.init.mwm);
      const target = clampInt(bet.targetStep, 1, Math.max(1, Math.min(10, cap)));
      if (this.stopRequested || bet.steps >= target || bet.payout >= Number(this.init.mwm || 0)) {
        if (this._canAct(st) || !(Number(st.tl) > 0)) {
          await this._doCashout(st);
          return 60;
        }
        // window not open enough: cashout is usually allowed during sta 1/4 regardless of timer
        await this._doCashout(st);
        return 60;
      }
      if (this._canAct(st)) {
        const wait = this.crowdWaitMs(st);
        if (wait > 0) return wait;
        if (!this._canAct(c.state) || String(c.state.rbd) !== String(st.rbd)) return 30;
        const cp = await this.pickPos(c.state, bet);
        if (cp.pos < 0) {
          await this._doCashout(c.state);
          return 60;
        }
        const sr = await c.select(bet.brd, cp.pos, 1);
        if (sr.error) {
          const code = Number(sr.error);
          this.lastError = 'select: ' + errText(code, sr.msg);
          this.log('error', this.lastError);
          if (code === 83 || code === 87 || code === 84) {
            const b = await c.refreshBalance().catch(() => null);
            const after = Number(c.balance);
            let rm = 0;
            if (Number.isFinite(after) && Number.isFinite(bet.balanceBefore)) rm = Math.max(0, r2(after - bet.balanceBefore + bet.stake));
            this._settleCashout(bet, rm, 'record cleared');
          }
          return 200;
        }
        bet.pos = cp.pos;
        bet.picks.push(cp.pos);
        bet.selectedFor = String(st.rbd);
        bet.round = String(st.rbd);
        bet.evaluated = false;
        bet.evalRbd = '';
        if (cp.target && cp.target !== bet.targetStep && s.step <= 0 && s.strategy === 'ai') bet.targetStep = cp.target;
        this.updatedAt = Date.now();
        this.log('trade', 'Goal Wave pick ' + LANES[cp.pos] + ' · wave ' + (bet.steps + 1) + ' · round ' + st.rbd + ' · ' + cp.reason);
        return 60;
      }
    }
    return s.fast !== false ? FAST_GAP_MS : SLOW_GAP_MS;
  }

  async _loop() {
    this.log('system', 'Goal Wave bot started · strategy ' + this.settings.strategy + ' · crowd ' + this.settings.crowd + ' · side ' + this.settings.side + ' · step ' + (this.settings.step || 'auto') + ' · stake ' + this.effectiveStake());
    while (this.status === 'running' && !this.disposed) {
      const s = this.settings;
      if (s.stopLoss > 0 && this.stats.pnl <= -Math.abs(s.stopLoss) - 1e-9) { this.log('risk', 'Stop loss hit · P&L ' + this.stats.pnl.toFixed(2)); break; }
      if (s.stopProfit > 0 && this.stats.pnl >= Math.abs(s.stopProfit) - 1e-9) { this.log('risk', 'Take profit hit · P&L ' + this.stats.pnl.toFixed(2)); break; }
      if (s.maxBets > 0 && this.stats.bets >= s.maxBets && !this.bet) { this.log('risk', 'Bet limit reached · ' + this.stats.bets); break; }
      if (this.stopRequested && !this.bet) break;
      let delay = FAST_GAP_MS;
      try {
        delay = await this._tick();
      } catch (e) {
        const msg = String(e && e.message || e);
        this.lastError = msg;
        this.log('error', msg);
        if (/balance|stake|Login|login|GetGameUrl|user not|not exist|disabled|maintenance|kicked/i.test(msg)) {
          if (!this.bet) break;
        }
        delay = 700;
      }
      if (delay === -1) break;
      if (this.status !== 'running' || this.disposed) break;
      await sleep(Math.max(20, Math.min(1500, Number(delay) || 70)));
    }
    this.status = 'idle';
    this.stopRequested = false;
    this.updatedAt = Date.now();
    await this.refreshHistory().catch(() => {});
    if (!this.disposed) {
      this.log('system', 'Goal Wave bot stopped · bets ' + this.stats.bets + ' · W/L ' + this.stats.wins + '/' + this.stats.losses + ' · P&L ' + (this.stats.pnl >= 0 ? '+' : '') + this.stats.pnl.toFixed(2));
    }
  }

  async start(input) {
    if (this.status === 'running') return { ok: true, already: true, msg: 'Goal Wave bot already running' };
    if (this.disposed) return { ok: false, msg: 'Session closed' };
    if (input && Object.keys(input).length) this.setSettings(input);
    const cr = await this.connect();
    if (!cr.ok) return { ok: false, msg: cr.msg || 'Goal Wave connect failed' };
    const c = this.client;
    const stake = this.effectiveStake();
    const bal = Number(c.balance !== null && c.balance !== undefined ? c.balance : 0);
    if (bal < stake) return { ok: false, msg: 'Wallet e balance kom — stake ' + stake + ' taka, wallet ' + bal + ' taka' };
    this.status = 'running';
    this.stopRequested = false;
    this.lastError = '';
    this.stats = { bets: 0, wins: 0, losses: 0, pnl: 0, startBalance: r2(bal), startedAt: Date.now() };
    this.usedRounds.clear();
    this.loopTask = this._loop()
      .catch(e => { this.lastError = String(e && e.message || e); this.status = 'idle'; this.stopRequested = false; if (!this.disposed) this.log('error', 'loop: ' + this.lastError); })
      .finally(() => { this.loopTask = null; this.updatedAt = Date.now(); });
    return { ok: true, msg: 'Goal Wave bot started' };
  }

  stop() {
    if (this.status !== 'running') return { ok: true, status: this.snapshot().status };
    if (this.stopRequested) return { ok: true, status: this.snapshot().status };
    this.stopRequested = true;
    this.log('system', this.bet
      ? 'Stop requested — active bet settle/cashout hobe, tarpor bondho'
      : 'Stop requested — bondho hocche');
    this.updatedAt = Date.now();
    if (!this.loopTask) { this.status = 'idle'; this.stopRequested = false; }
    return { ok: true, status: this.snapshot().status };
  }

  snapshot() {
    const c = this.client;
    const s = this.settings;
    const st = c ? c.state : { sta: 0, rbd: '', tl: 0, ttl: 0, gs: '', bd: null, mul: 1 };
    const init = Object.assign({}, this.init, (c && c.init) || {});
    const dt = Number(init.dt !== undefined ? init.dt : 30);
    const status = this.status === 'running' && this.stopRequested ? 'stopping' : this.status;
    let aiKey = false;
    try { aiKey = !!(this.engine && typeof this.engine.aiTrader === 'function' && this.engine.aiTrader().hasKey()); } catch (e) { aiKey = false; }
    const stake = this.effectiveStake();
    const cap = maxWaveStep(stake, dt, init.mwm);
    const bet = this.bet;
    const g = parseGs(st.gs);
    const bd = normBd(st.bd);
    const rates = this.laneRates();
    const round = {
      rbd: String(st.rbd || ''),
      sta: Number(st.sta || 0),
      tl: Number(st.tl || 0),
      ttl: Number(st.ttl || 0),
      gs: g ? g.join(',') : '',
      bd: bd || [0, 0, 0],
      crowd: bd ? (bd[0] + bd[1] + bd[2]) : 0,
      tbc: Number(st.tbc || 0),
      tbm: Number(st.tbm || 0),
      laneRates: rates.rates.map(x => Math.round(x * 100)),
      samples: rates.samples,
      bet: bet ? {
        brd: bet.brd, stake: bet.stake, steps: bet.steps, targetStep: bet.targetStep,
        pos: bet.pos, mul: bet.mul, payout: bet.payout, selectedFor: bet.selectedFor
      } : null,
      nextPick: null,
      cashout: bet && bet.steps > 0 ? wavePayout(bet.stake, dt, bet.steps, init.mwm) : 0,
      nextPayout: bet ? wavePayout(bet.stake, dt, bet.steps + 1, init.mwm) : 0
    };
    // preview of what the bot would pick right now for the current open window
    try {
      if (s.side !== 'auto') {
        const fi = laneIndex(s.side);
        round.nextPick = { pos: fi, label: LANES[fi], reason: 'fixed side' };
      } else if (!bet || (bet.selectedFor !== round.rbd && round.sta === 1)) {
        let pos; let why;
        if (s.strategy === 'random') { pos = this.randomPick(); why = 'random'; }
        else if (s.strategy === 'crowd') {
          pos = this.crowdPick(bd);
          if (pos < 0) { pos = this.smartPick(bd); why = 'history (bd nei)'; }
          else why = 'crowd ' + (s.crowd === 'fade' ? 'fade' : 'follow');
        } else { pos = this.smartPick(bd); why = s.crowd !== 'off' && bd && round.crowd > 0 ? ('smart + ' + s.crowd) : 'smart'; }
        round.nextPick = { pos, label: LANES[pos], reason: why };
      }
    } catch (e) { /* preview only */ }
    return {
      ok: true,
      key: this.key,
      site: 'ar',
      game: 'goalwave',
      appid: APP_ID,
      connected: !!(c && c.connected && c.loggedIn),
      status,
      balance: this.balance !== null && this.balance !== undefined ? r2(this.balance) : (c && c.balance !== null ? r2(c.balance) : null),
      init: { im: Number(init.im || 1), am: Number(init.am || 2000), mwm: Number(init.mwm || 200000), dt },
      settings: Object.assign({}, s, { stake, maxStep: cap }),
      round,
      lastBet: this.lastBet,
      stats: Object.assign({}, this.stats),
      history: this.history.slice(0, 25),
      gsHistory: this.gsList.slice(0, 15).map(x => ({ rbd: x.rbd, gs: x.gs })),
      logs: this.logs.slice(-30),
      ai: { hasKey: aiKey, lastReason: this.ai.lastReason, lastModel: this.ai.lastModel, lastAt: this.ai.lastAt, lastError: this.ai.lastError },
      lastError: this.lastError,
      updatedAt: this.updatedAt
    };
  }
}

function parseWaveAi(raw) {
  const txt = String(raw || '').trim();
  if (!txt) return null;
  let obj = null;
  const a = txt.indexOf('{');
  const b = txt.lastIndexOf('}');
  if (a >= 0 && b > a) {
    const slice = txt.slice(a, b + 1);
    try { obj = JSON.parse(slice); } catch (e) { obj = null; }
    if (!obj) {
      try { obj = JSON.parse(slice.replace(/,\s*}/g, '}').replace(/```/g, '')); } catch (e) { obj = null; }
    }
  }
  if (!obj || typeof obj !== 'object') return null;
  const pos = laneIndex(obj.pos !== undefined ? obj.pos : (obj.side !== undefined ? obj.side : obj.lane));
  const target = clampInt(obj.target !== undefined ? obj.target : obj.step, 1, 5);
  return {
    pos: pos >= 0 ? pos : -1,
    target,
    reason: String(obj.reason || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120)
  };
}

class GoalWaveManager {
  constructor() {
    this.sessions = new Map();
  }
  get(engine, key) {
    let s = this.sessions.get(key);
    if (!s || s.engine !== engine) {
      if (s) { try { s.dispose(); } catch (e) { /* ignore */ } }
      s = new GoalWaveSession(key, engine);
      this.sessions.set(key, s);
    }
    return s;
  }
  drop(key) {
    const s = this.sessions.get(key);
    if (!s) return;
    try { s.dispose(); } catch (e) { /* ignore */ }
    this.sessions.delete(key);
  }
  dropAll() {
    for (const k of Array.from(this.sessions.keys())) this.drop(k);
  }
}

module.exports = {
  APP_ID, VERSION, LANES, LANE_NAMES, WAVE_STEP_MUL, DEFAULTS,
  waveMul, wavePayout, maxWaveStep, parseGs, normBd, laneIndex,
  GoalWaveClient, GoalWaveSession, GoalWaveManager
};
