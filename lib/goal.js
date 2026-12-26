// language: JavaScript, file: lib/goal.js, target: BDT Game TB_Chess Goal (appid 105, wss://qpapi.tbgameloader.com)
// FairSimple mines-style grid: rows=3/4/5, columns=4/7/10, goals=1..rows-1 per column, dt=3% fee.
// Bot opens columns one by one (cmd 93 ope:1 row) and cashes out (ope:2) at the planned step.
'use strict';
const { encodeFrame, decodeFrame } = require('./tbg');
const { getProxyDispatcher } = require('./net');

const APP_ID = 105;
const VERSION = '1.2.0';
const CELL_ROWS = [3, 4, 5];
const CELL_COLS = [4, 7, 10];
const DEFAULTS = {
  strategy: 'ai', stake: 1,
  field: 0, goals: 0, steps: 0,
  crowd: 'off', // off | follow (trend: repeat last round safe rows) | fade (mirror: last round goal rows)
  stopLoss: 0, stopProfit: 0, maxRounds: 0,
  fast: true
};
const FAST_GAP_MS = 120;
const SLOW_GAP_MS = 900;

const ERRORS = {
  '-1': 'socket timeout',
  9: 'not logged in',
  18: 'wrong command parameter',
  33: 'not enough balance / cooldown (2s)',
  45: 'user not exist',
  46: 'server maintenance',
  60: 'kicked / login error',
  67: 'bet amount out of range',
  81: 'check seed error',
  83: 'bet does not exist or already settled',
  86: 'cashout before any open / max bets',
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
  if (Number(code) > 0) return 'Goal error ' + code + (fallback ? ' · ' + fallback : '');
  return fallback || 'Goal request failed';
}

// Same math as Common.getGoalMultiple(bet, dt, opened, GoalCount, rows, cols) — 2-decimal floor.
function goalMultiple(dt, opened, goals, rows, cols) {
  const o = Number(opened);
  const g = Number(goals);
  const r = Number(rows);
  const c = Number(cols);
  if (!(o > 0) || !(r > 0) || !(c > 0) || !(g > 0) || g >= r) return 0;
  const h = Math.min(c, Math.max(1, o));
  return Math.pow(r / (r - g), h) * ((1000 - (Number(dt) || 0)) / 1000);
}
function goalPayout(bet, dt, opened, goals, rows, cols) {
  if (!(Number(opened) > 0)) return 0;
  const mult = goalMultiple(dt, opened, goals, rows, cols);
  const raw = Number(bet) * mult;
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.floor(parseFloat((raw * 100).toPrecision(12))) / 100;
}

// ---------- WebSocket client (same framing as lib/tbg.js) ----------
class GoalClient {
  constructor(opts = {}) {
    this.getGameUrl = opts.getGameUrl || null;
    this.onBalance = opts.onBalance || (() => {});
    this.onPushError = opts.onPushError || (() => {});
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

      const init = await this.request(91, { app_id: this.appid, game_id: this.appid }, 9000);
      if (init.error) throw new Error('init: ' + errText(init.error, init.msg));
      this.applyInit(init);
      await this.request(5, {}, 6000).catch(() => null);
      this.lastError = '';
      return true;
    } catch (e) {
      this.lastError = String(e && e.message ? e.message : e);
      this._cleanupSocket();
      return false;
    }
  }

  applyInit(r) {
    const i = r || {};
    if (i.im !== undefined) this.init.im = Number(i.im);
    if (i.am !== undefined) this.init.am = Number(i.am);
    if (i.mwm !== undefined) this.init.mwm = Number(i.mwm);
    if (i.dt !== undefined) this.init.dt = Number(i.dt);
    if (i.balance !== undefined && i.balance !== null) this.setBalance(i.balance, false);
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
    // unsolicited pushes: 51 balance change, 60 kick, 69 maintenance, 50 server restart
    if (j.cmd === 51 && j.balance !== undefined && j.balance !== null) {
      this.setBalance(j.balance, true);
    } else if (j.cmd === 60 || j.cmd === 69 || j.cmd === 50) {
      this.onPushError('push ' + j.cmd + ': ' + errText(j.error || j.cmd, j.msg || ''));
    }
  }
}

// ---------- per-account Goal bot session ----------
class GoalSession {
  constructor(key, engine) {
    this.key = key;
    this.engine = engine;
    this.client = null;
    this.status = 'idle'; // idle | running (stopRequested true => stopping)
    this.stopRequested = false;
    this.disposed = false;
    this.settings = Object.assign({}, DEFAULTS);
    this.init = { im: 1, am: 2000, mwm: 200000, dt: 30 };
    this.balance = null;
    this.round = null;
    this.lastRound = null;
    this.stats = { rounds: 0, wins: 0, losses: 0, pnl: 0, startBalance: 0, startedAt: 0 };
    this.history = []; // own settled rounds, newest first
    this.replay = [];  // server replay list (cmd 103), newest first
    this.logs = [];
    this.ai = { lastReason: '', lastModel: '', lastAt: 0, lastError: '' };
    this.lastError = '';
    this.updatedAt = Date.now();
    this.loopTask = null;
  }

  log(level, msg) {
    this.logs.push({ at: Date.now(), level, msg: String(msg || '').slice(0, 240) });
    if (this.logs.length > 120) this.logs.splice(0, this.logs.length - 120);
    this.updatedAt = Date.now();
  }

  ensureClient() {
    if (!this.engine || typeof this.engine.webCall !== 'function') throw new Error('Login required');
    if (!this.client) {
      this.client = new GoalClient({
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
        onPushError: msg => {
          this.lastError = msg;
          this.log('error', msg);
        }
      });
    }
    return this.client;
  }

  async connect() {
    try {
      const c = this.ensureClient();
      const ok = await c.connect();
      if (!ok) {
        this.lastError = c.lastError || 'Goal connect failed';
        this.log('error', this.lastError);
        return { ok: false, msg: this.lastError };
      }
      this.applyClientState(c);
      await this.refreshReplay();
      if (!this.logs.length || !this.logs.some(l => l.msg.indexOf('Goal connected') >= 0 && Date.now() - l.at < 3000)) {
        this.log('system', 'Goal connected · wallet ' + (c.balance != null ? c.balance : '?') + ' · im ' + c.init.im + ' · am ' + c.init.am + ' · fee ' + (Number(c.init.dt) / 10) + '%');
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
    if (c.init) this.init = Object.assign({}, c.init);
  }

  async refreshReplay() {
    const c = this.client;
    if (!c || !c.connected || !c.loggedIn) return;
    const r = await c.request(103, { app_id: APP_ID, game_id: APP_ID, page: 1, limit: 20 });
    if (r.error || !Array.isArray(r.list)) return;
    this.replay = r.list.map(x => {
      let bs = {};
      try { bs = JSON.parse(x.bs || '{}') || {}; } catch (e) { bs = {}; }
      return {
        bid: String(x.bid || ''), at: (Number(x.time) || 0) * 1000,
        bet: Number(x.bet) || 0, pnl: r2(x.win), won: Number(x.win) > 0,
        goals: Number(bs.mine_count) || 0, field: Number(bs.field) || 0,
        auto: !!bs.auto, seq: Array.isArray(bs.sp_array) ? bs.sp_array.map(Number) : [],
        finish: null, source: 'replay'
      };
    }).filter(x => x.goals > 0);
    this.updatedAt = Date.now();
  }

  close() {
    if (this.status === 'running' || this.stopRequested) return; // never drop socket mid-round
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
    }
    if (i.stake !== undefined) {
      const v = Number(i.stake);
      if (Number.isFinite(v) && v > 0) s.stake = Math.max(0.01, r2(v));
    }
    if (i.field !== undefined) s.field = clampInt(i.field, 0, 3);
    if (i.goals !== undefined) s.goals = clampInt(i.goals, 0, 4);
    if (i.steps !== undefined) s.steps = clampInt(i.steps, 0, 10);
    if (i.crowd !== undefined) {
      const cw = String(i.crowd || '').toLowerCase();
      if (cw === 'follow' || cw === 'trend' || cw === 'more' || cw === 'same') s.crowd = 'follow';
      else if (cw === 'fade' || cw === 'mirror' || cw === 'biporit' || cw === 'reverse' || cw === 'opposite') s.crowd = 'fade';
      else s.crowd = 'off';
    }
    if (i.stopLoss !== undefined) {
      const v = Number(i.stopLoss);
      if (Number.isFinite(v) && v >= 0) s.stopLoss = r2(v);
    }
    if (i.stopProfit !== undefined) {
      const v = Number(i.stopProfit);
      if (Number.isFinite(v) && v >= 0) s.stopProfit = r2(v);
    }
    if (i.maxRounds !== undefined) s.maxRounds = clampInt(i.maxRounds, 0, 100000);
    if (i.fast !== undefined) s.fast = !!i.fast;
    this.updatedAt = Date.now();
    return this.snapshot();
  }

  // ---------- strategies ----------
  recentRounds(limit = 20) {
    const own = this.history.map(h => Object.assign({ source: 'own' }, h));
    const seen = new Set(own.map(h => h.brd || h.at));
    const rep = this.replay.filter(x => !seen.has(x.bid)).map(x => {
      const field = (x.field >= 1 && x.field <= 3) ? x.field : 0;
      const rows = field ? CELL_ROWS[field - 1] : 0;
      const goals = rows ? clampInt(x.goals, 1, rows - 1) : (x.goals || 1);
      return {
        at: x.at, field, rows, cols: field ? CELL_COLS[field - 1] : 0,
        goals, steps: Math.max(1, x.seq.length || 1), targetSteps: Math.max(1, x.seq.length || 1),
        stake: x.bet, pnl: x.pnl, won: x.won, seq: x.seq, finish: null, reason: 'replay'
      };
    });
    return own.concat(rep).sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, limit);
  }

  randomPlan() {
    const field = 1 + Math.floor(Math.random() * 3);
    const rows = CELL_ROWS[field - 1];
    const cols = CELL_COLS[field - 1];
    const goals = 1 + Math.floor(Math.random() * (rows - 1));
    const steps = 1 + Math.floor(Math.random() * cols);
    const seq = Array.from({ length: steps }, () => Math.floor(Math.random() * rows));
    return { field, rows, cols, goals, steps, seq, reason: 'random' };
  }

  // Row safety table per column from recent finish arrays (1 = goal hit, 0 = safe).
  rowSafety(field, rows, steps) {
    const rounds = this.history.filter(h => h.field === field && Array.isArray(h.finish)).slice(0, 15);
    const table = [];
    for (let c = 0; c < steps; c++) {
      const counts = new Array(rows).fill(0);
      let samples = 0;
      for (const h of rounds) {
        const col = h.finish && h.finish[c];
        if (!col) continue;
        samples += 1;
        for (let r = 0; r < rows; r++) {
          const cell = Array.isArray(col) ? col[r] : (typeof col === 'string' ? col[r] : '0');
          if (cell === 1 || cell === '1' || cell === true) counts[r] += 1;
        }
      }
      table.push({ counts, samples });
    }
    return table;
  }

  smartRows(field, rows, steps, last) {
    const seq = [];
    // follow a winning path: repeat the winner's row sequence when the field matches
    if (last && last.won && last.field === field && Array.isArray(last.seq) && last.seq.length) {
      for (let c = 0; c < steps; c++) seq.push(clampInt(last.seq[c % last.seq.length], 0, rows - 1));
      return seq;
    }
    const safety = this.rowSafety(field, rows, steps);
    const seed = (this.stats.rounds + 1 + this.history.length) % rows;
    for (let c = 0; c < steps; c++) {
      const info = safety[c] || { counts: new Array(rows).fill(0), samples: 0 };
      let best = 0;
      let bestScore = -Infinity;
      for (let r = 0; r < rows; r++) {
        const hitRate = info.samples > 0 ? info.counts[r] / info.samples : 0.5;
        // lower recent goal-hit rate wins; tiny rotation tie-break so rows are not always identical
        const score = (1 - hitRate) + (((r + c * 2 + seed) % rows) * 0.001);
        if (score > bestScore) { bestScore = score; best = r; }
      }
      seq.push(best);
    }
    return seq;
  }

  // Crowd/trend follow vs mirror from the last resolved board in this field.
  // finish[c] is a column string like "010" where "1" = goal hit, "0" = safe row.
  // follow = repeat the row that was safe last round in each column (trend continue);
  // fade   = mirror: pick the row that was a goal last round (biporit).
  crowdRows(field, rows, steps, mode) {
    const last = this.history.find(h => h.field === field && h.goals > 0 && Array.isArray(h.finish) && h.finish.length) || null;
    const seed = (this.stats.rounds + 1 + this.history.length) % rows;
    const safety = this.rowSafety(field, rows, steps);
    const seq = [];
    for (let c = 0; c < steps; c++) {
      const colRaw = last && (Array.isArray(last.finish) ? last.finish[c] : null);
      const col = colRaw == null ? '' : (typeof colRaw === 'string' ? colRaw : colRaw.map(x => (x === 1 || x === '1' || x === true) ? '1' : '0').join(''));
      let pick = -1;
      if (col) {
        if (mode === 'follow') {
          // repeat the row we picked last round if it stayed safe; else first safe row of that column
          const lastSeq = Array.isArray(last.seq) ? last.seq : [];
          const prev = lastSeq[c] != null ? clampInt(lastSeq[c], 0, rows - 1) : -1;
          if (prev >= 0 && col[prev] === '0') pick = prev;
          else { for (let r = 0; r < rows; r++) { if (col[r] === '0') { pick = r; break; } } }
        } else {
          // mirror: move to the row that was a goal last round (first goal row, rotated tie-break)
          const goals = [];
          for (let r = 0; r < rows; r++) if (col[r] === '1') goals.push(r);
          if (goals.length) pick = goals[(this.stats.rounds + c) % goals.length];
        }
      }
      if (pick < 0) {
        const info = safety[c] || { counts: new Array(rows).fill(0), samples: 0 };
        let bestScore = -Infinity;
        for (let r = 0; r < rows; r++) {
          const hitRate = info.samples > 0 ? info.counts[r] / info.samples : 0.5;
          const score = (1 - hitRate) + (((r + c * 2 + seed) % rows) * 0.001);
          if (score > bestScore) { bestScore = score; pick = r; }
        }
      }
      seq.push(clampInt(pick, 0, rows - 1));
    }
    return seq;
  }

  smartPlan() {
    const hist = this.recentRounds(20);
    const last = hist[0] || null;
    let field = (last && last.field >= 1 && last.field <= 3) ? last.field : 1;
    let goals = last && last.goals ? last.goals : 1;
    let steps = last && (last.targetSteps || last.steps) ? (last.targetSteps || last.steps) : 2;
    let reason = 'smart-follow';
    if (last) {
      if (last.won) {
        reason = 'smart-follow: repeat winning setup';
        if (Math.random() < 0.30) steps += 1;
      } else {
        reason = 'smart-follow: cut risk after loss';
        goals = Math.max(1, goals - 1);
        steps = Math.max(1, Math.min(steps, 3));
        field = (field % 3) + 1;
      }
    }
    const rows = CELL_ROWS[field - 1];
    const cols = CELL_COLS[field - 1];
    goals = clampInt(goals, 1, rows - 1);
    steps = clampInt(steps, 1, cols);
    const seq = this.smartRows(field, rows, steps, last && last.field === field ? last : null);
    return { field, rows, cols, goals, steps, seq, reason };
  }

  async aiPlan() {
    let ai = null;
    try { ai = this.engine && typeof this.engine.aiTrader === 'function' ? this.engine.aiTrader() : null; } catch (e) { ai = null; }
    if (!ai || !ai.hasKey()) { this.ai.lastError = 'no api key'; return null; }
    const hist = this.recentRounds(12);
    const histTxt = hist.length
      ? hist.map(h => `${h.won ? 'WIN' : 'LOSS'} f${h.field || '?'} g${h.goals} steps${h.steps} pnl ${Number(h.pnl || 0).toFixed(2)}`).join('\n')
      : 'no rounds yet';
    const pnl = Number(this.stats.pnl || 0);
    const bal = Number(this.balance || 0);
    const stake = this.effectiveStake();
    const lines = [];
    for (let f = 1; f <= 3; f++) {
      const rows = CELL_ROWS[f - 1], cols = CELL_COLS[f - 1];
      for (let g = 1; g <= rows - 1; g++) {
        const per = rows / (rows - g);
        const ok = (1000 - Number(this.init.dt || 30)) / 1000;
        lines.push(`field=${f} (rows ${rows}, cols ${cols}) goals=${g} → ${per.toFixed(2)}x/step, 3-step ${goalMultiple(this.init.dt, 3, g, rows, cols).toFixed(2)}x, safe-chance/step ${(((rows - g) / rows) * 100).toFixed(1)}%`);
      }
    }
    const prompt = [
      'You are choosing the next round setup for a "Goal" grid game (mines-style).',
      'Rules: each column hides `goals` goal cells among `rows` rows. You pick one row per column (`seq`), the bot opens columns one by one then cashes out after `steps` columns.',
      'Multiplier after k safe opens = (rows/(rows-goals))^k * 0.97 (dt=30 fee). Any goal hit loses the stake.',
      'Pick a setup balancing safety and growth. Lower goals and fewer steps = safer; higher goals/more steps = higher variance.',
      `Wallet: ${bal.toFixed(2)} · stake: ${stake.toFixed(2)} · session P&L: ${pnl.toFixed(2)} · stopLoss: ${this.settings.stopLoss} · stopProfit: ${this.settings.stopProfit}`,
      'Trend mode: ' + (this.settings.crowd === 'follow' ? 'FOLLOW last round safe rows (trend continue)' : (this.settings.crowd === 'fade' ? 'MIRROR last round goal rows (biporit)' : 'off (choose rows by recent safety)')) +
        ' · fixed steps: ' + (this.settings.steps > 0 ? this.settings.steps : 'auto'),
      'Options:\n' + lines.join('\n'),
      'Recent rounds (newest first):\n' + histTxt,
      'Reply STRICT JSON only: {"field":1-3,"goals":1..rows-1,"steps":1..cols,"seq":[row index for each step, 0-based],"reason":"short Banglish line max 10 words"}'
    ].join('\n');

    const models = Array.isArray(ai.models) && ai.models.length ? ai.models.slice(0, 3) : [];
    if (!models.length) { this.ai.lastError = 'no model'; return null; }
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
          const parsed = parseGoalAi(r.text);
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
    const im = Number(this.init.im || 1);
    const am = Number(this.init.am || 2000);
    let stake = r2(this.settings.stake || im);
    if (!(stake > 0)) stake = im;
    if (stake < im) stake = im;
    if (stake > am) stake = am;
    return r2(stake);
  }

  applyOverrides(plan) {
    const s = this.settings;
    if (s.field >= 1 && s.field <= 3 && s.field !== plan.field) {
      plan.field = s.field;
      plan.rows = CELL_ROWS[plan.field - 1];
      plan.cols = CELL_COLS[plan.field - 1];
      plan.goals = clampInt(plan.goals, 1, plan.rows - 1);
      plan.steps = clampInt(plan.steps, 1, plan.cols);
      plan.seq = this.smartRows(plan.field, plan.rows, plan.steps, null);
      plan.reason += ' +fixed field';
    }
    if (s.goals > 0) {
      plan.goals = clampInt(s.goals, 1, plan.rows - 1);
      plan.reason += ' +fixed goals';
    }
    if (s.steps > 0) {
      plan.steps = clampInt(s.steps, 1, plan.cols);
      plan.reason += ' +fixed steps';
    }
    if (s.crowd === 'follow' || s.crowd === 'fade') {
      // trend follow / mirror override always wins over AI/random/smart row picks
      plan.seq = this.crowdRows(plan.field, plan.rows, plan.steps, s.crowd);
      plan.reason += s.crowd === 'follow' ? ' +trend follow' : ' +trend mirror (biporit)';
    }
    plan.seq = plan.seq.slice(0, plan.steps).map(v => clampInt(v, 0, plan.rows - 1));
    while (plan.seq.length < plan.steps) plan.seq.push(Math.floor(Math.random() * plan.rows));
    plan.reason = plan.reason.slice(0, 160);
    return plan;
  }

  async pickPlan() {
    const strat = this.settings.strategy;
    let plan;
    if (strat === 'random') plan = this.randomPlan();
    else if (strat === 'smart') plan = this.smartPlan();
    else {
      const ap = await this.aiPlan();
      if (ap) {
        const field = clampInt(ap.field, 1, 3);
        const rows = CELL_ROWS[field - 1], cols = CELL_COLS[field - 1];
        const goals = clampInt(ap.goals, 1, rows - 1);
        const steps = clampInt(ap.steps, 1, cols);
        let seq = Array.isArray(ap.seq) ? ap.seq.map(v => clampInt(v, 0, rows - 1)) : [];
        if (seq.length < steps) {
          const fill = this.smartRows(field, rows, steps, null);
          while (seq.length < steps) seq.push(fill[seq.length]);
        }
        plan = { field, rows, cols, goals, steps, seq: seq.slice(0, steps), reason: 'AI: ' + (ap.reason || 'global read') };
      } else {
        plan = this.smartPlan();
        plan.reason = 'AI fallback (' + (this.ai.lastError || 'no key') + ') → ' + plan.reason;
      }
    }
    return this.applyOverrides(plan);
  }

  // ---------- one round ----------
  async playRound() {
    if (this.stopRequested || this.disposed) return null;
    const c = this.client;
    if (!c || !c.connected || !c.loggedIn) {
      const cr = await this.connect();
      if (!cr.ok) throw new Error(cr.msg || 'Goal not connected');
    }
    const init = Object.assign({}, this.init, c.init || {});
    const stake = this.effectiveStake();
    const balBefore = Number(c.balance !== null && c.balance !== undefined ? c.balance : (this.balance || 0));
    if (balBefore < stake) throw new Error('Balance kom — stake ' + stake + ' taka, wallet ' + balBefore);

    const plan = await this.pickPlan();
    if (this.stopRequested || this.disposed) return null;

    const startRes = await c.request(92, {
      app_id: APP_ID, game_id: APP_ID,
      auto: false, bet_money: stake, mine_count: plan.goals, field: plan.field
    }, 10000);
    if (startRes.error) throw new Error('start: ' + errText(startRes.error, startRes.msg));
    if (startRes.dt !== undefined) init.dt = Number(startRes.dt);
    if (startRes.im !== undefined) init.im = Number(startRes.im);
    if (startRes.am !== undefined) init.am = Number(startRes.am);
    if (startRes.balance !== undefined && startRes.balance !== null) c.setBalance(startRes.balance);
    this.balance = c.balance !== null ? c.balance : this.balance;

    const dt = Number(init.dt !== undefined ? init.dt : 30);
    const brd = String(startRes.brd || '');
    let over = !!startRes.is_over;
    let rm = Number(startRes.rm || 0);
    let pm = Number(startRes.pm || 0);
    let finish = Array.isArray(startRes.finish_array) ? startRes.finish_array.map(col => Array.isArray(col) ? col.slice() : col) : [];
    const picked = [];
    const targetSteps = plan.steps;

    this.round = {
      brd, field: plan.field, rows: plan.rows, cols: plan.cols, goals: plan.goals,
      stake, opened: 0, targetSteps, picked: [], seq: plan.seq.slice(),
      mult: 0, cashout: 0, nextCashout: goalPayout(stake, dt, 1, plan.goals, plan.rows, plan.cols),
      isOver: over, rm, pm, dt, reason: plan.reason, startedAt: Date.now(),
      finish: finish.map(col => (Array.isArray(col) ? col.join('') : String(col)))
    };
    this.updatedAt = Date.now();
    this.log('trade', 'Goal round start · field ' + plan.field + ' (' + plan.rows + 'x' + plan.cols + ') · goals ' + plan.goals + ' · steps ' + plan.steps + ' · stake ' + stake + ' · ' + plan.reason);

    let opeFailed = false;
    if (!over) {
      for (let step = 0; step < targetSteps; step++) {
        const row = plan.seq[step];
        const r = await c.request(93, { app_id: APP_ID, game_id: APP_ID, brd, ope: 1, index: row }, 10000);
        if (r.error) {
          opeFailed = true;
          this.lastError = 'open ' + (step + 1) + ': ' + errText(r.error, r.msg);
          this.log('error', this.lastError);
          if (r.balance !== undefined && r.balance !== null) c.setBalance(r.balance);
          break;
        }
        picked.push(row);
        if (r.balance !== undefined && r.balance !== null) c.setBalance(r.balance);
        if (r.dt !== undefined) init.dt = Number(r.dt);
        if (Array.isArray(r.finish_array) && r.finish_array.length) {
          finish = finish.concat(r.finish_array.map(col => Array.isArray(col) ? col.slice() : col));
        }
        const opened = picked.length;
        const curDt = Number(init.dt !== undefined ? init.dt : dt);
        this.round.picked = picked.slice();
        this.round.opened = opened;
        this.round.isOver = !!r.is_over;
        this.round.mult = goalMultiple(curDt, opened, plan.goals, plan.rows, plan.cols);
        this.round.cashout = opened >= 1 ? goalPayout(stake, curDt, opened, plan.goals, plan.rows, plan.cols) : 0;
        this.round.nextCashout = opened < plan.cols ? goalPayout(stake, curDt, opened + 1, plan.goals, plan.rows, plan.cols) : 0;
        this.round.finish = finish.map(col => (Array.isArray(col) ? col.join('') : String(col)));
        this.round.rm = Number(r.rm || 0);
        this.round.pm = Number(r.pm || 0);
        this.updatedAt = Date.now();
        if (r.is_over) {
          over = true;
          rm = Number(r.rm || 0);
          pm = Number(r.pm || 0);
          break;
        }
      }

      if (!over && picked.length > 0 && !opeFailed) {
        const r = await c.request(93, { app_id: APP_ID, game_id: APP_ID, brd, ope: 2 }, 10000);
        if (r.error) {
          this.lastError = 'cashout: ' + errText(r.error, r.msg);
          this.log('error', this.lastError);
          if (r.balance !== undefined && r.balance !== null) c.setBalance(r.balance);
        } else {
          over = true;
          rm = Number(r.rm || 0);
          pm = Number(r.pm || 0);
          if (Array.isArray(r.finish_array) && r.finish_array.length) {
            finish = finish.concat(r.finish_array.map(col => Array.isArray(col) ? col.slice() : col));
          }
          if (r.balance !== undefined && r.balance !== null) c.setBalance(r.balance);
        }
      }
    }

    // settle accounting: prefer real wallet delta, fall back to returned rm - stake
    let balAfter = c.balance;
    if ((balAfter === null || balAfter === undefined) || opeFailed) {
      const b = await c.request(4, {}, 6000);
      if (b && b.balance !== undefined && b.balance !== null) { c.setBalance(b.balance); balAfter = c.balance; }
    }
    if (balAfter === null || balAfter === undefined) balAfter = balBefore - stake + rm;
    const pnl = r2(Number(balAfter) - balBefore);
    const won = rm > 0 && pnl > 0;
    const roundEnded = over || picked.length > 0;
    const rec = {
      at: Date.now(), brd, field: plan.field, rows: plan.rows, cols: plan.cols,
      goals: plan.goals, steps: picked.length, targetSteps, stake, rm, pm,
      pnl, won, seq: picked.slice(), finish: finish.map(col => (Array.isArray(col) ? col.join('') : String(col))), dt: Number(init.dt !== undefined ? init.dt : dt),
      reason: plan.reason, source: 'own'
    };
    if (roundEnded) {
      this.stats.rounds += 1;
      if (won) this.stats.wins += 1; else this.stats.losses += 1;
      this.stats.pnl = r2(this.stats.pnl + pnl);
      this.history.unshift(rec);
      if (this.history.length > 60) this.history.length = 60;
      this.lastRound = rec;
      this.log(won ? 'win' : 'loss', 'Goal ' + (won ? 'WIN' : 'LOSS') + ' · field ' + plan.field + ' goals ' + plan.goals + ' · opened ' + picked.length + '/' + targetSteps +
        ' · rm ' + r2(rm).toFixed(2) + ' · P&L ' + (pnl >= 0 ? '+' : '') + pnl.toFixed(2) + ' · wallet ' + r2(balAfter).toFixed(2));
    } else if (opeFailed) {
      this.log('error', 'Goal round inconclusive — wallet re-synced');
    }
    this.round = null;
    this.balance = r2(balAfter);
    this.updatedAt = Date.now();
    return rec;
  }

  async _loop() {
    this.log('system', 'Goal bot started · strategy ' + this.settings.strategy + ' · stake ' + this.effectiveStake());
    while (this.status === 'running' && !this.disposed) {
      const s = this.settings;
      if (this.stopRequested) break;
      if (s.stopLoss > 0 && this.stats.pnl <= -Math.abs(s.stopLoss) - 1e-9) { this.log('risk', 'Stop loss hit · P&L ' + this.stats.pnl.toFixed(2)); break; }
      if (s.stopProfit > 0 && this.stats.pnl >= Math.abs(s.stopProfit) - 1e-9) { this.log('risk', 'Take profit hit · P&L ' + this.stats.pnl.toFixed(2)); break; }
      if (s.maxRounds > 0 && this.stats.rounds >= s.maxRounds) { this.log('risk', 'Round limit reached · ' + this.stats.rounds); break; }
      let fatal = false;
      try {
        await this.playRound();
      } catch (e) {
        const msg = String(e && e.message || e);
        this.lastError = msg;
        this.log('error', msg);
        // credential / wallet / rejected start: stop instead of hammering the server
        if (/balance|stake|Login|login|GetGameUrl|user not|start:|not exist|disabled|maintenance/i.test(msg)) fatal = true;
        else await sleep(800);
      }
      if (fatal) break;
      if (this.stopRequested || this.disposed) break;
      if (this.status !== 'running') break;
      await sleep(this.settings.fast !== false ? FAST_GAP_MS : SLOW_GAP_MS);
    }
    this.status = 'idle';
    this.stopRequested = false;
    this.updatedAt = Date.now();
    await this.refreshReplay().catch(() => {});
    if (!this.disposed) {
      this.log('system', 'Goal bot stopped · rounds ' + this.stats.rounds + ' · W/L ' + this.stats.wins + '/' + this.stats.losses + ' · P&L ' + (this.stats.pnl >= 0 ? '+' : '') + this.stats.pnl.toFixed(2));
    }
  }

  async start(input) {
    if (this.status === 'running') return { ok: true, already: true, msg: 'Goal bot already running' };
    if (this.disposed) return { ok: false, msg: 'Session closed' };
    if (input && Object.keys(input).length) this.setSettings(input);
    const cr = await this.connect();
    if (!cr.ok) return { ok: false, msg: cr.msg || 'Goal connect failed' };
    const c = this.client;
    const stake = this.effectiveStake();
    const bal = Number(c.balance !== null && c.balance !== undefined ? c.balance : 0);
    if (bal < stake) return { ok: false, msg: 'Wallet e balance kom — stake ' + stake + ' taka, wallet ' + bal + ' taka' };
    this.status = 'running';
    this.stopRequested = false;
    this.lastError = '';
    this.stats = { rounds: 0, wins: 0, losses: 0, pnl: 0, startBalance: r2(bal), startedAt: Date.now() };
    this.loopTask = this._loop()
      .catch(e => { this.lastError = String(e && e.message || e); this.status = 'idle'; this.stopRequested = false; if (!this.disposed) this.log('error', 'loop: ' + this.lastError); })
      .finally(() => { this.loopTask = null; this.updatedAt = Date.now(); });
    return { ok: true, msg: 'Goal bot started' };
  }

  stop() {
    if (this.status !== 'running') return { ok: true, status: this.snapshot().status };
    if (this.stopRequested) return { ok: true, status: this.snapshot().status };
    this.stopRequested = true;
    this.log('system', 'Stop requested — current round settle hobe, tarpor bondho');
    this.updatedAt = Date.now();
    if (!this.loopTask) { this.status = 'idle'; this.stopRequested = false; }
    return { ok: true, status: this.snapshot().status };
  }

  snapshot() {
    const c = this.client;
    const s = this.settings;
    const init = Object.assign({}, this.init, (c && c.init) || {});
    const dt = Number(init.dt !== undefined ? init.dt : 30);
    const status = this.status === 'running' && this.stopRequested ? 'stopping' : this.status;
    let aiKey = false;
    try { aiKey = !!(this.engine && typeof this.engine.aiTrader === 'function' && this.engine.aiTrader().hasKey()); } catch (e) { aiKey = false; }
    return {
      ok: true,
      key: this.key,
      site: 'ar',
      connected: !!(c && c.connected && c.loggedIn),
      status,
      balance: this.balance !== null && this.balance !== undefined ? r2(this.balance) : (c && c.balance !== null ? r2(c.balance) : null),
      init: { im: Number(init.im || 1), am: Number(init.am || 2000), mwm: Number(init.mwm || 200000), dt },
      settings: Object.assign({}, s, { stake: this.effectiveStake() }),
      round: this.round ? Object.assign({}, this.round) : null,
      lastRound: this.lastRound,
      stats: Object.assign({}, this.stats),
      history: this.history.slice(0, 25),
      replay: this.replay.slice(0, 12),
      logs: this.logs.slice(-30),
      ai: { hasKey: aiKey, lastReason: this.ai.lastReason, lastModel: this.ai.lastModel, lastAt: this.ai.lastAt, lastError: this.ai.lastError },
      lastError: this.lastError,
      updatedAt: this.updatedAt
    };
  }
}

function parseGoalAi(raw) {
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
  const field = clampInt(obj.field, 1, 3);
  const rows = CELL_ROWS[field - 1];
  const goals = clampInt(obj.goals !== undefined ? obj.goals : obj.goal, 1, rows - 1);
  const steps = clampInt(obj.steps !== undefined ? obj.steps : obj.step, 1, CELL_COLS[field - 1]);
  return {
    field, goals, steps,
    seq: Array.isArray(obj.seq) || Array.isArray(obj.rows) ? (obj.seq || obj.rows) : [],
    reason: String(obj.reason || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120)
  };
}

class GoalManager {
  constructor() {
    this.sessions = new Map();
  }
  get(engine, key) {
    let s = this.sessions.get(key);
    if (!s || s.engine !== engine) {
      if (s) { try { s.dispose(); } catch (e) { /* ignore */ } }
      s = new GoalSession(key, engine);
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
  APP_ID, CELL_ROWS, CELL_COLS, DEFAULTS,
  goalMultiple, goalPayout, GoalClient, GoalSession, GoalManager
};
