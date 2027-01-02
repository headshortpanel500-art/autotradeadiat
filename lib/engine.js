// language: JavaScript, file: lib/engine.js — HGNICE profile mirror + WinGo 30s auto-trader engine
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');
const { SaasClient } = require('./saas');
const { HgniceClient, siteClient, SITES, resolveAvatarUrl } = require('./hgnice');
const { TbgClient, SLOT } = require('./tbg');
const { AviatorClient, RISK_PROFILES, normalizeRisk } = require('./aviator');
const { QuotexClient, normPeriod, nextFixedExpiry } = require('./quotex');
const { GeminiTrader, sideLabel: aiSideLabel } = require('./ai');
const tg = require('./telegram');
const db = require('./db');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const GAME = 'WinGo_30S';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const money = n => '৳' + (Number(n) || 0).toFixed(2);
const normSite = s => (s === 'dkwin' ? 'dkwin' : (s === 'amarclub' ? 'amarclub' : (s === 'bgd88' ? 'bgd88' : (s === 'quotex' ? 'quotex' : 'ar'))));
const QX_SITE_NAME = 'Quotex';

// Quotex Call/Put side for voice commands and forced trades
function pickQxSide(side) {
  const s = String(side || '').trim().toLowerCase();
  if (s === 'call' || s === 'up' || s === 'buy' || s === 'green' || s === 'bull' || s === 'bullish') {
    return { side: 'call', label: 'CALL', playType: 'CallPut', betContent: 'CallPut_Call' };
  }
  if (s === 'put' || s === 'down' || s === 'sell' || s === 'red' || s === 'bear' || s === 'bearish') {
    return { side: 'put', label: 'PUT', playType: 'CallPut', betContent: 'CallPut_Put' };
  }
  return null;
}

// Quotex durations copy the site's period options (5s..4h) plus any custom seconds, and fixed-time
// expiry (HH:MM Asia/Dhaka). Risk modes tune the AI strategy: normal skips weak setups like before,
// mid lowers the bar a little, high never holds back (no chop wait, no skip).
const QX_DURATION_PRESETS = [5, 10, 15, 30, 60, 120, 180, 300, 600, 900, 1800, 3600, 14400];
const QX_RISK = {
  normal: { key: 'normal', label: 'NORMAL', minChance: 55, chopWait: true, skipDisabled: false, note: 'skips weak setups' },
  mid: { key: 'mid', label: 'MID', minChance: 45, chopWait: true, skipDisabled: false, note: 'takes a little more risk' },
  high: { key: 'high', label: 'HIGH', minChance: 1, chopWait: false, skipDisabled: true, note: 'no holding back' }
};
function normalizeQxDuration(v) {
  let n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < 1) return 60;
  if (n === 3) return 3; // legacy fast request; retried at 5s
  return Math.max(5, Math.min(14400, n));
}
function normalizeQxRisk(v) {
  const r = String(v || '').trim().toLowerCase();
  return (r === 'mid' || r === 'high') ? r : 'normal';
}
function normalizeFixedTime(v) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || '').trim());
  if (!m) return '';
  const hh = Number(m[1]), mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return '';
  return String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0');
}
function qxDurationLabel(sec) {
  const n = Math.round(Number(sec) || 0);
  if (n <= 0) return '—';
  if (n < 60) return n + 's';
  const h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60), s = n % 60;
  const parts = [];
  if (h) parts.push(h + 'h');
  if (m) parts.push(m + 'm');
  if (s) parts.push(s + 's');
  return parts.join(' ') || (n + 's');
}
function qxExpiryLabel(s) {
  const st = s || {};
  if (st.qxTimeMode === 'fixed' && st.qxFixedTime) return 'fixed ' + st.qxFixedTime + ' (Dhaka)';
  return qxDurationLabel(normalizeQxDuration(st.qxDuration));
}

// Quotex markets list: raw `instruments/list` rows are positional arrays
// [id, symbol, name, category, digits, payout, ..., is_otc, ..., is_active, ...].
// Normalize to a small object the side market list can render, with a static fallback.
const QX_FALLBACK_ASSETS = [
  { symbol: 'EURUSD_otc', name: 'EUR/USD (OTC)', category: 'currency', payout: 0, otc: true, active: true },
  { symbol: 'GBPUSD_otc', name: 'GBP/USD (OTC)', category: 'currency', payout: 0, otc: true, active: true },
  { symbol: 'USDJPY_otc', name: 'USD/JPY (OTC)', category: 'currency', payout: 0, otc: true, active: true },
  { symbol: 'AUDUSD_otc', name: 'AUD/USD (OTC)', category: 'currency', payout: 0, otc: true, active: true },
  { symbol: 'USDCAD_otc', name: 'USD/CAD (OTC)', category: 'currency', payout: 0, otc: true, active: true },
  { symbol: 'NZDUSD_otc', name: 'NZD/USD (OTC)', category: 'currency', payout: 0, otc: true, active: true },
  { symbol: 'EURGBP_otc', name: 'EUR/GBP (OTC)', category: 'currency', payout: 0, otc: true, active: true },
  { symbol: 'BTCUSD_otc', name: 'BTC/USD (OTC)', category: 'cryptocurrency', payout: 0, otc: true, active: true }
];
function normalizeQxInstruments(list) {
  const out = [];
  const seen = new Set();
  for (const row of (Array.isArray(list) ? list : [])) {
    if (!Array.isArray(row) || row.length < 3) continue;
    const symbol = String(row[1] || '').trim();
    if (!symbol || seen.has(symbol)) continue;
    seen.add(symbol);
    const name = String(row[2] || symbol).trim();
    const category = String(row[3] || '').trim();
    let payout = Number(row[5]);
    if (!Number.isFinite(payout) || payout <= 0) payout = Number(row[18] || row[19] || 0);
    if (!Number.isFinite(payout) || payout <= 0) payout = 0;
    const otc = Number(row[9]) === 1 || /_otc$/i.test(symbol);
    out.push({ symbol, name, category, payout: Math.round(payout), otc, active: row[14] !== false });
  }
  return out;
}

function emptyState() {
  return {
    status: 'stopped',
    stopReason: '',
    settings: { provider: 'tb902', amount: 1, avAmount: 10, avRisk: 'mid', avTarget: 2, mode: 'bigsmall', strategy: 'smart', tbLeadMs: 1500, demoMode: false, aiVoice: true, aiKey: '', aiModel: '', stopLoss: 5, stopProfit: 5, qxAsset: 'EURUSD_otc', qxDuration: 60, qxTimeMode: 'timer', qxFixedTime: '', qxRisk: 'normal', qxDemo: true },
    session: { id: '', startedAt: 0, startBalance: 0, rounds: 0, wins: 0, losses: 0, staked: 0, pnl: 0, peakPnl: 0, bestStreak: 0, streak: 0, lossStreak: 0, awaitingTrend: false, guardSince: 0, chopSince: 0, chopProbe: false, stopReason: '', nextStake: 0, nextSide: '', oneShot: false },
    current: { issueNumber: '', startTime: 0, endTime: 0, remainSec: 0, phase: 'WAITING' },
    results: [],
    trades: [],
    logs: [],
    profile: null,
    vip: null,
    wallets: { main: 0, play: 0, buckets: [], updatedAt: 0 },
    demo: { balance: 1000, updatedAt: 0 },
    transactions: [],
    aviator: {
      connected: false, ready: false, stage: 3, stageName: 'WAITING', roundId: 0,
      multiplier: 1, crashX: 0, timeLeft: 0, balance: null, amount: null, target: null,
      activeBet: null, lastRound: null, history: [], lastError: ''
    },
    quotex: {
      connected: false, ready: false, demo: true, asset: 'EURUSD_otc', duration: 60,
      timeMode: 'timer', fixedTime: '', risk: 'normal', fixedNext: 0,
      payout: 0, price: 0, demoBalance: 0, liveBalance: 0, lastError: '', session: null
    },
    updatedAt: 0
  };
}

// RED / GREEN side of a settled draw. Violet is never a trade side: digit 0 is RED+VIOLET → RED,
// digit 5 is GREEN+VIOLET → GREEN, all other even digits RED, odd digits GREEN. The digit is
// authoritative so a draw whose color string is only "violet" still resolves to its real color.
function colorSideFromResult(res) {
  if (!res) return null;
  const rawN = res.number;
  const n = Number(rawN);
  if (rawN !== null && rawN !== undefined && rawN !== '' && Number.isFinite(n) && n >= 0 && n <= 9) {
    return n % 2 === 0
      ? { playType: 'Color', side: 'Red', betContent: 'Color_Red', label: 'RED' }
      : { playType: 'Color', side: 'Green', betContent: 'Color_Green', label: 'GREEN' };
  }
  const c = String(res.color || '').toLowerCase();
  if (c.includes('green')) return { playType: 'Color', side: 'Green', betContent: 'Color_Green', label: 'GREEN' };
  if (c.includes('red')) return { playType: 'Color', side: 'Red', betContent: 'Color_Red', label: 'RED' };
  return null;
}

// Map a settled draw (public history row) to the side the market just showed in the active family.
function sideFromResult(res, mode) {
  if (!res || res.number === null || res.number === undefined || res.number === '') return null;
  if (mode === 'color') return colorSideFromResult(res);
  const n = Number(res.number);
  if (!Number.isFinite(n)) return null;
  return n >= 5
    ? { playType: 'BigSmall', side: 'Big', betContent: 'BigSmall_Big', label: 'BIG' }
    : { playType: 'BigSmall', side: 'Small', betContent: 'BigSmall_Small', label: 'SMALL' };
}

// Exact wager side for a voice command ("small a trade nao", "red e dao").
function pickForSide(side) {
  const s = String(side || '').trim().toLowerCase();
  if (s === 'big') return { playType: 'BigSmall', side: 'Big', betContent: 'BigSmall_Big', label: 'BIG' };
  if (s === 'small') return { playType: 'BigSmall', side: 'Small', betContent: 'BigSmall_Small', label: 'SMALL' };
  if (s === 'red') return { playType: 'Color', side: 'Red', betContent: 'Color_Red', label: 'RED' };
  if (s === 'green') return { playType: 'Color', side: 'Green', betContent: 'Color_Green', label: 'GREEN' };
  return null;
}

// Less-money crowd strategy (WinGo 902): trade the side carrying LESS money at the final call.
// BIG/SMALL compares bd[10] vs bd[11]; RED/GREEN compares bd[14] vs bd[12] (violet has no direct side).
function lessMoneyPick(stats, mode) {
  if (!stats) return null;
  const color = mode === 'color';
  const a = color ? stats.green : stats.big;
  const b = color ? stats.red : stats.small;
  if (!a || !b) return null;
  const aa = r2(a.amount || 0);
  const bb = r2(b.amount || 0);
  if (aa === bb) return null;
  const lowFirst = aa < bb;
  const low = lowFirst ? a : b;
  const high = lowFirst ? b : a;
  const pick = color
    ? (lowFirst
      ? { playType: 'Color', side: 'Green', betContent: 'Color_Green', label: 'GREEN' }
      : { playType: 'Color', side: 'Red', betContent: 'Color_Red', label: 'RED' })
    : (lowFirst
      ? { playType: 'BigSmall', side: 'Big', betContent: 'BigSmall_Big', label: 'BIG' }
      : { playType: 'BigSmall', side: 'Small', betContent: 'BigSmall_Small', label: 'SMALL' });
  return { pick, amount: aa < bb ? aa : bb, otherAmount: aa < bb ? bb : aa, players: Number(low.players || 0) };
}

// Doubling ladder: each consecutive loss doubles the stake — 1x, 2x, 4x, 8x, 16x, 32x, 64x...
// (base ৳2 => 2, 4, 8, 16, 32, 64...). Smart follow pauses at the zigzag guard after 5 straight
// losses until a trend confirms, then resumes at the next doubled step. Random side has no guard:
// pure doubling every round. A win resets to 1x.
const MAX_DOUBLE_STEPS = 12; // safety cap: 4096x
// ADIAT NOVA STAGE: the adiat-ai HTML page computes the per-period BIG/SMALL signal and posts it to
// /api/nova/signal. The HTML owns the stage ladder (win -> stage 1 / 1x reset, loss -> next stage
// 2x -> 4x -> 8x -> 16x -> 32x); the engine trades exactly that signal at that stage multiplier.
const NOVA_LADDER = ['1x', '2x', '4x', '8x', '16x', '32x', '64x', '128x', '256x', '512x', '1024x', '2048x', '4096x'];
const NOVA_MULT = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, 4096];
const NOVA_MAX_STAGE = NOVA_LADDER.length; // 13 steps: 1x -> ... -> 64x -> 128x -> ... -> 4096x
const NOVA_SIGNAL_MAX_AGE_MS = 120000;
function novaAmountFor(sig, base) {
  const stageNo = Math.max(1, Math.min(NOVA_MAX_STAGE, Number(sig && sig.stage) || 1));
  let m = Number(String((sig && sig.mult) || '').replace(/x$/i, ''));
  if (!Number.isFinite(m) || m < 1) m = NOVA_MULT[stageNo - 1] || 1;
  m = Math.min(NOVA_MULT[NOVA_MULT.length - 1], Math.max(1, m));
  return { stage: stageNo, mult: m, amount: r2((Number(base) || 1) * m) };
}
// Nova loses NEVER drop toward 1x: the stage is engine-tracked from its own settled trades
// (win -> stage 1 / 1x, loss -> next double up to 4096x). A newer HTML stage can only raise it,
// and only when the engine has no newer win of its own. A reloaded HTML (localStorage reset to 1x)
// can therefore never pull a losing streak back down to 1x.
function novaStageIndex(sig, ses) {
  const engineIdx = Math.max(0, Math.min(NOVA_LADDER.length - 1, Number((ses && ses.lossStreak) || 0)));
  const htmlIdx = sig && sig.source !== 'auto' ? Math.max(0, Math.min(NOVA_LADDER.length - 1, (Number(sig.stage) || 1) - 1)) : 0;
  const freshSession = Number((ses && ses.rounds) || 0) === 0;
  if (engineIdx > 0) return Math.max(engineIdx, htmlIdx);
  return freshSession ? Math.max(engineIdx, htmlIdx) : engineIdx;
}
function novaPickOf(sig) {
  const t = String((sig && sig.signal) || '').toUpperCase();
  if (t === 'BIG' || t === 'SMALL' || t === 'RED' || t === 'GREEN') return pickForSide(t);
  return null;
}
// Same BIG/SMALL rule as the adiat-ai HTML (DRAGON PULSE / NEURAL REVERSE, newest result first):
// last 3 all same -> follow it, otherwise reverse the last result. Used when the HTML page is not open
// so the board still trades every period; a live HTML signal (with its localStorage stage) always wins.
function novaPredictSize(nums) {
  const last = (Array.isArray(nums) ? nums : []).slice(0, 3).map(n => (Number(n) >= 5 ? 'BIG' : 'SMALL'));
  if (!last.length) return null;
  if (last.length === 3 && last[0] === last[1] && last[1] === last[2]) return last[0];
  return last[0] === 'BIG' ? 'SMALL' : 'BIG';
}
const GUARD_AFTER_LOSSES = 5; // smart follow stands aside once this many bets in a row have lost
const GUARD_MAX_WAIT_MS = 5 * 60 * 1000; // smart guard auto-resumes after 5 minutes even if no trend confirmed
// AI trade: after 4 consecutive losses the analyst pauses for a 3-minute market review, then
// resumes trading once the market is normal (a side repeats). Never sits out all day at 45%.
const AI_ANALYSIS_AFTER_LOSSES = 4;
const AI_ANALYSIS_PAUSE_MS = 3 * 60 * 1000;
function ladderMultiplier(lossStreak) {
  const ls = Math.max(0, Number(lossStreak || 0));
  return 2 ** Math.min(ls, MAX_DOUBLE_STEPS);
}

// Choppy / zigzag market: the settled draws keep flipping sides (BIG SMALL BIG SMALL ...) with almost
// no repeat, so following the last result just bets the opposite of the pattern every round and
// bleeds. When the sequence is alternating and no trend is confirmed, the AI stands aside for a while
// instead of forcing a bet against the pattern, then resumes once a side repeats or the wait expires.
const CHOP_MIN_SAMPLES = 6;   // need at least 6 settled sides before calling a sequence choppy
const CHOP_FLIP_RATE = 0.75;  // 75%+ of adjacent pairs flipping = strict alternation, no trend
const CHOP_WAIT_MS = 90 * 1000; // stand aside for 90s (or until a side repeats) then take one probe read
function zigzagInfo(results, mode) {
  const list = (Array.isArray(results) ? results : []).slice(0, 8);
  const sides = [];
  for (const r of list) {
    const p = sideFromResult(r, mode);
    if (p) sides.push(p.side);
  }
  if (sides.length < CHOP_MIN_SAMPLES) {
    return { choppy: false, sides, flipRate: 0, flips: 0, pairs: 0, confirmed: false };
  }
  let flips = 0;
  for (let i = 1; i < sides.length; i++) if (sides[i] !== sides[i - 1]) flips++;
  const pairs = sides.length - 1;
  const flipRate = pairs > 0 ? flips / pairs : 0;
  // two newest settled draws on the same side = trend confirmed, never a chop wait
  const confirmed = sides[0] === sides[1];
  return { choppy: flipRate >= CHOP_FLIP_RATE && !confirmed, sides, flipRate: r2(flipRate), flips, pairs, confirmed };
}

// Same chop logic for Quotex candles: the last closed candles alternate UP/DOWN with no repeat.
function qxZigzagInfo(candles) {
  const list = (Array.isArray(candles) ? candles : []).slice(0, 9);
  // newest candle is usually still forming — judge with the closed ones
  const closed = list.slice(0, Math.max(0, list.length - 1)).slice(0, 8);
  const sides = [];
  for (const c of closed) {
    if (!c) continue;
    if (Number(c.c) > Number(c.o)) sides.push('CALL');
    else if (Number(c.c) < Number(c.o)) sides.push('PUT');
    else sides.push('FLAT');
  }
  if (sides.length < CHOP_MIN_SAMPLES) {
    return { choppy: false, sides, flipRate: 0, flips: 0, pairs: 0, confirmed: false };
  }
  let flips = 0;
  for (let i = 1; i < sides.length; i++) if (sides[i] !== sides[i - 1]) flips++;
  const pairs = sides.length - 1;
  const flipRate = pairs > 0 ? flips / pairs : 0;
  const confirmed = sides[0] === sides[1] && sides[0] !== 'FLAT';
  return { choppy: flipRate >= CHOP_FLIP_RATE && !confirmed, sides, flipRate: r2(flipRate), flips, pairs, confirmed };
}

// Random side is a fresh independent coin flip every round: never reads results, trends,
// loss streak or guard state, so it can never pause or follow a zigzag pattern.
function randomSide(mode) {
  const first = crypto.randomInt(0, 2) === 0;
  return mode === 'color'
    ? (first
      ? { playType: 'Color', side: 'Red', betContent: 'Color_Red', label: 'RED' }
      : { playType: 'Color', side: 'Green', betContent: 'Color_Green', label: 'GREEN' })
    : (first
      ? { playType: 'BigSmall', side: 'Big', betContent: 'BigSmall_Big', label: 'BIG' }
      : { playType: 'BigSmall', side: 'Small', betContent: 'BigSmall_Small', label: 'SMALL' });
}

// Pure decision step for one round. results = settled draws, newest first; previousIssue = last finished issue.
// Returns { action:'skip' } | { action:'bet', pick, multiplier, amount, resume? }
function planBet(settings, session, results, previousIssue, strategyOverride) {
  const s = settings || {};
  const ses = session || {};
  const base = Number(s.amount || 1);
  const list = Array.isArray(results) ? results : [];
  const last = list[0] && (!previousIssue || String(list[0].issueNumber) === String(previousIssue)) ? list[0] : null;
  const ls = Math.max(0, Number(ses.lossStreak || 0));
  const strategy = strategyOverride || s.strategy || 'smart';

  if (strategy === 'random') {
    // Random side: pure per-round coin flip. No results gate, no trend check, no zigzag guard,
    // no waiting — every eligible round gets an independent random side at the doubled ladder step.
    const multiplier = ladderMultiplier(ls);
    return { action: 'bet', pick: randomSide(s.mode), multiplier, amount: r2(base * multiplier) };
  }
  if (strategy === 'less') {
    // Less-money crowd strategy is WinGo 902 only: the engine decides inside maybePlaceBetTb at the
    // final call using the live bd[] totals, never from settled history.
    return { action: 'skip', why: 'less-tb902-only' };
  }
  if (strategy === 'nova') {
    // NOVA stage is decided inside maybePlaceBet / maybePlaceBetTb from the adiat-ai HTML signal feed.
    return { action: 'skip', why: 'nova-signal-only' };
  }

  const analyzing = strategy === 'smart' && !!ses.awaitingTrend;

  if (analyzing) {
    // SMART FOLLOW ZIGZAG GUARD: after 5 straight losses stand aside until either
    //   (a) two identical results confirm the trend (market fully right), or
    //   (b) 5 minutes have passed since the guard armed,
    // then resume following at the next doubled step (never back to 1x).
    // Random side never enters this branch.
    const since = Number(ses.guardSince || 0);
    const timedOut = since > 0 && Date.now() - since >= GUARD_MAX_WAIT_MS;
    const a = last ? sideFromResult(last, s.mode) : null;
    const prev = list[1];
    const b = prev ? sideFromResult(prev, s.mode) : null;
    if (a && b && a.side === b.side) {
      const m = ladderMultiplier(ls);
      return { action: 'bet', pick: a, multiplier: m, amount: r2(base * m), resume: true, resumeWhy: 'trend' };
    }
    if (timedOut && a) {
      const m = ladderMultiplier(ls);
      return { action: 'bet', pick: a, multiplier: m, amount: r2(base * m), resume: true, resumeWhy: 'timeout' };
    }
    if (!a) return { action: 'skip', why: 'waiting-results' };
    return { action: 'skip', why: 'analyzing' };
  }

  let pick;
  if (strategy === 'smart') {
    if (!last) return { action: 'skip', why: 'waiting-results' };
    pick = sideFromResult(last, s.mode);
    if (!pick) return { action: 'skip', why: 'ambiguous' };
  } else {
    pick = randomSide(s.mode);
  }
  const multiplier = ladderMultiplier(ls);
  return { action: 'bet', pick, multiplier, amount: r2(base * multiplier) };
}

class Engine extends EventEmitter {
  constructor(key = '') {
    super();
    // one Engine per account key ("site:phone") — every logged-in user trades independently
    this.key = String(key || '');
    this.rekey(this.key);
    this.state = emptyState();
    this.config = { phone: '', password: '', site: 'ar' };
    this.web = siteClient('ar');
    this.saas = new SaasClient('');
    this.tbg = null;
    this.timer = null;
    this.ticking = false;
    this.webLoading = false;
    this.attemptedIssues = new Set();
    this.lastBalAt = 0;
    this.lastWebAt = 0;
    this.lastResTry = 0;
    this.lastEmit = 0;
    this.cloudTimer = null;
    this.cloudPending = null;
    this.lastTbTry = 0;
    this.lastTbErr = 0;
    this.loggingIn = false;
    this.sessionSeq = 1;
    this.ai = null;
    this.aiCache = { key: '', plan: null, at: 0 };
    this.aiWarned = false;
    this.aiVoice = { seq: 0, line: '', at: 0, kind: '', issue: '' };
    this.aiVoiceBusy = false;
    this.pendingStake = 0;
    this.pendingSide = '';
    this.tgMilestone = 0;
    this.novaSignals = new Map(); // market ('30S' | '1M') -> latest HTML nova signal
    this.novaWarnIssue = '';
    this.tbLateTimer = null;
    this.tbLateRbd = '';
    this.av = null;
    this.lastAvTry = 0;
    this.lastAvErr = 0;
    this.lastAvErrMsg = '';
    this.authLost = false;
    this.authLostReason = '';
    this.resumeAfterLogin = false;
    this.qx = null;
    this.lastQxTry = 0;
    this.lastQxListReq = 0;
    this.qxErrAt = 0;
  }

  rekey(key) {
    this.key = String(key || '');
    const safe = (this.key || 'legacy').replace(/[^a-zA-Z0-9_-]/g, '_');
    const dir = path.join(DATA_DIR, 'engines');
    this.configFile = this.key ? path.join(dir, safe + '.config.json') : CONFIG_FILE;
    this.stateFile = this.key ? path.join(dir, safe + '.state.json') : STATE_FILE;
  }

  dispose() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.cloudTimer) { clearTimeout(this.cloudTimer); this.cloudTimer = null; }
    try { this.dropTbg(); } catch (e) { /* ignore */ }
    try { this.dropAv(); } catch (e) { /* ignore */ }
    try { this.dropQx(); } catch (e) { /* ignore */ }
    this.removeAllListeners();
  }

  // Engines created on demand at login never went through boot() — start the 450ms round loop here.
  ensureTicker() {
    if (this.timer) return;
    this.timer = setInterval(() => { this.tick().catch(e => this.log('error', 'tick: ' + (e.message || e))); }, 450);
  }

  provider() {
    if (this.config.site === 'quotex') return 'quotex'; // Quotex is its own Call/Put option market
    if (this.config.site === 'bgd88') return 'aviator'; // BGD88 is Aviator-only
    const p = this.state.settings && this.state.settings.provider;
    if (p === 'tb902') return 'tb902';
    if (p === 'aviator') return 'aviator';
    // WinGo 30s always belongs to the logged-in site (BDT Game, DK Win or AmarClub)
    return this.config.site === 'dkwin' ? 'dkwin' : (this.config.site === 'amarclub' ? 'amarclub' : 'ar');
  }

  providerForSite(p) {
    if (this.config.site === 'quotex') return 'quotex';
    if (this.config.site === 'bgd88') return 'aviator';
    if (String(p || '').toLowerCase() === 'aviator') return 'aviator';
    if (String(p || '').toLowerCase() === 'tb902') return 'tb902';
    return this.config.site === 'dkwin' ? 'dkwin' : (this.config.site === 'amarclub' ? 'amarclub' : 'ar');
  }

  isLoggedIn() {
    const s = this.state;
    if (s.profile) return true;
    if (s.status === 'running') return true;
    if (s.session && s.session.id) return true;
    // site credentials kept (even if a profile refresh failed transiently)
    return !!(this.config && this.config.phone && (this.config.password || this.config.qxCookies || this.config.qxSession));
  }

  siteName() {
    if (this.config.site === 'quotex') return QX_SITE_NAME;
    return (SITES[this.config.site] || SITES.ar).name;
  }

  gameInfo() {
    const site = normSite(this.config.site);
    if (this.provider() === 'quotex') {
      const q = this.qxState();
      const s = this.state.settings || {};
      return {
        provider: 'quotex',
        site,
        label: 'Quotex · ' + q.asset + ' · ' + qxExpiryLabel(s) + (q.demo ? ' · Demo' : ' · Live'),
        short: 'Quotex',
        connected: q.connected,
        ready: q.ready,
        roomId: q.price || '',
        sta: 0
      };
    }
    if (this.provider() === 'aviator') {
      const av = this.av ? this.av.getState() : this.state.aviator;
      return {
        provider: 'aviator',
        site,
        label: 'Aviator · ' + this.siteName(),
        short: 'Aviator',
        connected: !!(av && av.connected),
        ready: !!(av && av.ready),
        roomId: av ? av.roundId : 0,
        sta: av ? av.stage : 3
      };
    }
    if (this.provider() === 'tb902') {
      const st = this.tbg ? this.tbg.getState() : null;
      return {
        provider: 'tb902',
        site,
        label: 'WinGo · Original 902',
        short: 'WinGo 902',
        connected: !!(st && st.connected),
        ready: !!(st && st.ready),
        roomId: st ? st.roomId : '',
        sta: st && st.round ? st.round.sta : 0,
        totals: this.tbg ? this.tbg.getSideStats() : null
      };
    }
    return {
      provider: this.provider(),
      site,
      label: this.provider() === 'dkwin' ? 'WinGo 30s · DK Win' : (this.provider() === 'amarclub' ? 'WinGo 30s · AmarClub' : 'WinGo 30s · Classic'),
      short: 'WinGo 30s',
      connected: true, ready: true, roomId: '', sta: 0
    };
  }

  // ---------- Quotex (Call/Put options on real candles + quotes) ----------
  qxState() {
    const q = this.qx;
    const st = this.state.quotex || {};
    const s = this.state.settings || {};
    const demo = s.qxDemo !== false;
    const bal = q && q.balances ? q.balances : { demoBalance: st.demoBalance, liveBalance: st.liveBalance };
    const asset = s.qxAsset || 'EURUSD_otc';
    const dur = normalizeQxDuration(s.qxDuration);
    const timeMode = s.qxTimeMode === 'fixed' ? 'fixed' : 'timer';
    const fixedTime = normalizeFixedTime(s.qxFixedTime);
    const risk = normalizeQxRisk(s.qxRisk);
    const quotes = q ? q.getQuotes(asset) : [];
    const series = quotes.length
      ? quotes.slice(-120).map(x => ({ t: x.t, p: x.price }))
      : (q ? q.getCandles(asset, dur).slice(-120).map(c => ({ t: c.t, p: c.c })) : []);
    const pendingQx = (this.state.trades || []).find(t => t.provider === 'quotex' && t.status === 'pending');
    const autoPlan = this.autoPlan && this.autoPlan.plan ? this.autoPlan.plan : null;
    const autoOn = String(s.strategy || '') === 'autopilot';
    return {
      connected: !!(q && q.connected), ready: !!(q && q.ready),
      demo, asset,
      duration: dur,
      durationLabel: qxDurationLabel(dur),
      expiryLabel: qxExpiryLabel(s),
      timeMode, fixedTime, risk,
      riskLabel: QX_RISK[risk].label,
      fixedNext: timeMode === 'fixed' && fixedTime ? nextFixedExpiry(fixedTime) : 0,
      pending: pendingQx ? { side: pendingQx.side, amount: pendingQx.amount, endTime: pendingQx.endTime } : null,
      auto: {
        on: autoOn,
        busy: !!this.qxAutoBusy,
        duration: Number(this.qxAutoDur) || 0,
        asset: autoPlan ? String(autoPlan.asset || '') : (this.autoLast ? String(this.autoLast.asset || '') : ''),
        action: autoPlan ? String(autoPlan.action || '') : '',
        last: this.autoLast || null
      },
      payout: r2((q && q.lastPayout) || st.payout),
      price: quotes.length ? quotes[quotes.length - 1].price : st.price,
      demoBalance: r2(bal.demoBalance), liveBalance: r2(bal.liveBalance),
      instruments: (this.qxInstruments && this.qxInstruments.length) ? this.qxInstruments : QX_FALLBACK_ASSETS,
      active: q && q._assetActive ? q._assetActive(asset) : true,
      series,
      lastError: (q && q.lastError) || st.lastError || ''
    };
  }

  ensureQx() {
    if (this.qx) return this.qx;
    const st = this.state.quotex || {};
    const qx = new QuotexClient({
      email: this.config.phone,
      password: this.config.password,
      settings: st.session || undefined
    });
    this._wireQx(qx);
    this.qx = qx;
    return qx;
  }

  _wireQx(qx) {
    qx.on('error', e => {
      const now = Date.now();
      if (now - (this.qxErrAt || 0) < 15000) return;
      this.qxErrAt = now;
      const msg = String(e && e.message ? e.message : e).slice(0, 160);
      if (this.state.quotex) this.state.quotex.lastError = msg;
      this.log('warn', 'Quotex WS: ' + msg);
    });
    qx.on('authfail', () => {
      // session token expired or rejected: clear it so the next connect runs a fresh HTTP login
      if (qx.settings) qx.settings.token = '';
      this.log('warn', 'Quotex WS authorization rejected — fresh login needed');
    });
    qx.on('balance', () => { this._syncQxWallets(); });
    qx.on('instruments', list => {
      const norm = normalizeQxInstruments(list);
      if (norm.length) {
        this.qxInstruments = norm;
        this.emitUpdate(true);
      }
    });
    qx.on('order', o => this._onQxOrder(o));
    qx.on('order_close', o => this._onQxClose(o));
    qx.on('payout', p => { if (this.state.quotex) this.state.quotex.payout = r2(p.payout); });
    qx.on('quote', q => {
      const s = this.state.settings || {};
      if (this.state.quotex && q.asset === (s.qxAsset || 'EURUSD_otc')) this.state.quotex.price = q.price;
    });
    qx.on('close', () => {
      if (this.state.quotex) { this.state.quotex.connected = false; this.state.quotex.ready = false; }
      if (this.qx === qx) this.lastQxTry = Date.now();
    });
    qx.on('order_error', e => {
      if (this.state.quotex) this.state.quotex.lastError = 'order ' + (e.msg || '');
    });
  }

  async connectQx() {
    if (!this.config.phone) return false;
    const cookieAuth = !this.config.password && !!this.config.qxCookies;
    if (!this.config.password && !this.config.qxCookies && !this.config.qxSession) return false;
    if (this.authLost) return false;
    const qx = this.ensureQx();
    if (qx.ready) return true;
    const s = this.state.settings || {};
    const demo = s.qxDemo !== false;
    const refresh = async () => {
      if (!this.config.password && !this.config.qxCookies) {
        return { ok: false, msg: 'Quotex session token expired — browser theke notun session JSON paste koro' };
      }
      const lr = cookieAuth ? await qx.cookieLogin(this.config.qxCookies) : await qx.httpLogin();
      if (!lr || !lr.ok) return lr || { ok: false, msg: 'Quotex login failed' };
      if (!cookieAuth) await qx.closeHttp().catch(() => {});
      qx.setSession(qx.settings, this.config.phone, this.config.password);
      if (this.state.quotex) this.state.quotex.session = qx.settings;
      this.persist();
      return lr;
    };
    if (!qx.settings || !qx.settings.token) {
      const lr = await refresh();
      if (!lr.ok) {
        this.log('error', 'Quotex login failed: ' + (lr.msg || 'unknown'));
        if (this.state.quotex) this.state.quotex.lastError = lr.msg || '';
        return false;
      }
    }
    let ok = await qx.connect();
    if (!ok && qx.settings && qx.settings.token) {
      // saved token may be stale: refresh via cookies (or password) and try the socket again
      const lr = await refresh().catch(() => null);
      if (lr && lr.ok) ok = await qx.connect();
    }
    if (!qx.ready) {
      if (this.state.quotex) {
        this.state.quotex.connected = !!(qx && qx.connected);
        this.state.quotex.ready = false;
        this.state.quotex.lastError = qx.lastError || 'not ready';
      }
      return false;
    }
    await qx.setAccount(demo);
    await qx.subscribeAsset(s.qxAsset || 'EURUSD_otc', normPeriod(normalizeQxDuration(s.qxDuration)));
    this._syncQxWallets();
    if (this.state.quotex) {
      this.state.quotex.connected = true;
      this.state.quotex.ready = true;
      this.state.quotex.lastError = '';
      this.state.quotex.demoBalance = r2(qx.balances.demoBalance);
      this.state.quotex.liveBalance = r2(qx.balances.liveBalance);
    }
    this.log('auth', 'Quotex connected · ' + String((qx.settings && qx.settings.email) || this.config.phone) +
      ' · demo $' + r2(qx.balances.demoBalance) + ' · live $' + r2(qx.balances.liveBalance));
    this.emitUpdate(true);
    return true;
  }

  dropQx() {
    const q = this.qx;
    this.qx = null;
    if (this.state && this.state.quotex) {
      this.state.quotex.connected = false;
      this.state.quotex.ready = false;
    }
    if (q) {
      try { const p = q.disconnect(); if (p && p.catch) p.catch(() => {}); } catch (e) { /* ignore */ }
    }
  }

  _syncQxWallets() {
    const st = this.state.quotex || {};
    const q = this.qx;
    const bal = q && q.balances ? q.balances : { demoBalance: st.demoBalance, liveBalance: st.liveBalance };
    const demo = this.state.settings.qxDemo !== false;
    const demoBal = Number(bal.demoBalance || 0);
    const liveBal = Number(bal.liveBalance || 0);
    if (this.state.quotex) {
      this.state.quotex.demoBalance = r2(demoBal);
      this.state.quotex.liveBalance = r2(liveBal);
    }
    this.state.wallets.play = r2(demo ? demoBal : liveBal);
    this.state.wallets.main = r2(liveBal);
    this.state.wallets.updatedAt = Date.now();
    return true;
  }

  _onQxOrder(o) {
    if (!o || !o.id) return;
    const trade = this.state.trades.find(t => t.provider === 'quotex' && t.status === 'pending' && String(t.ticket || '') === String(o.id));
    if (!trade) return;
    if (o.openPrice !== undefined && o.openPrice !== null) trade.openPrice = Number(o.openPrice);
    if (o.closeTimestamp) trade.endTime = Number(o.closeTimestamp) * 1000;
    this.persist();
  }

  _onQxClose(o) {
    if (!o || !o.id) return;
    const trade = this.state.trades.find(t => t.provider === 'quotex' && t.status === 'pending' && String(t.ticket || '') === String(o.id));
    if (!trade) return;
    const profit = Number(o.profit);
    const pnl = Number.isFinite(profit) ? r2(profit) : -r2(trade.amount);
    const won = pnl > 0;
    const winAmount = won ? r2(Number(trade.amount || 0) + pnl) : 0;
    if (o.openPrice !== undefined && o.openPrice !== null) trade.openPrice = Number(o.openPrice);
    if (o.closePrice !== undefined && o.closePrice !== null) trade.closePrice = Number(o.closePrice);
    this.applyTradeResult(trade, { won, winAmount, pnl });
    this.aiCache = { key: '', plan: null, at: 0 };
    this._syncQxWallets();
    this.emitUpdate(true);
  }

  async tickQx() {
    const now = Date.now();
    if (!this.config.phone || (!this.config.password && !this.config.qxCookies && !this.config.qxSession)) return;
    if (this.authLost) return;
    const qx = this.ensureQx();
    if (!qx.ready && !this.loggingIn && now - this.lastQxTry > 8000) {
      this.lastQxTry = now;
      this.connectQx().catch(() => {});
    }
    this._syncQxWallets();
    if (!qx.ready) return;
    const s = this.state.settings;
    const st = this.state.quotex;
    if (st) { st.connected = true; st.ready = true; }
    const asset = s.qxAsset || 'EURUSD_otc';
    const dur = normalizeQxDuration(s.qxDuration);
    const wantPeriod = normPeriod(dur);
    if (!qx._cur || qx._cur.asset !== asset || qx._cur.period !== wantPeriod) {
      qx.subscribeAsset(asset, dur).catch(() => {});
    }
    const quotes = qx.getQuotes(asset);
    if (st && quotes.length) st.price = quotes[quotes.length - 1].price;
    const winMs = dur * 1000;
    let winEnd = Math.ceil(now / winMs) * winMs;
    const fixedTimeTick = normalizeFixedTime(s.qxFixedTime);
    if (s.qxTimeMode === 'fixed' && fixedTimeTick) {
      const fx = nextFixedExpiry(fixedTimeTick, now) * 1000;
      if (fx > now) winEnd = fx;
    }
    if (winEnd <= now) winEnd = now + winMs;
    this.state.current = {
      issueNumber: 'QX-' + Math.floor(winEnd / 1000),
      startTime: Math.max(now, winEnd - winMs),
      endTime: winEnd,
      remainSec: Math.max(0, Math.ceil((winEnd - now) / 1000)),
      phase: this.state.status === 'running' ? 'BETTING' : 'WAITING',
      previousIssue: '',
      nextIssue: ''
    };
    if (now - (this.lastQxListReq || 0) > 12000) {
      this.lastQxListReq = now;
      qx._send('42["orders/closed/list"]').catch(() => {});
      qx._send('42["orders/opened/list"]').catch(() => {});
    }
    // safety net: if a close push was missed, poll the closed list once the expiry passed
    const pend = this.state.trades.find(t => t.provider === 'quotex' && t.status === 'pending');
    if (pend && pend.endTime && now > pend.endTime + 4000 && now - (this.lastQxClosedPoll || 0) > 3000) {
      this.lastQxClosedPoll = now;
      qx._send('42["orders/closed/list"]').catch(() => {});
    }
    if (this.state.status === 'running') await this.maybePlaceBetQx();
  }

  async maybePlaceBetQx() {
    const now = Date.now();
    const s = this.state.settings;
    const ses = this.state.session;
    const qx = this.qx;
    if (!qx || !qx.ready) return;
    if (this.qxAutoBusy) return;
    const useAuto = String(s.strategy || '') === 'autopilot';
    let dur = normalizeQxDuration(s.qxDuration);
    const timeMode = s.qxTimeMode === 'fixed' ? 'fixed' : 'timer';
    const fixedTime = normalizeFixedTime(s.qxFixedTime);
    const riskKey = normalizeQxRisk(s.qxRisk);
    const risk = QX_RISK[riskKey];
    const demo = s.qxDemo !== false;
    let asset = s.qxAsset || 'EURUSD_otc';
    // a closed market cannot open an order; pause and say it once instead of spamming rejects
    // (AI Autopilot instead hops to the next active market by itself)
    if (qx._assetActive && !qx._assetActive(asset)) {
      if (useAuto) {
        const inst = (this.qxInstruments || []).filter(x => x && x.active !== false && x.symbol && x.symbol !== asset);
        const alt = inst.sort((a, b) => (Number(b.payout) || 0) - (Number(a.payout) || 0))[0];
        if (alt) {
          this.updateSettings({ qxAsset: alt.symbol });
          this.autoPlan = null;
          this.log('info', 'Quotex AI Autopilot · market closed (' + asset + ') → switching to ' + alt.symbol);
          this.emitUpdate(true);
        }
        return;
      }
      if (this.qxClosedAsset !== asset) {
        this.qxClosedAsset = asset;
        this.log('warn', 'Quotex market closed: ' + asset + ' — auto-trade paused until an active market is selected');
        this.emitUpdate(true);
      }
      return;
    }
    this.qxClosedAsset = '';
    // one bet per expiry window: never while one is open; after settlement the window gap blocks
    // an immediate re-entry on the same tick
    const lastPlaced = Number(ses.lastQxPlacedAt || 0);
    const gapMs = Math.max(0, Number(ses.lastQxWindowMs || 0) || (dur * 1000));
    if (lastPlaced && gapMs > 2000 && now - lastPlaced < gapMs - 1500) return;
    if (this.state.trades.some(t => t.provider === 'quotex' && t.status === 'pending')) return;
    const pnl = Number(ses.pnl || 0);
    if (s.stopLoss > 0 && pnl <= -Math.abs(s.stopLoss)) { this.stop('stop_loss'); return; }
    if (s.stopProfit > 0 && pnl >= Math.abs(s.stopProfit)) { this.stop('take_profit'); return; }
    const bal = Number(this.state.wallets.play || 0);
    const useAi = String(s.strategy || 'smart') === 'ai';
    let side = '';
    let chancePct = 0;
    let reason = '';
    let ai = null;
    const forced = pickQxSide(ses.nextSide);
    if (forced) {
      ses.nextSide = '';
      side = forced.side;
      reason = 'Voice side';
    } else if (useAuto) {
      await this.autoPlaceQx();
      return;
    } else if (useAi) {
      const aiT = this.aiTrader();
      if (!aiT.hasKey()) {
        if (!this.aiWarned) { this.aiWarned = true; this.log('error', 'AI trade: Gemini API key missing — paste a key in Auto-Trader'); }
        return;
      }
      if (risk.chopWait) {
        const chopSrc = qx.getCandles(asset, dur);
        const chop = qxZigzagInfo(chopSrc);
        if (chop.choppy && !ses.oneShot) {
          if (ses.chopProbe) {
            ses.chopProbe = false; ses.chopSince = 0;
            this.log('info', 'Quotex AI wait over · wait expired · taking one probe read on the next candle');
            this.persist();
          } else {
            const waitedMs = ses.chopSince ? now - ses.chopSince : 0;
            if (waitedMs < CHOP_WAIT_MS) {
              if (!ses.chopSince) {
                ses.chopSince = now;
                const seq = chop.sides.slice(0, 4).reverse().join(' → ');
                const secs = Math.round(CHOP_WAIT_MS / 1000);
                this.log('info', 'Quotex AI wait · choppy market · ' + seq + ' · ' + chop.flips + '/' + chop.pairs + ' flips (' + Math.round(chop.flipRate * 100) + '%) · standing aside ' + secs + 's until a direction repeats');
                this.sayAi('Market ekhon zigzag e cholche, ' + seq + ' — kono trend nei. ' + secs + ' second wait korchi, pattern break hole abar dhukbo.', 'wait', 'QX-' + Math.floor(now / 1000));
                this.persist();
                this.emitUpdate(true);
              }
              return;
            }
            ses.chopProbe = true; ses.chopSince = 0;
            this.log('info', 'Quotex AI wait expired after ' + Math.round(waitedMs / 1000) + 's · one probe read, then wait again if the alternation continues');
            this.persist();
          }
        } else if (!chop.choppy && (ses.chopSince || ses.chopProbe)) {
          ses.chopSince = 0; ses.chopProbe = false;
          this.log('info', 'Quotex AI wait over · direction repeated · resuming');
          this.persist();
        }
      } else if (ses.chopSince || ses.chopProbe) {
        // HIGH risk never stands aside on chop
        ses.chopSince = 0; ses.chopProbe = false;
      }
      const candles = qx.getCandles(asset, dur);
      const quotes = qx.getQuotes(asset);
      const lastT = candles.length ? candles[candles.length - 1].t : 0;
      const cacheKey = 'qx|' + asset + '|' + dur + '|' + timeMode + '|' + fixedTime + '|' + riskKey + '|' + lastT + '|' + Math.floor(now / (dur < 60 ? 5000 : 60000)) + '|' + pnl.toFixed(2);
      const c = this.aiCache;
      if (c.key === cacheKey && c.plan) {
        if (c.plan.action !== 'bet') return;
        side = c.plan.side; chancePct = c.plan.chancePct; reason = c.plan.reason; ai = c.plan.ai;
      } else {
        if (c.key === cacheKey && !c.plan && now - c.at < 4000) return;
        const sig = await aiT.qxSignal({
          asset, duration: dur, demo, candles, quotes,
          payout: Number(qx.lastPayout || 0) || 90,
          balance: bal,
          stake: Math.max(1, Math.floor(Number(ses.nextStake || s.amount || 1))),
          currency: (qx.settings && qx.settings.currencyCode) || 'USD',
          minChance: risk.minChance,
          riskMode: riskKey,
          timeMode, fixedTime
        });
        if (!sig || !sig.ok) {
          this.aiCache = { key: cacheKey, plan: null, at: now };
          this.log('warn', 'Quotex Gemini failed: ' + ((sig && sig.error) || 'error'));
          if (!risk.skipDisabled) return;
          // HIGH risk never holds back: if Gemini is down, follow the last candle direction
          const cs = qx.getCandles(asset, dur);
          const last = cs[cs.length - 1];
          if (!last) return;
          side = last.c >= last.o ? 'call' : 'put';
          reason = 'HIGH risk fallback · last candle direction';
          chancePct = 0;
          ai = null;
          this.log('warn', 'Quotex HIGH risk fallback → ' + side.toUpperCase());
        } else {
          let rawSide = String(sig.side || '').toLowerCase();
          const chance = Math.max(1, Math.min(95, Math.round(Number(sig.chancePct) || 0)));
          const aiSkip = String(sig.action || '').toLowerCase() === 'skip';
          if (rawSide !== 'call' && rawSide !== 'put') {
            if (!risk.skipDisabled) return;
            const cs = qx.getCandles(asset, dur);
            const last = cs[cs.length - 1];
            if (!last) return;
            rawSide = last.c >= last.o ? 'call' : 'put';
          }
          const isSkip = risk.skipDisabled ? false : (aiSkip || chance < risk.minChance);
          const plan = {
            action: isSkip ? 'skip' : 'bet',
            side: rawSide,
            chancePct: chance,
            reason: String(sig.reason || '').slice(0, 200),
            model: sig.model || '',
            ai: {
              model: sig.model || '', side: rawSide,
              chancePct: chance, confidence: chance / 100,
              reason: String(sig.reason || ''), amount: 0,
              say: String(sig.reason || '')
            }
          };
          this.aiCache = { key: cacheKey, plan, at: Date.now() };
          this.log('info', 'Quotex Gemini [' + risk.label + '] · ' + (isSkip ? 'SKIP' : plan.side.toUpperCase() + ' ' + chance + '%') +
            ' · ' + (plan.reason || '') + ' · ' + (plan.model || ''));
          this.emitUpdate(true);
          if (isSkip) return;
          side = plan.side; chancePct = chance; reason = plan.reason; ai = plan.ai;
        }
      }
    } else if (String(s.strategy || '') === 'random') {
      side = crypto.randomInt(0, 2) === 0 ? 'call' : 'put';
    } else {
      // smart follow: follow the direction of the last candle
      const cs = qx.getCandles(asset, dur);
      const last = cs[cs.length - 1];
      if (!last) return;
      side = last.c >= last.o ? 'call' : 'put';
    }
    if (side !== 'call' && side !== 'put') return;
    const base = Number(s.amount || 1);
    let amount = base;
    let mult = 1;
    // Smart follow stake ladder: every consecutive loss doubles the next stake (1x→2x→4x→8x…);
    // a win resets lossStreak to 0 → back to base 1x. AI/autopilot pick their own stake.
    if (String(s.strategy || 'smart') === 'smart') {
      mult = ladderMultiplier(ses.lossStreak);
      amount = r2(base * mult);
    }
    const forcedStake = Math.floor(Number(ses.nextStake || 0));
    if (forcedStake >= 1) {
      ses.nextStake = 0;
      amount = forcedStake;
      mult = base > 0 ? r2(amount / base) : 1;
      this.log('info', 'Voice stake applied · next bet $' + amount);
    }
    if (amount > bal) {
      this.log('error', 'Insufficient Quotex ' + (demo ? 'demo' : 'live') + ' balance $' + bal.toFixed(2) + ' for next bet $' + amount +
        (mult > 1 ? ' (' + mult + 'x ladder)' : ''));
      if (!ses.oneShot) this.stop('insufficient_balance');
      else if (forced) ses.nextSide = forced.side;
      return;
    }
    const placed = await this.placeBetQx(amount, side, ai, reason, { multiplier: mult, baseAmount: base });
    if (!placed) {
      if (forced) ses.nextSide = forced.side;
      return;
    }
    if (ses.oneShot) {
      ses.oneShot = false;
      this.stop('one_shot');
    }
  }

  // Quotex AI Autopilot: when started, the AI itself reads balance + target profit / stop loss,
  // picks the active market (switching when better), expiry, CALL/PUT and stake, then trades.
  async autoPlaceQx() {
    const qx = this.qx;
    if (!qx || !qx.ready || this.qxAutoBusy) return;
    this.qxAutoBusy = true;
    try {
      const s = this.state.settings;
      const ses = this.state.session;
      if (this.state.status !== 'running') return;
      const now = Date.now();
      if (this.autoCoolUntil && now < this.autoCoolUntil) return;
      if (this.state.trades.some(t => t.provider === 'quotex' && t.status === 'pending')) return;
      const aiT = this.aiTrader();
      if (!aiT.hasKey()) {
        if (!this.aiWarned) {
          this.aiWarned = true;
          this.log('error', 'AI Autopilot: Gemini API key missing — paste a key and press Start again.');
          this.emitUpdate(true);
        }
        return;
      }
      const riskKey = normalizeQxRisk(s.qxRisk);
      const risk = QX_RISK[riskKey];
      const demo = s.qxDemo !== false;
      const pnl = Number(ses.pnl || 0);
      const stopLoss = Number(s.stopLoss || 0);
      const stopProfit = Number(s.stopProfit || 0);
      const bal = Number(this.state.wallets.play || 0);
      if (bal < 1) {
        this.log('error', 'Quotex Autopilot · balance $' + bal.toFixed(2) + ' is below $1 — cannot trade');
        if (!ses.oneShot) this.stop('insufficient_balance');
        return;
      }
      const inst = Array.isArray(this.qxInstruments) && this.qxInstruments.length ? this.qxInstruments : QX_FALLBACK_ASSETS;
      const open = inst.filter(x => x && x.symbol && x.active !== false);
      if (!open.length) {
        if (!this.qxClosedAsset) {
          this.qxClosedAsset = 'all';
          this.log('warn', 'Quotex Autopilot · no active markets available right now — waiting');
          this.emitUpdate(true);
        }
        return;
      }
      this.qxClosedAsset = '';
      const allowedDurations = [5, 10, 15, 30, 60, 120, 180, 300, 600];
      let asset = s.qxAsset || 'EURUSD_otc';
      let dur = normalizeQxDuration(s.qxDuration);
      const base = Math.max(1, Number(s.amount || 1));

      // ---- phase 1: market scout (AI picks market + expiry + side + stake from balance/limits) ----
      const scoutKey = 'auto|' + Math.floor(now / 30000) + '|' + riskKey + '|' + pnl.toFixed(2) + '|' + bal.toFixed(2) + '|' + base;
      let plan = (this.autoPlan && this.autoPlan.key === scoutKey) ? this.autoPlan.plan : null;
      if (!plan) {
        const candidates = open.slice().sort((a, b) => (Number(b.payout) || 0) - (Number(a.payout) || 0)).slice(0, 28);
        const curRow = inst.find(x => x.symbol === asset);
        if (curRow && curRow.active !== false && !candidates.some(x => x.symbol === asset)) candidates.push(curRow);
        const sig = await aiT.autoSignal({
          markets: candidates.map(x => ({ symbol: x.symbol, name: x.name, otc: !!x.otc, payout: Number(x.payout) || 0, category: x.category || '' })),
          current: asset,
          currentCandles: qx.getCandles(asset, dur).slice(-12),
          currentQuotes: qx.getQuotes(asset).slice(-30),
          balance: bal, demo, pnl, stopLoss, stopProfit, baseStake: base,
          riskMode: riskKey, allowedDurations
        });
        if (!sig || !sig.ok) {
          this.autoPlan = { key: scoutKey, plan: { action: 'wait', reason: 'analyst error' }, at: Date.now() };
          this.autoCoolUntil = Date.now() + 8000;
          this.log('warn', 'Quotex Autopilot analyst failed: ' + ((sig && sig.error) || 'error'));
          this.emitUpdate(true);
          return;
        }
        plan = sig;
        this.autoPlan = { key: scoutKey, plan, at: Date.now() };
        if (plan.action === 'wait') {
          if (risk.skipDisabled) {
            // HIGH risk never holds back: if the scout waits, still take the best active market
            const alt = (inst.find(x => x.symbol === asset && x.active !== false) || candidates[0]) || open[0];
            plan = {
              action: 'trade', asset: alt.symbol, side: '', duration: 30, amount: base,
              chancePct: 50, reason: 'HIGH risk · wait overridden — taking ' + alt.symbol,
              say: plan.say || 'হাই রিস্ক মোড, অপেক্ষা না করে ট্রেড নিচ্ছি।'
            };
            this.autoPlan = { key: scoutKey, plan, at: Date.now() };
          } else {
            this.log('info', 'Quotex Autopilot · WAIT · ' + (plan.reason || 'analyst says wait'));
            this.sayAi(plan.say || plan.reason || 'এখন মার্কেটে ঢুকছি না, একটু অপেক্ষা করছি।', 'wait', 'QX-AUTO-' + Math.floor(now / 1000));
            this.emitUpdate(true);
            return;
          }
        }
        this.log('info', 'Quotex Autopilot scout [' + risk.label + '] · balance $' + bal.toFixed(2) + ' · pnl $' + pnl.toFixed(2) +
          ' · picks ' + (plan.asset || asset) + ' · ' + (plan.side ? plan.side.toUpperCase() + ' ' : '') + plan.duration + 's · $' + Number(plan.amount || base).toFixed(2) +
          ' · ' + (plan.reason || ''));
        this.emitUpdate(true);
      }
      if (!plan || plan.action !== 'trade') return;

      // ---- validate market + duration + stake within balance / stop-loss room ----
      let target = String(plan.asset || asset);
      let row = inst.find(x => x && x.symbol === target);
      if (!row || row.active === false || (qx._assetActive && !qx._assetActive(target))) {
        const alt = open.find(x => /_otc$/i.test(x.symbol) && (Number(x.payout) || 0) > 0) ||
          (inst.find(x => x.symbol === asset && x.active !== false) || open[0]);
        if (!alt) return;
        if (target !== alt.symbol) this.log('warn', 'Quotex Autopilot · ' + target + ' unavailable/closed → ' + alt.symbol);
        target = alt.symbol;
        row = alt;
      }
      let wantDur = Math.round(Number(plan.duration));
      if (!allowedDurations.includes(wantDur)) wantDur = normalizeQxDuration(s.qxDuration);
      let wantAmt = Number(plan.amount);
      if (!Number.isFinite(wantAmt) || wantAmt < 1) wantAmt = base;
      const maxStake = Math.max(1, Math.min(base * 5, bal));
      wantAmt = Math.min(bal, maxStake, Math.max(1, Math.round(wantAmt * 100) / 100));
      if (stopLoss > 0) {
        const room = Math.abs(stopLoss) + pnl; // pnl is negative in drawdown
        if (room < 1) { if (!ses.oneShot) this.stop('stop_loss'); return; }
        wantAmt = Math.min(wantAmt, Math.floor(room * 100) / 100);
      }
      if (wantAmt < 1) {
        this.log('warn', 'Quotex Autopilot · stake room below $1 — waiting instead of oversizing');
        this.autoCoolUntil = Date.now() + 10000;
        return;
      }

      // ---- switch feed to chosen market / duration and wait for live candles ----
      const wantPeriod = normPeriod(wantDur);
      this.qxAutoDur = wantDur;
      if (target !== (this.state.settings.qxAsset || asset)) {
        this.updateSettings({ qxAsset: target });
        this.log('info', 'Quotex Autopilot · switching market → ' + target + ' (' + wantDur + 's) · waiting for live candles');
        this.emitUpdate(true);
      }
      const feedOk = await this._waitQxFeed(target, wantDur, 12000);
      if (this.state.status !== 'running') return;
      if (!feedOk) {
        this.log('warn', 'Quotex Autopilot · live candles for ' + target + ' not ready yet — retrying');
        this.autoCoolUntil = Date.now() + 6000;
        return;
      }
      const liveAsset = this.state.settings.qxAsset || target;
      const candles = qx.getCandles(liveAsset, wantDur);
      const quotes = qx.getQuotes(liveAsset);
      if (!candles.length) return;

      // ---- phase 2: live-candle direction check on the chosen market ----
      let chosen = '';
      let chance = 0;
      let reasonTxt = String(plan.reason || 'Autopilot');
      let aiMeta = null;
      const analysis = await aiT.qxSignal({
        asset: liveAsset, duration: wantDur, demo, candles, quotes,
        payout: Number((row && row.payout) || qx.lastPayout || 0) || 90,
        balance: bal, stake: wantAmt, currency: 'USD',
        minChance: risk.minChance, riskMode: riskKey, timeMode: 'timer', fixedTime: ''
      });
      if (!analysis || !analysis.ok) {
        if (!risk.skipDisabled) {
          this.aiCache = { key: '', plan: null, at: 0 };
          this.autoPlan = null;
          this.autoCoolUntil = Date.now() + 10000;
          this.log('warn', 'Quotex Autopilot read failed: ' + ((analysis && analysis.error) || 'Gemini error'));
          return;
        }
        const lastC = candles[candles.length - 1];
        chosen = lastC && Number(lastC.c) >= Number(lastC.o) ? 'call' : 'put';
        reasonTxt = 'HIGH risk fallback · last candle direction';
        this.log('warn', 'Quotex Autopilot HIGH risk fallback → ' + chosen.toUpperCase());
      } else {
        chosen = String(analysis.side || '').toLowerCase();
        chance = Math.max(1, Math.min(95, Math.round(Number(analysis.chancePct) || 0)));
        const aSkip = String(analysis.action || '').toLowerCase() === 'skip';
        const reasonNow = String(analysis.reason || plan.reason || '').slice(0, 200);
        if (risk.skipDisabled) {
          if (chosen !== 'call' && chosen !== 'put') {
            const lastC = candles[candles.length - 1];
            chosen = lastC && Number(lastC.c) >= Number(lastC.o) ? 'call' : 'put';
          }
        } else if (aSkip || chance < risk.minChance || (chosen !== 'call' && chosen !== 'put')) {
          this.log('info', 'Quotex Autopilot · SKIP ' + liveAsset + ' · ' + chance + '% · ' + (reasonNow || 'weak setup'));
          this.autoPlan = null;
          this.aiCache = { key: '', plan: null, at: 0 };
          this.autoCoolUntil = Date.now() + 15000;
          this.emitUpdate(true);
          return;
        }
        reasonTxt = reasonNow || 'Autopilot';
        aiMeta = {
          model: analysis.model || '', side: chosen, chancePct: chance, confidence: chance / 100,
          reason: reasonTxt, amount: wantAmt, say: String(plan.say || reasonNow || '')
        };
      }
      if (chosen !== 'call' && chosen !== 'put') return;

      // voice overrides armed while waiting
      const forcedNow = pickQxSide(this.state.session.nextSide);
      if (forcedNow) { this.state.session.nextSide = ''; chosen = forcedNow.side; reasonTxt = 'Voice side · ' + reasonTxt; }
      const forcedStake = Math.floor(Number(ses.nextStake || 0));
      if (forcedStake >= 1 && forcedStake <= bal) { ses.nextStake = 0; wantAmt = forcedStake; this.log('info', 'Voice stake applied · next bet $' + wantAmt); }

      // final live guards right before the order
      if (this.state.status !== 'running') return;
      if (this.state.trades.some(t => t.provider === 'quotex' && t.status === 'pending')) return;
      if (qx._assetActive && !qx._assetActive(liveAsset)) { this.autoPlan = null; return; }
      const balNow = Number(this.state.wallets.play || 0);
      if (wantAmt > balNow) {
        this.log('error', 'Quotex Autopilot · balance $' + balNow.toFixed(2) + ' below stake $' + wantAmt.toFixed(2));
        if (!ses.oneShot) this.stop('insufficient_balance');
        return;
      }
      const ok = await this.placeBetQx(wantAmt, chosen, aiMeta, reasonTxt, { asset: liveAsset, duration: wantDur });
      if (!ok) {
        this.autoPlan = null;
        this.aiCache = { key: '', plan: null, at: 0 };
        this.autoCoolUntil = Date.now() + 8000;
        return;
      }
      ses.chopSince = 0; ses.chopProbe = false;
      this.aiCache = { key: '', plan: null, at: 0 };
      this.autoLast = {
        asset: liveAsset, side: chosen.toUpperCase(), amount: wantAmt, duration: wantDur,
        chancePct: chance, reason: reasonTxt.slice(0, 200), at: Date.now()
      };
      if (ses.oneShot) { ses.oneShot = false; this.stop('one_shot'); }
      this.persist();
      this.emitUpdate(true);
    } catch (e) {
      this.log('warn', 'Quotex Autopilot error: ' + (e && e.message ? e.message : String(e)));
      this.autoCoolUntil = Date.now() + 5000;
    } finally {
      this.qxAutoBusy = false;
    }
  }

  // Autopilot waits until the socket has subscribed to the chosen asset/period and history loaded.
  async _waitQxFeed(asset, dur, timeoutMs) {
    const qx = this.qx;
    if (!qx || !qx.ready) return false;
    const endAt = Date.now() + Math.max(2000, Number(timeoutMs) || 12000);
    let asked = false;
    while (Date.now() < endAt) {
      if (this.state.status !== 'running') return false;
      const cur = qx._cur || {};
      const wantPeriod = normPeriod(dur);
      if (cur.asset !== asset || cur.period !== wantPeriod) {
        if (!asked) {
          asked = true;
          await qx.subscribeAsset(asset, dur).catch(() => {});
        }
      } else {
        asked = false;
      }
      const cs = qx.getCandles(asset, dur);
      const qsArr = qx.getQuotes(asset);
      if (cur.asset === asset && cs.length >= 5 && qsArr.length >= 2) return true;
      await sleep(500);
    }
    return qx.getCandles(asset, dur).length >= 3;
  }

  async placeBetQx(amount, side, ai = null, reason = '', opts = {}) {
    const qx = this.qx;
    if (!qx || !qx.ready) return false;
    const s = this.state.settings;
    const o = opts || {};
    const asset = o.asset || s.qxAsset || 'EURUSD_otc';
    const durReq = o.duration ? normalizeQxDuration(o.duration) : normalizeQxDuration(s.qxDuration);
    const timeMode = o.duration ? 'timer' : (s.qxTimeMode === 'fixed' ? 'fixed' : 'timer');
    const fixedTime = o.duration ? '' : normalizeFixedTime(s.qxFixedTime);
    const label = side === 'call' ? 'CALL' : 'PUT';
    const expiryTxt = timeMode === 'fixed' && fixedTime ? ('fixed ' + fixedTime + ' Dhaka') : (durReq + 's');
    this.log('info', 'Placing Quotex ' + label + ' $' + amount + ' · ' + asset + ' · ' + expiryTxt + '…');
    this.emitUpdate(true);
    const res = await qx.placeOrder({
      asset, amount, direction: side,
      duration: durReq, demo: s.qxDemo !== false,
      timeMode, fixedTime
    });
    if (!res || !res.ok) {
      this.log('error', 'Quotex order rejected: ' + ((res && res.msg) || 'unknown'));
      this.emitUpdate(true);
      return false;
    }
    const durUsed = Number(res.durationUsed) || durReq;
    const placedAt = Date.now();
    const endTime = res.expiryTs ? Number(res.expiryTs) * 1000 : placedAt + durUsed * 1000;
    const winMs = Math.max(1000, endTime - placedAt);
    const trade = {
      id: crypto.randomUUID(), ticket: res.orderId || '', sessionId: this.state.session.id,
      provider: 'quotex', issueNumber: 'QX-' + Date.now(),
      endTime,
      mode: 'callput', strategy: s.strategy || 'ai',
      side: label, label, playType: 'CallPut',
      betContent: label === 'CALL' ? 'CallPut_Call' : 'CallPut_Put',
      amount, multiplier: Number(o.multiplier) || 1, baseAmount: Number(o.baseAmount) || amount, placedAt, status: 'pending',
      number: null, color: '', payout: 0, pnl: 0, settledAt: 0,
      asset, duration: durUsed, demo: s.qxDemo !== false,
      timeMode: res.timeMode || timeMode, fixedTime: timeMode === 'fixed' ? fixedTime : '',
      openPrice: res.order && res.order.openPrice != null ? Number(res.order.openPrice) : null,
      closePrice: null,
      ai: ai ? {
        model: ai.model || '', confidence: ai.confidence || 0, chancePct: ai.chancePct || 0,
        side: ai.side || side, reason: ai.reason || reason, amount: 0, say: ai.say || ''
      } : null
    };
    this.state.trades.unshift(trade);
    if (this.state.trades.length > 400) this.state.trades.length = 400;
    this.state.session.lastQxPlacedAt = placedAt;
    this.state.session.lastQxWindowMs = winMs;
    if (res.adjusted) this.log('info', 'Quotex accepted ' + durUsed + 's instead of ' + durReq + 's (minimum is 5s)');
    const expLabel = (res.timeMode === 'classic' && timeMode === 'fixed' && fixedTime)
      ? ('fixed ' + fixedTime + ' Dhaka')
      : (durUsed + 's');
    this.log('trade', 'Order accepted · ' + label + ' $' + amount + ' · ' + trade.asset + ' · ' + expLabel + ' · ticket ' + String(trade.ticket).slice(0, 8) +
      (ai && ai.chancePct ? ' · chance ' + ai.chancePct + '%' : ''));
    this._syncQxWallets();
    this.persist();
    this.emitUpdate(true);
    return true;
  }

  // TB WinGo 902 client: fresh game URL/token per connection, WSS session, room join.
  ensureTbg() {
    if (this.tbg) return this.tbg;
    const tbg = new TbgClient({
      appid: 902,
      getGameUrl: async () => {
        const r = await this.webCall('GetGameUrl', { vendorCode: 'TB_Chess', gameCode: '902', returnUrl: this.web.origin || 'https://hgnice.bet', deviceType: 1 });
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
        return { url: j.data.url, appid: Number(u.searchParams.get('appid')) || 902, token: u.searchParams.get('token') || '', wsBase };
      }
    });
    tbg.on('login', d => {
      this.log('auth', 'WinGo 902 session · ' + d.userName + ' · balance ' + money(d.balance));
      if (d.balance !== null && d.balance !== undefined) this.state.wallets.play = r2(d.balance);
      this.emitUpdate(true);
    });
    tbg.on('ready', st => {
      const rbd = st.round ? String(st.round.rbd) : '';
      this.log('auth', 'Joined WinGo 902 room ' + st.roomId + ' · round #' + rbd.slice(-5) + ' · phase ' + (st.round ? st.round.sta : '?'));
      this.emitUpdate(true);
    });
    tbg.on('result', () => this.emitUpdate());
    tbg.on('cashout', () => this.emitUpdate());
    tbg.on('betdata', () => this.emitUpdate());
    tbg.on('error', msg => {
      if (!this.authLost && Date.now() - this.lastTbErr > 20000) {
        this.lastTbErr = Date.now();
        this.log('error', 'WinGo 902: ' + msg);
        this.emitUpdate(true);
      }
    });
    tbg.on('close', () => {
      if (!this.authLost && this.tbg === tbg && this.config.phone && this.config.password) this.log('warn', 'WinGo 902 socket closed · reconnecting');
    });
    this.tbg = tbg;
    return tbg;
  }

  dropTbg() {
    if (this.tbLateTimer) { clearTimeout(this.tbLateTimer); this.tbLateTimer = null; }
    this.tbLateRbd = '';
    if (this.tbg) {
      try { this.tbg.disconnect(); } catch (e) { /* ignore */ }
      this.tbg = null;
    }
  }

  async connectTbg() {
    if (!this.config.phone || !this.config.password) return false;
    if (this.authLost) return false;
    const tbg = this.ensureTbg();
    this.lastTbTry = Date.now();
    return tbg.connect().catch(() => false);
  }

  // Spribe Aviator client: SFS2X socket authenticated with the site's GetGameUrl token.
  ensureAv() {
    if (this.av) return this.av;
    const av = new AviatorClient({
      getGameUrl: async () => {
        const r = await this.webCall('GetGameUrl', { vendorCode: 'SPRIBE', gameCode: 'aviator', returnUrl: this.web.origin || 'https://hgnice.bet', deviceType: 1 });
        const j = r.json || {};
        if (j.code !== 0 || !j.data || !j.data.url) throw new Error(j.msg || ('GetGameUrl HTTP ' + r.status));
        return { url: j.data.url };
      }
    });
    av.on('ready', st => {
      this.state.aviator = Object.assign(this.state.aviator || {}, st);
      this.log('auth', 'Aviator connected · ' + this.siteName() + ' · balance ' + money(st.balance !== null ? st.balance : this.state.wallets.play));
      if (st.balance !== null && st.balance !== undefined) this.state.wallets.play = r2(st.balance);
      if (this.provider() === 'aviator' && this.state.status === 'running') {
        const s = this.state.settings;
        av.setBetConfig({ amount: s.avAmount, risk: normalizeRisk(s.avRisk) });
      }
      this.persist();
      this.emitUpdate(true);
    });
    av.on('balance', bal => {
      if (bal !== null && bal !== undefined) {
        this.state.wallets.play = r2(bal);
        this.state.wallets.updatedAt = Date.now();
        this.state.aviator.balance = r2(bal);
      }
      this.emitUpdate();
    });
    av.on('state', ev => {
      const a = this.state.aviator;
      a.stage = ev.stage;
      a.stageName = ev.stage === 1 ? 'BETTING' : (ev.stage === 2 ? 'FLYING' : 'WAITING');
      a.roundId = ev.roundId;
      a.timeLeft = ev.timeLeft || 0;
      if (ev.stage === 1) { a.multiplier = 1; a.crashX = 0; }
      if (this.provider() === 'aviator' && this.state.status === 'running' && ev.stage === 1) {
        const rp = RISK_PROFILES[normalizeRisk(this.state.settings.avRisk)];
        this.log('info', 'Aviator round #' + String(ev.roundId || '').slice(-6) + ' · betting open · Smart Trade ' + rp.label + ' risk (cap ' + rp.cap.toFixed(2) + 'x) · ' + money(this.state.settings.avAmount));
      }
      this.emitUpdate();
    });
    av.on('plan', p => {
      if (this.provider() !== 'aviator') return;
      const rp = RISK_PROFILES[normalizeRisk(p.risk)];
      this.state.aviator.risk = p.risk;
      this.state.aviator.riskLabel = rp.label;
      this.state.aviator.riskCap = rp.cap;
      this.state.aviator.plannedTarget = p.target;
      if (this.state.status === 'running') {
        this.log('info', 'Smart plan · round #' + String(p.roundId || '').slice(-6) + ' · ' + rp.label + ' risk · cashout target ' + Number(p.target).toFixed(2) + 'x (under ' + rp.cap.toFixed(2) + 'x cap)');
      }
      this.emitUpdate();
    });
    av.on('history', hist => {
      this.state.aviator.history = hist;
      this.emitUpdate();
    });
    av.on('placing', p => {
      this.log('info', 'Aviator placing ' + money(p.amount) + ' @ ' + Number(p.target).toFixed(2) + 'x on round #' + String(p.roundId || '').slice(-6) + '…');
      this.emitUpdate();
    });
    av.on('bet', res => {
      this.log('trade', 'Aviator bet accepted · ' + money(res.amount) + ' · auto cashout ' + Number(res.target).toFixed(2) + 'x · round #' + String(res.roundId || '').slice(-6));
      this.persist();
      this.emitUpdate(true);
    });
    av.on('betfail', res => {
      const msg = res.msg || 'Bet rejected';
      this.log('error', 'Aviator bet rejected' + (res.roundId ? ' on #' + String(res.roundId).slice(-6) : '') + ': ' + msg);
      if (this.state.status === 'running' && (Number(res.code) === 402 || /balance/i.test(msg))) this.stop('insufficient_balance');
      this.emitUpdate(true);
    });
    av.on('round', res => this.applyAviatorRound(res));
    av.on('update', () => {
      if (this.provider() !== 'aviator') return;
      this.state.aviator = Object.assign(this.state.aviator || {}, av.getState());
      this.emitUpdate();
    });
    av.on('error', msg => {
      this.lastAvErrMsg = msg;
      if (Date.now() - this.lastAvErr > 20000) {
        this.lastAvErr = Date.now();
        this.log('error', 'Aviator: ' + msg);
        this.emitUpdate(true);
      }
    });
    av.on('close', () => {
      const a = this.state.aviator || {};
      a.connected = false; a.ready = false;
      if (!this.authLost && this.av === av && this.provider() === 'aviator' && this.config.phone && this.config.password) {
        this.log('warn', 'Aviator socket closed · reconnecting');
        this.emitUpdate(true);
      }
    });
    this.av = av;
    return av;
  }

  dropAv() {
    if (this.av) {
      try { this.av.disconnect(); } catch (e) { /* ignore */ }
      this.av = null;
    }
    if (this.state && this.state.aviator) {
      this.state.aviator.connected = false;
      this.state.aviator.ready = false;
      this.state.aviator.activeBet = null;
    }
  }

  async connectAv() {
    if (!this.config.phone || !this.config.password) return false;
    if (this.authLost) return false;
    const av = this.ensureAv();
    this.lastAvTry = Date.now();
    try {
      const ok = await av.connect();
      if (ok) {
        const st = av.getState();
        this.state.aviator = Object.assign(this.state.aviator || {}, st);
        if (st.balance !== null && st.balance !== undefined) this.state.wallets.play = r2(st.balance);
      }
      return ok;
    } catch (e) {
      this.lastAvErrMsg = e.message || String(e);
      return false;
    }
  }

  // Aviator round settle: one discussion per round, session stats + trade row + SL/TP.
  applyAviatorRound(res) {
    const amount = r2(res.amount || 0);
    const payout = r2(res.payout || 0);
    const pnl = r2(res.pnl !== undefined ? res.pnl : (res.won ? payout - amount : -amount));
    const won = !!res.won;
    const ses = this.state.session;
    const active = !!(ses && ses.id);
    const trade = {
      id: crypto.randomUUID(), sessionId: ses ? ses.id : '', provider: 'aviator',
      issueNumber: String(res.roundId || ''), endTime: res.at || Date.now(),
      mode: 'aviator', strategy: 'aviator', side: won ? 'CASHOUT' : 'CRASH',
      label: won ? 'CASHOUT' : 'CRASH', playType: 'Aviator', betContent: 'Aviator',
      amount, multiplier: won ? Number(res.multiplier || res.target || 0) : 0,
      baseAmount: amount, placedAt: res.at || Date.now(), status: won ? 'won' : 'lost',
      won, number: null, color: '', payout, pnl, settledAt: res.at || Date.now(),
      orderNo: '', crashX: Number(res.crashX || 0), target: Number(res.target || 0)
    };
    this.state.trades.unshift(trade);
    if (this.state.trades.length > 400) this.state.trades.length = 400;
    if (active) {
      ses.rounds = Number(ses.rounds || 0) + 1;
      if (won) ses.wins = Number(ses.wins || 0) + 1; else ses.losses = Number(ses.losses || 0) + 1;
      ses.staked = r2(Number(ses.staked || 0) + amount);
      ses.pnl = r2(Number(ses.pnl || 0) + pnl);
      ses.peakPnl = Math.max(Number(ses.peakPnl || 0), ses.pnl);
      const prevStreak = Number(ses.streak || 0);
      ses.streak = won ? (prevStreak > 0 ? prevStreak + 1 : 1) : (prevStreak < 0 ? prevStreak - 1 : -1);
      if (ses.streak > Number(ses.bestStreak || 0)) ses.bestStreak = ses.streak;
      ses.lossStreak = won ? 0 : Number(ses.lossStreak || 0) + 1;
    }
    this.state.aviator.lastRound = {
      roundId: res.roundId, won, amount, payout, pnl, multiplier: won ? res.multiplier : 0,
      target: res.target, crashX: res.crashX || 0, at: res.at || Date.now()
    };
    this.log(won ? 'win' : 'loss',
      (won ? 'WIN' : 'LOSS') + ' · Aviator #' + String(res.roundId || '').slice(-6) +
      ' · ' + (won ? 'cashed out at ' + Number(res.multiplier || 0).toFixed(2) + 'x' : 'crashed at ' + Number(res.crashX || 0).toFixed(2) + 'x (target ' + Number(res.target || 0).toFixed(2) + 'x)') +
      ' · ' + money(amount) + ' · P&L ' + (pnl >= 0 ? '+' : '') + money(pnl) +
      (active ? ' · session ' + (ses.pnl >= 0 ? '+' : '') + money(ses.pnl) : ''));
    this.persist();
    this.emitUpdate(true);
    if (this.state.status === 'running' && active) {
      const s = this.state.settings;
      if (s.stopLoss > 0 && ses.pnl <= -Math.abs(s.stopLoss)) this.stop('stop_loss');
      else if (s.stopProfit > 0 && ses.pnl >= Math.abs(s.stopProfit)) this.stop('take_profit');
    }
  }

  applySavedState(saved) {
    if (!saved || typeof saved !== 'object') return;
    const base = emptyState();
    this.state = Object.assign(base, saved);
    this.state.settings = Object.assign(base.settings, saved.settings || {});
    // Normalize a saved provider to the logged-in site (WinGo 30s) unless Original 902 / Aviator was chosen.
    const sp = this.state.settings.provider;
    if (this.config.site === 'bgd88') {
      this.state.settings.provider = 'aviator';
    } else if (this.config.site === 'quotex') {
      this.state.settings.provider = 'quotex';
    } else if (sp !== 'tb902' && sp !== 'aviator') {
      this.state.settings.provider = this.config.site === 'dkwin' ? 'dkwin' : (this.config.site === 'amarclub' ? 'amarclub' : 'ar');
    }
    this.state.session = Object.assign(base.session, saved.session || {});
    this.state.current = Object.assign(base.current, saved.current || {});
    this.state.wallets = Object.assign(base.wallets, saved.wallets || {});
    this.state.demo = Object.assign({ balance: 1000, updatedAt: 0 }, saved.demo || {});
    this.state.settings.demoMode = this.state.settings.demoMode === true;
    this.state.trades = Array.isArray(saved.trades) ? saved.trades.slice(0, 400) : [];
    this.state.logs = Array.isArray(saved.logs) ? saved.logs.slice(0, 120) : [];
    this.state.results = Array.isArray(saved.results) ? saved.results.slice(0, 30) : [];
    this.state.transactions = Array.isArray(saved.transactions) ? saved.transactions : [];
    const savedAv = saved.aviator && typeof saved.aviator === 'object' ? saved.aviator : {};
    const avBase = base.aviator;
    this.state.aviator = Object.assign(avBase, {
      history: Array.isArray(savedAv.history) ? savedAv.history.slice(0, 25) : [],
      lastRound: savedAv.lastRound || null
    });
    const savedQx = saved.quotex && typeof saved.quotex === 'object' ? saved.quotex : {};
    this.state.quotex = Object.assign(base.quotex, savedQx);
  }

  // ---------- persistence (per-account files + per-account cloud doc) ----------
  loadAll() {
    try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { /* ignore */ }
    if (this.key) { try { fs.mkdirSync(path.dirname(this.configFile), { recursive: true }); } catch (e) { /* ignore */ } }
    // one-time migration from the old single-account config/state files
    if (this.key) {
      try {
        if (!fs.existsSync(this.configFile) && fs.existsSync(CONFIG_FILE)) {
          const old = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
          const oldKey = normSite(old.site) + ':' + String(old.phone || '');
          if (oldKey === this.key) fs.writeFileSync(this.configFile, JSON.stringify(old), 'utf8');
        }
        if (!fs.existsSync(this.stateFile) && fs.existsSync(STATE_FILE) && fs.existsSync(CONFIG_FILE)) {
          const old = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
          const oldKey = normSite(old.site) + ':' + String(old.phone || '');
          if (oldKey === this.key) fs.writeFileSync(this.stateFile, fs.readFileSync(STATE_FILE, 'utf8'));
        }
      } catch (e) { /* ignore migration errors */ }
    }
    if (fs.existsSync(this.configFile)) {
      try { this.config = Object.assign({ phone: '', password: '', site: 'ar' }, JSON.parse(fs.readFileSync(this.configFile, 'utf8'))); } catch (e) { /* ignore */ }
    }
    this.config.site = normSite(this.config.site);
    this.web = siteClient(this.config.site === 'quotex' ? 'ar' : this.config.site);
    if (fs.existsSync(this.stateFile)) {
      try {
        this.applySavedState(JSON.parse(fs.readFileSync(this.stateFile, 'utf8')));
      } catch (e) { this.log('error', 'state load failed: ' + e.message); }
    }
  }

  persist() {
    try {
      const out = {
        status: this.state.status,
        stopReason: this.state.stopReason,
        settings: this.state.settings,
        session: this.state.session,
        current: this.state.current,
        results: this.state.results,
        trades: this.state.trades.slice(0, 400),
        logs: this.state.logs.slice(0, 120),
        profile: this.state.profile,
        vip: this.state.vip,
        wallets: this.state.wallets,
        demo: this.state.demo,
        transactions: this.state.transactions,
        aviator: {
          history: (this.state.aviator && this.state.aviator.history) || [],
          lastRound: (this.state.aviator && this.state.aviator.lastRound) || null
        },
        quotex: Object.assign({}, this.state.quotex || {}, {
          session: (this.qx && this.qx.settings) || (this.state.quotex && this.state.quotex.session) || null
        }),
        updatedAt: Date.now()
      };
      try { fs.mkdirSync(path.dirname(this.stateFile), { recursive: true }); } catch (e) { /* ignore */ }
      fs.writeFileSync(this.stateFile, JSON.stringify(out), 'utf8');
      this.scheduleCloudPersist(out);
    } catch (e) { /* ignore disk errors */ }
  }

  // Mirror config + state to MongoDB so a Render restart/relaunch does not log the user out.
  scheduleCloudPersist(out) {
    this.cloudPending = out;
    if (this.cloudTimer) return;
    this.cloudTimer = setTimeout(() => {
      this.cloudTimer = null;
      const pending = this.cloudPending;
      this.cloudPending = null;
      if (!pending) return;
      db.saveEngineState({ config: this.config, state: pending }, this.key || undefined).catch(() => {});
    }, 1200);
    if (this.cloudTimer.unref) this.cloudTimer.unref();
  }

  log(level, msg) {
    this.state.logs.unshift({ t: Date.now(), level, msg });
    if (this.state.logs.length > 120) this.state.logs.length = 120;
  }

  emitUpdate(force) {
    const now = Date.now();
    if (!force && now - this.lastEmit < 300) return;
    this.lastEmit = now;
    this.state.updatedAt = now;
    try { this.emit('update', this.snapshot()); } catch (e) { /* ignore listener errors */ }
  }

  // never hand the Gemini key to the browser or the SSE stream
  publicSettings() {
    const s = this.state.settings || {};
    const out = Object.assign({}, s);
    delete out.aiKey;
    return out;
  }

  snapshot() {
    const s = this.state;
    return {
      serverTime: Date.now(),
      loggedIn: this.isLoggedIn(),
      status: s.status,
      stopReason: s.stopReason,
      settings: this.publicSettings(),
      session: s.session,
      current: s.current,
      results: s.results.slice(0, 16),
      trades: s.trades.slice(0, 80),
      logs: s.logs.slice(0, 40),
      profile: s.profile,
      vip: s.vip,
      wallets: s.wallets,
      demo: { mode: this.demoMode(), balance: this.demoBalance(), updatedAt: (s.demo && s.demo.updatedAt) || 0 },
      transactions: s.transactions,
      aviator: this.av && this.provider() === 'aviator' ? Object.assign({}, s.aviator, this.av.getState()) : s.aviator,
      quotex: this.qxState(),
      game: this.gameInfo(),
      smart: this.smartInfo(),
      nova: this.novaInfo(),
      ai: this.aiInfo(),
      updatedAt: s.updatedAt || Date.now()
    };
  }

  // what an unauthenticated browser is allowed to see: no account, no wallets, no history
  guestSnapshot() {
    const s = this.snapshot();
    s.loggedIn = false;
    s.status = 'stopped';
    s.stopReason = '';
    s.session = emptyState().session;
    s.trades = [];
    s.logs = [];
    s.profile = null;
    s.vip = null;
    s.wallets = { main: 0, play: 0, buckets: [], updatedAt: Date.now() };
    s.demo = { mode: false, balance: 0, updatedAt: 0 };
    s.transactions = [];
    s.ai = Object.assign({}, s.ai, { hasKey: false, keySource: 'none', voice: { seq: 0, line: '', at: 0, kind: '', issue: '' } });
    return s;
  }

  // Gemini analyst: one decision per round, cached by round id + risk state so the 1s tick loop
  // never stacks API calls. Returns a planBet-shaped object (skip or bet).
  aiTrader() {
    const s = this.state.settings || {};
    const key = String(s.aiKey || process.env.GEMINI_API_KEY || '').trim();
    const models = s.aiModel ? [s.aiModel] : null;
    if (!this.ai) this.ai = new GeminiTrader({ key, models: models || undefined });
    else if (key && key !== this.ai.key) this.ai.setKey(key);
    return this.ai;
  }

  aiInfo() {
    const ai = this.aiTrader();
    const s = this.state.settings || {};
    const source = s.aiKey ? 'settings' : (process.env.GEMINI_API_KEY ? 'env' : 'none');
    return Object.assign({ hasKey: ai.hasKey(), keySource: source, voice: this.aiVoice }, ai.info());
  }

  // Live voice: a human-sounding Banglish line spoken by the browser; Gemini writes the words
  // for entry decisions and post-settlement reactions. seq increments so every tab speaks once.
  sayAi(line, kind, issue) {
    const text = String(line || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 220);
    if (!text) return;
    const prev = Number((this.aiVoice && this.aiVoice.seq) || 0);
    this.aiVoice = { seq: prev + 1, line: text, at: Date.now(), kind: kind || '', issue: String(issue || '') };
    this.log('info', 'Gemini voice · ' + text);
    this.emitUpdate(true);
  }

  voiceEntryFallback(pick, amount, recovering, lossStreak) {
    const side = pick && pick.label ? pick.label : 'ei side';
    const stake = money(amount);
    if (recovering > 0) {
      return 'Ager ' + (lossStreak > 1 ? lossStreak + ' ta' : 'ta') + ' loss hoyeche, ebar ' + side + ' e ' + stake + ' diye recovery try korchi.';
    }
    return 'Ekhon market ta ' + side + ' dekhanor sombhona beshi, tai ' + stake + ' diye ' + side + ' e dhukchi.';
  }

  voiceResultFallback(trade, won) {
    const label = (trade && trade.label) || 'bet';
    const stake = money(trade && trade.amount);
    const pnl = Math.abs(Number((trade && trade.pnl) || 0));
    const ses = this.state.session || {};
    if (won) {
      return 'Win hoyeche! ' + label + ' e ' + stake + ' diye ' + money(pnl) + ' profit holo, ekhon mune rakhi.';
    }
    const ls = Number(ses.lossStreak || 0);
    if (ls >= 2) return 'Abari loss holo ' + money(pnl) + '. ' + ls + ' ta loss por por e, panic na kore next round e recovery plan korbo.';
    return 'Ei round ta loss holo ' + money(pnl) + '. Chinta nei, next round e side ta carefully dekhe abar try korbo.';
  }

  maybeSettlementVoice(trade, won) {
    const s = this.state.settings || {};
    if (String(s.strategy || '') !== 'ai' || s.aiVoice === false) return;
    if (this.aiVoiceBusy) return;
    const ses = this.state.session || {};
    const fallback = this.voiceResultFallback(trade, won);
    const ai = this.aiTrader();
    if (!ai.hasKey()) { this.sayAi(fallback, 'result', trade.issueNumber); return; }
    const ctx = {
      won: !!won,
      side: trade.side,
      label: trade.label,
      amount: trade.amount,
      pnl: trade.pnl,
      number: trade.number,
      lossStreak: ses.lossStreak,
      streak: ses.streak,
      rounds: ses.rounds,
      wins: ses.wins,
      losses: ses.losses,
      sessionPnl: ses.pnl,
      balance: this.state.wallets.play,
      stopLoss: s.stopLoss,
      stopProfit: s.stopProfit,
      stopped: this.state.status !== 'running',
      entrySay: trade.ai && trade.ai.say
    };
    this.aiVoiceBusy = true;
    let finished = false;
    let hardTimer = null;
    const release = line => {
      if (finished) return;
      finished = true;
      if (hardTimer) clearTimeout(hardTimer);
      this.aiVoiceBusy = false;
      this.sayAi(line || fallback, 'result', trade.issueNumber);
    };
    hardTimer = setTimeout(() => release(fallback), 10000);
    ai.commentate(ctx).then(r => release(r && r.ok && r.say)).catch(() => release(''));
  }

  // AI chop gate: a strictly alternating sequence (BIG SMALL BIG SMALL) has no trend to follow, so
  // following the last result just bets the opposite side every round and bleeds. Stand aside until
  // the market normalizes — a side repeats (two same results in a row) — then trade again. No forced
  // probe while it stays choppy; it resumes automatically as soon as the alternation breaks.
  aiChopGate(ses, results, mode, issue) {
    if (!ses) return false;
    const chop = zigzagInfo(results, mode);
    if (chop.choppy) {
      const now = Date.now();
      if (!ses.chopSince) {
        ses.chopSince = now;
        ses.chopProbe = false;
        ses.chopLastLog = 0;
        const seq = chop.sides.slice(0, 4).reverse().join(' → ');
        this.log('info', 'AI wait · choppy market · ' + seq + ' · ' + chop.flips + '/' + chop.pairs +
          ' flips (' + Math.round(chop.flipRate * 100) + '%) · standing aside until a side repeats (market normal)');
        this.sayAi('Market ekhon zigzag e cholche, ' + seq + ' — kono trend nei. Market normal hole abar trade korbo.', 'wait', issue);
        this.persist();
        this.emitUpdate(true);
      } else if (now - Number(ses.chopLastLog || 0) > 45000) {
        ses.chopLastLog = now;
        this.log('info', 'AI wait · still choppy · ' + chop.sides.slice(0, 4).reverse().join(' → ') +
          ' · waiting for a side repeat to confirm trend');
        this.persist();
      }
      return true;
    }
    if (ses.chopSince || ses.chopProbe) {
      const waited = ses.chopSince ? Math.round((Date.now() - ses.chopSince) / 1000) : 0;
      ses.chopSince = 0;
      ses.chopProbe = false;
      ses.chopLastLog = 0;
      this.log('info', 'AI wait over · market normal · ' + chop.sides.slice(0, 3).reverse().join(' → ') +
        ' repeat confirmed' + (waited ? ' after ' + waited + 's' : '') + ' · trading again');
      this.sayAi('Market abar normal hoyeche, trend confirm hoyeche — ebar trade korchi.', 'wait', issue);
      this.persist();
      this.emitUpdate(true);
    }
    return false;
  }

  // AI trade post-loss analysis pause: after 4 straight losses wait 3 minutes for a market
  // review, then clear the pause and let the normal gate decide (chop wait or trade).
  aiAnalysisGate(ses, issue) {
    if (!ses) return false;
    const until = Number(ses.aiPauseUntil || 0);
    if (!until) return false;
    const remain = until - Date.now();
    if (remain > 0) return true;
    ses.aiPauseUntil = 0;
    ses.aiPauseLosses = 0;
    this.aiCache = { key: '', plan: null, at: 0 };
    this.log('info', 'AI analysis complete · 3 min market review done · trading resume · checking market');
    this.sayAi('Market analysis sesh, ekhon trend dekhe trade korbo.', 'wait', issue);
    this.persist();
    this.emitUpdate(true);
    return false;
  }

  async aiPlan(s, ses, results, previousIssue, balance, opts) {
    const ai = this.aiTrader();
    // preview = the Live Market hint: same analysis, but it never trades and logs under its own tag
    const preview = !!(opts && opts.preview);
    const tag = preview ? 'AI hint' : 'Gemini';
    if (!ai.hasKey()) {
      if (!this.aiWarned) {
        this.aiWarned = true;
        this.log('error', 'AI trade: Gemini API key missing — paste a key in Auto-Trader');
      }
      return { action: 'skip', why: 'ai-no-key' };
    }
    const base = Number(s.amount || 1);
    const ls = Math.max(0, Number(ses.lossStreak || 0));
    const mult = ladderMultiplier(ls);
    const bal = Number(balance || 0);
    const sl = Number(s.stopLoss || 0);
    const pnl = Number(ses.pnl || 0);
    const room = sl > 0 ? Math.max(0, sl + pnl) : bal;

    // settled bets + the money still stuck in the open losing run, so the stake can carry it
    const settled = (Array.isArray(this.state.trades) ? this.state.trades : []).filter(t => t.status === 'won' || t.status === 'lost');
    const recentBets = settled.slice(0, 8).map(t => ({
      side: t.side, amount: t.amount, result: t.status, pnl: t.pnl, number: t.number
    }));
    let recovering = 0;
    for (const t of settled) {
      if (t.status !== 'lost') break;
      recovering += Math.abs(Number(t.pnl || 0));
    }

    // Recovery sizing. A win pays 1.96x, so 0.96 net per taka staked: clearing the open run plus
    // one base unit needs ceil((run + base) / 0.96). That number - not the minimum stake - is the
    // recovery step, and it is bounded only by the wallet and the remaining stop-loss room.
    const recoveryNeed = recovering > 0 ? Math.ceil((recovering + base) / 0.96) : 0;
    const freshCap = Math.max(1, Math.floor(bal * 0.2)); // no losing run: keep one bet inside 20% of the wallet
    const wanted = recovering > 0 ? recoveryNeed : freshCap;
    const perBetCap = Math.max(0, Math.floor(Math.min(bal, room, wanted)));
    const minStake = Math.max(1, Math.floor(base));

    const cacheKey = String(previousIssue || '') + '|' + ls + '|' + Number(ses.pnl || 0).toFixed(2) + '|' + bal.toFixed(2);
    const c = this.aiCache;
    if (c.key === cacheKey && c.plan) return c.plan;
    if (c.key === cacheKey && !c.plan && Date.now() - c.at < 4000) return { action: 'skip', why: 'ai-wait' };

    const t0 = Date.now();
    let d = await ai.decide({
      mode: s.mode,
      results: (Array.isArray(results) ? results : []).slice(0, 20),
      recentBets,
      recovering: r2(recovering),
      balance: bal,
      baseAmount: base,
      ladderMultiplier: mult,
      ladderAmount: r2(base * mult),
      lossStreak: ls,
      pnl: Number(ses.pnl || 0),
      rounds: Number(ses.rounds || 0),
      wins: Number(ses.wins || 0),
      losses: Number(ses.losses || 0),
      stopLoss: Number(s.stopLoss || 0),
      stopProfit: Number(s.stopProfit || 0),
      maxPerBet: perBetCap,
      provider: this.provider(),
      awaitingTrend: !!ses.awaitingTrend
    });
    const ms = Date.now() - t0;

    if (!d.ok) {
      this.aiCache = { key: cacheKey, plan: null, at: Date.now() };
      if (!preview) this.log('warn', tag + ' decision failed (' + d.error + ') · following the last result this round');
      return planBet(s, ses, results, previousIssue, 'smart');
    }
    let overridden = false;
    if (d.action === 'skip') {
      if (perBetCap < minStake) {
        this.aiCache = { key: cacheKey, plan: null, at: Date.now() };
        if (!preview) {
          this.log('error', 'Stop loss reached · headroom ' + money(room) + ' cannot cover a ' + money(minStake) + ' bet · session stopped');
          this.stop('stop_loss');
        }
        return { action: 'skip', why: 'ai-sl-room', ai: { model: d.model, confidence: d.confidence, reason: d.reason, amount: 0, say: d.say || '' } };
      }
      // AI trade must not sit out all day on a timid 45% read. True zigzag markets are already
      // blocked by aiChopGate, so in a normal market take the better side deterministically
      // (follow the latest settled draw / trend) instead of skipping.
      const fb = planBet(s, ses, results, previousIssue, 'smart');
      const newest = (Array.isArray(results) ? results : [])[0];
      const pickF = (fb && fb.action === 'bet' && fb.pick) || (newest ? sideFromResult(newest, s.mode) : randomSide(s.mode));
      if (!pickF) {
        this.aiCache = { key: cacheKey, plan: null, at: Date.now() };
        return { action: 'skip', why: 'ai-no-side', ai: { model: d.model, confidence: d.confidence, reason: d.reason, amount: 0, say: d.say || '' } };
      }
      const fbAmount = Math.max(minStake, Math.floor(fb && fb.action === 'bet' ? Number(fb.amount || base) : base));
      if (!preview) {
        this.log('info', tag + ' skip overridden · ' + Math.round((d.confidence || 0) * 100) + '% · market normal · taking ' +
          pickF.label + ' ' + money(Math.min(fbAmount, Math.max(1, perBetCap))) + ' · ' + (d.reason || 'no clear edge'));
      }
      d = Object.assign({}, d, { action: 'bet', side: pickF.side, amount: fbAmount, stake: 'ladder' });
      overridden = true;
    }
    const pick = aiSideLabel(d.side, s.mode);
    if (!pick) {
      this.aiCache = { key: cacheKey, plan: null, at: Date.now() };
      this.log('warn', 'Gemini returned side "' + d.side + '" outside the active market · skipped');
      return { action: 'skip', why: 'ai-bad-side', ai: { model: d.model, confidence: d.confidence, reason: d.reason, amount: 0, say: d.say || '' } };
    }

    // Gemini sizes the bet; the engine then enforces the rails: wallet, stop-loss room and the
    // recovery step. With an open losing run the recovery step wins over a smaller model number.
    let amount = d.amount ? Math.round(d.amount) : r2(base * (d.stake === 'base' ? 1 : (d.stake === 'double' ? Math.min(mult * 2, 2 ** MAX_DOUBLE_STEPS) : mult)));
    if (amount < minStake) amount = minStake;
    if (perBetCap < 1) {
      this.log('info', 'Gemini side ' + pick.label + ' skipped · stop-loss headroom ' + money(room) + ' is below one bet');
      return { action: 'skip', why: 'ai-sl-room', ai: { model: d.model, confidence: d.confidence, reason: d.reason, amount: 0, say: d.say || '' } };
    }
    let lift = 0;
    if (recovering > 0) {
      const step = Math.min(recoveryNeed, perBetCap);
      if (step > amount) { lift = step - amount; amount = step; }
    }
    if (amount > perBetCap) amount = perBetCap;

    const mul = r2(amount / base);
    const back = r2(amount * 0.96);
    const clears = recovering > 0 && back >= recovering;

    const plan = {
      action: 'bet', pick, multiplier: mul, amount,
      ai: {
        model: d.model, confidence: d.confidence, reason: d.reason, stake: d.stake, recovering: r2(recovering), recoveryNeed, lift: r2(lift),
        overridden,
        say: (overridden || !d.say) ? this.voiceEntryFallback(pick, amount, recovering, ls) : d.say
      }
    };
    this.aiCache = { key: cacheKey, plan, at: Date.now() };
    if (!preview) this.log('info', tag + ': ' + pick.label + ' ' + money(amount) + (mul > 1 ? ' (' + mul + 'x)' : '') +
      ' · ' + Math.round((d.confidence || 0) * 100) + '% conf · ' + (d.reason || 'no note') +
      (recovering > 0
        ? ' · recovery: run ' + money(recovering) + ', this bet returns ' + money(back) + (clears
          ? ' → clears the run'
          : ' → partial, needs ' + money(recoveryNeed) + ' but balance/stop-loss room only allows ' + money(perBetCap))
        : '') +
      ' · ' + d.model + ' · ' + ms + 'ms');
    if (!preview) this.emitUpdate(true);
    return plan;
  }

  // Live Market: Gemini's read for the round that is open right now, without placing anything.
  async previewAi() {
    const ai = this.aiTrader();
    if (!ai.hasKey()) return { ok: false, msg: 'Gemini API key missing — paste it in Execution Desk' };
    const results = this.provider() === 'tb902'
      ? (this.tbg && this.tbg.ready ? this.tbg.getResults() : [])
      : (this.state.results || []);
    if (!Array.isArray(results) || !results.length) return { ok: false, msg: 'Waiting for the first draw' };
    const plan = await this.aiPlan(this.state.settings, this.state.session, results,
      String(results[0].issueNumber || ''), Number(this.state.wallets.play || 0), { preview: true });
    const a = plan.ai || {};
    const out = {
      ok: true,
      action: plan.action === 'bet' ? 'bet' : 'skip',
      side: plan.pick ? plan.pick.side.toLowerCase() : '',
      label: plan.pick ? plan.pick.label : 'SKIP',
      amount: plan.action === 'bet' ? plan.amount : 0,
      confidence: Number(a.confidence || 0),
      reason: a.reason || (plan.why === 'ai-no-key' ? 'no api key' : ''),
      model: a.model || ai.info().model || '',
      at: Date.now(),
      issue: String(results[0].issueNumber || '')
    };
    return out;
  }

  // One-tap manual bet from the Live Market panel. Same risk rails as the engine: wallet balance,
  // one bet per round, and the round must still be open.
  async manualBet(side, amount) {
    if (this.authLost && !this.demoMode()) return { ok: false, msg: 'Site session expired — website e abar login koro' };
    if (this.provider() === 'quotex') {
      const pickQx = pickQxSide(side);
      if (!pickQx) return { ok: false, msg: 'Quotex side must be CALL (up/buy) or PUT (down/sell)' };
      if (!this.qx || !this.qx.ready) return { ok: false, msg: 'Quotex is not connected yet — wait a few seconds' };
      const amtQx = Math.max(1, Math.round((Number(amount) || 0) * 100) / 100);
      if (!Number.isFinite(amtQx) || amtQx < 1) return { ok: false, msg: 'Quotex stake must be at least $1' };
      const sQx = this.state.settings || {};
      if (this.state.trades.some(t => t.provider === 'quotex' && t.status === 'pending')) {
        return { ok: false, msg: 'A Quotex trade is already open — wait for this expiry to settle' };
      }
      const okQx = await this.placeBetQx(amtQx, pickQx.side, null, 'manual ' + pickQx.label);
      if (!okQx) return { ok: false, msg: 'Quotex order rejected — check the last log line' };
      return { ok: true, msg: 'Placed ' + pickQx.label + ' $' + amtQx + ' on ' + (sQx.qxAsset || 'EURUSD_otc') + ' · ' + qxExpiryLabel(sQx) };
    }
    const s = this.state.settings;
    // manual desk offers both families at once: BIG/SMALL and RED/GREEN (no violet)
    const pick = aiSideLabel(side, 'color') || aiSideLabel(side, 'bigsmall');
    if (!pick) return { ok: false, msg: 'Pick BIG / SMALL / RED / GREEN' };
    const amt = Math.max(1, Math.round(Number(amount) || 0));
    if (this.provider() !== 'tb902') return this.manualBetSaas(pick, amt);
    const tbg = this.tbg;
    if (!tbg || !tbg.ready) return { ok: false, msg: 'Market is not connected yet — wait for LIVE' };
    const r = tbg.getRound();
    if (!r || r.sta !== 1) return { ok: false, msg: 'Betting is closed for this round' };
    if (r.bettingEndAt - Date.now() < 5000) return { ok: false, msg: 'Too late in this round — wait for the next one' };
    if (this.state.trades.some(t => String(t.tbRbd || '') === String(r.rbd))) {
      return { ok: false, msg: 'A bet is already placed on WinGo 902 #' + String(r.rbd).slice(-4) };
    }
    const demoOn = this.demoMode();
    const bal = demoOn ? this.demoBalance() : Number(this.state.wallets.play || 0);
    if (amt > bal) {
      const lowMsg = (demoOn ? 'Demo balance ' : 'Game wallet ') + money(bal) + ' is below ' + money(amt);
      this.tgNotify('[BALANCE LOW] Manual bet kora jacche na — balance nai', lowMsg);
      return { ok: false, msg: lowMsg };
    }
    const slot = pick.side === 'Big' ? SLOT.BIG
      : pick.side === 'Small' ? SLOT.SMALL
        : pick.side === 'Green' ? SLOT.GREEN : SLOT.RED;
    const base = Math.max(1, Number(s.amount || 1));
    const placed = await this.placeBetTb(r, amt, pick, slot, r2(amt / base), base, null);
    if (!placed) return { ok: false, msg: 'Bet rejected by the game' };
    const t = this.state.trades[0];
    if (t && String(t.tbRbd) === String(r.rbd)) { t.strategy = 'manual'; t.manual = true; }
    this.attemptedIssues.add(r.rbd);
    this.persist();
    this.log('info', 'Manual bet · ' + pick.label + ' ' + money(amt) + ' · WinGo 902 #' + String(r.rbd).slice(-4));
    this.emitUpdate(true);
    return { ok: true, msg: 'Placed ' + pick.label + ' ' + money(amt) + ' on #' + String(r.rbd).slice(-4) };
  }

  // Manual bet on the SaaS WinGo 30s market (BDT Game / DK Win): same rails, signed HTTP bet.
  async manualBetSaas(pick, amt) {
    const c = this.state.current || {};
    if (!c.issueNumber) return { ok: false, msg: 'Waiting for the open round' };
    const remain = c.endTime ? c.endTime - Date.now() : 0;
    if (c.phase !== 'BETTING' || remain <= 5000) return { ok: false, msg: 'Too late in this round — wait for the next one' };
    if (this.state.trades.some(t => !t.tbRbd && String(t.issueNumber || '') === String(c.issueNumber))) {
      return { ok: false, msg: 'A bet is already placed on #' + String(c.issueNumber).slice(-4) };
    }
    const demoOn = this.demoMode();
    const bal = demoOn ? this.demoBalance() : Number(this.state.wallets.play || 0);
    if (amt > bal) {
      const lowMsg = (demoOn ? 'Demo balance ' : 'Game wallet ') + money(bal) + ' is below ' + money(amt);
      this.tgNotify('[BALANCE LOW] Manual bet kora jacche na — balance nai', lowMsg);
      return { ok: false, msg: lowMsg };
    }
    const s = this.state.settings;
    const base = Math.max(1, Number(s.amount || 1));
    const placed = await this.placeBet(c.issueNumber, c.endTime, amt, pick, r2(amt / base), base, null);
    if (!placed) return { ok: false, msg: 'Bet rejected by the game' };
    const t = this.state.trades[0];
    if (t && String(t.issueNumber) === String(c.issueNumber)) { t.strategy = 'manual'; t.manual = true; }
    this.attemptedIssues.add(String(c.issueNumber));
    this.persist();
    this.log('info', 'Manual bet · ' + pick.label + ' ' + money(amt) + ' · ' + this.siteName() + ' #' + String(c.issueNumber).slice(-4));
    this.emitUpdate(true);
    return { ok: true, msg: 'Placed ' + pick.label + ' ' + money(amt) + ' on #' + String(c.issueNumber).slice(-4) };
  }

  // ---------- ADIAT NOVA STAGE signal feed (posted by the adiat-ai HTML page) ----------
  setNovaSignal(input) {
    const raw = input && typeof input === 'object' ? input : {};
    const mRaw = String(raw.market || raw.target || '30S').toUpperCase().replace(/[^0-9A-Z]/g, '');
    const market = (mRaw.includes('1M') || mRaw === '60' || mRaw === '60S') ? '1M' : '30S';
    const sigTxt = String(raw.signal || raw.side || raw.pick || '').trim().toUpperCase();
    if (sigTxt !== 'BIG' && sigTxt !== 'SMALL' && sigTxt !== 'RED' && sigTxt !== 'GREEN') {
      return { ok: false, msg: 'signal must be BIG/SMALL/RED/GREEN' };
    }
    const stageRaw = parseInt(String(raw.stage || raw.stageNo || '').replace(/[^0-9]/g, ''), 10);
    const stage = Math.max(1, Math.min(NOVA_MAX_STAGE, Number.isFinite(stageRaw) ? stageRaw : 1));
    let mult = Number(String(raw.mult || raw.multiplier || '').replace(/x$/i, ''));
    if (!Number.isFinite(mult) || mult < 1) mult = NOVA_MULT[stage - 1] || 1;
    mult = Math.min(NOVA_MULT[NOVA_MULT.length - 1], Math.max(1, Math.round(mult * 100) / 100));
    const sig = {
      ok: true,
      market,
      signal: sigTxt,
      color: String(raw.color || '').trim().toUpperCase(),
      stage,
      mult,
      multLabel: mult + 'x',
      period: String(raw.period || '').replace(/[^0-9A-Za-z]/g, '').slice(-3),
      issue: String(raw.issue || raw.periodId || '').replace(/[^0-9A-Za-z]/g, ''),
      periodMs: Math.max(1000, Math.min(600000, Number(raw.periodMs) || (market === '1M' ? 60000 : 30000))),
      at: Date.now()
    };
    if (!this.novaSignals) this.novaSignals = new Map();
    this.novaSignals.set(market, sig);
    if (String(this.state.settings.strategy || '') === 'nova' && this.state.status === 'running') {
      this.log('info', 'NOVA signal · ' + market + ' · ' + sig.signal + ' · stage ' + sig.stage + ' · ' + sig.multLabel + (sig.period ? ' · period ' + sig.period : ''));
    }
    this.emitUpdate(true);
    return sig;
  }

  novaSignalFor(market, issue) {
    const sig = this.novaSignals && this.novaSignals.get ? this.novaSignals.get(String(market || '30S')) : null;
    if (!sig) return null;
    const now = Date.now();
    const age = now - Number(sig.at || 0);
    const periodMs = Number(sig.periodMs) || 30000;
    const maxAge = Math.max(45000, Math.min(NOVA_SIGNAL_MAX_AGE_MS, periodMs * 2 + 10000));
    if (age > maxAge) return null;
    const is = String(issue || '').replace(/\D/g, '');
    const sigIssue = String(sig.issue || '').replace(/\D/g, '');
    const sigPeriod = String(sig.period || '').replace(/\D/g, '');
    if (is && sigIssue && (sigIssue === is || sigIssue.slice(-3) === is.slice(-3))) return sig;
    if (is && sigPeriod && sigPeriod.slice(-3) === is.slice(-3)) return sig;
    // HTML draw numbers and WinGo 902 rbd keys can use different formats: accept the freshest signal
    // for roughly one period window instead of dropping the round on a numbering mismatch.
    if (age <= periodMs + 8000) return sig;
    return null;
  }

  novaAutoSignal(results, ses) {
    const nums = (Array.isArray(results) ? results : [])
      .map(r => Number(r && r.number !== null && r.number !== undefined && r.number !== '' ? r.number : NaN))
      .filter(n => Number.isFinite(n));
    const sig = novaPredictSize(nums);
    if (!sig) return null;
    const idx = Math.min(NOVA_MULT.length - 1, Math.max(0, Number((ses && ses.lossStreak) || 0)));
    return {
      market: '30S', signal: sig, color: '', stage: idx + 1, mult: NOVA_MULT[idx], multLabel: NOVA_MULT[idx] + 'x',
      period: '', issue: '', periodMs: 30000, at: Date.now(), source: 'auto'
    };
  }

  novaPlan(market, issue, s, results) {
    let sig = this.novaSignalFor(market, issue);
    let source = sig ? 'html' : 'auto';
    if (!sig) sig = this.novaAutoSignal(results, this.state.session);
    if (!sig) return { action: 'skip', why: 'awaiting-nova-signal' };
    const pick = novaPickOf(sig);
    if (!pick) return { action: 'skip', why: 'nova-signal-side' };
    const base = Number((s && s.amount) || 1) || 1;
    // Engine-tracked stage is authoritative for the stake: wins reset to 1x, losses keep doubling
    // 1x -> 2x -> 4x -> ... -> 32x -> 64x -> 128x ... -> 4096x and never fall back to 1x mid-streak.
    const idx = novaStageIndex(sig, this.state.session);
    const mult = NOVA_MULT[idx];
    return {
      action: 'bet',
      pick,
      multiplier: mult,
      amount: r2(base * mult),
      nova: { market, signal: sig.signal, stage: idx + 1, mult, period: sig.period, issue: sig.issue, at: sig.at, source, htmlStage: sig.stage || 0 }
    };
  }

  novaInfo() {
    const out = {};
    if (this.novaSignals && this.novaSignals.forEach) {
      this.novaSignals.forEach((sig, market) => {
        out[market] = {
          market, signal: sig.signal, color: sig.color, stage: sig.stage, mult: sig.mult,
          multLabel: sig.multLabel, period: sig.period, issue: sig.issue, at: sig.at
        };
      });
    }
    return out;
  }

  // Derived view of the ladder: smart follow has the zigzag guard slot, random side is pure doubling.
  smartInfo() {
    const s = this.state.settings || {};
    const ses = this.state.session || {};
    const st = String(s.strategy || 'smart');
    const ls = Math.max(0, Number(ses.lossStreak || 0));
    const smart = st === 'smart';
    const analyzing = smart && !!ses.awaitingTrend;
    const guardSince = Number(ses.guardSince || 0);
    const base = Number(s.amount || 1);
    if (st === 'nova') {
      const resList = this.provider() === 'tb902' && this.tbg && typeof this.tbg.getResults === 'function' ? this.tbg.getResults() : this.state.results;
      let sig = this.novaSignalFor('30S', this.state.current && this.state.current.issueNumber);
      let sigSource = sig ? 'html' : 'auto';
      if (!sig) sig = this.novaAutoSignal(resList, ses);
      const idx = sig ? novaStageIndex(sig, ses) : Math.min(NOVA_LADDER.length - 1, ls);
      const nxMul = NOVA_MULT[idx];
      return {
        strategy: st,
        ai: false,
        phase: 'NOVA',
        lossStreak: ls,
        awaitingTrend: false,
        guardSince: 0,
        guardWaitMs: GUARD_MAX_WAIT_MS,
        guardRemainMs: 0,
        baseAmount: base,
        nextMultiplier: nxMul,
        nextAmount: r2(base * nxMul),
        ladder: NOVA_LADDER.slice(),
        nova: sig ? { market: sig.market, signal: sig.signal, color: sig.color, stage: idx + 1, mult: nxMul, multLabel: nxMul + 'x', period: sig.period, issue: sig.issue, at: sig.at, source: sigSource, htmlStage: sig.stage || 0 } : null
      };
    }
    const mult = ladderMultiplier(ls);
    const ladder = [];
    for (let i = 0; i <= 6; i++) {
      if (smart && i === GUARD_AFTER_LOSSES) ladder.push('zigzag guard');
      ladder.push((2 ** i) + 'x');
    }
    return {
      strategy: st,
      ai: st === 'ai',
      phase: analyzing ? 'ANALYZING' : (st === 'random' ? 'RANDOM' : (st === 'less' ? 'LESS' : 'FOLLOWING')),
      lossStreak: ls,
      awaitingTrend: analyzing,
      guardSince: analyzing ? guardSince : 0,
      guardWaitMs: GUARD_MAX_WAIT_MS,
      guardRemainMs: analyzing && guardSince > 0 ? Math.max(0, GUARD_MAX_WAIT_MS - (Date.now() - guardSince)) : 0,
      baseAmount: base,
      nextMultiplier: mult,
      nextAmount: r2(base * mult),
      ladder
    };
  }

  // ---------- auth / profile ----------
  normalizePhone(raw) {
    let d = String(raw || '').replace(/\D/g, '');
    if (d.length === 10) d = '880' + d;
    else if (d.length === 11 && d.startsWith('0')) d = '880' + d.slice(1);
    return d;
  }

  // Real site games (scraped GetGameUrl): Aviator via Spribe uses the logged-in site wallet.
  async launchGame(game) {
    const g = String(game || '').toLowerCase();
    if (g !== 'aviator') return { ok: false, msg: 'Unknown game' };
    const r = await this.webCall('GetGameUrl', {
      vendorCode: 'SPRIBE',
      gameCode: 'aviator',
      returnUrl: this.web.origin || 'https://hgnice.bet',
      deviceType: 1
    });
    const j = r.json || {};
    if (j.code !== 0 || !j.data || !j.data.url) return { ok: false, msg: j.msg || ('Could not open Aviator (HTTP ' + r.status + ')') };
    return { ok: true, game: 'aviator', url: j.data.url };
  }

  async loginWeb() {
    if (!this.config.phone || (!this.config.password && !this.config.qxCookies && !this.config.qxSession)) return false;
    if (this.config.site === 'quotex') return this.connectQx();
    // single-flight: HGNICE rate-limits repeated Logins (Cloudflare 1015), so never stack attempts
    for (let i = 0; i < 24 && this.loggingIn; i++) await sleep(250);
    if (!this.config.phone || !this.config.password) return false;
    this.loggingIn = true;
    try {
      const lr = await this.web.login(this.config.phone, this.config.password);
      if (!lr.ok) {
        this.log('error', this.siteName() + ' login failed: ' + (lr.msg || 'unknown'));
        return false;
      }
      this.saas.setToken(lr.lotteryToken);
      // The fresh URL token is read-only until the first GET answers with a refreshed Authorization header.
      await this.fetchPlayBalance();
      this.authLost = false;
      this.authLostReason = '';
      this.log('auth', this.siteName() + ' session refreshed · ' + this.config.phone + ' · play wallet ' + money(this.state.wallets.play));
      if (this.provider() === 'tb902') this.connectTbg().catch(() => {});
      return true;
    } finally {
      this.loggingIn = false;
    }
  }

  // Token expired or the account was signed in on the main site: never auto-login in the background.
  // Keep config intact (website session stays valid) and stop trading until an explicit website login.
  markAuthLost(detail = '') {
    if (this.authLost) return;
    if (!this.config.phone || !this.config.password) return;
    this.authLost = true;
    this.authLostReason = String(detail || 'session expired');
    this.resumeAfterLogin = this.state.status === 'running';
    if (this.state.status === 'running') {
      this.stop('session_expired');
    } else {
      this.state.stopReason = 'session_expired';
      if (this.state.session) this.state.session.stopReason = 'session_expired';
    }
    try { this.dropTbg(); } catch (e) { /* ignore */ }
    try { this.dropAv(); } catch (e) { /* ignore */ }
    if (this.state.aviator) { this.state.aviator.connected = false; this.state.aviator.ready = false; }
    this.log('auth', this.siteName() + ' session expired (' + this.authLostReason + ') — auto-login bondho, website e abar login koro');
    this.persist();
    this.emitUpdate(true);
  }

  // Website login (our /api/login) refreshes the live engine's site token without an extra site login.
  // Clears authLost, reconnects sockets, and resumes auto-trade if it was running when the session expired.
  async applyWebsiteLogin(probe, lr) {
    if (!this.config.phone || (!this.config.password && !this.config.qxCookies && !this.config.qxSession)) return false;
    if (this.config.site === 'quotex') {
      this.authLost = false;
      this.authLostReason = '';
      this.lastQxTry = 0;
      await this.connectQx().catch(() => false);
      this.ensureTicker();
      this.emitUpdate(true);
      return true;
    }
    const client = probe || {};
    const res = lr || {};
    const token = client.token || res.token || '';
    const expiresAt = client.expiresAt || 0;
    const refreshToken = client.refreshToken || '';
    const account = client.account || res.account || null;
    const lotteryToken = res.lotteryToken || client.lotteryToken || '';
    if (token && this.web) {
      this.web.token = token;
      this.web.expiresAt = expiresAt || (Date.now() + 45 * 60 * 1000);
      if (refreshToken) this.web.refreshToken = refreshToken;
    }
    if (account && this.web) this.web.account = account;
    if (lotteryToken) this.saas.setToken(lotteryToken);
    const wasLost = this.authLost;
    const resume = this.resumeAfterLogin && (this.state.stopReason === 'session_expired' || wasLost);
    this.authLost = false;
    this.authLostReason = '';
    this.resumeAfterLogin = false;
    this.attemptedIssues = new Set();
    this.lastWebAt = 0;
    this.lastBalAt = 0;
    if (this.provider() === 'tb902') this.connectTbg().catch(() => {});
    if (this.provider() === 'aviator') this.connectAv().catch(() => {});
    try { await this.refreshPlayBalance(); } catch (e) { /* ignore */ }
    try { await this.refreshWeb(); } catch (e) { /* ignore */ }
    this.lastWebAt = Date.now();
    if (this.authLost) {
      // token from the probe did not take — leave authLost set and wait for the next website login
      this.emitUpdate(true);
      return false;
    }
    if (resume) {
      this.state.status = 'running';
      this.state.stopReason = '';
      if (this.state.session) this.state.session.stopReason = '';
      if (this.provider() === 'aviator' && this.av) {
        const s = this.state.settings;
        this.av.setBetConfig({ amount: s.avAmount, risk: normalizeRisk(s.avRisk) });
      }
      this.log('start', 'Website login detected · auto-trade resumed · session P&L ' + money(this.state.session && this.state.session.pnl));
    } else if (wasLost) {
      this.state.stopReason = '';
      if (this.state.session) this.state.session.stopReason = '';
      this.log('auth', this.siteName() + ' session restored · website login');
    }
    this.ensureTicker();
    this.persist();
    this.emitUpdate(true);
    return true;
  }

  logout() {
    if (this.state.status === 'running') this.stop('manual');
    this.dropTbg();
    this.dropAv();
    this.dropQx();
    this.config = { phone: '', password: '', site: 'ar' };
    try { fs.unlinkSync(this.configFile); } catch (e) { /* already gone */ }
    this.web = siteClient('ar');
    this.saas = new SaasClient('');
    const keepResults = this.state.results;
    this.state = emptyState();
    this.state.results = keepResults;
    this.attemptedIssues = new Set();
    this.lastWebAt = 0;
    this.lastBalAt = 0;
    this.authLost = false;
    this.authLostReason = '';
    this.resumeAfterLogin = false;
    this.sessionSeq += 1;
    this.persist();
    this.emitUpdate(true);
    return { ok: true };
  }

  // Quotex login: HTTP email/password (with optional email verification code) then WS connect.
  async _loginQuotex(email, pwd) {
    const em = String(email || '').trim();
    if (!em || !pwd) return { ok: false, msg: 'Quotex email and password required' };
    const old = { phone: this.config.phone, password: this.config.password, site: this.config.site };
    if (this.state.status === 'running') this.stop('manual');
    this.dropQx();
    this.config = { phone: em, password: pwd, site: 'quotex' };
    const qx = new QuotexClient({ email: em, password: pwd });
    this._wireQx(qx);
    this.qx = qx;
    this.loggingIn = true;
    let lr;
    try { lr = await qx.httpLogin(); } finally { this.loggingIn = false; }
    if (!lr.ok) {
      if (lr.needCode) {
        // keep the half-logged-in client so submitLoginCode can finish on the same HTTP session
        this.log('auth', 'Quotex verification code required — email e code pathano hoyeche');
        this.emitUpdate(true);
        return { ok: false, needCode: true, msg: lr.msg || 'Verification code required' };
      }
      this.dropQx();
      this.config = old;
      this.log('error', 'Quotex login failed: ' + (lr.msg || 'unknown'));
      this.emitUpdate(true);
      return { ok: false, msg: lr.msg || 'Quotex login failed' };
    }
    return this._finishQxLogin(qx);
  }

  // Quotex cookie login (browser Cookie-Editor JSON): no email/password needed, the exported
  // market-qx.info cookies open /en/trade and yield window.settings (token, profile, balances).
  async _loginQxCookies(cookieInput) {
    const raw = typeof cookieInput === 'string' ? cookieInput.trim() : JSON.stringify(cookieInput || '');
    if (!raw) return { ok: false, msg: 'Quotex cookies JSON paste koro' };
    const old = Object.assign({}, this.config);
    if (this.state.status === 'running') this.stop('manual');
    this.dropQx();
    this.config = { phone: '', password: '', site: 'quotex', qxCookies: raw };
    const qx = new QuotexClient({});
    this._wireQx(qx);
    this.qx = qx;
    this.loggingIn = true;
    let lr;
    try { lr = await qx.cookieLogin(raw); } finally { this.loggingIn = false; }
    if (!lr.ok) {
      try { await qx.closeHttp(); } catch (e) { /* ignore */ }
      this.dropQx();
      this.config = old;
      this.log('error', 'Quotex cookie login failed: ' + (lr.msg || 'unknown'));
      this.emitUpdate(true);
      return { ok: false, msg: lr.msg || 'Quotex cookie login failed' };
    }
    const em = String((lr.settings && lr.settings.email) || '').trim().toLowerCase();
    if (!em) {
      try { await qx.closeHttp(); } catch (e) { /* ignore */ }
      this.dropQx();
      this.config = old;
      return { ok: false, msg: 'Quotex settings e email paoa jayni — cookies abar export koro' };
    }
    this.config.phone = em;
    return this._finishQxLogin(qx);
  }

  // Fresh cookies for an already-logged-in Quotex engine (keeps trades/session/P&L).
  async applyQxCookies(cookieInput) {
    const raw = typeof cookieInput === 'string' ? cookieInput.trim() : JSON.stringify(cookieInput || '');
    if (!raw) return { ok: false, msg: 'Quotex cookies JSON paste koro' };
    const qx = this.ensureQx();
    const lr = await qx.cookieLogin(raw);
    if (!lr.ok) return { ok: false, msg: lr.msg || 'Quotex cookie login failed' };
    const em = String((lr.settings && lr.settings.email) || this.config.phone || '').trim().toLowerCase();
    if (!em) return { ok: false, msg: 'Quotex settings e email paoa jayni — cookies abar export koro' };
    this.config.phone = em;
    this.config.password = '';
    this.config.qxCookies = raw;
    delete this.config.qxSession;
    this.config.site = 'quotex';
    try {
      fs.mkdirSync(path.dirname(this.configFile), { recursive: true });
      fs.writeFileSync(this.configFile, JSON.stringify(this.config), 'utf8');
    } catch (e) { /* ignore */ }
    qx.setSession(lr.settings, em, '');
    this.state.quotex = Object.assign(emptyState().quotex, this.state.quotex || {}, {
      session: lr.settings,
      demoBalance: r2(lr.settings && lr.settings.demoBalance),
      liveBalance: r2(lr.settings && lr.settings.liveBalance)
    });
    this.persist();
    await this.applyWebsiteLogin(null, lr);
    return { ok: true, settings: lr.settings };
  }

  // Quotex browser session JSON: paste window.settings from market-qx.info/en/trade/ (token + email +
  // balances). Bypasses server-side HTTP, so it works when Cloudflare blocks the host's IP (Render).
  async _loginQxSession(rawSettings) {
    const s = rawSettings && typeof rawSettings === 'object' ? rawSettings : null;
    const token = String((s && s.token) || '').trim();
    const em = String((s && s.email) || '').trim().toLowerCase();
    if (!token || !em) return { ok: false, msg: 'Quotex session JSON e token/email nei — browser e window.settings copy koro' };
    const raw = JSON.stringify(s);
    const old = Object.assign({}, this.config);
    if (this.state.status === 'running') this.stop('manual');
    this.dropQx();
    this.config = { phone: em, password: '', site: 'quotex', qxSession: raw };
    const qx = new QuotexClient({ settings: s });
    this._wireQx(qx);
    this.qx = qx;
    return this._finishQxLogin(qx);
  }

  async applyQxSession(rawSettings) {
    const s = rawSettings && typeof rawSettings === 'object' ? rawSettings : null;
    const token = String((s && s.token) || '').trim();
    const em = String((s && s.email) || '').trim().toLowerCase();
    if (!token || !em) return { ok: false, msg: 'Quotex session JSON e token/email nei — browser e window.settings copy koro' };
    const raw = JSON.stringify(s);
    const qx = this.ensureQx();
    this.config.phone = em;
    this.config.password = '';
    delete this.config.qxCookies;
    this.config.qxSession = raw;
    this.config.site = 'quotex';
    try {
      fs.mkdirSync(path.dirname(this.configFile), { recursive: true });
      fs.writeFileSync(this.configFile, JSON.stringify(this.config), 'utf8');
    } catch (e) { /* ignore */ }
    qx.setSession(s, em, '');
    this.state.quotex = Object.assign(emptyState().quotex, this.state.quotex || {}, {
      session: qx.settings,
      demoBalance: r2(qx.settings && qx.settings.demoBalance),
      liveBalance: r2(qx.settings && qx.settings.liveBalance)
    });
    this.persist();
    await this.applyWebsiteLogin(null, { ok: true });
    return { ok: true, settings: qx.settings };
  }

  // Attach a fresh half-logged-in Quotex HTTP client (from a login probe) so submitLoginCode
  // can finish the existing engine's login without resetting its state.
  adoptQxForCode(qx, password) {
    if (!qx) return false;
    if (password && this.config.password !== password) {
      this.config.password = password;
      try { fs.writeFileSync(this.configFile, JSON.stringify(this.config), 'utf8'); } catch (e) { /* ignore */ }
    }
    const old = this.qx;
    if (old && old !== qx) {
      try { const p = old.disconnect(); if (p && p.catch) p.catch(() => {}); } catch (e) { /* ignore */ }
      try { old.closeHttp().catch(() => {}); } catch (e) { /* ignore */ }
    }
    this.qx = qx;
    this._wireQx(qx);
    this.authLost = false;
    this.authLostReason = '';
    this.log('auth', 'Quotex verification code required — email e code pathano hoyeche');
    this.emitUpdate(true);
    return true;
  }

  async submitLoginCode(code) {
    const qx = this.qx;
    if (!qx) return { ok: false, msg: 'Quotex login session expired — abar email/password diye login koro' };
    const sr = await qx.submitCode(code);
    if (!sr.ok) {
      this.log('error', 'Quotex code: ' + (sr.msg || 'verification failed'));
      this.emitUpdate(true);
      return { ok: false, msg: sr.msg || 'Quotex verification failed' };
    }
    return this._finishQxLogin(qx);
  }

  async _finishQxLogin(qx) {
    try { await qx.closeHttp(); } catch (e) { /* ignore */ }
    try {
      fs.mkdirSync(path.dirname(this.configFile), { recursive: true });
      fs.writeFileSync(this.configFile, JSON.stringify(this.config), 'utf8');
    } catch (e) { /* ignore */ }
    this.sessionSeq += 1;
    this.state.trades = [];
    this.state.results = [];
    this.state.session = emptyState().session;
    this.state.status = 'stopped';
    this.state.stopReason = '';
    this.state.profile = {
      userId: String((qx.settings && qx.settings.id) || ''),
      nickName: String((qx.settings && qx.settings.nickname) || ''),
      userName: String((qx.settings && qx.settings.email) || this.config.phone),
      userPhoto: '', inviteCode: '', addTime: '', integral: 0, amountofCode: 0,
      userLoginDate: '', isAllowWithdraw: false, googleVerify: false, regType: 'quotex',
      userRechargeTimes: 0, verifyMethods: {}
    };
    if (!this.state.settings) this.state.settings = emptyState().settings;
    const s = this.state.settings;
    s.provider = 'quotex';
    this.state.quotex = Object.assign(emptyState().quotex, {
      session: qx.settings,
      demo: s.qxDemo !== false,
      asset: s.qxAsset || 'EURUSD_otc',
      duration: normalizeQxDuration(s.qxDuration),
      timeMode: s.qxTimeMode === 'fixed' ? 'fixed' : 'timer',
      fixedTime: normalizeFixedTime(s.qxFixedTime),
      risk: normalizeQxRisk(s.qxRisk),
      demoBalance: r2(qx.settings && qx.settings.demoBalance),
      liveBalance: r2(qx.settings && qx.settings.liveBalance)
    });
    this.authLost = false;
    this.authLostReason = '';
    this.resumeAfterLogin = false;
    this.attemptedIssues = new Set();
    this.lastQxTry = 0;
    const ok = await this.connectQx();
    if (!ok) this.log('warn', 'Quotex WS not ready yet — engine will keep retrying');
    this.log('auth', 'Logged in as Quotex ' + this.config.phone);
    this.ensureTicker();
    this.persist();
    this.emitUpdate(true);
    return { ok: true };
  }

  async loginQxCookies(cookieInput) {
    return this._loginQxCookies(cookieInput);
  }

  async loginQxSession(settingsObj) {
    return this._loginQxSession(settingsObj);
  }

  async loginWith(rawPhone, password, rawSite) {
    const site = normSite(rawSite);
    if (site === 'quotex') return this._loginQuotex(rawPhone, password);
    const phone = site === 'bgd88' ? String(rawPhone || '').trim() : this.normalizePhone(rawPhone);
    const pwd = String(password || '');
    if (!phone || !pwd) return { ok: false, msg: 'Phone and password required' };
    const old = { phone: this.config.phone, password: this.config.password, site: this.config.site };
    this.config = { phone, password: pwd, site };
    this.web = siteClient(site);
    const siteLabel = (SITES[site] || SITES.ar).name;
    if (this.state.status === 'running') this.stop('manual');
    this.dropTbg();
    this.loggingIn = true;
    let lr;
    try {
      lr = await this.web.login(phone, pwd);
    } finally {
      this.loggingIn = false;
    }
    if (!lr.ok) {
      this.config = old;
      // the failed attempt must not leave the engine pointed at the wrong site client
      this.web = siteClient(normSite(old.site));
      this.log('error', siteLabel + ' login failed: ' + (lr.msg || 'unknown'));
      this.emitUpdate(true);
      return { ok: false, msg: lr.msg || 'Login failed' };
    }
    try { fs.mkdirSync(path.dirname(this.configFile), { recursive: true }); fs.writeFileSync(this.configFile, JSON.stringify(this.config), 'utf8'); } catch (e) { /* ignore */ }
    // keep cached draw results, clear the old account's session view
    this.state.results = Array.isArray(this.state.results) ? this.state.results : [];
    this.saas.setToken(lr.lotteryToken);
    const prevProvider = this.state.settings.provider;
    this.state.settings.provider = site === 'bgd88' ? 'aviator' : site;
    if (prevProvider !== this.state.settings.provider && (site === 'ar' || site === 'dkwin' || site === 'amarclub')) {
      // fresh login to WinGo 30s: drop any stale 902/Aviator round from persisted state
      this.currentIssue = '';
      this.state.current = { issueNumber: '', startTime: 0, endTime: 0, remainSec: 0, phase: 'WAITING' };
      this.state.results = [];
    }
    this.sessionSeq += 1;
    // new account -> reset session & trades view
    this.state.trades = [];
    this.state.session = emptyState().session;
    this.state.status = 'stopped';
    this.state.stopReason = '';
    this.authLost = false;
    this.authLostReason = '';
    this.resumeAfterLogin = false;
    this.attemptedIssues = new Set();
    await this.fetchPlayBalance();
    this.log('auth', 'Logged in as ' + phone + ' · ' + siteLabel);
    await this.refreshWeb(true);
    // GetUserInfo can fail transiently right after login (rate-limit) — retry once so the profile lands.
    if (!this.state.profile && this.config.phone === phone && this.config.password === pwd) {
      await sleep(1200);
      await this.refreshWeb(true);
    }
    if (this.provider() === 'tb902') this.connectTbg().catch(() => {});
    if (this.provider() === 'aviator') this.connectAv().catch(() => {});
    this.lastWebAt = Date.now();
    this.ensureTicker();
    this.persist();
    this.emitUpdate(true);
    return { ok: true };
  }

  isAuthFailure(r) {
    if (!r) return false;
    const j = r.json || {};
    const msg = String(j.msg || j.message || r.text || '');
    return r.status === 401 || Number(j.code) === 4 || Number(j.code) === 401 ||
      /no operation permission|not logged in|login[._ ]not[._ ]session|token.*(expired|invalid)|session expired|invalid token|unauthori[sz]ed/i.test(msg);
  }

  async webCall(method, params = {}) {
    if (this.authLost) return { status: 401, json: { code: 401, msg: this.authLostReason || 'Session expired' }, text: '' };
    if (!this.config.phone || !this.config.password) return { status: 401, json: { code: 401, msg: 'Not logged in' }, text: '' };
    const r = await this.web.call(method, params);
    const j = r.json || {};
    const permLost = /no operation permission|not logged in|login[._ ]not[._ ]session|token.*(expired|invalid)|session expired|invalid token|unauthori[sz]ed/i.test(String(j.msg || ''));
    if (r.status === 401 || Number(j.code) === 4 || Number(j.code) === 401 || permLost) {
      // token expired or the account signed in on the main site: never auto-login again
      this.markAuthLost(j.msg || j.message || ('HTTP ' + r.status));
    }
    return r;
  }

  async refreshWeb() {
    if (this.webLoading) return;
    if (this.authLost) return;
    if (!this.config.phone || !this.config.password) return;
    this.webLoading = true;
    try {
      if (this.config.site === 'quotex') {
        this._syncQxWallets();
        this.emitUpdate(true);
        return;
      }
      if (this.config.site === 'bgd88') {
        const w = await this.web.getWallet();
        if (!this.config.phone || !this.config.password) return;
        if (w && w.ok) {
          this.state.wallets.main = r2(w.main);
          this.state.wallets.play = r2(w.play);
          this.state.wallets.updatedAt = Date.now();
        } else if (w && w.authError) {
          this.markAuthLost(w.msg || 'BGD88 session expired');
          return;
        }
        const a = this.web.account || {};
        this.state.profile = {
          userId: a.id || '', nickName: a.userName || '', userName: a.userName || '',
          userPhoto: '', inviteCode: '', addTime: '', integral: 0, amountofCode: 0,
          userLoginDate: '', isAllowWithdraw: false, googleVerify: false, regType: 'bgd88',
          userRechargeTimes: 0, verifyMethods: {}
        };
        this.emitUpdate(true);
        return;
      }
      const info = await this.webCall('GetUserInfo', {});
      if (!this.config.phone || !this.config.password) return; // logged out mid-flight
      if (info.cooldown || this.authLost) return; // site rate-limiting / session lost — skip the rest of the burst
      if (info.json && info.json.code === 0 && info.json.data) {
        const d = info.json.data;
        const rawPhoto = d.userPhoto ? String(d.userPhoto).trim() : '';
        const photoUrl = await resolveAvatarUrl(this.web.site, rawPhoto);
        this.state.profile = {
          userId: d.userId, nickName: d.nickName, userName: d.userName, userPhoto: photoUrl, photoId: rawPhoto,
          inviteCode: d.inviteCode, addTime: d.addTime, integral: d.integral,
          amountofCode: d.amountofCode, userLoginDate: d.userLoginDate,
          isAllowWithdraw: d.isAllowWithdraw, googleVerify: d.googleVerify, regType: d.regType,
          userRechargeTimes: d.userRechargeTimes, verifyMethods: d.verifyMethods || {}
        };
      }
      await sleep(220);
      const bal = await this.webCall('GetBalance', {});
      if (bal.cooldown || this.authLost) return;
      if (bal.json && bal.json.code === 0 && bal.json.data) {
        this.state.wallets.main = r2(bal.json.data.amount);
        this.state.wallets.updatedAt = Date.now();
      }
      await sleep(220);
      const sa = await this.webCall('GetSaasAllwallets', {});
      if (sa.cooldown || this.authLost) return;
      if (sa.json && sa.json.code === 0 && sa.json.data && Array.isArray(sa.json.data.thidGameBalanceList)) {
        this.state.wallets.buckets = sa.json.data.thidGameBalanceList;
      }
      await sleep(220);
      const tx = await this.webCall('GetTransactions', { pageNo: 1, pageSize: 12 });
      if (tx.cooldown || this.authLost) return;
      if (tx.json && tx.json.code === 0 && tx.json.data && Array.isArray(tx.json.data.list)) {
        this.state.transactions = tx.json.data.list.slice(0, 12);
      }
      await sleep(220);
      const vip = await this.webCall('GetVipUserLevelDetail', {});
      if (vip.cooldown || this.authLost) return;
      if (vip.json && vip.json.code === 0 && Array.isArray(vip.json.data) && vip.json.data.length) {
        const sorted = vip.json.data.slice().sort((a, b) => a.id - b.id);
        const exp = Number((sorted.find(x => Number(x.currentExp) > 0) || sorted[0]).currentExp || 0);
        const currentLevel = sorted.filter(x => Number(x.upgrade) > 0 && Number(x.upgrade) <= exp).length;
        const next = sorted.find(x => Number(x.upgrade) > exp) || null;
        this.state.vip = {
          exp, currentLevel, currentName: 'VIP' + currentLevel,
          nextName: next ? next.vipName : null, nextUpgrade: next ? Number(next.upgrade) : null
        };
      }
      this.emitUpdate(true);
    } catch (e) {
      this.log('error', 'profile refresh: ' + (e.message || e));
    } finally {
      this.webLoading = false;
    }
  }

  async fetchPlayBalance() {
    if (this.authLost) return false;
    if (this.config.site === 'quotex') return this._syncQxWallets();
    if (this.config.site === 'bgd88') {
      const w = await this.web.getWallet();
      if (!this.config.phone || !this.config.password) return false;
      if (w && w.ok) {
        this.state.wallets.main = r2(w.main);
        this.state.wallets.play = r2(w.play);
        this.state.wallets.updatedAt = Date.now();
        return true;
      }
      if (w && w.authError) this.markAuthLost(w.msg || 'BGD88 session expired');
      return false;
    }
    const r = await this.saas.get('/Lottery/GetBalance', {});
    // a logout may have landed while the request was in flight — never repaint the old account's balance
    if (!this.config.phone || !this.config.password) return false;
    if (r.status === 200 && r.json && r.json.code === 0 && r.json.data) {
      this.state.wallets.play = r2(r.json.data.balance);
      this.state.wallets.updatedAt = Date.now();
      return true;
    }
    // Cloudflare 403 / network failure on the lottery API: fall back to the ARGame bucket that the
    // site's own GetSaasAllwallets call already returned, so the wallet does not read 0.00.
    const blocked = r.status === 0 || r.networkError || (r.status === 403 && /cloudflare|forbidden/i.test(String(r.text || '')));
    if (blocked) {
      if (Date.now() - (this.lastBalErrAt || 0) > 30000) {
        this.lastBalErrAt = Date.now();
        this.log('warn', 'Game wallet API unavailable (HTTP ' + (r.status || 0) + ') — using site wallet bucket');
      }
      const bucket = (this.state.wallets.buckets || []).find(b => String(b.vendorCode || '').toUpperCase() === 'ARGAME');
      const bucketBal = bucket ? Number(bucket.balance) : NaN;
      if (Number.isFinite(bucketBal)) {
        this.state.wallets.play = r2(bucketBal);
        this.state.wallets.updatedAt = Date.now();
        return true;
      }
    }
    const j = r.json || {};
    if (r.status === 401 || Number(j.code) === 401 || Number(j.code) === 4 ||
        /no operation permission|not logged in|login[._ ]not[._ ]session|token.*(expired|invalid)|session expired|invalid token|unauthori[sz]ed/i.test(String(j.msg || ''))) {
      this.markAuthLost(j.msg || ('HTTP ' + r.status));
    }
    return false;
  }

  // Game wallet source of truth depends on the provider: the TB room session carries its own balance,
  // the AR lottery balance lives behind the signed SaaS token.
  async refreshPlayBalance() {
    if (this.authLost) return false;
    if (this.provider() === 'quotex') return this._syncQxWallets();
    if (this.provider() === 'aviator') {
      const st = this.av ? this.av.getState() : null;
      if (st && st.balance !== null && st.balance !== undefined) {
        this.state.wallets.play = r2(st.balance);
        this.state.wallets.updatedAt = Date.now();
        return true;
      }
      return this.fetchPlayBalance();
    }
    if (this.provider() === 'tb902') {
      const st = this.tbg ? this.tbg.getState() : null;
      if (st && typeof st.balance === 'number') {
        this.state.wallets.play = r2(st.balance);
        this.state.wallets.updatedAt = Date.now();
        return true;
      }
      return false;
    }
    // no auto re-login here: a 401 marks the session lost and waits for an explicit website login
    return this.fetchPlayBalance();
  }

  // ---------- demo balance (paper wallet for WinGo markets) ----------
  // Rounds and results still come from the live feed, but orders are simulated against a local
  // editable balance — nothing is sent to the site wallet and no real money moves.
  demoMode() {
    const s = this.state.settings || {};
    if (s.demoMode !== true) return false;
    const p = this.provider();
    return p === 'tb902' || p === 'ar' || p === 'dkwin' || p === 'amarclub';
  }

  demoBalance() {
    const d = this.state.demo;
    const v = d && d.balance !== undefined && d.balance !== null ? Number(d.balance) : 1000;
    return r2(Number.isFinite(v) && v >= 0 ? v : 1000);
  }

  _setDemoBalance(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return false;
    this.state.demo = { balance: r2(Math.min(100000000, n)), updatedAt: Date.now() };
    return true;
  }

  // ---------- Telegram notifications (@adiatx) ----------
  tgAccountName() {
    const p = this.state.profile || {};
    return String(p.nickName || p.userName || this.config.phone || 'Account');
  }

  tgModeInfo() {
    const p = this.provider();
    if (p === 'quotex') {
      const q = this.qxState ? this.qxState() : {};
      const demo = q.demo !== false;
      const bal = demo ? Number(q.demoBalance || 0) : Number(q.liveBalance || 0);
      return { demo, mode: demo ? 'DEMO' : 'LIVE', market: 'Quotex', balTxt: '$' + bal.toFixed(2) + (demo ? ' (demo)' : ' (live)') };
    }
    const market = p === 'tb902' ? 'WinGo 902' : (p === 'aviator' ? 'Aviator' : 'WinGo 30s');
    if (this.demoMode()) return { demo: true, mode: 'DEMO', market, balTxt: money(this.demoBalance()) + ' (demo)' };
    return { demo: false, mode: 'LIVE', market, balTxt: money(this.state.wallets.play || 0) + ' (live)' };
  }

  tgHeader() {
    const m = this.tgModeInfo();
    const st = this.state.session || {};
    const pnl = Number(st.pnl || 0);
    const sign = pnl >= 0 ? '+' : '-';
    return [
      'Account: ' + this.tgAccountName() + ' · ' + this.siteName(),
      'Mode: ' + m.mode + (m.demo ? ' (test — no real bet)' : ' (real money)') + ' · ' + m.market,
      'Balance: ' + m.balTxt,
      'Session P&L: ' + sign + money(Math.abs(pnl)) + ' · ' + Number(st.wins || 0) + 'W/' + Number(st.losses || 0) + 'L'
    ].join('\n');
  }

  tgNotify(title, extra) {
    if (process.env.TELEGRAM_NOTIFY === '0') return;
    const text = title + '\n' + this.tgHeader() + (extra ? '\n' + extra : '');
    tg.send(text).catch(() => {});
  }

  // Every 10 taka of new session profit sends one "10 tk done" message (demo or live),
  // every loss sends one loss alert, and stop profit/loss/low-balance alerts come from stop().
  tgAfterSettle(trade, won, ses) {
    if (process.env.TELEGRAM_NOTIFY === '0') return;
    const pnl = Number(ses.pnl || 0);
    const cur = Math.floor(pnl / 10);
    const prev = Math.max(0, Number(this.tgMilestone || 0));
    if (cur > prev) {
      const to = Math.min(cur, prev + 10);
      for (let m = prev + 1; m <= to; m++) {
        const amt = m * 10;
        if (amt > pnl) break;
        this.tgNotify(
          '[PROFIT DONE] ' + amt + ' tk done · profit milestone',
          'Last trade: ' + (won ? 'WIN' : 'LOSS') + ' · ' + (trade.label || trade.side || 'bet') + ' ' + money(trade.amount) +
          ' · result ' + (trade.number !== null && trade.number !== undefined ? trade.number : '?') + (trade.color ? ' ' + trade.color : '') +
          ' · trade P&L ' + (Number(trade.pnl || 0) >= 0 ? '+' : '-') + money(Math.abs(Number(trade.pnl || 0)))
        );
      }
      this.tgMilestone = to;
    } else if (cur < prev) {
      this.tgMilestone = cur;
    }
    if (!won) {
      this.tgNotify(
        '[LOSS] ' + (trade.label || trade.side || 'bet') + ' ' + money(trade.amount) + ' lost · ' + Number(ses.lossStreak || 0) + ' loss streak',
        'Result ' + (trade.number !== null && trade.number !== undefined ? trade.number : '?') + (trade.color ? ' ' + trade.color : '') +
        ' · trade P&L -' + money(trade.amount) + ' · ' + (this.state.status === 'running' ? 'next round continuing' : 'bot stopped')
      );
    }
  }

  // ---------- public actions ----------
  normalizeSettings(input, fallback) {
    const o = Object.assign({}, fallback || this.state.settings);
    if (input && input.provider !== undefined) {
      const p = String(input.provider || '').toLowerCase();
      o.provider = (p === 'ar' || p === 'dkwin' || p === 'amarclub' || p === 'tb902' || p === 'aviator' || p === 'quotex') ? p : 'tb902';
    }
    if (o.provider !== 'ar' && o.provider !== 'dkwin' && o.provider !== 'amarclub' && o.provider !== 'tb902' && o.provider !== 'aviator' && o.provider !== 'quotex') o.provider = 'tb902';
    if (this.config.site === 'bgd88') o.provider = 'aviator'; // BGD88 has Aviator only
    if (this.config.site === 'quotex') o.provider = 'quotex'; // Quotex is its own Call/Put market
    if (input && input.amount !== undefined) {
      let a = Math.floor(Number(input.amount));
      if (!Number.isFinite(a) || a < 1) a = 1;
      o.amount = a;
    }
    // Aviator: stake starts from 10 (selectable), target multiplier defaults to 2x
    if (input && input.avAmount !== undefined) {
      let a = Math.round(Number(input.avAmount));
      if (!Number.isFinite(a) || a < 1) a = 10;
      o.avAmount = a;
    }
    if (o.avAmount === undefined || !Number.isFinite(Number(o.avAmount)) || Number(o.avAmount) < 1) o.avAmount = 10;
    if (input && input.avTarget !== undefined) {
      let t = Number(input.avTarget);
      if (!Number.isFinite(t)) t = 2;
      t = Math.max(1.01, Math.min(100, Math.round(t * 100) / 100));
      o.avTarget = t;
    }
    if (o.avTarget === undefined || !Number.isFinite(Number(o.avTarget)) || Number(o.avTarget) < 1.01) o.avTarget = 2;
    if (input && input.avRisk !== undefined) o.avRisk = normalizeRisk(input.avRisk);
    o.avRisk = normalizeRisk(o.avRisk);
    if (input && input.mode !== undefined) o.mode = input.mode === 'color' ? 'color' : 'bigsmall';
    if (input && input.strategy !== undefined) {
      const st = String(input.strategy || '').toLowerCase();
      o.strategy = st === 'random' ? 'random' : (st === 'ai' ? 'ai' : (st === 'autopilot' ? 'autopilot' : (st === 'less' ? 'less' : (st === 'nova' ? 'nova' : 'smart'))));
    }
    if (o.strategy !== 'smart' && o.strategy !== 'random' && o.strategy !== 'ai' && o.strategy !== 'autopilot' && o.strategy !== 'less' && o.strategy !== 'nova') o.strategy = 'smart';
    if ((o.provider === 'quotex' || o.provider === 'aviator') && o.strategy === 'nova') o.strategy = 'smart';
    // WinGo 902 less-money strategy: how many ms before betting close the final order goes in (1000..4000).
    if (input && input.tbLeadMs !== undefined) {
      let v = Math.round(Number(input.tbLeadMs));
      if (!Number.isFinite(v)) v = 1500;
      o.tbLeadMs = Math.max(1000, Math.min(4000, v));
    }
    if (!Number.isFinite(Number(o.tbLeadMs))) o.tbLeadMs = 1500;
    o.tbLeadMs = Math.max(1000, Math.min(4000, Math.round(Number(o.tbLeadMs))));
    // Demo balance toggle (WinGo markets only): test the bot without touching the real wallet.
    if (input && input.demoMode !== undefined) {
      o.demoMode = !(input.demoMode === false || input.demoMode === '0' || input.demoMode === 0 || input.demoMode === 'false');
    }
    o.demoMode = o.demoMode === true;
    // write-only from the client: an empty value never wipes a stored key
    if (input && input.aiKey !== undefined) {
      const k = String(input.aiKey || '').trim();
      if (k) o.aiKey = k;
    }
    if (o.aiKey === undefined || o.aiKey === null) o.aiKey = '';
    if (input && input.aiModel !== undefined) o.aiModel = String(input.aiModel || '').trim();
    if (input && input.stopLoss !== undefined) {
      const v = Number(input.stopLoss);
      o.stopLoss = Number.isFinite(v) && v > 0 ? r2(v) : 0;
    }
    if (input && input.stopProfit !== undefined) {
      const v = Number(input.stopProfit);
      o.stopProfit = Number.isFinite(v) && v > 0 ? r2(v) : 0;
    }
    // Quotex: asset symbol (e.g. EURUSD_otc), expiry duration 5s..14400s (3s legacy -> retried
    // at 5s), time mode timer/fixed + fixed expiry HH:MM (Dhaka), risk normal/mid/high, demo/live
    if (input && input.qxAsset !== undefined) {
      const a = String(input.qxAsset || '').trim();
      if (/^[A-Za-z0-9_.]{2,24}$/.test(a)) o.qxAsset = a;
    }
    if (!o.qxAsset || !/^[A-Za-z0-9_.]{2,24}$/.test(String(o.qxAsset))) o.qxAsset = 'EURUSD_otc';
    if (input && input.qxDuration !== undefined) o.qxDuration = normalizeQxDuration(input.qxDuration);
    o.qxDuration = normalizeQxDuration(o.qxDuration);
    if (input && input.qxTimeMode !== undefined) o.qxTimeMode = String(input.qxTimeMode || '').toLowerCase() === 'fixed' ? 'fixed' : 'timer';
    if (o.qxTimeMode !== 'fixed') o.qxTimeMode = 'timer';
    if (input && input.qxFixedTime !== undefined) o.qxFixedTime = normalizeFixedTime(input.qxFixedTime);
    o.qxFixedTime = normalizeFixedTime(o.qxFixedTime);
    if (input && input.qxRisk !== undefined) o.qxRisk = normalizeQxRisk(input.qxRisk);
    o.qxRisk = normalizeQxRisk(o.qxRisk);
    if (input && input.qxDemo !== undefined) {
      o.qxDemo = !(input.qxDemo === false || input.qxDemo === '0' || input.qxDemo === 0 || input.qxDemo === 'false');
    }
    if (o.qxDemo === undefined) o.qxDemo = true;
    return o;
  }

  async start(input, opts) {
    const oneShot = !!(opts && opts.oneShot);
    const s = this.normalizeSettings(input || {}, this.state.settings);
    if (s.provider !== 'tb902' && s.provider !== 'aviator') s.provider = this.config.site === 'bgd88' ? 'aviator' : normSite(this.config.site);
    const switched = String(s.strategy || 'smart') !== String(this.state.settings.strategy || 'smart');
    if (s.provider !== 'aviator' && (String(s.strategy || 'smart') === 'ai' || String(s.strategy || 'smart') === 'autopilot') && !this.aiTrader().hasKey()) {
      const needTxt = String(s.strategy) === 'autopilot'
        ? 'AI Autopilot needs a Gemini API key — paste it in the Gemini field and press Start again.'
        : 'AI trade needs a Gemini API key — paste it in the Gemini field and press Start again.';
      this.log('error', needTxt);
      this.persist(); this.emitUpdate(true);
      return { ok: false, msg: needTxt };
    }
    // the saved selection always wins: Start applies it even when a session is already running
    this.state.settings = s;
    if (s.strategy !== 'smart' && this.state.session) {
      this.state.session.awaitingTrend = false;
      this.state.session.guardSince = 0;
    }
    if (this.state.status === 'running') {
      if (s.provider === 'aviator') {
        this.state.settings = s;
        if (this.av) this.av.setBetConfig({ amount: s.avAmount, risk: normalizeRisk(s.avRisk) });
      }
      if (switched) {
        this.attemptedIssues = new Set();
        this.aiCache = { key: '', plan: null, at: 0 };
        this.aiWarned = false;
        this.log('info', 'Strategy switched → ' + this.strategyLabel(s) + ' · applied to the running session');
      }
      this.persist(); this.emitUpdate(true);
      return { ok: true, already: true, strategy: s.provider === 'aviator' ? 'aviator' : s.strategy };
    }
    if (!this.config.phone || (!this.config.password && !this.config.qxCookies && !this.config.qxSession)) return { ok: false, msg: 'Not logged in' };
    const demoOn = s.demoMode === true && s.provider !== 'aviator' && s.provider !== 'quotex';
    if (this.authLost && !(demoOn && s.provider !== 'tb902')) {
      this.log('error', 'Cannot start: ' + this.siteName() + ' session expired - website e abar login koro');
      this.persist(); this.emitUpdate(true);
      return { ok: false, msg: 'Site session expired — website e abar login koro' };
    }
    if (s.provider !== 'aviator' && (String(s.strategy || 'smart') === 'ai' || String(s.strategy || 'smart') === 'autopilot')) {
      const ai = this.aiTrader();
      if (!ai.hasKey()) {
        this.persist(); this.emitUpdate(true);
        const needTxt = String(s.strategy) === 'autopilot'
          ? 'AI Autopilot needs a Gemini API key — paste it in the Gemini field and press Start again.'
          : 'AI trade needs a Gemini API key — paste it in the Gemini field and press Start again.';
        return { ok: false, msg: needTxt };
      }
    }
    if (s.provider === 'tb902') {
      const tbg = this.ensureTbg();
      if (!tbg.ready) await tbg.connect().catch(() => {});
      if (tbg.ready && typeof tbg.balance === 'number') this.state.wallets.play = r2(tbg.balance);
      if (!tbg.ready) {
        this.log('error', 'Cannot start: WinGo 902 not connected yet');
        this.persist(); this.emitUpdate(true);
        return { ok: false, msg: 'WinGo 902 connection is not ready — wait a few seconds and press Start again.' };
      }
    }
    if (s.provider === 'aviator') {
      const av = this.ensureAv();
      if (!av.ready) await this.connectAv().catch(() => false);
      if (!av.ready) {
        const msg = 'Aviator connection is not ready' + (this.lastAvErrMsg ? ': ' + this.lastAvErrMsg : '') + ' — wait a few seconds and press Start again.';
        this.log('error', 'Cannot start: ' + msg);
        this.persist(); this.emitUpdate(true);
        return { ok: false, msg };
      }
      if (av.balance !== null) this.state.wallets.play = r2(av.balance);
    }
    if (s.provider === 'quotex') {
      const qx = this.ensureQx();
      if (!qx.ready) await this.connectQx().catch(() => false);
      if (!qx.ready) {
        const msg = 'Quotex connection is not ready' + (qx.lastError ? ': ' + qx.lastError : '') + ' — wait a few seconds and press Start again.';
        this.log('error', 'Cannot start: ' + msg);
        this.persist(); this.emitUpdate(true);
        return { ok: false, msg };
      }
      this._syncQxWallets();
    }
    const stake = s.provider === 'aviator' ? Number(s.avAmount) : Number(s.amount);
    let bal;
    if (demoOn) {
      // demo mode: the paper wallet is the only balance the engine checks — no real site wallet needed
      bal = this.demoBalance();
    } else {
      await this.refreshPlayBalance();
      bal = Number(this.state.wallets.play || 0);
      if (bal < stake && s.provider !== 'tb902' && s.provider !== 'quotex' && s.provider !== 'aviator') {
        const synced = await this.syncPlayWallet();
        if (synced.ok) bal = Number(this.state.wallets.play || 0);
      }
    }
    const walletName = demoOn
      ? 'Demo'
      : (s.provider === 'quotex'
        ? ('Quotex ' + (s.qxDemo !== false ? 'Demo' : 'Live'))
        : (s.provider === 'tb902' ? 'WinGo Original (902)' : (s.provider === 'aviator' ? 'Aviator' : 'play')));
    const fmt = v => (s.provider === 'quotex' ? ('$' + Number(v || 0).toFixed(2)) : money(v));
    if (bal < stake) {
      this.log('error', 'Cannot start: ' + walletName + ' wallet ' + fmt(bal) + ' < amount ' + fmt(stake));
      this.persist(); this.emitUpdate(true);
      return { ok: false, msg: walletName + ' wallet balance ' + fmt(bal) + ' is below the bet amount ' + fmt(stake) + (demoOn ? '. Increase the demo balance (Execution Desk → Demo Balance) or lower the bet amount.' : (s.provider === 'tb902' ? '. Add funds to the WinGo Original wallet in HGNICE first.' : (s.provider === 'quotex' ? '. Switch account or lower the stake.' : '. Move funds from main wallet or deposit first.'))) };
    }
    this.attemptedIssues = new Set();
    if (this.tbLateTimer) { clearTimeout(this.tbLateTimer); this.tbLateTimer = null; }
    this.tbLateRbd = '';
    this.aiCache = { key: '', plan: null, at: 0 };
    this.aiWarned = false;
    this.state.session = {
      id: crypto.randomUUID(), startedAt: Date.now(), startBalance: r2(bal),
      rounds: 0, wins: 0, losses: 0, staked: 0, pnl: 0, peakPnl: 0, bestStreak: 0, streak: 0, lossStreak: 0, awaitingTrend: false, guardSince: 0, chopSince: 0, chopProbe: false, chopLastLog: 0, aiPauseUntil: 0, aiPauseLosses: 0, stopReason: '',
      nextStake: Math.max(0, Math.floor(Number(this.pendingStake || 0))),
      nextSide: String(this.pendingSide || ''),
      oneShot
    };
    this.pendingStake = 0;
    this.pendingSide = '';
    this.tgMilestone = 0;
    this.state.status = 'running';
    this.state.stopReason = '';
    if (s.provider === 'aviator' && this.av) this.av.setBetConfig({ amount: s.avAmount, risk: normalizeRisk(s.avRisk) });
    this.log('start', (oneShot ? 'Direct single trade ON' : 'Auto-trade ON') + ' · ' + money(stake) + (oneShot ? '' : '/round') + ' · ' + this.strategyLabel(s) + ' · SL ' + money(s.stopLoss) + ' · TP ' + money(s.stopProfit) + ' · start balance ' + money(bal));
    this.persist(); this.emitUpdate(true);
    return { ok: true };
  }

  strategyLabel(s) {
    if (s.provider === 'quotex') {
      const qd = qxExpiryLabel(s);
      const live = s.qxDemo !== false ? 'Demo' : 'Live';
      const rk = QX_RISK[normalizeQxRisk(s.qxRisk)].label;
      if (String(s.strategy || 'smart') === 'ai' || String(s.strategy || 'smart') === 'autopilot') {
        const qisAuto = String(s.strategy) === 'autopilot';
        const qstrat = qisAuto
          ? 'AI Autopilot (AI picks market + expiry + side + stake from balance & target profit) · ' + rk + ' risk (' + QX_RISK[normalizeQxRisk(s.qxRisk)].note + ')'
          : 'AI trade (Gemini) · ' + rk + ' risk (' + QX_RISK[normalizeQxRisk(s.qxRisk)].note + ')';
        return 'Quotex · Call/Put · ' + (s.qxAsset || 'EURUSD_otc') + ' · ' + qd + ' · ' + live + ' · ' + qstrat + ', engine enforces SL/TP';
      }
      return 'Quotex · Call/Put · ' + (s.qxAsset || 'EURUSD_otc') + ' · ' + qd + ' · ' + live +
        (s.strategy === 'random' ? ' · random side every expiry' : ' · smart follow last candle direction · doubling ladder 1x→2x→4x→8x (win resets to 1x)');
    }
    if (s.provider === 'aviator') {
      const rp = RISK_PROFILES[normalizeRisk(s.avRisk)];
      return 'Aviator · Smart Trade ' + rp.label + ' risk (dynamic target under ' + rp.cap.toFixed(2) + 'x cap) · ' + money(s.avAmount) + '/round · ' + this.siteName();
    }
    const fam = s.mode === 'color' ? 'Red/Green' : 'Big/Small';
    const game = (s.provider === 'ar' || s.provider === 'dkwin' || s.provider === 'amarclub') ? ('WinGo 30s · ' + (s.provider === 'dkwin' ? 'DK Win' : (s.provider === 'amarclub' ? 'AmarClub' : 'BDT Game'))) : 'WinGo 902';
    if (String(s.strategy || 'smart') === 'ai') return game + ' · AI trade (Gemini) · ' + fam + ' · Gemini picks side + stake, engine enforces SL/TP';
    if (String(s.strategy || 'smart') === 'less') {
      const lead = Math.max(1000, Math.min(4000, Math.round(Number(s.tbLeadMs) || 1500)));
      return game + ' · Less-money crowd · BIG/SMALL only · wait till ' + (lead / 1000) + 's before close, bet the side with less money · loss double 1x→2x→4x→8x…';
    }
    if (String(s.strategy || 'smart') === 'nova') {
      return game + ' · ADIAT NOVA STAGE · trades the adiat-ai HTML per-period signal (BIG/SMALL) at its stage multiplier 1x→2x→4x→8x→16x→32x';
    }
    return s.strategy === 'random' ? (game + ' · ' + fam + ' fully random side every round (no zigzag guard) · double 1x→2x→4x→8x→16x→32x→64x') : (game + ' · Smart follow ' + fam + ' · double 1x→2x→4x→8x→16x→guard→32x→64x');
  }

  stop(reason = 'manual') {
    if (this.state.status !== 'running') return { ok: true, already: true };
    const labels = { manual: 'Stopped by user', one_shot: 'Single direct trade placed — auto bot off', stop_loss: 'Stop loss hit', take_profit: 'Stop profit hit', insufficient_balance: 'Insufficient balance', login_failed: 'Login failed', session_expired: 'Site session expired' };
    this.state.status = 'stopped';
    this.state.stopReason = reason;
    if (this.state.session) this.state.session.stopReason = reason;
    if (this.tbLateTimer) { clearTimeout(this.tbLateTimer); this.tbLateTimer = null; }
    if (this.provider() === 'aviator' && this.av) {
      // stop placing new bets; an already-placed bet stays protected by server-side autoCashOut
      this.av.setBetConfig(null);
    }
    this.log('stop', 'Auto-trade OFF · ' + (labels[reason] || reason) + ' · session P&L ' + money(this.state.session.pnl));
    if (reason === 'take_profit') {
      this.tgNotify('[STOP PROFIT] Target ' + money(Math.abs(Number(this.state.settings.stopProfit || 0))) + ' hit · auto-trade OFF',
        'Profit target reached — session locked at +' + money(this.state.session.pnl));
    } else if (reason === 'stop_loss') {
      this.tgNotify('[STOP LOSS] Limit ' + money(Math.abs(Number(this.state.settings.stopLoss || 0))) + ' hit · auto-trade OFF',
        'Loss limit reached — session P&L ' + money(this.state.session.pnl));
    } else if (reason === 'insufficient_balance') {
      const need = this.provider() === 'aviator' ? Number(this.state.settings.avAmount || 0) : Number(this.state.settings.amount || 0);
      this.tgNotify('[BALANCE LOW] Balance shesh — trade kora jacche na · auto-trade OFF',
        'Next bet needs ' + money(need) + ' · ' + (this.demoMode() ? 'demo balance barhao' : 'balance add koro'));
    } else if (reason === 'session_expired' || reason === 'login_failed') {
      this.tgNotify('[STOPPED] ' + (labels[reason] || reason) + ' · trade kora jacche na', 'Re-login to the site and start again');
    }
    this.persist(); this.emitUpdate(true);
    return { ok: true };
  }

  updateSettings(input) {
    const prev = this.state.settings;
    const next = this.normalizeSettings(input || {}, prev);
    if (next.provider !== 'tb902' && next.provider !== 'aviator') next.provider = this.config.site === 'bgd88' ? 'aviator' : normSite(this.config.site);
    this.state.settings = next;
    if (input && input.demoBalance !== undefined) {
      if (this._setDemoBalance(input.demoBalance)) {
        this.log('info', 'Demo balance set to ' + money(this.demoBalance()));
      }
    }
    if (prev.demoMode !== next.demoMode) {
      this.log('info', next.demoMode
        ? ('Demo mode ON · simulated wallet ' + money(this.demoBalance()) + ' · no real bets will be placed')
        : 'Demo mode OFF · real wallet trading');
    }
    if (prev.provider !== next.provider) {
      if (this.state.status === 'running') this.stop('manual');
      this.attemptedIssues = new Set();
      if (next.provider === 'ar' || next.provider === 'dkwin' || next.provider === 'amarclub') {
        // drop the previous market's round/results so WinGo 30s never paints stale 902/Aviator numbers
        this.currentIssue = '';
        this.state.current = { issueNumber: '', startTime: 0, endTime: 0, remainSec: 0, phase: 'WAITING' };
        this.state.results = [];
      }
      if (next.provider === 'tb902') this.connectTbg().catch(() => {});
      else this.dropTbg();
      if (next.provider === 'aviator') {
        if (this.config.phone && this.config.password) this.connectAv().catch(() => {});
      } else {
        this.dropAv();
      }
      if (next.provider === 'quotex') {
        if (this.config.phone && (this.config.password || this.config.qxCookies || this.config.qxSession)) this.connectQx().catch(() => {});
      } else {
        this.dropQx();
      }
      this.log('info', 'Game switched → ' + (next.provider === 'tb902' ? 'WinGo Original 902' : (next.provider === 'aviator' ? 'Aviator · Spribe' : (next.provider === 'quotex' ? 'Quotex · Call/Put' : (next.provider === 'dkwin' ? 'WinGo 30s · DK Win' : (next.provider === 'amarclub' ? 'WinGo 30s · AmarClub' : 'WinGo 30s · BDT Game'))))));
    }
    if (next.provider === 'quotex') {
      const qx = this.qx;
      if (qx && qx.ready) {
        if (prev.qxDemo !== next.qxDemo) qx.setAccount(next.qxDemo !== false).catch(() => {});
        if (prev.qxAsset !== next.qxAsset || normPeriod(normalizeQxDuration(prev.qxDuration)) !== normPeriod(normalizeQxDuration(next.qxDuration))) {
          qx.subscribeAsset(next.qxAsset || 'EURUSD_otc', normPeriod(normalizeQxDuration(next.qxDuration))).catch(() => {});
        }
      }
      this._syncQxWallets();
    }
    if (prev.qxRisk !== next.qxRisk || prev.qxTimeMode !== next.qxTimeMode || prev.qxFixedTime !== next.qxFixedTime || prev.qxDuration !== next.qxDuration) {
      this.aiCache = { key: '', plan: null, at: 0 };
    }
    if (prev.aiKey !== next.aiKey || prev.aiModel !== next.aiModel || prev.strategy !== next.strategy) {
      this.aiCache = { key: '', plan: null, at: 0 };
      this.aiWarned = false;
      if (prev.aiKey !== next.aiKey) {
        this.log('info', 'Gemini API key saved · AI trade ' + (next.strategy === 'ai' ? 'armed' : 'ready'));
      }
    }
    if (prev.amount !== next.amount || prev.avAmount !== next.avAmount) {
      this.aiCache = { key: '', plan: null, at: 0 };
    }
    // Switching away from Smart follow clears any armed zigzag guard so Random side starts clean
    // and trades every round from the first flip.
    if (next.strategy !== 'ai' && this.state.session && (this.state.session.aiPauseUntil || this.state.session.aiPauseLosses)) {
      this.state.session.aiPauseUntil = 0;
      this.state.session.aiPauseLosses = 0;
    }
    if (next.strategy !== 'smart' && this.state.session && (this.state.session.awaitingTrend || this.state.session.guardSince)) {
      this.state.session.awaitingTrend = false;
      this.state.session.guardSince = 0;
    }
    if (prev.strategy !== next.strategy && next.strategy === 'random' && this.state.status === 'running') {
      this.log('info', 'Random side active · independent random flip every round · no zigzag guard, no trend wait');
    }
    if (next.provider === 'aviator' && this.av) {
      if (this.state.status === 'running') this.av.setBetConfig({ amount: next.avAmount, risk: normalizeRisk(next.avRisk) });
    }
    if (this.state.status === 'running' && JSON.stringify(prev) !== JSON.stringify(next)) {
      const rpN = RISK_PROFILES[normalizeRisk(next.avRisk)];
      const stakeTxt = next.provider === 'aviator' ? money(next.avAmount) + ' · Smart ' + rpN.label + ' risk (cap ' + rpN.cap.toFixed(2) + 'x)' : money(next.amount) + '/round';
      this.log('info', 'Settings updated · ' + stakeTxt + ' · ' + this.strategyLabel(next) + ' · SL ' + money(next.stopLoss) + ' · TP ' + money(next.stopProfit));
    }
    this.persist(); this.emitUpdate(true);
    return this.publicSettings();
  }

  // Voice command: set the stake for the very next round (and the base stake from then on).
  // Aviator applies the new base via setBetConfig immediately; WinGo arms a one-shot exact stake.
  setVoiceStake(amount) {
    const amt = Math.floor(Number(amount));
    if (!Number.isFinite(amt) || amt < 1 || amt > 1000000) return { ok: false, msg: 'Amount must be between 1 and 1000000 BDT' };
    const aviator = this.provider() === 'aviator';
    this.updateSettings(aviator ? { avAmount: amt } : { amount: amt });
    if (!aviator) {
      if (this.state.status === 'running' && this.state.session) this.state.session.nextStake = amt;
      else this.pendingStake = amt;
    }
    this.persist();
    this.emitUpdate(true);
    return { ok: true, amount: amt, currency: 'BDT', provider: this.provider(), running: this.state.status === 'running' };
  }

  // Voice command: take the next round on an explicit side (big/small/red/green).
  // Auto-switches market mode (bigsmall/color) to match the requested side and overrides the
  // strategy choice for one round. Optional amount also sets the exact stake.
  setVoiceTrade(side, amount) {
    if (this.provider() === 'quotex') {
      const pick = pickQxSide(side);
      if (!pick) return { ok: false, msg: 'Quotex side must be CALL (up/buy) or PUT (down/sell)' };
      let amt = null;
      if (amount !== undefined && amount !== null && String(amount).trim() !== '') {
        const n = Math.floor(Number(amount));
        if (!Number.isFinite(n) || n < 1 || n > 1000000) return { ok: false, msg: 'Amount must be between 1 and 1000000' };
        amt = n;
        const sr = this.setVoiceStake(amt);
        if (!sr.ok) return sr;
      }
      if (this.state.status === 'running' && this.state.session) {
        this.state.session.nextSide = pick.side;
        this.state.session.chopSince = 0;
        this.state.session.chopProbe = false;
      } else {
        this.pendingSide = pick.side;
      }
      this.log('info', 'Voice trade · next Quotex bet ' + pick.label + (amt ? ' ' + amt : ''));
      this.persist();
      this.emitUpdate(true);
      return { ok: true, side: pick.side, label: pick.label, mode: 'callput', amount: amt, provider: 'quotex', running: this.state.status === 'running' };
    }
    const pick = pickForSide(side);
    if (!pick) return { ok: false, msg: 'Side must be Big, Small, Red or Green' };
    if (this.provider() === 'aviator') {
      return { ok: false, msg: 'Aviator has no Big/Small or Red/Green side — only stake and cashout target apply.' };
    }
    const mode = pick.playType === 'Color' ? 'color' : 'bigsmall';
    let amt = null;
    if (amount !== undefined && amount !== null && String(amount).trim() !== '') {
      const n = Math.floor(Number(amount));
      if (!Number.isFinite(n) || n < 1 || n > 1000000) return { ok: false, msg: 'Amount must be between 1 and 1000000 BDT' };
      amt = n;
      const sr = this.setVoiceStake(amt);
      if (!sr.ok) return sr;
    }
    if (this.state.settings.mode !== mode) this.updateSettings({ mode });
    const canonical = pick.side;
    if (this.state.status === 'running' && this.state.session) {
      this.state.session.nextSide = canonical;
      this.state.session.awaitingTrend = false;
      this.state.session.guardSince = 0;
    } else {
      this.pendingSide = canonical;
    }
    this.log('info', 'Voice trade · next bet ' + pick.label + (amt ? ' ' + money(amt) : ''));
    this.persist();
    this.emitUpdate(true);
    return { ok: true, side: pick.side, label: pick.label, mode, amount: amt, provider: this.provider(), running: this.state.status === 'running' };
  }

  // Voice direct trade: take ONE round on the chosen side, then stop. If the persistent
  // auto-trader is already running, just arm this side for its next round instead.
  async startOneShotTrade(side, amount) {
    const r = this.setVoiceTrade(side, amount);
    if (!r.ok) return r;
    if (this.state.status === 'running') {
      return { ok: true, already: true, side: r.side, label: r.label, mode: r.mode, amount: r.amount };
    }
    const st = await this.start(undefined, { oneShot: true });
    if (!st || !st.ok) {
      this.pendingSide = '';
      this.pendingStake = 0;
      this.persist();
      this.emitUpdate(true);
      return { ok: false, msg: (st && st.msg) || 'Could not start the trade' };
    }
    return { ok: true, started: true, side: r.side, label: r.label, mode: r.mode, amount: r.amount };
  }

  async syncPlayWallet() {
    if (!this.config.phone || !this.config.password) return { ok: false, msg: 'Not logged in' };
    if (this.authLost) return { ok: false, msg: 'Site session expired — website e abar login koro' };
    if (this.config.site === 'bgd88') return { ok: false, msg: 'BGD88 has one wallet (SAFE_BOX) — top up on BGD88 directly' };
    if (this.config.site === 'quotex') return { ok: false, msg: 'Quotex demo/live wallets switch with the Demo toggle — no transfer needed' };
    try {
      const r = await this.webCall('Transfer', {});
      const j = r.json || {};
      if (r.status === 200 && j.code === 0) {
        await sleep(1100);
        await this.fetchPlayBalance();
        await this.refreshWeb();
        this.log('info', 'Main wallet -> game wallet transfer OK · play ' + money(this.state.wallets.play));
        this.emitUpdate(true);
        return { ok: true };
      }
      const msg = j.msg || r.text || ('HTTP ' + r.status);
      this.log('error', 'Wallet transfer failed: ' + msg);
      this.emitUpdate(true);
      return { ok: false, msg };
    } catch (e) {
      return { ok: false, msg: String(e.message || e) };
    }
  }

  // ---------- live loop ----------
  boot() {
    this.loadAll();
    // Render's disk is ephemeral: if local files were wiped, restore the last session from MongoDB.
    return (async () => {
      try {
        const cloud = await db.loadEngineState(this.key || undefined);
        if (cloud) {
          const cloudCfg = cloud.config || {};
          if ((!this.config.phone || (!this.config.password && !this.config.qxCookies && !this.config.qxSession)) && cloudCfg.phone && (cloudCfg.password || cloudCfg.qxCookies || cloudCfg.qxSession)) {
            this.config = {
              phone: String(cloudCfg.phone),
              password: String(cloudCfg.password || ''),
              site: normSite(cloudCfg.site),
              qxCookies: String(cloudCfg.qxCookies || ''),
              qxSession: String(cloudCfg.qxSession || '')
            };
            this.web = siteClient(this.config.site);
            try { fs.mkdirSync(path.dirname(this.configFile), { recursive: true }); fs.writeFileSync(this.configFile, JSON.stringify(this.config), 'utf8'); } catch (e) { /* ignore */ }
          }
          const sameAccount = !!this.config.phone && String(cloudCfg.phone || '') === String(this.config.phone || '');
          if (!fs.existsSync(this.stateFile) && sameAccount && cloud.state && typeof cloud.state === 'object') {
            this.applySavedState(cloud.state);
            try { fs.mkdirSync(path.dirname(this.stateFile), { recursive: true }); fs.writeFileSync(this.stateFile, JSON.stringify(cloud.state), 'utf8'); } catch (e) { /* ignore */ }
          }
        }
      } catch (e) { /* cloud restore is best-effort */ }
      // admin turned the bot off for this account -> never resume/login it on restart
      if (this.config.phone && (this.config.password || this.config.qxCookies || this.config.qxSession)) {
        try {
          if (await db.isBotOff(this.config.phone, this.config.site)) {
            this.log('auth', 'Bot login is turned off by admin — session cleared');
            this.logout();
          }
        } catch (e) { /* db unavailable: keep normal boot */ }
      }
      this.saas.onToken = () => {};
      this.authLost = false;
      this.authLostReason = '';
      this.resumeAfterLogin = false;
      // Only resume the site session when auto-trade was running before the restart. A stopped
      // engine must not log in on boot: that would kick the same account's session on another
      // instance (local + Render) and burn the site's login rate limit.
      const wasRunning = this.state.status === 'running';
      let loggedIn = false;
      const hasCreds = !!(this.config.phone && (this.config.password || this.config.qxCookies || this.config.qxSession));
      if (wasRunning && hasCreds) {
        try {
          loggedIn = await this.loginWeb();
          if (loggedIn) { await this.refreshWeb(); this.lastWebAt = Date.now(); }
          if (loggedIn && this.provider() === 'tb902') this.connectTbg().catch(() => {});
          if (loggedIn && this.provider() === 'aviator') this.connectAv().catch(() => {});
        } catch (e) { this.log('error', 'boot login: ' + (e.message || e)); }
      }
      if (this.provider() !== 'tb902' && this.provider() !== 'aviator') await this.refreshDraw().catch(() => {});
      this.lastBalAt = Date.now();
      if (loggedIn) this.ensureTicker();
      if (this.state.status === 'running' && hasCreds) {
        this.log('auth', 'Auto-trader resumed after restart · session P&L ' + money(this.state.session.pnl));
      }
      this.persist();
      this.emitUpdate(true);
    })();
  }

  async refreshDraw() {
    const r = await this.saas.drawJson('/WinGo/WinGo_30S.json');
    const j = r.json;
    if (!j || !j.current) {
      if (Date.now() - (this.lastDrawErrAt || 0) > 30000) {
        this.lastDrawErrAt = Date.now();
        this.log('error', 'WinGo 30s draw feed unavailable (HTTP ' + (r.status || 0) + ')');
      }
      return;
    }
    const cur = j.current;
    const changed = cur.issueNumber !== this.currentIssue;
    this.currentIssue = cur.issueNumber;
    const remainMs = cur.endTime - Date.now();
    this.state.current = {
      issueNumber: cur.issueNumber,
      startTime: cur.startTime,
      endTime: cur.endTime,
      remainSec: Math.max(0, Math.ceil(remainMs / 1000)),
      phase: remainMs > 3000 ? 'BETTING' : (remainMs > 0 ? 'LOCKED' : 'DRAWING'),
      previousIssue: (j.previous && j.previous.issueNumber) || '',
      nextIssue: (j.next && j.next.issueNumber) || ''
    };
    if (changed) {
      this.refreshResults().catch(() => {});
    }
  }

  async refreshResults() {
    const r = await this.saas.drawJson('/WinGo/WinGo_30S/GetHistoryIssuePage.json');
    const list = r.json && r.json.data && r.json.data.list;
    if (Array.isArray(list)) {
      this.state.results = list.slice(0, 24).map(x => ({
        issueNumber: String(x.issueNumber || x.issueNo || ''),
        number: x.number !== undefined && x.number !== null && x.number !== '' ? String(x.number) : null,
        color: String(x.color || ''),
        premium: x.premium !== undefined ? String(x.premium) : ''
      }));
    }
  }

  pickRandom(mode) {
    return randomSide(mode);
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      if (this.provider() === 'aviator') await this.tickAv();
      else if (this.provider() === 'tb902') await this.tickTb();
      else if (this.provider() === 'quotex') await this.tickQx();
      else await this.tickAr();
      this.emitUpdate();
    } catch (e) {
      this.log('error', 'tick: ' + (e.message || e));
    } finally {
      this.ticking = false;
    }
  }

  // Aviator: keep the Spribe socket alive while this market is selected; reconnect with backoff.
  async tickAv() {
    if (!this.config.phone || !this.config.password) return;
    if (this.authLost) return; // no auto-login / reconnect after the site session is lost
    const av = this.av;
    if (av && (av.connecting || av.ready)) {
      if (av.ready) {
        const st = av.getState();
        this.state.aviator = Object.assign(this.state.aviator || {}, st);
        if (st.balance !== null && st.balance !== undefined) this.state.wallets.play = r2(st.balance);
        if (this.state.status === 'running' && !av.betCfg) {
          const s = this.state.settings;
          av.setBetConfig({ amount: s.avAmount, risk: normalizeRisk(s.avRisk) });
        }
      }
      return;
    }
    const now = Date.now();
    if (now - this.lastAvTry < 3000) return;
    this.lastAvTry = now;
    await this.connectAv();
  }

  // Classic AR Lottery WinGo 30s (draw JSON + signed bet API).
  async tickAr() {
    await this.refreshDraw();
    const demoOn = this.demoMode();
    if (this.authLost && !demoOn) return; // public draws keep updating; no auth calls until website login again
    const now = Date.now();
    // The history endpoint can lag a few seconds behind the issue flip; keep polling until the
    // previous issue's number/colour is in hand — the smart follow decision depends on it.
    const newest = (this.state.results || [])[0];
    const prevIssue = this.state.current && this.state.current.previousIssue;
    if (prevIssue && (!newest || String(newest.issueNumber) !== String(prevIssue)) && now - (this.lastResTry || 0) > 1000) {
      this.lastResTry = now;
      await this.refreshResults();
    }
    if (this.state.status === 'running') await this.maybePlaceBet();
    await this.settlePending();
    if (!demoOn) {
      if (now - this.lastBalAt > 1000 && this.config.phone && this.config.password) {
        this.lastBalAt = now;
        await this.refreshPlayBalance();
      }
      if (now - this.lastWebAt > (this.state.profile ? 12000 : 4000) && this.config.phone && this.config.password) {
        this.lastWebAt = now;
        this.refreshWeb().catch(() => {});
      }
    }
  }

  // TB WinGo 902: push-driven WSS session, mirror round state, settle on cashout push.
  async tickTb() {
    const now = Date.now();
    if (!this.config.phone || !this.config.password) return;
    if (this.authLost) return; // no auto-login / reconnect after the site session is lost
    if (!this.tbg) this.ensureTbg();
    const tbg = this.tbg;
    const st = tbg.getState();
    if ((!st.connected || !st.ready) && !this.loggingIn && now - this.lastTbTry > 6000) {
      this.lastTbTry = now;
      tbg.connect().catch(() => {});
    }
    if (st.ready) {
      if (Array.isArray(st.results) && st.results.length) this.state.results = st.results.slice(0, 24);
      const r = st.round;
      if (r) {
        const remainMs = r.sta === 1 ? Math.max(0, r.bettingEndAt - now) : 0;
        const phase = r.sta === 1
          ? (remainMs > 3000 ? 'BETTING' : 'LOCKED')
          : (r.sta === 2 ? 'DRAWING' : (r.sta === 3 ? 'SETTLING' : 'WAITING'));
        this.state.current = {
          issueNumber: r.rbd,
          startTime: r.bettingStartAt || 0,
          endTime: r.bettingEndAt || 0,
          remainSec: Math.ceil(remainMs / 1000),
          phase,
          previousIssue: this.state.results[0] ? String(this.state.results[0].issueNumber) : '',
          nextIssue: ''
        };
      }
      if (typeof st.balance === 'number') this.state.wallets.play = r2(st.balance);
      await this.settlePendingTb();
      if (this.state.status === 'running') await this.maybePlaceBetTb();
    }
    if (now - this.lastWebAt > (this.state.profile ? 12000 : 4000)) {
      this.lastWebAt = now;
      this.refreshWeb().catch(() => {});
    }
  }

  async maybePlaceBet() {
    const cur = this.state.current;
    const issue = cur.issueNumber;
    if (!issue || !cur.endTime) return;
    const remainMs = cur.endTime - Date.now();
    // Exact one bet per 30s issue: open a single window shortly after the round starts and never reuse an issue.
    // NOVA stage enters as soon as its signal is ready — any moment before close (last 1.2s too late).
    if (String((this.state.settings || {}).strategy || 'smart') === 'nova') {
      if (remainMs < 1200 || remainMs > 29500) return;
    } else if (remainMs < 7000 || remainMs > 27600) return;
    if (this.attemptedIssues.has(issue)) return;
    if (this.state.trades.some(t => t.issueNumber === issue)) { this.attemptedIssues.add(issue); return; }

    // Never size a new bet while the previous round is still unsettled: the multiplier and the
    // zigzag guard both depend on the latest win/loss state.
    const prevPending = this.state.trades.some(t => t.status === 'pending' && String(t.issueNumber) !== String(issue) && Number(t.endTime || 0) <= Date.now() - 400);
    if (prevPending) return;

    const s = this.state.settings;
    const ses = this.state.session;
    const base = Number(s.amount);
    const pnl = Number(ses.pnl || 0);
    if (s.stopLoss > 0 && pnl <= -Math.abs(s.stopLoss)) { this.stop('stop_loss'); return; }
    if (s.stopProfit > 0 && pnl >= Math.abs(s.stopProfit)) { this.stop('take_profit'); return; }

    // Smart money state machine (pure step in planBet) or the Gemini analyst (aiPlan):
    //   FOLLOWING  -> bet the side the market just showed (last settled draw), doubling stake on every loss.
    //   ANALYZING  -> after 5 straight losses (zigzag: BIG SMALL BIG...) stand aside until two identical results
    //                 confirm a trend (BIG BIG or SMALL SMALL), then resume following at the next doubled step.
    //   AI         -> Gemini reads the draw history, balance and risk limits and returns side + stake.
    if (ses.awaitingTrend && !ses.guardSince) ses.guardSince = Date.now();
    const useAi = String(s.strategy || 'smart') === 'ai';
    const useNova = String(s.strategy || 'smart') === 'nova';
    let plan;
    const forcedSide = pickForSide(ses.nextSide);
    if (forcedSide) {
      // explicit voice side command always bets the next eligible round, bypassing strategy/guard/AI skip
      ses.nextSide = '';
      ses.awaitingTrend = false;
      ses.guardSince = 0;
      plan = { action: 'bet', pick: forcedSide, multiplier: 1, amount: base };
      this.log('info', 'Voice side · ' + forcedSide.label + ' for this round');
    } else if (useNova) {
      plan = this.novaPlan('30S', issue, s, this.state.results);
      if (plan.action !== 'bet') {
        if (this.novaWarnIssue !== issue) {
          this.novaWarnIssue = issue;
          this.log('info', 'NOVA stage · waiting for a result to build the signal for #' + issue.slice(-4) + ' — round skipped if none arrives');
        }
        return;
      }
      this.log('info', 'NOVA ' + (plan.nova.source === 'html' ? 'HTML signal' : 'auto signal') + ' · ' + plan.pick.label + ' · stage ' + plan.nova.stage + ' · ' + plan.nova.mult + 'x · period ' + (plan.nova.period || 'auto') + ' · stake ' + money(plan.amount));
    } else if (useAi && this.aiAnalysisGate(ses, issue)) {
      return; // 4 consecutive losses — 3 min market analysis pause before resuming
    } else if (useAi && this.aiChopGate(ses, this.state.results, s.mode, issue)) {
      return; // choppy alternating market — waiting instead of betting against the pattern
    } else {
      plan = useAi
        ? await this.aiPlan(s, ses, this.state.results, cur.previousIssue, Number(this.demoMode() ? this.demoBalance() : this.state.wallets.play || 0))
        : planBet(s, ses, this.state.results, cur.previousIssue);
    }
    if (plan.action !== 'bet') return; // stayed out this round (zigzag, AI skip, or results not in yet)
    let { pick, multiplier, amount } = plan;
    const forced = Math.floor(Number(ses.nextStake || 0));
    if (forced >= 1) {
      ses.nextStake = 0;
      amount = forced;
      multiplier = r2(amount / base);
      this.log('info', 'Voice stake applied · next bet ' + money(amount));
    }
    if (plan.resume) {
      ses.awaitingTrend = false;
      ses.guardSince = 0;
      this.log('info', (plan.resumeWhy === 'timeout' ? 'Guard 5 min timeout' : 'Trend confirmed') +
        ' · ' + pick.side.toUpperCase() + ' ' + pick.side.toUpperCase() + ' → resume follow at ' + multiplier + 'x (' + money(amount) + ')');
    }

    const demoOn = this.demoMode();
    let bal = demoOn ? this.demoBalance() : Number(this.state.wallets.play || 0);
    if (bal < amount) {
      if (!demoOn) {
        await this.refreshPlayBalance();
        bal = Number(this.state.wallets.play || 0);
        if (bal < amount) {
          const synced = await this.syncPlayWallet();
          if (synced.ok) bal = Number(this.state.wallets.play || 0);
        }
      }
      if (bal < amount) {
        this.log('error', 'Insufficient ' + (demoOn ? 'demo' : 'play') + ' balance ' + money(bal) + ' for next bet ' + money(amount) + ' (' + multiplier + 'x)');
        this.stop('insufficient_balance');
        return;
      }
    }

    this.attemptedIssues.add(issue);
    const placed = await this.placeBet(issue, cur.endTime, amount, pick, multiplier, base, plan.ai);
    if (!placed && forcedSide) ses.nextSide = forcedSide.side; // rejected by the game: keep the voice side armed
    if (placed && useAi && plan.ai && plan.ai.say) this.sayAi(plan.ai.say, 'entry', issue);
    if (placed && ses.oneShot) {
      ses.oneShot = false;
      this.stop('one_shot');
      return;
    }
    if (!placed && plan.resume) {
      // bet was rejected — re-arm the smart guard so the next round again waits for trend confirmation
      ses.awaitingTrend = true;
      this.persist();
    }
  }

  // Arm a one-shot timer for the exact moment the less-money strategy should fire (bettingEndAt - leadMs).
  _armTbLateTimer(round, delayMs) {
    const rbd = String(round.rbd);
    if (this.tbLateTimer && this.tbLateRbd === rbd) return;
    if (this.tbLateTimer) clearTimeout(this.tbLateTimer);
    this.tbLateRbd = rbd;
    const wait = Math.max(0, Math.min(60000, Number(delayMs) || 0));
    this.tbLateTimer = setTimeout(() => {
      this.tbLateTimer = null;
      if (this.provider() === 'tb902' && this.state.status === 'running') this.tick().catch(() => {});
    }, wait);
    if (this.tbLateTimer.unref) this.tbLateTimer.unref();
  }

  async maybePlaceBetTb() {
    const tbg = this.tbg;
    if (!tbg || !tbg.ready) return;
    const r = tbg.getRound();
    if (!r || r.sta !== 1) return;
    const now = Date.now();
    const remainMs = r.bettingEndAt - now;
    const s = this.state.settings;
    const ses = this.state.session;
    const strategy = String(s.strategy || 'smart');
    const lessMode = strategy === 'less';
    const novaMode = strategy === 'nova';
    const leadMs = Math.max(1000, Math.min(4000, Math.round(Number(s.tbLeadMs) || 1500)));
    if (lessMode) {
      // LESS-MONEY STRATEGY: never enter early. Wait out the round and fire in the last seconds
      // (bettingEndAt - leadMs), then read the freshest bd[] totals and bet the side with less money.
      if (remainMs > leadMs) { this._armTbLateTimer(r, remainMs - leadMs); return; }
      if (remainMs < 560) return; // too close to close — skip instead of a rejected late order
    } else if (novaMode) {
      // NOVA stage places as soon as its signal is ready — any open moment before close (last 0.7s too late)
      if (remainMs < 700 || remainMs > 30000) return;
    } else if (remainMs < 5000 || remainMs > 24500) {
      // all other strategies: one bet per round, inside the open betting window (25s)
      return;
    }
    if (this.attemptedIssues.has(r.rbd)) return;
    if (this.state.trades.some(t => String(t.tbRbd || '') === String(r.rbd))) { this.attemptedIssues.add(r.rbd); return; }
    // never size a new bet while a previous round is unsettled
    const prevPending = this.state.trades.some(t => t.status === 'pending' && String(t.tbRbd || '') !== String(r.rbd));
    if (prevPending) return;

    const base = Number(s.amount);
    const pnl = Number(ses.pnl || 0);
    if (s.stopLoss > 0 && pnl <= -Math.abs(s.stopLoss)) { this.stop('stop_loss'); return; }
    if (s.stopProfit > 0 && pnl >= Math.abs(s.stopProfit)) { this.stop('take_profit'); return; }

    const results = tbg.getResults();
    if (!lessMode && !novaMode && !results.length) return;
    if (ses.awaitingTrend && !ses.guardSince) ses.guardSince = Date.now();
    const useAi = String(s.strategy || 'smart') === 'ai';
    let plan;
    const forcedSide = pickForSide(ses.nextSide);
    if (forcedSide) {
      ses.nextSide = '';
      ses.awaitingTrend = false;
      ses.guardSince = 0;
      plan = { action: 'bet', pick: forcedSide, multiplier: 1, amount: base };
      this.log('info', 'Voice side · ' + forcedSide.label + ' for this round');
    } else if (lessMode) {
      // Less-money strategy trades BIG/SMALL only (never RED/GREEN/Violet), whatever the market select says.
      const stats = tbg.getSideStats();
      const picked = lessMoneyPick(stats, 'bigsmall');
      if (!picked) {
        this.attemptedIssues.add(r.rbd);
        this.log('info', 'Less-money · BIG/SMALL equal (' + money(stats && stats.big ? stats.big.amount : 0) + ' vs ' + money(stats && stats.small ? stats.small.amount : 0) + ') at final call — round skipped');
        return;
      }
      const mul = ladderMultiplier(Math.max(0, Number(ses.lossStreak || 0)));
      plan = { action: 'bet', pick: picked.pick, multiplier: mul, amount: r2(base * mul) };
      this.log('info', 'Less-money final call · ' + picked.pick.label + ' ' + money(picked.amount) + ' vs ' + money(picked.otherAmount) +
        ' · ' + picked.players + ' players · ' + Math.max(0, Math.round(remainMs)) + 'ms to close · stake ' + money(plan.amount) + (mul > 1 ? ' (' + mul + 'x)' : ''));
    } else if (novaMode) {
      plan = this.novaPlan('30S', r.rbd, s, results);
      if (plan.action !== 'bet') {
        if (this.novaWarnIssue !== String(r.rbd)) {
          this.novaWarnIssue = String(r.rbd);
          this.log('info', 'NOVA stage · waiting for a result to build the signal for #' + String(r.rbd).slice(-4) + ' — round skipped if none arrives');
        }
        return;
      }
      this.log('info', 'NOVA ' + (plan.nova.source === 'html' ? 'HTML signal' : 'auto signal') + ' · ' + plan.pick.label + ' · stage ' + plan.nova.stage + ' · ' + plan.nova.mult + 'x · period ' + (plan.nova.period || 'auto') + ' · stake ' + money(plan.amount));
    } else if (useAi && this.aiAnalysisGate(ses, r.rbd)) {
      return; // 4 consecutive losses — 3 min market analysis pause before resuming
    } else if (useAi && this.aiChopGate(ses, results, s.mode, r.rbd)) {
      return; // choppy alternating market — waiting instead of betting against the pattern
    } else {
      plan = useAi
        ? await this.aiPlan(s, ses, results, results[0] ? String(results[0].issueNumber) : '', Number(this.demoMode() ? this.demoBalance() : this.state.wallets.play || 0))
        : planBet(s, ses, results, results[0] ? String(results[0].issueNumber) : '');
    }
    if (plan.action !== 'bet') return;
    let { pick, multiplier, amount } = plan;
    const forced = Math.floor(Number(ses.nextStake || 0));
    if (forced >= 1) {
      ses.nextStake = 0;
      amount = forced;
      multiplier = r2(amount / base);
      this.log('info', 'Voice stake applied · next bet ' + money(amount));
    }
    const slot = pick.side === 'Big' ? SLOT.BIG
      : pick.side === 'Small' ? SLOT.SMALL
        : pick.side === 'Green' ? SLOT.GREEN : SLOT.RED;
    if (plan.resume) {
      ses.awaitingTrend = false;
      ses.guardSince = 0;
      this.log('info', (plan.resumeWhy === 'timeout' ? 'Guard 5 min timeout' : 'Trend confirmed') +
        ' · ' + pick.side.toUpperCase() + ' ' + pick.side.toUpperCase() + ' → resume follow at ' + multiplier + 'x (' + money(amount) + ')');
    }

    const demoOn = this.demoMode();
    let bal = demoOn ? this.demoBalance() : Number(this.state.wallets.play || 0);
    if (bal < amount) {
      if (!demoOn) {
        await this.refreshPlayBalance();
        bal = Number(this.state.wallets.play || 0);
      }
      if (bal < amount) {
        this.log('error', 'Insufficient ' + (demoOn ? 'demo balance ' : 'WinGo Original wallet ') + money(bal) + ' for next bet ' + money(amount) + ' (' + multiplier + 'x)');
        this.stop('insufficient_balance');
        return;
      }
    }

    this.attemptedIssues.add(r.rbd);
    if (this.attemptedIssues.size > 3000) this.attemptedIssues = new Set([r.rbd]);
    const placed = await this.placeBetTb(r, amount, pick, slot, multiplier, base, plan.ai);
    if (!placed && forcedSide) ses.nextSide = forcedSide.side; // rejected by the game: keep the voice side armed
    if (placed && useAi && plan.ai && plan.ai.say) this.sayAi(plan.ai.say, 'entry', r.rbd);
    if (placed && ses.oneShot) {
      ses.oneShot = false;
      this.stop('one_shot');
      return;
    }
    if (!placed && plan.resume) {
      ses.awaitingTrend = true;
      this.persist();
    }
  }

  // Simulated demo order: stake is taken from the local demo wallet and the live result feed
  // settles it — nothing is sent to the site, no real money moves.
  placeDemoBet(kind, issue, endTime, amount, pick, multiplier, baseAmount, ai) {
    const bal = this.demoBalance();
    if (bal < amount) return { ok: false, msg: 'Demo balance ' + money(bal) + ' is below ' + money(amount) };
    this._setDemoBalance(bal - amount);
    const trade = {
      id: crypto.randomUUID(), sessionId: this.state.session.id,
      issueNumber: issue, endTime,
      mode: this.state.settings.mode, strategy: this.state.settings.strategy || 'smart',
      side: pick.side, label: pick.label, playType: pick.playType,
      betContent: pick.betContent, amount, multiplier, baseAmount, placedAt: Date.now(), status: 'pending',
      number: null, color: '', payout: 0, pnl: 0, settledAt: 0, orderNo: 'DEMO', demo: true,
      settleTries: 0, nextSettleAt: 0,
      ai: ai ? { model: ai.model, confidence: ai.confidence, reason: ai.reason, recovering: ai.recovering || 0, lift: ai.lift || 0, say: ai.say || '' } : null
    };
    if (kind === 'tb902') { trade.provider = 'tb902'; trade.tbRbd = issue; trade.tbBx = null; }
    this.state.trades.unshift(trade);
    if (this.state.trades.length > 400) this.state.trades.length = 400;
    return { ok: true, trade };
  }

  async placeBetTb(round, amount, pick, slot, multiplier = 1, baseAmount = amount, ai = null) {
    const issue = String(round.rbd);
    this.log('info', 'Placing ' + pick.label + ' ' + money(amount) + (multiplier > 1 ? ' (' + multiplier + 'x)' : '') + ' on WinGo 902 #' + issue.slice(-4) + '…');
    this.emitUpdate(true);
    if (this.demoMode()) {
      const demo = this.placeDemoBet('tb902', issue, round.bettingEndAt, amount, pick, multiplier, baseAmount, ai);
      if (demo.ok) {
        this.log('trade', 'Demo bet accepted · ' + pick.label + ' ' + money(amount) + (multiplier > 1 ? ' (' + multiplier + 'x)' : '') + ' · WinGo 902 #' + issue.slice(-4) + ' · demo balance ' + money(this.demoBalance()));
        this.persist();
        this.emitUpdate(true);
        return true;
      }
      this.log('error', 'Demo bet rejected on WinGo 902 #' + issue.slice(-4) + ': ' + demo.msg);
      this.tgNotify('[TRADE FAILED] WinGo 902 #' + issue.slice(-4) + ' — demo bet kora jacche na', 'Reason: ' + demo.msg);
      this.emitUpdate(true);
      return false;
    }
    const res = await this.tbg.placeBet([slot], amount);
    if (res.ok) {
      const trade = {
        id: crypto.randomUUID(), sessionId: this.state.session.id, provider: 'tb902',
        issueNumber: issue, endTime: round.bettingEndAt,
        mode: this.state.settings.mode, strategy: this.state.settings.strategy || 'smart',
        side: pick.side, label: pick.label, playType: pick.playType,
        betContent: pick.betContent, amount, multiplier, baseAmount, placedAt: Date.now(), status: 'pending',
        number: null, color: '', payout: 0, pnl: 0, settledAt: 0, orderNo: res.brd || '',
        tbRbd: issue, tbBx: res.bx, settleTries: 0, nextSettleAt: 0,
        ai: ai ? { model: ai.model, confidence: ai.confidence, reason: ai.reason, recovering: ai.recovering || 0, lift: ai.lift || 0, say: ai.say || '' } : null
      };
      this.state.trades.unshift(trade);
      if (this.state.trades.length > 400) this.state.trades.length = 400;
      this.log('trade', 'Bet accepted · ' + pick.label + ' ' + money(amount) + (multiplier > 1 ? ' (' + multiplier + 'x)' : '') + ' · WinGo 902 #' + issue.slice(-4) + ' · waiting result');
      if (res.balance !== null && res.balance !== undefined) this.state.wallets.play = r2(res.balance);
      this.lastBalAt = Date.now();
      this.persist();
      this.emitUpdate(true);
      return true;
    }
    this.log('error', 'Bet rejected on WinGo 902 #' + issue.slice(-4) + ': ' + (res.msg || 'unknown'));
    this.tgNotify('[TRADE FAILED] WinGo 902 #' + issue.slice(-4) + ' — bet kora jacche na', 'Reason: ' + (res.msg || 'unknown'));
    this.emitUpdate(true);
    return false;
  }

  async placeBet(issue, endTime, amount, pick, multiplier = 1, baseAmount = amount, ai = null) {
    if (this.authLost && !this.demoMode()) return false;
    this.log('info', 'Placing ' + pick.label + ' ' + money(amount) + (multiplier > 1 ? ' (' + multiplier + 'x)' : '') + ' on #' + issue.slice(-4) + '…');
    this.emitUpdate(true);
    if (this.demoMode()) {
      const demo = this.placeDemoBet('classic', issue, endTime, amount, pick, multiplier, baseAmount, ai);
      if (demo.ok) {
        this.log('trade', 'Demo bet accepted · ' + pick.label + ' ' + money(amount) + (multiplier > 1 ? ' (' + multiplier + 'x)' : '') + ' · #' + issue.slice(-4) + ' · demo balance ' + money(this.demoBalance()));
        this.lastBalAt = 0;
        this.persist();
        this.emitUpdate(true);
        return true;
      }
      this.log('error', 'Demo bet rejected on #' + issue.slice(-4) + ': ' + demo.msg);
      this.tgNotify('[TRADE FAILED] WinGo 30s #' + issue.slice(-4) + ' — demo bet kora jacche na', 'Reason: ' + demo.msg);
      this.emitUpdate(true);
      return false;
    }
    const payload = { gameCode: GAME, issueNumber: issue, amount, betMultiple: 1, betContent: pick.betContent };
    let res = await this.saas.post('/Lottery/WinGoBet', payload);
    if (res.status === 401) {
      // one passive token refresh via the balance call (Authorization header rotation) — never a site login
      await this.saas.get('/Lottery/GetBalance', {});
      res = await this.saas.post('/Lottery/WinGoBet', payload);
    }
    const j = res.json || {};
    if (res.status === 200 && j.code === 0) {
      const trade = {
        id: crypto.randomUUID(), sessionId: this.state.session.id, issueNumber: issue, endTime,
        mode: this.state.settings.mode, strategy: this.state.settings.strategy || 'smart',
        side: pick.side, label: pick.label, playType: pick.playType,
        betContent: pick.betContent, amount, multiplier, baseAmount, placedAt: Date.now(), status: 'pending',
        number: null, color: '', payout: 0, pnl: 0, settledAt: 0, orderNo: '', settleTries: 0, nextSettleAt: 0,
        ai: ai ? { model: ai.model, confidence: ai.confidence, reason: ai.reason, recovering: ai.recovering || 0, lift: ai.lift || 0, say: ai.say || '' } : null
      };
      this.state.trades.unshift(trade);
      if (this.state.trades.length > 400) this.state.trades.length = 400;
      this.log('trade', 'Bet accepted · ' + pick.label + ' ' + money(amount) + (multiplier > 1 ? ' (' + multiplier + 'x)' : '') + ' · #' + issue.slice(-4) + ' · waiting result');
      this.lastBalAt = 0;
      this.persist();
      this.emitUpdate(true);
      return true;
    }
    const msg = String(j.msg || res.text || ('HTTP ' + res.status));
    const authFail = res.status === 401 || Number(j.code) === 401 || Number(j.code) === 4 ||
      /no operation permission|not logged in|login[._ ]not[._ ]session|token.*(expired|invalid)|session expired|invalid token|unauthori[sz]ed/i.test(msg);
    if (authFail) {
      this.log('error', 'Bet failed: session expired (401) · skipped #' + issue.slice(-4));
      this.markAuthLost(msg || 'session expired');
      this.tgNotify('[TRADE FAILED] WinGo 30s #' + issue.slice(-4) + ' — site session expired', 'Re-login to the site and start again');
    } else {
      this.log('error', 'Bet rejected on #' + issue.slice(-4) + ': ' + msg + (j.msgCode ? ' [' + j.msgCode + ']' : ''));
      this.tgNotify('[TRADE FAILED] WinGo 30s #' + issue.slice(-4) + ' — bet kora jacche na', 'Reason: ' + msg + (j.msgCode ? ' [' + j.msgCode + ']' : ''));
    }
    this.emitUpdate(true);
    return false;
  }

  async settlePending() {
    const now = Date.now();
    for (const trade of this.state.trades) {
      if (trade.status !== 'pending' || trade.tbRbd) continue;
      if (now < (trade.endTime || 0) + 500) continue;
      if (now < (trade.nextSettleAt || 0)) continue;
      await this.settleTrade(trade);
    }
  }

  // TB WinGo 902 settlement: cashout push carries the real return (rm); fall back to the result
  // number + payout table if the push is missed, so a lost round never blocks the next ladder step.
  async settlePendingTb() {
    const tbg = this.tbg;
    if (!tbg) return;
    const now = Date.now();
    for (const trade of this.state.trades) {
      if (trade.status !== 'pending' || !trade.tbRbd) continue;
      if (trade.demo) {
        // demo trade: settle from the live draw result, credit payout (1.96x Big/Small · 4.5x Violet) to the demo wallet
        const dres = tbg.resultFor(trade.tbRbd);
        if (dres && dres.number !== null && dres.number !== undefined && now >= Number(dres.at || 0) + 1200) {
          const won = this.tbWon(trade, dres.number);
          const payout = won ? r2(trade.amount * this.tbPayout(trade)) : 0;
          this._setDemoBalance(this.demoBalance() + payout);
          this.applyTradeResult(trade, { won, winAmount: payout, number: String(dres.number), color: dres.color });
          this.log('info', 'Demo wallet · ' + money(this.demoBalance()) + ' · ' + (won ? '+' + money(payout) + ' payout' : '-' + money(trade.amount) + ' lost'));
          this.persist();
          continue;
        }
        if (now > Number(trade.placedAt || 0) + 90000) {
          trade.status = 'error';
          trade.note = 'result timeout';
          this.log('error', 'Result timeout for WinGo 902 #' + String(trade.issueNumber).slice(-4));
          this.persist();
        }
        continue;
      }
      const co = tbg.getCashout(trade.tbRbd, trade.tbBx);
      if (co) {
        const res = tbg.resultFor(trade.tbRbd);
        this.applyTradeResult(trade, {
          won: Number(co.ret) > 0,
          winAmount: co.ret,
          number: res ? String(res.number) : null,
          color: res ? res.color : ''
        });
        tbg.noteBalance(Number(tbg.balance || 0) + Number(co.ret || 0));
        this.state.wallets.play = r2(tbg.balance);
        continue;
      }
      const res = tbg.resultFor(trade.tbRbd);
      if (res && res.number !== null && res.number !== undefined && now >= Number(res.at || 0) + 1500) {
        const won = this.tbWon(trade, res.number);
        const payout = won ? r2(trade.amount * this.tbPayout(trade)) : 0;
        this.applyTradeResult(trade, { won, winAmount: payout, number: String(res.number), color: res.color });
        tbg.noteBalance(Number(tbg.balance || 0) + payout);
        this.state.wallets.play = r2(tbg.balance);
        continue;
      }
      if (now > Number(trade.placedAt || 0) + 90000) {
        trade.status = 'error';
        trade.note = 'result timeout';
        this.log('error', 'Result timeout for WinGo 902 #' + String(trade.issueNumber).slice(-4));
        this.persist();
      }
    }
  }

  tbWon(trade, number) {
    const n = Number(number);
    if (!Number.isFinite(n)) return false;
    if (trade.mode === 'color' || trade.playType === 'Color') {
      const side = String(trade.side || '').toLowerCase();
      if (side === 'violet') return n === 0 || n === 5;
      if (side === 'green') return n % 2 === 1; // 1,3,5,7,9
      return n % 2 === 0; // red: 0,2,4,6,8
    }
    return String(trade.side || '').toLowerCase() === 'big' ? n >= 5 : n <= 4;
  }

  tbPayout(trade) {
    if (String(trade.side || '').toLowerCase() === 'violet') return 4.5;
    return 1.96; // WinGo Big/Small and Red/Green return per 1 stake (profit 0.96 per taka)
  }

  async settleTrade(trade) {
    if (trade.demo) {
      // demo trade on WinGo 30s: settle from the public draw history instead of the site wallet
      const dres = (this.state.results || []).find(x => String(x.issueNumber) === String(trade.issueNumber));
      if (dres && dres.number !== null && dres.number !== undefined && dres.number !== '') {
        const won = this.tbWon(trade, dres.number);
        const payout = won ? r2(trade.amount * this.tbPayout(trade)) : 0;
        this._setDemoBalance(this.demoBalance() + payout);
        this.applyTradeResult(trade, { won, winAmount: payout, number: String(dres.number), color: dres.color || '' });
        this.log('info', 'Demo wallet · ' + money(this.demoBalance()) + ' · ' + (won ? '+' + money(payout) + ' payout' : '-' + money(trade.amount) + ' lost'));
        this.persist();
        return;
      }
      trade.settleTries = (trade.settleTries || 0) + 1;
      trade.nextSettleAt = Date.now() + 900;
      if (trade.settleTries > 45) {
        trade.status = 'error';
        trade.note = 'result timeout';
        this.log('error', 'Result timeout for #' + String(trade.issueNumber).slice(-4));
        this.persist();
      }
      return;
    }
    if (this.authLost) return;
    const wl = await this.saas.get('/Lottery/GetWinLossResult', { issueNumber: trade.issueNumber });
    if (wl.status === 401 || (wl.json && (Number(wl.json.code) === 401 || Number(wl.json.code) === 4))) {
      await this.saas.get('/Lottery/GetBalance', {});
      this.markAuthLost((wl.json && wl.json.msg) || 'session expired');
      trade.nextSettleAt = Date.now() + 900;
      return;
    }
    const data = wl.json && wl.json.data;
    if (!data || data.status === null || data.status === undefined) {
      trade.settleTries = (trade.settleTries || 0) + 1;
      trade.nextSettleAt = Date.now() + 900;
      if (trade.settleTries > 45) {
        trade.status = 'error';
        trade.note = 'result timeout';
        this.log('error', 'Result timeout for #' + String(trade.issueNumber).slice(-4));
        this.persist();
      }
      return;
    }
    const won = data.status === true;
    const winAmount = Number(data.winAmount || 0);

    let rec = null;
    try {
      const rp = await this.saas.get('/Lottery/GetRecordPage', { gameCode: GAME, pageNo: 1, pageSize: 10 });
      const list = rp.json && rp.json.data && rp.json.data.list;
      if (Array.isArray(list)) rec = list.find(x => String(x.issueNumber) === String(trade.issueNumber)) || null;
    } catch (e) { /* record is optional */ }

    const hist = this.state.results.find(x => String(x.issueNumber) === String(trade.issueNumber));
    let number = null;
    if (rec && rec.number !== undefined && rec.number !== null && rec.number !== '') number = String(rec.number);
    else if (hist && hist.number !== null && hist.number !== undefined) number = String(hist.number);
    let color = (rec && rec.color) || (hist && hist.color) || '';

    let pnl;
    const recSettled = rec && (rec.state === 0 || rec.state === 1) && Number.isFinite(Number(rec.winLoseAmount));
    if (recSettled) pnl = Number(rec.winLoseAmount);
    else pnl = won ? r2(winAmount - trade.amount) : -trade.amount;
    if (rec && rec.orderNo) trade.orderNo = rec.orderNo;

    this.applyTradeResult(trade, { won, winAmount, number, color, pnl });
  }

  // Shared settlement bookkeeping for both providers: status, P&L, streak, guard, logs, auto stop.
  applyTradeResult(trade, opts) {
    const o = opts || {};
    const won = !!o.won;
    const winAmount = r2(o.winAmount || 0);
    const pnl = o.pnl !== undefined && o.pnl !== null ? r2(o.pnl) : r2(winAmount - trade.amount);
    trade.status = won ? 'won' : 'lost';
    trade.won = won;
    trade.number = o.number !== null && o.number !== undefined && o.number !== '' ? String(o.number) : null;
    trade.color = o.color || '';
    trade.payout = winAmount;
    trade.pnl = pnl;
    trade.settledAt = Date.now();

    const ses = this.state.session;
    ses.rounds = Number(ses.rounds || 0) + 1;
    if (won) ses.wins = Number(ses.wins || 0) + 1; else ses.losses = Number(ses.losses || 0) + 1;
    ses.staked = r2(Number(ses.staked || 0) + trade.amount);
    ses.pnl = r2(Number(ses.pnl || 0) + trade.pnl);
    ses.peakPnl = Math.max(Number(ses.peakPnl || 0), ses.pnl);
    // streak: +N consecutive wins, -N consecutive losses
    const prevStreak = Number(ses.streak || 0);
    ses.streak = won ? (prevStreak > 0 ? prevStreak + 1 : 1) : (prevStreak < 0 ? prevStreak - 1 : -1);
    if (ses.streak > Number(ses.bestStreak || 0)) ses.bestStreak = ses.streak;
    // martingale counter: consecutive losses double the stake (1x->2x->4x->8x->16x->32x->...);
    // win resets to 1x, a loss never drops the stake back to 1x on its own.
    // Smart follow arms the zigzag guard after 5 losses; random side and AI never pause on a guard.
    ses.lossStreak = won ? 0 : Number(ses.lossStreak || 0) + 1;
    const strat = String(this.state.settings.strategy || 'smart');
    const aiMode = strat === 'ai';
    ses.awaitingTrend = (aiMode || won || strat === 'random' || strat === 'less' || strat === 'nova') ? false : (Number(ses.lossStreak) >= GUARD_AFTER_LOSSES);
    // guard clock: arm once when the smart guard engages, clear on win / resume
    ses.guardSince = ses.awaitingTrend ? (Number(ses.guardSince || 0) || Date.now()) : 0;

    const fmtAmt = trade.provider === 'quotex' ? (n => '$' + (Number(n) || 0).toFixed(2)) : money;
    this.log(won ? 'win' : 'loss',
      (won ? 'WIN' : 'LOSS') + ' · ' + trade.label + ' ' + fmtAmt(trade.amount) + (trade.multiplier > 1 ? ' (' + trade.multiplier + 'x)' : '') +
      ' · #' + String(trade.issueNumber).slice(-4) +
      ' · result ' + (trade.number !== null ? trade.number : '?') + (trade.color ? ' ' + trade.color : '') +
      ' · P&L ' + (trade.pnl >= 0 ? '+' : '') + fmtAmt(trade.pnl) + ' · session ' + (ses.pnl >= 0 ? '+' : '') + fmtAmt(ses.pnl));

    if (aiMode) {
      this.aiCache = { key: '', plan: null, at: 0 };
      if (won) {
        ses.aiPauseUntil = 0;
        ses.aiPauseLosses = 0;
      } else if (ses.lossStreak >= AI_ANALYSIS_AFTER_LOSSES) {
        // 4 consecutive losses: stop betting and let the analyst review the market for 3 minutes,
        // then resume trading automatically once the market is normal (a side repeats).
        ses.aiPauseUntil = Date.now() + AI_ANALYSIS_PAUSE_MS;
        ses.aiPauseLosses = ses.lossStreak;
        const secs = Math.round(AI_ANALYSIS_PAUSE_MS / 1000);
        this.log('info', 'AI market analysis pause · ' + ses.lossStreak + ' losses in a row → analyzing ' + secs + 's, then trading resumes when market normal');
      } else if (!won && ses.lossStreak > 0 && this.state.status === 'running') {
        this.log('info', 'AI trade · ' + ses.lossStreak + ' loss' + (ses.lossStreak > 1 ? 'es' : '') + ' in a row · Gemini picks side and stake next round');
      }
    } else if (!won && strat === 'smart' && ses.lossStreak >= GUARD_AFTER_LOSSES) {
      const fam = this.state.settings.mode === 'color' ? 'GREEN GREEN / RED RED' : 'BIG BIG / SMALL SMALL';
      const resumeMul = ladderMultiplier(ses.lossStreak);
      this.log('info', 'Zigzag guard · ' + ses.lossStreak + ' losses in a row → pausing · waiting for ' + fam + ' to confirm a trend or 5 min, then resume at ' + resumeMul + 'x (' + money(Number(this.state.settings.amount) * resumeMul) + ')');
    } else if (trade.provider === 'quotex') {
      if (!won && strat === 'smart' && ses.lossStreak > 0 && this.state.status === 'running') {
        const nextMul = ladderMultiplier(ses.lossStreak);
        this.log('info', 'Quotex smart follow · ' + ses.lossStreak + ' loss' + (ses.lossStreak > 1 ? 'es' : '') + ' in a row → next bet ' + nextMul + 'x ($' + (Number(this.state.settings.amount) * nextMul).toFixed(2) + ')');
      }
    } else if (strat === 'nova') {
      if (this.state.status === 'running' && ses.lossStreak > 0) {
        const nxMu = NOVA_MULT[Math.min(NOVA_MULT.length - 1, Number(ses.lossStreak) || 0)];
        this.log('info', 'NOVA stage · loss ' + ses.lossStreak + ' → next stake ' + nxMu + 'x (' + money(Number(this.state.settings.amount || 1) * nxMu) + ') · no reset to 1x on loss');
      }
    } else if (!won && ses.lossStreak > 0 && this.state.status === 'running') {
      const nextMul = ladderMultiplier(ses.lossStreak);
      this.log('info', 'Martingale step · next bet ' + nextMul + 'x (' + money(Number(this.state.settings.amount) * nextMul) + ')');
    }
    this.lastBalAt = 0; // refresh balance on next tick
    this.persist();
    this.emitUpdate(true);
    if (aiMode) this.maybeSettlementVoice(trade, won);
    this.tgAfterSettle(trade, won, ses);

    // Auto stop-loss / take-profit checks right after settlement too (before next bet window).
    if (this.state.status === 'running') {
      const s = this.state.settings;
      if (s.stopLoss > 0 && ses.pnl <= -Math.abs(s.stopLoss)) this.stop('stop_loss');
      else if (s.stopProfit > 0 && ses.pnl >= Math.abs(s.stopProfit)) this.stop('take_profit');
    }
  }
}

module.exports = { Engine, planBet, lessMoneyPick, sideFromResult, colorSideFromResult, zigzagInfo, CHOP_WAIT_MS, QX_RISK, normalizeQxDuration, normalizeQxRisk, normalizeFixedTime, qxDurationLabel, qxExpiryLabel };
