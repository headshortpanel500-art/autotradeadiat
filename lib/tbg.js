// language: JavaScript, file: lib/tbg.js, target: TB WinGo 902 (game.tbgameloader.com / wss://qpapi.tbgameloader.com)
// Reverse-engineered client: binary frame = magic(8) + keyLen(1) + key + XOR-obfuscated JSON; replies are plain JSON.
'use strict';
const EventEmitter = require('events');
const { getProxyDispatcher } = require('./net');

const MAGIC = [102, 136, 255, 79, 63, 167, 91, 198];
const CMD = {
  PING: 1,
  LOGIN: 2,
  GET_USER_BALANCE: 4,
  GET_MY_GAME_INFO: 5,
  GET_MUL_GAME_SYSTEM_CONFIG: 26,
  GET_INTO_MFG_ROOM: 81,
  SEND_MFG_OPERATION: 83,
  PUSH_MFG_STATUS_CHANGE: 84,
  PUSH_MFG_MUL_CHANGE: 85,
  PUSH_MFG_USER_BET: 86,
  PUSH_MFG_USER_CANCEL_BET: 87,
  PUSH_MFG_PLAYER_CASH_OUT: 88,
  GET_MFG_RESULT_LIST: 95,
  DO_MFG_DISTRIBUTE_OPERATION: 96,
  PUSH_MFG_BET_DATA_CHANGE: 97
};

// WinGo 902 bet slots: 0-9 numbers, 10 Big, 11 Small, 12 Green, 13 Violet, 14 Red.
const SLOT = { BIG: 10, SMALL: 11, GREEN: 12, VIOLET: 13, RED: 14 };

const ERRORS = {
  9: 'not logged in',
  18: 'wrong command parameter',
  33: 'not enough balance',
  45: 'user not exist',
  46: 'server maintenance',
  67: 'bet amount out of range',
  88: 'bet window closed'
};

function colorForNumber(n) {
  const d = Number(n);
  if (!Number.isFinite(d) || d < 0 || d > 9) return '';
  if (d === 0) return 'red,violet';
  if (d === 5) return 'green,violet';
  return d % 2 === 0 ? 'red' : 'green';
}

// Live crowd totals: bd is a 15-slot array (0-9 digits, 10 BIG, 11 SMALL, 12 GREEN, 13 VIOLET, 14 RED).
const BD_LEN = 15;
function blankBd() {
  return new Array(BD_LEN).fill(0);
}
function normalizeBd(arr) {
  const out = blankBd();
  if (Array.isArray(arr)) {
    for (let i = 0; i < BD_LEN && i < arr.length; i++) out[i] = r2(arr[i]);
  }
  return out;
}
// Picks can arrive as [10,11], "10,11", a JSON string, or {bet_data:[{bp:[...]}]}.
function parsePicks(raw) {
  if (Array.isArray(raw)) return raw.map(Number).filter(n => Number.isFinite(n));
  if (typeof raw === 'number' && Number.isFinite(raw)) return [raw];
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return [];
    if (s[0] === '[' || s[0] === '{') {
      try { return parsePicks(JSON.parse(s)); } catch (e) { /* plain csv fallback */ }
    }
    return s.split(/[^0-9]+/).filter(Boolean).map(Number).filter(n => Number.isFinite(n));
  }
  if (raw && Array.isArray(raw.bet_data)) {
    const out = [];
    for (const b of raw.bet_data) {
      if (b && Array.isArray(b.bp)) for (const v of b.bp) out.push(Number(v));
    }
    return out.filter(n => Number.isFinite(n));
  }
  return [];
}
// One bettor entry: push 86 / room sbl objects {ud,bx,un,bm,gs} or ctl strings "ud;bx;un;pd;bm;gs".
function normBet(raw, fromCtl) {
  if (raw === null || raw === undefined) return null;
  if (fromCtl) {
    const o = String(raw).split(';');
    if (o.length < 2) return null;
    return { ud: String(o[0] || ''), bx: String(o[1] || ''), un: String(o[2] || ''), bm: r2(o[4] || 0), picks: parsePicks(o[5] || '') };
  }
  let b = raw;
  if (typeof b === 'string') {
    try { b = JSON.parse(b); } catch (e) { return null; }
  }
  if (!b || typeof b !== 'object') return null;
  const rawPicks = b.gs !== undefined && b.gs !== null && b.gs !== '' ? b.gs : b.bet_data;
  return {
    ud: String(b.ud !== undefined ? b.ud : (b.uid !== undefined ? b.uid : '')),
    bx: b.bx !== undefined && b.bx !== null ? String(b.bx) : '',
    un: String(b.un || ''),
    bm: r2(b.bm || 0),
    picks: parsePicks(rawPicks)
  };
}

function obfuscate(buf, key) {
  let a = 0;
  for (let n = 0; n < buf.length; n++) {
    if (n & 1) {
      a += key[a] + n;
      a %= key.length;
      buf[n] = (~(buf[n] ^ key[a])) & 0xff;
    }
  }
  return buf;
}

function encodeFrame(obj) {
  const keyLen = 4 + Math.floor(Math.random() * 6); // 4..9
  const key = [];
  for (let i = 0; i < keyLen; i++) key.push(33 + Math.floor(Math.random() * 96));
  const payload = obfuscate(Buffer.from(JSON.stringify(obj), 'utf8'), key);
  return Buffer.concat([Buffer.from(MAGIC), Buffer.from([keyLen]), Buffer.from(key), payload]);
}

function decodeFrame(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (buf.length > 10 && MAGIC.every((b, i) => buf[i] === b)) {
    const keyLen = buf[8];
    if (keyLen >= 4 && keyLen <= 9 && buf.length > 9 + keyLen) {
      const key = buf.slice(9, 9 + keyLen);
      const payload = buf.slice(9 + keyLen);
      let a = 0;
      for (let n = 0; n < payload.length; n++) {
        if (n & 1) {
          a += key[a] + n;
          a %= keyLen;
          payload[n] = (~(payload[n] ^ key[a])) & 0xff;
        }
      }
      return payload.toString('utf8');
    }
  }
  return buf.toString('utf8');
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;

class TbgClient extends EventEmitter {
  // getGameUrl: async () => ({ url, appid, token, wsBase }) — must mint a fresh single-use token each call.
  constructor(opts = {}) {
    super();
    this.getGameUrl = opts.getGameUrl || null;
    this.appid = Number(opts.appid || 902);
    this.ws = null;
    this.ses = 1;
    this.pending = new Map();
    this.connected = false;
    this.loggedIn = false;
    this.ready = false;
    this.uid = 0;
    this.userName = '';
    this.balance = null;
    this.room = null;
    this.configId = 1;
    this.round = this.blankRound();
    this.bets = []; // current-round bettor entries (push 86 / ctl) for per-side player counts
    this.results = [];
    this.cashouts = new Map();
    this.resultAt = new Map();
    this.closed = false;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.watchdog = null;
    this.lastRxAt = 0;
    this.lastError = '';
    this.connectAttempt = 0;
    this._connectPromise = null;
    this._connecting = false;
  }

  blankRound() {
    return {
      rbd: '', sta: 0, tl: 0, ttl: 0, im: 1, am: 2500, dt: 30, mc: 30, gs: '',
      at: 0, bettingStartAt: 0, bettingEndAt: 0, resultAt: 0, tbm: 0, tbc: 0, bd: blankBd()
    };
  }

  // ---------- connection ----------
  async connect() {
    if (this._connecting) return this._connectPromise;
    if (this.ws && this.connected) return true;
    this._connecting = true;
    this._connectPromise = this._connect().finally(() => { this._connecting = false; });
    return this._connectPromise;
  }

  async _connect() {
    if (!this.getGameUrl) { this._fail('no game URL provider'); return false; }
    let info;
    try {
      info = await this.getGameUrl();
    } catch (e) {
      this._fail('game url: ' + (e.message || e));
      return false;
    }
    if (!info || !info.url) { this._fail('game url unavailable'); return false; }

    const token = info.token;
    const wsBase = info.wsBase || '';
    if (!wsBase) { this._fail('ws endpoint missing'); return false; }
    this.appid = Number(info.appid || this.appid) || 902;
    this.token = token;
    this.closed = false;

    try {
      // game socket exits through SITE_PROXY too when a relay is configured
      const dispatcher = getProxyDispatcher();
      const ws = dispatcher
        ? new (require('undici').WebSocket)(wsBase, { dispatcher })
        : new WebSocket(wsBase);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('ws open timeout')), 12000);
        ws.onopen = () => { clearTimeout(t); resolve(); };
        ws.onerror = ev => { clearTimeout(t); reject(new Error('ws error ' + (ev && ev.message ? ev.message : ''))); };
      });
    } catch (e) {
      this._fail('socket: ' + (e.message || e));
      this._scheduleReconnect();
      return false;
    }

    this.connected = true;
    this.lastRxAt = Date.now();
    this.connectAttempt = 0;
    this.ws.onmessage = ev => this._onFrame(ev.data);
    this.ws.onclose = () => this._onClose('closed');
    this.ws.onerror = () => { /* close follows */ };
    this.emit('open');
    this._startWatchdog();

    try {
      await this._login();
    } catch (e) {
      this._fail('login: ' + (e.message || e));
      this._scheduleReconnect();
      return false;
    }
    return true;
  }

  async _login() {
    const r = await this.request(CMD.LOGIN, { app_id: this.appid, token: this.token, version: '1.2.0' }, 10000);
    if (r.error) throw new Error('login error ' + r.error + ' (' + (ERRORS[r.error] || '?') + ')');
    if (r.balance !== undefined && r.balance !== null) this.balance = r2(r.balance);
    this.uid = Number(r.uid || 0);
    this.userName = String(r.user_name || '');
    this.loggedIn = true;
    this.emit('login', { balance: this.balance, uid: this.uid, userName: this.userName });

    const cfg = await this.request(CMD.GET_MUL_GAME_SYSTEM_CONFIG, { app_id: this.appid }, 8000);
    const room = (cfg.room_list || [])[0];
    if (!room) throw new Error('no room in system config');
    this.room = {
      room_id: room.room_id,
      worker_id: room.worker_id,
      worker_type: room.worker_type,
      config_id: Number(room.config_id || 1)
    };
    this.configId = this.room.config_id;
    await this.request(CMD.GET_MY_GAME_INFO, {}, 6000).catch(() => null);
    const join = await this.request(CMD.GET_INTO_MFG_ROOM, {
      app_id: this.appid,
      room_id: this.room.room_id,
      worker_id: this.room.worker_id,
      worker_type: this.room.worker_type
    }, 10000);
    if (join.error) throw new Error('join room error ' + join.error);
    this._applyRoomInit(join);
    this.ready = true;
    this.emit('ready', this.getState());
    this.getHistory(20).catch(() => null);
    this._startPing();
  }

  disconnect() {
    this.closed = true;
    this.ready = false;
    this.connected = false;
    this.loggedIn = false;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = null; }
    for (const [, p] of this.pending) { try { p.reject(new Error('disconnected')); } catch (e) { /* ignore */ } }
    this.pending.clear();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try { ws.onopen = null; ws.onmessage = null; ws.onclose = null; ws.onerror = null; } catch (e) { /* ignore */ }
      try { ws.close(); } catch (e) { /* ignore */ }
    }
  }

  _fail(msg) {
    this.lastError = String(msg || 'error');
    this.emit('error', this.lastError);
  }

  _onClose(reason) {
    this.connected = false;
    this.ready = false;
    this.loggedIn = false;
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    this.emit('close', reason);
    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return;
    this.connectAttempt += 1;
    const delay = Math.min(30000, 2000 * 2 ** Math.min(this.connectAttempt - 1, 4));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closed) this.connect().catch(() => { /* retried by watchdog */ });
    }, delay);
  }

  _startPing() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (!this.connected) return;
      this._send(CMD.PING, {}).catch(() => { /* server may not answer pings */ });
    }, 10000);
  }

  _startWatchdog() {
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = setInterval(() => {
      if (!this.connected) return;
      if (Date.now() - this.lastRxAt > 45000) {
        this._fail('no data for 45s, reconnecting');
        try { this.ws && this.ws.close(); } catch (e) { /* ignore */ }
      }
    }, 5000);
  }

  // ---------- framing / requests ----------
  _send(cmd, payload) {
    return new Promise((resolve, reject) => {
      if (!this.ws || !this.connected) return reject(new Error('socket not connected'));
      this.ses = this.ses >= 9999 ? 1 : this.ses + 1;
      const obj = Object.assign({ cmd, ses: this.ses }, payload || {});
      const id = this.ses;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('timeout cmd ' + cmd));
      }, 12000);
      this.pending.set(id, {
        resolve: v => { clearTimeout(timer); resolve(v); },
        reject: e => { clearTimeout(timer); reject(e); }
      });
      try {
        this.ws.send(encodeFrame(obj));
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(e);
      }
    });
  }

  request(cmd, payload, timeout) {
    return this._send(cmd, payload).then(r => r).catch(e => ({ error: -1, errorText: String(e.message || e) }));
  }

  _onFrame(data) {
    this.lastRxAt = Date.now();
    let txt = '';
    try {
      txt = typeof data === 'string' ? data : decodeFrame(data);
    } catch (e) {
      return;
    }
    let j = null;
    try { j = JSON.parse(txt); } catch (e) { return; }
    if (!j || j.cmd === undefined) return;

    if (j.ses && this.pending.has(j.ses)) {
      const p = this.pending.get(j.ses);
      this.pending.delete(j.ses);
      p.resolve(j);
      return;
    }
    this._onPush(j);
  }

  _rbdMatch(jrbd) {
    if (jrbd === undefined || jrbd === null || jrbd === '') return true;
    const a = String(jrbd), b = String(this.round.rbd || '');
    if (!b) return false;
    return a === b || a.slice(-b.length) === b || b.slice(-a.length) === a;
  }

  _setBets(raw, fromCtl) {
    const out = [];
    const seen = new Set();
    const list = fromCtl ? String(raw || '').split('=') : (Array.isArray(raw) ? raw : []);
    for (const item of list) {
      const b = normBet(item, fromCtl);
      if (!b) continue;
      const key = b.ud + '|' + b.bx + '|' + b.picks.join(',');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(b);
    }
    this.bets = out;
  }

  _addBet(b) {
    if (!b) return;
    if (b.bx !== '') {
      const idx = this.bets.findIndex(x => String(x.ud || '') === String(b.ud || '') && String(x.bx || '') === String(b.bx || ''));
      if (idx >= 0) { this.bets[idx] = b; return; }
    }
    this.bets.push(b);
    if (this.bets.length > 2000) this.bets.splice(0, this.bets.length - 2000);
  }

  _onPush(j) {
    const now = Date.now();
    if (j.cmd === CMD.PUSH_MFG_STATUS_CHANGE) {
      const prevRbd = this.round.rbd;
      const round = this.round;
      const rbdNext = j.rbd !== undefined && j.rbd !== null && j.rbd !== '' ? String(j.rbd) : '';
      const isNewRound = !!rbdNext && rbdNext !== prevRbd;
      if (isNewRound) {
        round.rbd = rbdNext;
        round.gs = '';
        round.resultAt = 0;
        round.bettingStartAt = now;
        round.tbm = 0;
        round.tbc = 0;
        round.bd = blankBd();
        this.bets = [];
        const tl = Number(j.tl || j.ttl || 25);
        round.tl = tl;
        round.ttl = Number(j.ttl || tl);
        round.bettingEndAt = now + tl * 1000;
      } else if (j.tl !== undefined) {
        round.tl = Number(j.tl);
      }
      round.sta = Number(j.sta !== undefined ? j.sta : round.sta) || 0;
      round.at = now;
      if (j.im !== undefined) round.im = Number(j.im);
      if (j.am !== undefined) round.am = Number(j.am);
      if (j.dt !== undefined) round.dt = Number(j.dt);
      if (j.mc !== undefined) round.mc = Number(j.mc);
      if (j.tbm !== undefined) round.tbm = Number(j.tbm);
      if (j.tbc !== undefined) round.tbc = Number(j.tbc);
      if (Array.isArray(j.bd)) round.bd = normalizeBd(j.bd);
      if (Array.isArray(j.sbl)) this._setBets(j.sbl, false);
      if (typeof j.ctl === 'string' && j.ctl) this._setBets(j.ctl, true);
      if (round.sta === 2 && j.gs !== undefined) {
        round.gs = String(j.gs);
        round.resultAt = now;
        this._recordResult(round.rbd, round.gs, now);
        this.emit('result', { rbd: round.rbd, number: Number(round.gs), color: colorForNumber(round.gs), at: now });
      }
      if (round.sta === 1 && isNewRound) {
        this.emit('round', { rbd: round.rbd, tl: round.tl, im: round.im, am: round.am });
      }
      this.emit('status', { sta: round.sta, rbd: round.rbd, tl: round.tl });
      this.emit('betdata', this.getSideStats());
      return;
    }
    if (j.cmd === CMD.PUSH_MFG_PLAYER_CASH_OUT) {
      const short = String(j.rbd || '');
      const key = short + '|' + Number(j.bx || 0);
      const rec = {
        rbd: short, bx: Number(j.bx || 0), ret: j.rm === '' || j.rm === null || j.rm === undefined ? 0 : Number(j.rm),
        mul: j.mul || '', at: now
      };
      this.cashouts.set(key, rec);
      this.emit('cashout', rec);
      return;
    }
    if (j.cmd === CMD.PUSH_MFG_BET_DATA_CHANGE) {
      if (this._rbdMatch(j.rbd)) {
        if (j.tbm !== undefined) this.round.tbm = Number(j.tbm);
        if (j.tbc !== undefined) this.round.tbc = Number(j.tbc);
        if (Array.isArray(j.bd)) this.round.bd = normalizeBd(j.bd);
        if (typeof j.ctl === 'string' && j.ctl) this._setBets(j.ctl, true);
        this.emit('betdata', this.getSideStats());
      }
      return;
    }
    if (j.cmd === CMD.PUSH_MFG_USER_BET) {
      if (this._rbdMatch(j.rbd)) {
        const b = normBet(j, false);
        if (b) {
          this._addBet(b);
          this.emit('betdata', this.getSideStats());
        }
      }
      return;
    }
    if (j.cmd === CMD.PUSH_MFG_USER_CANCEL_BET) {
      if (this._rbdMatch(j.rbd) && j.bx !== undefined && j.bx !== null) {
        const bx = String(j.bx);
        const ud = j.ud !== undefined ? String(j.ud) : '';
        this.bets = this.bets.filter(x => !(String(x.bx || '') === bx && (!ud || String(x.ud || '') === ud)));
        this.emit('betdata', this.getSideStats());
      }
      return;
    }
  }

  _applyRoomInit(j) {
    const now = Date.now();
    this.round = this.blankRound();
    const round = this.round;
    round.rbd = String(j.rbd || '');
    round.sta = Number(j.sta || 0);
    round.im = Number(j.im || 1);
    round.am = Number(j.am || 2500);
    round.dt = Number(j.dt || 30);
    round.mc = Number(j.mc || 30);
    round.gs = j.gs !== undefined ? String(j.gs) : '';
    round.at = now;
    round.tl = Number(j.tl || 0);
    round.ttl = Number(j.ttl || 0);
    round.tbm = Number(j.tbm || 0);
    round.tbc = Number(j.tbc || 0);
    round.bd = normalizeBd(j.bd);
    this.bets = [];
    if (Array.isArray(j.sbl)) this._setBets(j.sbl, false);
    if (typeof j.ctl === 'string' && j.ctl) this._setBets(j.ctl, true);
    if (round.sta === 1) {
      round.bettingStartAt = now;
      round.bettingEndAt = now + (round.tl || 25) * 1000;
    } else if (round.sta === 2) {
      round.resultAt = now;
      if (round.gs) this._recordResult(round.rbd, round.gs, now);
    }
    if (Array.isArray(j.bl)) this.round.myBets = j.bl;
  }

  _recordResult(rbd, gs, at) {
    const issue = String(rbd || '');
    if (!issue) return;
    const number = gs === '' || gs === null || gs === undefined ? null : String(gs);
    if (number === null) return;
    this.resultAt.set(issue, at || Date.now());
    const row = { issueNumber: issue, number, color: colorForNumber(number), premium: number };
    const idx = this.results.findIndex(x => String(x.issueNumber) === issue);
    if (idx >= 0) this.results[idx] = row; else this.results.unshift(row);
    this.results.sort((a, b) => Number(b.issueNumber) - Number(a.issueNumber));
    if (this.results.length > 30) this.results.length = 30;
  }

  // ---------- public API ----------
  getState() {
    const round = this.round;
    return {
      connected: this.connected,
      ready: this.ready,
      loggedIn: this.loggedIn,
      balance: this.balance,
      uid: this.uid,
      userName: this.userName,
      roomId: this.room ? this.room.room_id : '',
      lastError: this.lastError,
      round: this.getRound(),
      totals: this.getSideStats(),
      results: this.results.slice(0, 24)
    };
  }

  // Live crowd totals per side: money from bd[] and player count from the round bettor list.
  getSideStats() {
    const bd = normalizeBd(this.round.bd);
    const bets = Array.isArray(this.bets) ? this.bets : [];
    const who = b => (b.ud !== '' && b.ud !== undefined ? 'u' + b.ud : (b.bx !== '' ? 'b' + b.bx : ''));
    const usersFor = slot => {
      const s = new Set();
      for (let i = 0; i < bets.length; i++) {
        const b = bets[i];
        if (!b || !Array.isArray(b.picks) || !b.picks.includes(slot)) continue;
        s.add(who(b) || ('i' + i));
      }
      return s.size;
    };
    const side = (slot, key) => ({ key, amount: r2(bd[slot]), players: usersFor(slot) });
    const sumBd = r2(bd.reduce((a, v) => a + (Number(v) || 0), 0));
    const totalPlayers = new Set(bets.map((b, i) => who(b) || ('i' + i))).size;
    return {
      at: Date.now(),
      rbd: this.round.rbd,
      totalBets: Number(this.round.tbc || 0),
      totalAmount: this.round.tbm > 0 ? r2(this.round.tbm) : sumBd,
      totalPlayers,
      big: side(SLOT.BIG, 'big'),
      small: side(SLOT.SMALL, 'small'),
      green: side(SLOT.GREEN, 'green'),
      violet: side(SLOT.VIOLET, 'violet'),
      red: side(SLOT.RED, 'red')
    };
  }

  getRound() {
    const r = this.round;
    if (!r.rbd) return null;
    return {
      rbd: r.rbd,
      sta: r.sta,
      tl: r.tl,
      ttl: r.ttl,
      im: r.im,
      am: r.am,
      dt: r.dt,
      gs: r.gs,
      bettingStartAt: r.bettingStartAt,
      bettingEndAt: r.bettingEndAt,
      resultAt: r.resultAt,
      tbm: r.tbm,
      tbc: r.tbc,
      bd: normalizeBd(r.bd)
    };
  }

  getResults() {
    return this.results.slice(0, 24);
  }

  resultFor(rbd) {
    const issue = String(rbd || '');
    const row = this.results.find(x => String(x.issueNumber) === issue);
    if (!row) return null;
    return { issueNumber: row.issueNumber, number: Number(row.number), color: row.color, at: this.resultAt.get(issue) || 0 };
  }

  getCashout(rbd, bx) {
    const full = String(rbd || '');
    const suffix = full.slice(-5);
    return this.cashouts.get(suffix + '|' + Number(bx || 0)) || this.cashouts.get(full + '|' + Number(bx || 0)) || null;
  }

  noteBalance(v) {
    const n = Number(v);
    if (Number.isFinite(n)) this.balance = r2(n);
  }

  async placeBet(slots, amount) {
    if (!this.ready) return { ok: false, msg: 'not in room' };
    const r = this.round;
    if (r.sta !== 1) return { ok: false, msg: 'betting closed' };
    if (Date.now() > r.bettingEndAt - 500) return { ok: false, msg: 'betting closed' };
    const amt = r2(amount);
    if (!(amt >= r.im && amt <= r.am)) return { ok: false, msg: 'bet amount ' + amt + ' outside ' + r.im + '..' + r.am };
    const bet = await this.request(CMD.DO_MFG_DISTRIBUTE_OPERATION, {
      room_id: this.room.room_id,
      room_record_id: r.rbd,
      game_id: this.appid,
      ope_type: 0,
      bet_data: [{ bp: slots, bm: amt }]
    }, 12000);
    if (bet.error) {
      return { ok: false, error: bet.error, msg: ERRORS[bet.error] || ('error ' + bet.error) };
    }
    if (bet.balance !== undefined) this.balance = r2(bet.balance);
    return { ok: true, bx: Number(bet.bx || 0), brd: bet.brd || '', balance: this.balance, rbd: r.rbd };
  }

  async getHistory(count = 20) {
    const r = await this.request(CMD.GET_MFG_RESULT_LIST, {
      app_id: this.appid, game_id: this.appid, config_id: this.configId || 1, count
    }, 8000);
    if (r.error || !Array.isArray(r.list)) return [];
    const rows = [];
    for (const raw of r.list) {
      let o = raw;
      if (typeof raw === 'string') {
        try { o = JSON.parse(raw); } catch (e) { continue; }
      }
      if (!o || !o.rbd) continue;
      rows.push({ issueNumber: String(o.rbd), number: String(o.gs), color: colorForNumber(o.gs), premium: String(o.gs) });
    }
    for (const row of rows) this._recordResult(row.issueNumber, row.number, this.resultAt.get(row.issueNumber) || Date.now());
    return rows;
  }
}

module.exports = { TbgClient, CMD, SLOT, ERRORS, colorForNumber, encodeFrame, decodeFrame };
