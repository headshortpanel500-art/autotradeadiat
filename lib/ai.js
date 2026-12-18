// language: JavaScript, file: lib/ai.js — Gemini market analyst for the WinGo auto-trader
'use strict';

const dns = require('dns');
// IPv6 first stalls on some ISPs: the API host answers over IPv4 only in practice
try { dns.setDefaultResultOrder('ipv4first'); } catch (e) { /* older node */ }

const DEFAULT_MODELS = ['gemini-3.1-flash-lite', 'gemini-3.6-flash', 'gemini-3.5-flash'];
const API_ROOT = 'https://generativelanguage.googleapis.com/v1beta/models';
const sleep = ms => new Promise(r => setTimeout(r, ms));

const SIDES = {
  bigsmall: ['big', 'small'],
  color: ['green', 'red']
};

function sideLabel(side, mode) {
  const s = String(side || '').toLowerCase();
  if (mode === 'color') {
    if (s === 'green') return { playType: 'Color', side: 'Green', betContent: 'Color_Green', label: 'GREEN' };
    if (s === 'red') return { playType: 'Color', side: 'Red', betContent: 'Color_Red', label: 'RED' };
    return null;
  }
  if (s === 'big') return { playType: 'BigSmall', side: 'Big', betContent: 'BigSmall_Big', label: 'BIG' };
  if (s === 'small') return { playType: 'BigSmall', side: 'Small', betContent: 'BigSmall_Small', label: 'SMALL' };
  return null;
}

// Compact, numbers-only market brief. Nothing from the game payload is treated as an instruction.
function buildPrompt(ctx) {
  const c = ctx || {};
  const mode = c.mode === 'color' ? 'color' : 'bigsmall';
  const rows = (Array.isArray(c.results) ? c.results : []).slice(0, 20)
    .map((r, i) => {
      const n = Number(r.number);
      const cls = !Number.isFinite(n) ? '?' : (n >= 5 ? 'BIG' : 'SMALL');
      // digit decides the trade color: 0 = RED (+violet), 5 = GREEN (+violet), even RED, odd GREEN
      const col = !Number.isFinite(n) ? String(r.color || '').toLowerCase() : (n % 2 === 0 ? 'red' : 'green');
      const vio = (n === 0 || n === 5) ? '+violet' : '';
      return `${i === 0 ? 'latest' : '-' + i}: #${String(r.issueNumber || '').slice(-5)} digit=${r.number} color=${col}${vio} ${cls}`;
    }).join('\n');
  const sl = Number(c.stopLoss || 0);
  const tp = Number(c.stopProfit || 0);
  const pnl = Number(c.pnl || 0);
  const bal = Number(c.balance || 0);
  const base = Number(c.baseAmount || 1);
  // hard ceiling for this bet: wallet, remaining stop-loss room, and the engine's per-bet cap
  const room = sl > 0 ? Math.max(0, sl + pnl) : bal;
  const perBet = Math.floor(Number(c.maxPerBet || 0));
  const maxStake = Math.max(0, Math.floor(Math.min(bal, room, perBet > 0 ? perBet : Infinity)));
  const targetLeft = tp > 0 ? Math.max(0, tp - pnl) : null;
  const bets = (Array.isArray(c.recentBets) ? c.recentBets : []).slice(0, 8).map((b, i) => {
    const won = b.result === 'won';
    const p = Number(b.pnl || 0);
    return `${i === 0 ? 'last' : '-' + i}: ${String(b.side || '').toUpperCase()} ${Number(b.amount || 0).toFixed(2)} taka -> ${won ? 'WON' : 'LOST'}` +
      (b.number !== null && b.number !== undefined && b.number !== '' ? ' (draw ' + b.number + ')' : '') +
      ' pnl ' + (p >= 0 ? '+' : '') + p.toFixed(2);
  }).join('\n');
  const recovering = Number(c.recovering || 0);
  const clearOne = recovering > 0 ? Math.ceil(recovering / 0.94) : 0;
  const SL = [
    'You are the decision engine for one bet in a 30 second WinGo number game.',
    'Each round draws a single digit 0-9. 0,2,4,6,8 are RED (0 counts as RED). 1,3,5,7,9 are GREEN (5 counts as GREEN). BIG means 5-9, SMALL means 0-4.',
    'You receive the recent draw history, your own recent bets, the account balance, the session result and the risk limits. Decide the next single bet AND its stake in taka.',
    '',
    'Market mode: ' + (mode === 'color' ? 'color only — side must be green or red' : 'big/small only — side must be big or small'),
    'Allowed sides: ' + SIDES[mode].join(', '),
    '',
    'Market data (newest first):',
    rows || '(no draws yet)',
    '',
    'Your recent bets (newest first):',
    bets || '(no bets yet)',
    '',
    'Account and risk:',
    '- balance: ' + bal.toFixed(2),
    '- normal stake: ' + base.toFixed(2) + ' (a reference unit, not a limit)',
    '- consecutive losses: ' + Number(c.lossStreak || 0),
    '- open losing run to recover: ' + recovering.toFixed(2) + ' taka' + (clearOne > 0 ? ' (one win at stake ' + clearOne + ' clears it: payout is 1.94x, profit 0.94 per taka)' : ''),
    '- payout: BIG/SMALL and RED/GREEN return 1.94x stake (0.94 profit per taka staked)',
    '- session pnl: ' + pnl.toFixed(2),
    '- stop loss: ' + (sl > 0 ? '-' + sl.toFixed(2) + ' (hard limit, never exceed)' : 'none'),
    '- profit target: ' + (tp > 0 ? '+' + tp.toFixed(2) + (targetLeft !== null ? ' (still ' + targetLeft.toFixed(2) + ' away)' : '') : 'none'),
    '- remaining loss room: ' + Math.max(0, room).toFixed(2),
    '- MAX stake you may return this round: ' + maxStake + (perBet > 0 ? ' (engine caps one bet at half the stop loss so no single round can end the session)' : ''),
    '- rounds so far: ' + Number(c.rounds || 0) + ' (wins ' + Number(c.wins || 0) + ', losses ' + Number(c.losses || 0) + ')',
    '- ladder hint only: ' + Number(c.ladderMultiplier || 1) + 'x = ' + Number(c.ladderAmount || 0).toFixed(2),
    '',
    'Rules:',
    '1. WinGo draws are random — no pattern guarantees a win and not every round works. Trade cleverly and selectively; never force a bet on a weak or unclear read.',
    '2. Read the recent sequence: runs, alternations, gaps and digit distribution. Choose the side with the best realistic chance. Confidence must be honest and calibrated — never inflate it to justify a larger stake or to keep betting.',
    '3. Size the bet yourself in whole taka, from 1 up to MAX. The minimum is a floor, not a default: derive the stake from pattern strength, losing run and balance. Avoid betting the minimum every round out of habit.',
    '3b. Recovery arithmetic: an open losing run is real money and a win returns 0.94 per taka staked. One win needs ceil(run / 0.94), e.g. run 3.00 needs 4 taka. Only chase recovery when confidence is 0.60+ and the clearing stake fits inside MAX; never throw the whole wallet after a loss.',
    '4. Confidence 0.75 or higher plus a clear pattern (5+ run, tight alternation, digit clustering): stake at least 3x the normal unit when MAX allows it.',
    '5. Confidence below 0.55 or a weak/unreadable pattern: return action "skip" with an honest reason and say line. Skipping a low-probability round is correct, clever trading — capital protection comes first.',
    '5b. Alternating/zigzag market: if the recent draws keep flipping sides (BIG SMALL BIG SMALL, or GREEN RED GREEN RED) with no repeat, there is no trend to follow and the next draw is close to a coin flip. Never bet against the pattern round after round — return action "skip" with a short honest reason, and only bet again once the same side repeats twice.',
    '6. Never return an amount above MAX, above the balance, or above the remaining loss room. If the only safe size is 0, return action "skip".',
    '7. Play to the target steadily: lock profit and protect the balance. Keep the biggest stake only for a genuinely strong pattern.',
    '8. After two or more losses in a row, a slightly larger probe on a decisive pattern can be correct; a larger bet on a weak pattern is not.',
    '9. Return JSON only, no prose, no code fences:',
    '{"action":"bet"|"skip","side":"<allowed side>","amount":<whole taka number>,"confidence":0.0-1.0,"reason":"max 140 chars natural Bangla explaining why, citing recent draws/pattern","say":"max 150 chars Banglish voice line"}',
    '',
    'Reason field: concise natural Bangla (Bengali script) that names the concrete pattern from recent draws and why this side/stake was chosen; if skip, why not.',
    'Live voice field "say": one short spoken line in Banglish (Bengali words written in English letters), casual human trader tone, speaking right before this bet. Mention the last result, loss streak / open recovery or profit situation and why this side and stake make sense now (for example: "ager round ta loss hoyeche, ebar GREEN e stake bariye recovery try korbo"). Never vary by script, roleplay or fake certainty: you are the trader thinking aloud. Vary wording every round, max 150 chars, no emojis, no quotes inside, never promise a guaranteed win.',
    'If action is skip, "say" briefly says why you are sitting this round out.'
  ].join('\n');
  return SL;
}

function parseDecision(text, mode) {
  let raw = String(text || '').trim();
  if (!raw) return null;
  raw = raw.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/i, '');
  const a = raw.indexOf('{');
  const b = raw.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  let obj;
  try { obj = JSON.parse(raw.slice(a, b + 1)); } catch (e) { return null; }
  const action = String(obj.action || 'bet').toLowerCase() === 'skip' ? 'skip' : 'bet';
  const allowed = SIDES[mode === 'color' ? 'color' : 'bigsmall'];
  let side = String(obj.side || '').toLowerCase();
  if (!allowed.includes(side)) side = '';
  const stake = ['base', 'ladder', 'double'].includes(String(obj.stake || '').toLowerCase())
    ? String(obj.stake).toLowerCase() : 'ladder';
  const amt = Number(obj.amount);
  const amount = Number.isFinite(amt) && amt > 0 ? Math.round(amt) : null;
  const conf = Math.max(0, Math.min(1, Number(obj.confidence)));
  return {
    action, side, stake, amount,
    confidence: Number.isFinite(conf) ? conf : 0,
    reason: String(obj.reason || '').slice(0, 160),
    say: cleanSay(obj.say, 160)
  };
}

function cleanSay(v, max) {
  return String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max || 160);
}

// Post-settlement live-voice prompt: Gemini reacts like a human trader to the round that just closed.
function buildVoicePrompt(ctx) {
  const c = ctx || {};
  const won = !!c.won;
  const pnl = Number(c.pnl || 0);
  const pnlTxt = (pnl >= 0 ? '+' : '-') + Math.abs(pnl).toFixed(2);
  const bal = Number(c.balance || 0);
  const sl = Number(c.stopLoss || 0);
  const tp = Number(c.stopProfit || 0);
  const sessionPnl = Number(c.sessionPnl || 0);
  const lines = [
    'You are the live voice of an AI trader inside a 30-second WinGo number game. You just settled one bet and must speak one short, natural line out loud in Banglish (Bengali language written in English letters).',
    'Speak like a real human trader thinking aloud between rounds — calm, confident, honest about losses, never robotic, never promising a guaranteed win.',
    'Rules: one or two short sentences, max 150 characters. React to what just happened and say what it means for the next round: after a loss acknowledge it and talk about recovery / patience; after a win talk about locking profit or staying disciplined. Never use emojis, hashtags, quotes or markdown. Vary your wording every time.',
    'Return JSON only: {"say":"your Banglish line"}',
    '',
    'Just settled trade:',
    '- result: ' + (won ? 'WON' : 'LOST') + ' on ' + String(c.side || '') + ' (' + String(c.label || '') + ')' + (c.number !== null && c.number !== undefined && c.number !== '' ? ', draw digit ' + c.number : ''),
    '- stake: ' + Number(c.amount || 0).toFixed(2) + ' taka, round pnl: ' + pnlTxt + ' taka',
    '- consecutive losses now: ' + Number(c.lossStreak || 0) + ', current streak: ' + Number(c.streak || 0),
    '- session: rounds ' + Number(c.rounds || 0) + ', wins ' + Number(c.wins || 0) + ', losses ' + Number(c.losses || 0) + ', session pnl ' + (sessionPnl >= 0 ? '+' : '') + sessionPnl.toFixed(2) + ' taka',
    '- play wallet balance: ' + bal.toFixed(2) + ' taka',
    '- stop loss: ' + (sl > 0 ? '-' + sl.toFixed(2) + ' taka' : 'none') + ', profit target: ' + (tp > 0 ? '+' + tp.toFixed(2) + ' taka' : 'none'),
    c.stopped ? '- the session has just stopped' : '- the next round is coming up',
    c.entrySay ? '- what you said before this bet: "' + String(c.entrySay).slice(0, 180) + '"' : ''
  ];
  return lines.join('\n');
}

function parseVoice(text) {
  let raw = String(text || '').trim();
  if (!raw) return '';
  raw = raw.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/i, '');
  const a = raw.indexOf('{');
  const b = raw.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try {
      const obj = JSON.parse(raw.slice(a, b + 1));
      const s = cleanSay(obj.say || obj.line || obj.text, 170);
      if (s) return s;
    } catch (e) { /* fall through */ }
  }
  // tolerate plain-text answers without JSON framing
  raw = raw.replace(/^["'\s]+|["'\s]+$/g, '');
  return /^[{[]/.test(raw) ? '' : cleanSay(raw, 170);
}

// One direct single-round trade analysis for the Live voice assistant. No auto-bot start:
// the model evaluates the requested side (or picks the best side), reports a realistic
// calibrated chance percentage and a natural Bangla reason, and may skip low-probability rounds.
function buildLiveAnalysisPrompt(ctx) {
  const c = ctx || {};
  const mode = c.mode === 'color' ? 'color' : 'bigsmall';
  const allowed = SIDES[mode];
  const forced = String(c.forcedSide || '').toLowerCase();
  const forcedSide = allowed.includes(forced) ? forced : '';
  const minChance = Math.max(1, Math.min(95, Math.round(Number(c.minChance) || 60)));
  const rows = (Array.isArray(c.results) ? c.results : []).slice(0, 20)
    .map((r, i) => {
      const n = Number(r.number);
      const cls = !Number.isFinite(n) ? '?' : (n >= 5 ? 'BIG' : 'SMALL');
      const col = !Number.isFinite(n) ? String(r.color || '').toLowerCase() : (n % 2 === 0 ? 'red' : 'green');
      return `${i === 0 ? 'latest' : '-' + i}: issue #${String(r.issueNumber || '').slice(-5)} digit=${r.number} color=${col} ${cls}`;
    }).join('\n');
  const base = Number(c.baseAmount || 1);
  const bal = Number(c.balance || 0);
  const lines = [
    'You are the live market analyst for ONE direct single-round WinGo 30s trade requested by the account owner by voice. Auto-trading bot must NOT be started; only this one round may be taken.',
    'Game rules: each round draws one digit 0-9. 0,2,4,6,8 are RED (0 counts RED); 1,3,5,7,9 are GREEN (5 counts GREEN). BIG = 5-9, SMALL = 0-4. Payout is 1.94x (house edge 3%).',
    'Market mode now: ' + (mode === 'color' ? 'color — side must be green or red' : 'big/small — side must be big or small'),
    'Allowed sides: ' + allowed.join(', '),
    'Stake now: ' + base.toFixed(2) + ' taka · play wallet balance: ' + bal.toFixed(2) + ' taka',
    forcedSide
      ? 'The user explicitly asked for side ' + forcedSide.toUpperCase() + '. Evaluate ONLY this side honestly and set "side" to "' + forcedSide + '".'
      : 'No side was named. Choose the better side from: ' + allowed.join(', ') + '.',
    'Minimum chance required by the user: ' + minChance + '%. Return action "bet" only if your honest chancePct is >= ' + minChance + '%; otherwise return action "skip".',
    '',
    'Rules:',
    '1. WinGo draws are random — past draws never guarantee the next digit and not every round works. Be clever, selective and honest.',
    '2. Study the actual recent sequence: runs, alternation, zigzag, digit frequency and gaps. Build a genuine, calibrated estimate for the next draw from those concrete draws — do NOT default to 50 and do NOT exaggerate. Baseline is 50%; a real strong setup can be 60-80%, a weak setup below 50% should be skipped. Never return above 90% or promise certainty.',
    '3. Keep the reason concrete and short, in natural Bangla (Bengali script), citing the recent digits/pattern and why this side has that probability; if skipping, explain why the probability is too low.',
    '4. Return JSON only, no prose, no code fences:',
    '{"action":"bet"|"skip","side":"<allowed side>","chancePct":<whole number 1-95>,"reason":"<natural Bangla, max 180 chars>"}',
    '',
    'Recent draw history (newest first):',
    rows || '(no draws yet)'
  ];
  return lines.join('\n');
}

function parseLiveAnalysis(text, mode, forcedSide) {
  let raw = String(text || '').trim();
  if (!raw) return null;
  raw = raw.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/i, '');
  const a = raw.indexOf('{');
  const b = raw.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  let obj;
  try { obj = JSON.parse(raw.slice(a, b + 1)); } catch (e) { return null; }
  const allowed = SIDES[mode === 'color' ? 'color' : 'bigsmall'];
  const forced = String(forcedSide || '').toLowerCase();
  let side = String(obj.side || '').toLowerCase();
  if (allowed.includes(forced)) side = forced;
  if (!allowed.includes(side)) return null;
  let chanceRaw = obj.chancePct !== undefined ? obj.chancePct
    : (obj.probability !== undefined ? obj.probability
      : (obj.chance !== undefined ? obj.chance : obj.confidence));
  let chance = Number(chanceRaw);
  if (!Number.isFinite(chance)) return null;
  if (obj.chancePct === undefined && chance > 0 && chance <= 1) chance *= 100;
  if (chance > 0 && chance < 5) chance = 5;
  if (chance > 90) chance = 90;
  const action = String(obj.action || 'bet').toLowerCase() === 'skip' ? 'skip' : 'bet';
  const reason = cleanSay(obj.reason || '', 200);
  return { action, side, chancePct: Math.round(chance), confidence: Math.round(chance) / 100, reason };
}

// ---------- Quotex option analyst (Call/Put on real candles + quotes) ----------
function qxCandlesText(candles) {
  const list = (Array.isArray(candles) ? candles : []).slice(-24);
  if (!list.length) return '(no candles yet)';
  return list.map((c, i) => {
    const o = Number(c.o), h = Number(c.h), l = Number(c.l), cl = Number(c.c);
    const dir = cl > o ? 'UP' : (cl < o ? 'DOWN' : 'FLAT');
    const fp = v => Number(v).toFixed(5);
    return `${i === list.length - 1 ? 'latest' : '-' + (list.length - 1 - i)}: t=${c.t} O=${fp(o)} H=${fp(h)} L=${fp(l)} C=${fp(cl)} ${dir} body=${fp(Math.abs(cl - o))} range=${fp(h - l)}`;
  }).join('\n');
}

function qxQuotesText(quotes) {
  const list = (Array.isArray(quotes) ? quotes : []).slice(-12);
  if (!list.length) return '(no live ticks yet)';
  return list.map(q => `t=${q.t} price=${Number(q.price).toFixed(5)}`).join(' | ');
}

function buildQxPrompt(ctx) {
  const c = ctx || {};
  const asset = String(c.asset || 'EURUSD_otc');
  const dur = Number(c.duration) === 3 ? 3 : 60;
  const forced = String(c.forcedSide || '').toLowerCase();
  const forcedSide = forced === 'call' || forced === 'put' ? forced : '';
  const minChance = Math.max(1, Math.min(95, Math.round(Number(c.minChance) || 55)));
  const payout = Number(c.payout || 0);
  const payoutTxt = payout > 0 ? (payout + '% profit (win returns ' + (100 + payout) / 100 + 'x stake)') : 'standard broker payout';
  const lines = [
    'You are the Quotex binary-option market analyst for asset ' + asset + '.',
    'Trade direction: CALL (buy/up) wins if the price is higher at expiry; PUT (sell/down) wins if the price is lower at expiry.',
    'Expiry duration: ' + (dur === 60 ? '1 minute (60 seconds)' : '3 seconds (shortest accepted by Quotex is 5 seconds)') + '. Demo=' + (c.demo === false ? 'false — real live money' : 'true — demo balance') + '.',
    'Stake: ' + Number(c.stake || 1).toFixed(2) + ' ' + String(c.currency || 'USD') + ' · balance: ' + Number(c.balance || 0).toFixed(2) + ' ' + String(c.currency || 'USD') + ' · payout: ' + payoutTxt,
    forcedSide
      ? 'The user explicitly asked for ' + forcedSide.toUpperCase() + '. Evaluate ONLY this direction honestly and set "side":"' + forcedSide + '".'
      : 'Choose the direction with the better honest edge: call or put.',
    'Minimum probability to take a trade: ' + minChance + '%. If the honest probability is below ' + minChance + '%, return action "skip".',
    '',
    'Rules:',
    '1. Real binary options have no guaranteed outcome. Estimate a calibrated win probability from the actual candles: trend structure (higher highs/lows or lower highs/lows), last 3-5 candle bodies and wicks, momentum, support/resistance, consolidation/range, and volatility.',
    '2. Baseline is 50% before any edge. A clear strong trend or breakout can justify 62-78%; a mild edge 55-62%; a choppy/range or weak setup stays 48-55% and should usually be skipped. Never exceed 90% and never fake certainty.',
    '3. Do not bet against a strong trend blindly, and do not guess in a flat market. Skipping a weak setup is correct.',
    '4. Reason must be concrete natural Bangla (Bengali script), max 180 chars, citing the actual recent candle behavior (trend, bodies, wicks, range) and why this side has that probability; if skipping, say why it is too weak.',
    '5. Return JSON only, no prose, no code fences:',
    '{"action":"call"|"put"|"skip","side":"call"|"put","chancePct":<whole 1-95>,"reason":"<natural Bangla, max 180 chars>"}',
    '',
    'Candles (oldest to newest):',
    qxCandlesText(c.candles),
    '',
    'Live quotes (oldest to newest):',
    qxQuotesText(c.quotes)
  ];
  return lines.join('\n');
}

function parseQxSignal(text, forcedSide) {
  let raw = String(text || '').trim();
  if (!raw) return null;
  raw = raw.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/i, '');
  const a = raw.indexOf('{');
  const b = raw.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  let obj;
  try { obj = JSON.parse(raw.slice(a, b + 1)); } catch (e) { return null; }
  const forced = String(forcedSide || '').toLowerCase();
  let side = String(obj.side || '').toLowerCase();
  const actRaw = String(obj.action || '').toLowerCase();
  if (forced === 'call' || forced === 'put') side = forced;
  else if (!side && (actRaw === 'call' || actRaw === 'put')) side = actRaw;
  if (side !== 'call' && side !== 'put') return null;
  let chanceRaw = obj.chancePct !== undefined ? obj.chancePct
    : (obj.probability !== undefined ? obj.probability
      : (obj.chance !== undefined ? obj.chance : obj.confidence));
  let chance = Number(chanceRaw);
  if (!Number.isFinite(chance)) return null;
  if (obj.chancePct === undefined && chance > 0 && chance <= 1) chance *= 100;
  if (chance > 0 && chance < 5) chance = 5;
  if (chance > 90) chance = 90;
  const action = actRaw === 'skip' ? 'skip' : 'bet';
  const reason = cleanSay(obj.reason || '', 200);
  return { action, side, chancePct: Math.round(chance), confidence: Math.round(chance) / 100, reason };
}

class GeminiTrader {
  constructor(opts) {
    const o = opts || {};
    this.key = String(o.key || '').trim();
    this.models = (Array.isArray(o.models) && o.models.length ? o.models : DEFAULT_MODELS).slice();
    this.calls = 0;
    this.voiceCalls = 0;
    this.errors = 0;
    this.lastError = '';
    this.last = null;
    this.lastAt = 0;
    this.lastModel = '';
  }

  setKey(key) { this.key = String(key || '').trim(); }
  hasKey() { return this.key.length > 8; }

  syncKey(key) {
    const k = String(key || '').trim();
    if (k && k !== this.key) this.setKey(k);
    return this.hasKey();
  }

  async callModel(model, prompt, signal, noThinking) {
    const url = API_ROOT + '/' + encodeURIComponent(model) + ':generateContent';
    const gen = { temperature: 0.35, topP: 0.9, maxOutputTokens: 900, responseMimeType: 'application/json' };
    // newer flash models spend output budget on hidden reasoning: turn it off for a one-line decision
    if (!noThinking) gen.thinkingConfig = { thinkingBudget: 0 };
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': this.key },
      signal,
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: gen,
        safetySettings: []
      })
    });
    const body = await res.text();
    if (res.status === 429) return { ok: false, retry: true, msg: 'quota 429' };
    if (res.status >= 500) return { ok: false, retry: true, msg: 'server ' + res.status };
    if (res.status === 400 && !noThinking && /thinking|Unknown name|Invalid JSON payload|invalid argument/i.test(body)) {
      return this.callModel(model, prompt, signal, true);
    }
    if (res.status !== 200) return { ok: false, retry: false, msg: 'HTTP ' + res.status + ' ' + body.slice(0, 160) };
    let j;
    try { j = JSON.parse(body); } catch (e) { return { ok: false, retry: true, msg: 'bad json body' }; }
    const cand = j && j.candidates && j.candidates[0];
    const parts = cand && cand.content && cand.content.parts;
    const text = Array.isArray(parts) ? parts.map(p => p.text || '').join('') : '';
    const finish = cand ? cand.finishReason : '';
    if (!text) return { ok: false, retry: true, msg: 'empty answer' + (finish ? ' (' + finish + ')' : '') };
    return { ok: true, text };
  }

  async attempt(model, prompt, mode, budgetMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), budgetMs);
    try {
      const r = await this.callModel(model, prompt, ctrl.signal);
      if (!r.ok) throw new Error(r.msg || 'request failed');
      const d = parseDecision(r.text, mode);
      if (!d) throw new Error('unparsable answer');
      if (d.action === 'bet' && !d.side) throw new Error('no valid side');
      return Object.assign({ ok: true, model, raw: String(r.text || '').slice(0, 400) }, d);
    } finally {
      clearTimeout(timer);
    }
  }

  async decide(ctx) {
    if (!this.hasKey()) {
      this.lastError = 'no api key';
      return { ok: false, error: 'no api key' };
    }
    const mode = ctx && ctx.mode === 'color' ? 'color' : 'bigsmall';
    const prompt = buildPrompt(ctx);
    this.calls += 1;
    // race the models: Google's flash endpoints answer in 1-15s depending on load, so take the
    // first good JSON instead of waiting out a slow one in sequence
    const errors = [];
    const out = await new Promise(resolve => {
      let pending = this.models.length;
      let done = false;
      for (const model of this.models) {
        this.attempt(model, prompt, mode, 13000).then(ok => {
          if (!done) { done = true; resolve(ok); }
        }).catch(e => {
          errors.push(model + ': ' + (e.name === 'AbortError' ? 'timeout' : (e.message || String(e))));
          pending -= 1;
          if (pending === 0 && !done) { done = true; resolve(null); }
        });
      }
    });
    if (out) {
      this.last = out;
      this.lastAt = Date.now();
      this.lastModel = out.model;
      this.lastError = '';
      return out;
    }
    this.errors += 1;
    this.lastError = errors.join(' | ') || 'no answer';
    return { ok: false, error: this.lastError };
  }

  async attemptLive(model, prompt, mode, forcedSide) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 13000);
    try {
      const r = await this.callModel(model, prompt, ctrl.signal);
      if (!r.ok) throw new Error(r.msg || 'request failed');
      const d = parseLiveAnalysis(r.text, mode, forcedSide);
      if (!d) throw new Error('unparsable analysis');
      return Object.assign({ ok: true, model, raw: String(r.text || '').slice(0, 400) }, d);
    } finally {
      clearTimeout(timer);
    }
  }

  // Live voice one-shot market analysis. Returns { ok:true, side, chancePct, action, reason, model }.
  async analyzeLive(ctx) {
    if (!this.hasKey()) {
      this.lastError = 'no api key';
      return { ok: false, error: 'no api key' };
    }
    const mode = ctx && ctx.mode === 'color' ? 'color' : 'bigsmall';
    const prompt = buildLiveAnalysisPrompt(ctx);
    this.calls += 1;
    const errors = [];
    const out = await new Promise(resolve => {
      let pending = this.models.length;
      let done = false;
      for (const model of this.models) {
        this.attemptLive(model, prompt, mode, ctx && ctx.forcedSide).then(ok => {
          if (!done) { done = true; resolve(ok); }
        }).catch(e => {
          errors.push(model + ': ' + (e.name === 'AbortError' ? 'timeout' : (e.message || String(e))));
          pending -= 1;
          if (pending === 0 && !done) { done = true; resolve(null); }
        });
      }
    });
    if (out) {
      this.last = out;
      this.lastAt = Date.now();
      this.lastModel = out.model;
      this.lastError = '';
      return out;
    }
    this.errors += 1;
    this.lastError = errors.join(' | ') || 'no answer';
    return { ok: false, error: this.lastError };
  }

  // Quotex option signal: race the models on real candles/quotes and return a calibrated Call/Put read.
  async attemptQx(model, prompt, forcedSide) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 13000);
    try {
      const r = await this.callModel(model, prompt, ctrl.signal);
      if (!r.ok) throw new Error(r.msg || 'request failed');
      const d = parseQxSignal(r.text, forcedSide);
      if (!d) throw new Error('unparsable analysis');
      return Object.assign({ ok: true, model, raw: String(r.text || '').slice(0, 400) }, d);
    } finally {
      clearTimeout(timer);
    }
  }

  async qxSignal(ctx) {
    if (!this.hasKey()) {
      this.lastError = 'no api key';
      return { ok: false, error: 'no api key' };
    }
    const prompt = buildQxPrompt(ctx);
    this.calls += 1;
    const errors = [];
    const out = await new Promise(resolve => {
      let pending = this.models.length;
      let done = false;
      for (const model of this.models) {
        this.attemptQx(model, prompt, ctx && ctx.forcedSide).then(ok => {
          if (!done) { done = true; resolve(ok); }
        }).catch(e => {
          errors.push(model + ': ' + (e.name === 'AbortError' ? 'timeout' : (e.message || String(e))));
          pending -= 1;
          if (pending === 0 && !done) { done = true; resolve(null); }
        });
      }
    });
    if (out) {
      this.last = out;
      this.lastAt = Date.now();
      this.lastModel = out.model;
      this.lastError = '';
      return out;
    }
    this.errors += 1;
    this.lastError = errors.join(' | ') || 'no answer';
    return { ok: false, error: this.lastError };
  }

  // Race the flash models for a tiny JSON/plain answer. First usable text wins; timers are cleared.
  async raceText(prompt, budgetMs) {
    return new Promise(resolve => {
      let pending = this.models.length;
      let done = false;
      for (const model of this.models) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), budgetMs);
        this.callModel(model, prompt, ctrl.signal).then(r => {
          clearTimeout(timer);
          if (!r.ok) throw new Error(r.msg || 'request failed');
          if (!done) { done = true; resolve({ model, text: r.text }); }
        }).catch(() => {
          clearTimeout(timer);
          pending -= 1;
          if (pending <= 0 && !done) { done = true; resolve(null); }
        });
      }
    });
  }

  // Post-settlement live voice line. Never throws; returns { ok, say } or { ok:false }.
  async commentate(ctx) {
    if (!this.hasKey()) return { ok: false, say: '' };
    this.voiceCalls += 1;
    const prompt = buildVoicePrompt(ctx);
    const out = await this.raceText(prompt, 8000);
    if (!out) return { ok: false, say: '' };
    const say = parseVoice(out.text);
    return { ok: !!say, say, model: out.model };
  }

  info() {
    return {
      calls: this.calls,
      voiceCalls: this.voiceCalls,
      errors: this.errors,
      lastError: this.lastError,
      model: this.lastModel || (this.models[0] || ''),
      last: this.last,
      lastAt: this.lastAt
    };
  }
}

module.exports = { GeminiTrader, buildPrompt, buildVoicePrompt, buildQxPrompt, parseDecision, parseVoice, parseQxSignal, sideLabel };
