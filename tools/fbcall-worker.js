// language: JavaScript, file: tools/fbcall-worker.js — PC-side Facebook Messenger call AI worker
// Render native runtime e Chrome nei, tai Render host theke Messenger call receive/answer kora jay na.
// Ei worker nijer PC-te (Chrome + audio device) cholay; same Facebook cookies diye incoming calls dhore,
// AI diye kotha bole. WhatsApp auto-reply Render-tei chalta thake — ei worker shudhu call handle kore.
//
// Run (PC, repo root):  node tools/fbcall-worker.js
// Options/env:
//   GEMINI_API_KEY / GEMINI_KEYS  (required unless --key=AIza...)
//   FBCALL_COOKIES                path to cookies JSON (default data/social/facebook.cookies.json)
//   FBCALL_HEADLESS=1             headless Chrome (default: visible Chrome — audio device reliable)
//   FBCALL_PROFILE                Chrome user-data dir (default tmp/adiat-fbcall-worker-chrome)
//   FBCALL_ALLOW_DUPLICATE_SESSION=1  required ack: Render FB listener bondho ache (ek account e ek session)
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { FbCallAgent } = require('../lib/fbcall');
const Voice = require('../lib/voice');
const { buildCallReplyPrompt } = require('../lib/social');

const ROOT = path.join(__dirname, '..');
const API_ROOT = 'https://generativelanguage.googleapis.com/v1beta/models';
const STT_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-3.1-flash-lite', 'gemini-2.5-flash-lite'];
const REPLY_MODELS = ['gemini-3.1-flash-lite', 'gemini-2.5-flash-lite', 'gemini-2.0-flash-lite'];

function arg(name) {
  const hit = process.argv.slice(2).find(a => a === '--' + name || a.startsWith('--' + name + '='));
  if (!hit) return '';
  if (hit === '--' + name) return '1';
  return hit.slice(hit.indexOf('=') + 1);
}

function log(msg) {
  const t = new Date().toISOString().replace('T', ' ').slice(0, 19);
  console.log('[' + t + '] ' + msg);
}

const OWNER = arg('owner') || process.env.FBCALL_OWNER || 'Adiat';
const BOT = arg('bot') || process.env.FBCALL_BOT || ('AI ' + OWNER);
const COOKIE_FILE = arg('cookies') || process.env.FBCALL_COOKIES || path.join(ROOT, 'data', 'social', 'facebook.cookies.json');
const HEADLESS = (arg('headless') || process.env.FBCALL_HEADLESS || '0') === '1';
const PROFILE = arg('profile') || process.env.FBCALL_PROFILE || path.join(os.tmpdir(), 'adiat-fbcall-worker-chrome');

function keys() {
  const single = arg('key') || process.env.GEMINI_API_KEY || '';
  const multi = String(process.env.GEMINI_KEYS || '').split(/[,\s]+/).filter(Boolean);
  const list = [single, ...multi].map(k => k.trim()).filter(k => k.length > 15);
  return Array.from(new Set(list));
}

function loadCookies() {
  const raw = JSON.parse(fs.readFileSync(COOKIE_FILE, 'utf8'));
  const list = Array.isArray(raw) ? raw : [];
  if (!list.some(c => c.name === 'c_user') || !list.some(c => c.name === 'xs')) {
    throw new Error('Cookies file e c_user/xs nei: ' + COOKIE_FILE);
  }
  return list;
}

async function geminiJson(keysList, model, body, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 8000);
  try {
    const res = await fetch(API_ROOT + '/' + encodeURIComponent(model) + ':generateContent', {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': keysList[0] },
      body: JSON.stringify(body)
    });
    const text = await res.text();
    return { status: res.status, j: res.status === 200 ? JSON.parse(text) : null, text };
  } catch (e) {
    return { status: 0, j: null, text: e && e.name === 'AbortError' ? 'timeout' : String(e && e.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

function firstText(j) {
  const parts = (j && j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
  return (Array.isArray(parts) ? parts.map(p => p.text || '').join('') : '').trim();
}

async function transcribe(wav, timeoutMs) {
  const ks = keys();
  if (!ks.length) return { ok: false, msg: 'GEMINI_API_KEY nei' };
  const payload = {
    contents: [{
      role: 'user',
      parts: [
        { text: 'Transcribe what the caller says in this voice call. Reply with only the transcription in the same language (Bangla or English), no extra words.' },
        { inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } }
      ]
    }],
    generationConfig: { temperature: 0, maxOutputTokens: 180, thinkingConfig: { thinkingBudget: 0 } },
    safetySettings: []
  };
  const t0 = Date.now();
  let lastErr = '';
  for (const model of STT_MODELS) {
    if (Date.now() - t0 > (timeoutMs || 9000)) break;
    const r = await geminiJson(ks, model, payload, 8000);
    if (r.status === 404) { lastErr = model + ' 404'; continue; }
    if (r.status === 401 || r.status === 403) { lastErr = 'HTTP ' + r.status; break; }
    if (!r.j) { lastErr = 'HTTP ' + r.status; continue; }
    const out = firstText(r.j).replace(/^["'\s]+|["'\s]+$/g, '').replace(/\s+/g, ' ').trim();
    if (out) return { ok: true, text: out.slice(0, 400), model };
    lastErr = 'empty transcript';
  }
  return { ok: false, msg: lastErr || 'stt failed' };
}

async function reply(history, text, senderName) {
  const ks = keys();
  if (!ks.length) return { text: '', source: 'fallback', ms: 0 };
  const prompt = buildCallReplyPrompt(OWNER, BOT, history, text, senderName);
  const payload = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.7, topP: 0.9, maxOutputTokens: 120, thinkingConfig: { thinkingBudget: 0 } },
    safetySettings: []
  };
  const t0 = Date.now();
  for (const model of REPLY_MODELS) {
    const r = await geminiJson(ks, model, payload, 4500);
    if (r.status === 404) continue;
    if (!r.j) continue;
    const out = firstText(r.j);
    if (out) return { text: out, source: 'gemini', model, ms: Date.now() - t0 };
    if (Date.now() - t0 > 6500) break;
  }
  return { text: '', source: 'fallback', ms: Date.now() - t0 };
}

function tts(text) {
  const ks = keys();
  return Voice.synthesizeSpeech(text, { geminiKey: ks[0] || '', apiRoot: API_ROOT, timeoutMs: 12000 });
}

// PaaS hosts (Render/Coalbyte-style) expect a port; expose a tiny health endpoint when PORT is set.
if (process.env.PORT) {
  const healthPort = Number(process.env.PORT) || 4210;
  try {
    http.createServer((req, res) => {
      const cur = agent;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        worker: 'fbcall',
        running: !!(cur && cur.running),
        inCall: !!(cur && cur.inCall),
        callsAnswered: cur ? Number(cur.callsAnswered) || 0 : 0,
        lastError: cur ? String(cur.lastError || '') : '',
        heartbeatAt: Date.now()
      }));
    }).listen(healthPort, () => log('Health server on port ' + healthPort));
  } catch (e) { log('Health server failed: ' + (e && e.message || e)); }
}

let agent = null;
let restartTimer = null;
let heartbeatTimer = null;

function stopHeartbeat() {
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
}

function scheduleRestart(why) {
  if (restartTimer) return;
  stopHeartbeat();
  agent = null;
  restartTimer = setTimeout(() => {
    restartTimer = null;
    startAgent().catch(e => log('Restart failed: ' + (e && e.message || e)));
  }, 5000);
  log('Agent down (' + why + ') — 5s por abar start hobe');
}

async function startAgent() {
  // Account safety: never drive the same Facebook account from the Render listener + this worker at once.
  if (String(process.env.FBCALL_ALLOW_DUPLICATE_SESSION || '') !== '1') {
    log('SAFETY: ei worker ar Render-er FB listener ek shathe same account e cholle Facebook duplicate-session dhore logout/checkpoint dite pare.');
    log('Render e Facebook listener bondho rekhe, sudhu worker cholate chaile: FBCALL_ALLOW_DUPLICATE_SESSION=1 diye chalao.');
    process.exit(1);
  }
  if (!keys().length) {
    log('GEMINI_API_KEY nei — PC-te GEMINI_API_KEY set kore abar chalao');
    process.exit(1);
  }
  let cookies;
  try { cookies = loadCookies(); } catch (e) { log(e.message); process.exit(1); }
  const a = new FbCallAgent({
    cookies,
    headless: HEADLESS,
    profileDir: PROFILE,
    log: m => log('call: ' + m),
    hasBrain: () => keys().length > 0,
    transcribe,
    reply,
    tts
  });
  if (!a.chromePath) {
    log('Chrome khuje paini — CHROME_PATH env diye chrome.exe er path dao');
    process.exit(1);
  }
  agent = a;
  a.on('call-start', () => log('CALL START · AI pickup'));
  a.on('turn', t => log('TURN ' + (t.ms || 0) + 'ms [' + (t.model || t.source) + '] caller: "' + String(t.text || '').slice(0, 80) + '" → AI: "' + String(t.reply || '').slice(0, 100) + '"'));
  a.on('call-end', e => log('CALL END (' + (e && e.reason || 'ended') + ') · ' + (e && e.seconds || 0) + 's · ' + (e && e.turns || 0) + ' turns'));
  a.on('call-error', msg => log('CALL ERROR: ' + msg));
  a.on('down', msg => scheduleRestart(msg || 'browser closed'));
  await a.start();
  const uid = String((cookies.find(c => c.name === 'c_user') || {}).value || '');
  log('Facebook call AI worker ready (Chrome: ' + a.chromePath + ', ' + (HEADLESS ? 'headless' : 'visible') + ')');
  log('Account uid: ' + uid + ' — ei Facebook account e Messenger call dilei worker dhorbe');
  log('Cookies: ' + COOKIE_FILE + ' · Messenger incoming call er jonno wait korchi');
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    const cur = agent;
    if (!cur || !cur.running) return;
    const s = (typeof cur.getStatus === 'function' ? cur.getStatus() : {});
    log('heartbeat · running=' + !!s.running + ' inCall=' + !!s.inCall + ' url=' + String(s.pageUrl || '').slice(0, 60) + ' pcs=' + (s.pageState ? s.pageState.pcs : 0) + ' audioFrames=' + (s.pageState ? s.pageState.audioFrames : 0) + (s.lastError ? ' error=' + s.lastError : ''));
    if (String(process.env.FBCALL_DEBUG || '') === '1' && s.debug && Array.isArray(s.debug.els)) {
      log('debug buttons: ' + JSON.stringify(s.debug.els.slice(0, 18).map(e => (e.aria || e.title || e.testid || e.text || e.tag).slice(0, 30))));
    }
  }, 20000);
  if (heartbeatTimer.unref) heartbeatTimer.unref();
}

process.on('SIGINT', async () => {
  log('Stop korchi…');
  try { if (agent) await agent.stop(); } catch (e) { /* ignore */ }
  process.exit(0);
});

startAgent().catch(e => {
  log('Start failed: ' + (e && e.message || e));
  scheduleRestart('start failed');
});
