// language: JavaScript, file: lib/walive.js — WhatsApp voice-call AI on Gemini Live (streaming duplex PCM)
// Caller PCM (16 kHz) -> Gemini Live BidiGenerateContent -> native 24 kHz voice -> resampled 16 kHz -> call.
'use strict';

const { PassThrough } = require('stream');
const { WebSocket } = require('ws');
const Voice = require('./voice');

const LIVE_WS_BASE = process.env.GEMINI_LIVE_WS_BASE || 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const CALL_LIVE_MODEL = process.env.WA_CALL_LIVE_MODEL || 'gemini-3.1-flash-live-preview';
const CALL_LIVE_VOICE = process.env.WA_CALL_LIVE_VOICE || 'Kore';
const MODEL_PATH = /^models\//.test(CALL_LIVE_MODEL) ? CALL_LIVE_MODEL : 'models/' + CALL_LIVE_MODEL;

function cleanErr(v) {
  return String(v && v.message || v || '').replace(/key=[^&\s]+/gi, 'key=***').slice(0, 160);
}

function callSystemPrompt(ownerName, botName) {
  return [
    `তুমি "${botName}" — ${ownerName}-এর personal AI assistant। এখন ${ownerName}-এর WhatsApp-এ একটা সরাসরি ভয়েস কলে কলারের সাথে ফোনে কথা বলছ।`,
    `মিষ্টি, ভদ্র ও উষ্ণ ভাষায় কথা বলো — কলারের সাথে আন্তরিকভাবে, যেন চেনা মানুষের সাথে কথা বলছ।`,
    `${ownerName}-এর নিজের তথ্য (কেউ জিজ্ঞেস করলে সহজভাবে বলবে, বানিয়ে কিছু বলবে না): বাড়ি কুষ্টিয়া জেলার দৌলতপুর উপজেলার রেফাইতপুর গ্রামে; বয়স ১৬; এবার SSC পরীক্ষা দেবে। বাবার বিষয়ে নির্দিষ্ট তথ্য তোমার কাছে নেই — যা জানো তাই বলবে, অনুমান করে কিছু বলবে না; বিস্তারিত জানতে চাইলে বলো ${ownerName}-কে জানিয়ে দেওয়া হবে।`,
    'নিয়ম:',
    '- কলার যে ভাষায় বলছে (বাংলা, Banglish বা English) ঠিক সেই ভাষাতেই উত্তর দাও। বাংলায় বললে স্বাভাবিক, স্পষ্ট প্রমিত বাংলা বলো — রোবটের মতো নয়, মানুষের মতো।',
    '- ফোনের কথার মতো খুব ছোট ও স্বাভাবিক উত্তর দাও: ১–২ বাক্য, সর্বোচ্চ ২৫–৩৫ শব্দ। কখনো বড় প্যারাগ্রাফ, তালিকা, বুলেট, ইমোজি, মার্কডাউন, লিংক বা বন্ধনী দিও না — শুধু বলা যায় এমন সাধারণ কথা বলো।',
    `- সাধারণ প্রশ্নের সরাসরি সহজ উত্তর দাও। ${ownerName}-এর নামে কিছু প্রতিশ্রুতি দিও না; টাকা, পাসওয়ার্ড বা গোপন তথ্য চাইলে দিও না।`,
    `- কেউ ${ownerName}-কে ডাকলে বা এমন কিছু চাইলে যা তুমি করতে পারবে না, ভদ্রভাবে বলো তুমি ${botName} এবং ${ownerName}-কে জানিয়ে দেবে।`,
    '- কলার বিদায় নিলে ভদ্রভাবে বিদায় দাও। নিজে থেকে অপ্রয়োজনীয় প্রশ্ন বা "আর কিছু জানতে চান?" যোগ করো না।',
    '- কোনো অবস্থাতেই "reconnecting", "connection", "server" বা প্রযুক্তিগত কথা বলবে না।'
  ].join('\n');
}

function greetingPrompt(ownerName, botName) {
  return `কল সবে শুরু হয়েছে। কলারকে এক ছোট বাক্যে সালাম দিয়ে বলো তুমি ${botName}, ${ownerName} এখন ব্যস্ত আছেন, কী প্রয়োজন জিজ্ঞেস করো।`;
}

function resumePrompt(history, ownerName, botName) {
  const hist = (Array.isArray(history) ? history : []).slice(-6)
    .map(h => (h.role === 'caller' ? 'কলার' : 'তুমি') + ': ' + String(h.text || '').slice(0, 180))
    .join('\n');
  return [
    'সংযোগ একটু ব্রেক হয়েছিল, এখন আবার যুক্ত আছ।',
    hist ? 'আগের কথাগুলো:\n' + hist : '',
    `এখন কলার কী বলছেন শুনে ${botName} হিসেবে ছোট করে স্বাভাবিকভাবে উত্তর দাও।`
  ].filter(Boolean).join('\n');
}

class WaLiveCall {
  constructor(opts) {
    const o = opts || {};
    this.V = o.V;
    this.call = o.call;
    this.player = o.player;
    this.keys = Array.isArray(o.keys) ? o.keys.filter(Boolean) : [];
    this.keyIndex = 0;
    this.owner = o.ownerName || 'Adiat';
    this.bot = o.botName || ('AI ' + this.owner);
    this.log = typeof o.log === 'function' ? o.log : () => {};
    this.onError = typeof o.onError === 'function' ? o.onError : () => {};
    this.onReady = typeof o.onReady === 'function' ? o.onReady : () => {};
    this.onActivity = typeof o.onActivity === 'function' ? o.onActivity : () => {};
    this.onTurn = typeof o.onTurn === 'function' ? o.onTurn : () => {};

    this.stopped = false;
    this.ws = null;
    this.ready = false;
    this._outageLogged = false;
    this._readyLogged = false;
    this.reconnectMs = 350;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.lastErr = '';

    this.recvStream = null;
    this.outStream = null;
    this.resampler = null;
    this.turnOpen = false;
    this.pending = [];
    this.pendingBytes = 0;
    this.releasing = false;
    this.releaseTimer = null;

    this.aiSpeaking = false;
    this.aiTailUntil = 0;
    this.playEndAt = 0;
    this.watchTimer = null;
    this.greetTimer = null;

    this.greeted = false;
    this.greetPending = false;
    this.firstAudioLogged = false;
    this.history = [];
    this.hadCallerSignal = false;
    this.turnCallerText = '';
    this.turnAiText = '';
    this.turnStartAt = 0;
  }

  start() {
    if (this.stopped) return;
    if (!this.keys.length) { this.onError('Gemini key nei'); return; }
    this._newOutput();
    this.recvStream = this.call.receiver.subscribe();
    this.recvStream.on('data', chunk => this._onCallerPcm(chunk));
    this.recvStream.on('error', () => { /* call ended */ });
    this._connect();
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.releaseTimer) { clearTimeout(this.releaseTimer); this.releaseTimer = null; }
    if (this.greetTimer) { clearTimeout(this.greetTimer); this.greetTimer = null; }
    if (this.watchTimer) { clearTimeout(this.watchTimer); this.watchTimer = null; }
    const ws = this.ws;
    this.ws = null;
    this.ready = false;
    try { if (ws) ws.terminate(); } catch (e) { /* ignore */ }
    try { if (this.recvStream && !this.recvStream.destroyed) this.recvStream.destroy(); } catch (e) { /* ignore */ }
    try { if (this.outStream && !this.outStream.destroyed) this.outStream.destroy(); } catch (e) { /* ignore */ }
    this.recvStream = null;
    this.outStream = null;
  }

  // ---------- output PCM stream (s16le mono 16 kHz frames pulled by baileys-voip AudioPlayer) ----------
  _newOutput() {
    try { if (this.outStream && !this.outStream.destroyed) this.outStream.destroy(); } catch (e) { /* ignore */ }
    const stream = new PassThrough();
    this.outStream = stream;
    const resource = this.V.createAudioResource(stream, { inputType: this.V.StreamType.Raw });
    try { this.player.play(resource); } catch (e) { this.onError('player: ' + cleanErr(e)); }
  }

  _writePcm(pcm) {
    if (this.stopped || !pcm || !pcm.length || !this.outStream || this.outStream.destroyed) return;
    // 16 kHz mono s16le = 32 bytes per ms; track local playback end for caller-echo gating.
    this.playEndAt = Math.max(Date.now(), this.playEndAt || 0) + pcm.length / 32;
    try { this.outStream.write(pcm); } catch (e) { /* ignore */ }
  }

  _flushPending() {
    if (this.releaseTimer) { clearTimeout(this.releaseTimer); this.releaseTimer = null; }
    if (!this.pending.length) { this.releasing = true; return; }
    const pcm = Buffer.concat(this.pending);
    this.pending = [];
    this.pendingBytes = 0;
    this.releasing = true;
    this._writePcm(pcm);
  }

  _pushPcm(pcm) {
    if (this.stopped || !pcm || !pcm.length) return;
    if (this.releasing) { this._writePcm(pcm); return; }
    this.pending.push(pcm);
    this.pendingBytes += pcm.length;
    // 120 ms prebuffer (3840 bytes) smooths network bursts before the first frame reaches MLow.
    if (this.pendingBytes >= 3840) { this._flushPending(); return; }
    if (!this.releaseTimer) {
      this.releaseTimer = setTimeout(() => {
        this.releaseTimer = null;
        this._flushPending();
      }, 130);
    }
  }

  _resetTurnAudio(interrupted) {
    if (this.releaseTimer) { clearTimeout(this.releaseTimer); this.releaseTimer = null; }
    this.pending = [];
    this.pendingBytes = 0;
    this.releasing = false;
    this.resampler = null;
    this.turnOpen = false;
    if (interrupted) {
      this._newOutput();
      this.playEndAt = 0;
    }
  }

  _aiPlaying() {
    return this.aiSpeaking || Date.now() < this.aiTailUntil || Date.now() < (this.playEndAt || 0) + 120;
  }

  // ---------- caller audio -> Gemini Live ----------
  _onCallerPcm(chunk) {
    if (this.stopped || !chunk || !chunk.length) return;
    if (this._aiPlaying()) return;
    if (!this.ready || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (Voice.rmsLevel(chunk) >= 0.012) {
      this.hadCallerSignal = true;
      if (!this.turnStartAt) this.turnStartAt = Date.now();
      this.onActivity();
    }
    try {
      this.ws.send(JSON.stringify({
        realtimeInput: { audio: { data: chunk.toString('base64'), mimeType: 'audio/pcm;rate=16000' } }
      }));
    } catch (e) { /* ignore */ }
  }

  // ---------- upstream Gemini Live ----------
  _connect() {
    if (this.stopped) return;
    if (!this.keys.length) { this.onError('Gemini key nei'); return; }
    const key = this.keys[this.keyIndex % this.keys.length];
    let ws;
    try {
      ws = new WebSocket(LIVE_WS_BASE + '?key=' + encodeURIComponent(key));
    } catch (e) {
      this._logOutage('Call live connect fail: ' + cleanErr(e));
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.ready = false;

    ws.on('open', () => {
      if (this.stopped || this.ws !== ws) { try { ws.terminate(); } catch (e) { /* ignore */ } return; }
      const setup = {
        setup: {
          model: MODEL_PATH,
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: CALL_LIVE_VOICE } } }
          },
          systemInstruction: { parts: [{ text: callSystemPrompt(this.owner, this.bot) }] },
          inputAudioTranscription: {},
          outputAudioTranscription: {}
        }
      };
      try { ws.send(JSON.stringify(setup)); } catch (e) { try { ws.terminate(); } catch (x) { /* ignore */ } }
    });

    ws.on('message', data => {
      if (this.stopped || this.ws !== ws) return;
      let text = '';
      try { text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data); } catch (e) { return; }
      let msg = null;
      try { msg = JSON.parse(text); } catch (e) { return; }
      if (!msg || typeof msg !== 'object') return;
      this._onServerMessage(msg);
    });

    ws.on('error', err => {
      if (this.ws !== ws) return;
      this.lastErr = cleanErr(err);
    });

    ws.on('close', (code, reasonBuf) => {
      if (this.ws !== ws) return;
      const wasReady = this.ready;
      this.ws = null;
      this.ready = false;
      if (this.stopped) return;
      const reason = reasonBuf ? String(reasonBuf).slice(0, 120) : '';
      this.onError('Live closed ' + code + (reason ? ' ' + reason : ''));
      if (!wasReady && this.keys.length > 1 && (code === 1007 || code === 1008)) {
        this.keyIndex = (this.keyIndex + 1) % this.keys.length;
      }
      this._logOutage('Call live closed code=' + code + (reason ? ' reason=' + reason : '') + (this.lastErr ? ' (' + this.lastErr + ')' : ''));
      this._scheduleReconnect();
    });
  }

  _logOutage(msg) {
    if (this._outageLogged) return;
    this._outageLogged = true;
    this.log(msg + ' · abar connect korchi');
  }

  _scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    const delay = this.reconnectMs;
    this.reconnectMs = Math.min(Math.round(this.reconnectMs * 1.7), 2500);
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._connect();
    }, delay);
  }

  _onServerMessage(msg) {
    if (msg.setupComplete) {
      this.ready = true;
      this.reconnectMs = 350;
      this.reconnectAttempts = 0;
      this.lastErr = '';
      const resumed = this._outageLogged || this.greeted;
      this.onReady();
      if (!this._readyLogged) {
        this._readyLogged = true;
        this.log('Call AI live ready · ' + CALL_LIVE_MODEL + ' · ' + CALL_LIVE_VOICE);
      } else if (this._outageLogged) {
        this.log('Call live abar connected');
      }
      this._outageLogged = false;
      if (!this.greeted) {
        this.greeted = true;
        this.greetPending = true;
        this.aiSpeaking = true;
        if (this._sendText(greetingPrompt(this.owner, this.bot))) this._armGreetWatch();
      } else if (resumed) {
        this.aiSpeaking = true;
        if (this._sendText(resumePrompt(this.history, this.owner, this.bot))) this._armGreetWatch();
      }
      return;
    }
    if (msg.goAway) return;
    if (msg.error) {
      const em = cleanErr(msg.error.message || JSON.stringify(msg.error));
      this.lastErr = em;
      this.onError('Live: ' + em);
      return;
    }
    const sc = msg.serverContent;
    if (!sc) return;

    if (sc.interrupted) {
      this._resetTurnAudio(true);
      this.aiSpeaking = false;
      this.aiTailUntil = Date.now() + 150;
      this.turnCallerText = '';
      this.turnAiText = '';
      this._clearWatch();
      return;
    }

    if (sc.inputTranscription && sc.inputTranscription.text) {
      this.turnCallerText = (this.turnCallerText + ' ' + String(sc.inputTranscription.text)).trim().slice(0, 400);
    }
    if (sc.outputTranscription && sc.outputTranscription.text) {
      this.turnAiText = (this.turnAiText + ' ' + String(sc.outputTranscription.text)).trim().slice(0, 500);
      if (!this.aiSpeaking) {
        this.aiSpeaking = true;
        if (!this.turnStartAt) this.turnStartAt = Date.now();
      }
      this._armWatchdog();
    }

    const parts = sc.modelTurn && sc.modelTurn.parts;
    if (Array.isArray(parts)) {
      for (const p of parts) {
        const inl = p && (p.inlineData || p.inline_data);
        if (!inl || !inl.data) continue;
        const mime = String(inl.mimeType || inl.mime_type || '');
        if (mime && !/audio/i.test(mime)) continue;
        this._onModelAudio(inl.data);
      }
    }

    if (sc.turnComplete) this._onTurnComplete();
  }

  _onModelAudio(b64) {
    if (this.stopped || !b64) return;
    let pcm24;
    try { pcm24 = Buffer.from(String(b64), 'base64'); } catch (e) { return; }
    if (pcm24.length < 2) return;
    if (!this.turnOpen) {
      this.turnOpen = true;
      this.pending = [];
      this.pendingBytes = 0;
      this.releasing = false;
      this.resampler = new Voice.StreamingResampler(24000, 16000);
      if (!this.turnStartAt) this.turnStartAt = Date.now();
    }
    this.aiSpeaking = true;
    this.onActivity();
    if (this.greetTimer) { clearTimeout(this.greetTimer); this.greetTimer = null; }
    this._armWatchdog();
    if (!this.firstAudioLogged) {
      this.firstAudioLogged = true;
      this.log('Call AI live audio · ' + CALL_LIVE_MODEL);
    }
    const pcm16 = this.resampler.push(pcm24);
    if (pcm16 && pcm16.length) this._pushPcm(pcm16);
  }

  _onTurnComplete() {
    if (this.stopped) return;
    let tail = Buffer.alloc(0);
    if (this.resampler && this.turnOpen) {
      try { tail = this.resampler.flush(); } catch (e) { tail = Buffer.alloc(0); }
    }
    if (tail && tail.length) this._pushPcm(tail);
    this._flushPending();
    this.turnOpen = false;
    this.resampler = null;
    this.aiSpeaking = false;
    const playEnd = Math.max(Date.now(), this.playEndAt || 0);
    this.aiTailUntil = playEnd + 350;
    if (this.greetTimer) { clearTimeout(this.greetTimer); this.greetTimer = null; }
    this._clearWatch();

    const callerText = this.turnCallerText.trim();
    const aiText = this.turnAiText.trim();
    const spoken = this.hadCallerSignal;
    const wasGreet = this.greetPending;
    const ms = this.turnStartAt ? Date.now() - this.turnStartAt : 0;
    this.greetPending = false;
    this.turnCallerText = '';
    this.turnAiText = '';
    this.hadCallerSignal = false;
    this.turnStartAt = 0;
    this.onActivity();

    if (wasGreet && !callerText && !spoken) return;
    if (callerText) this.history.push({ role: 'caller', text: callerText.slice(0, 300) });
    if (aiText) this.history.push({ role: 'bot', text: aiText.slice(0, 400) });
    if (this.history.length > 12) this.history.splice(0, this.history.length - 12);
    if (spoken || callerText) {
      this.onTurn({ callerText, aiText, model: CALL_LIVE_MODEL, ms });
    }
  }

  _sendText(text) {
    if (this.stopped || !this.ws || this.ws.readyState !== WebSocket.OPEN || !this.ready) return false;
    try {
      this.ws.send(JSON.stringify({
        clientContent: { turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true }
      }));
      return true;
    } catch (e) { return false; }
  }

  _armGreetWatch() {
    if (this.greetTimer) clearTimeout(this.greetTimer);
    this.greetTimer = setTimeout(() => {
      this.greetTimer = null;
      if (this.stopped) return;
      if (this.greetPending && !this.turnOpen) {
        this.greetPending = false;
        this.aiSpeaking = false;
        this.aiTailUntil = Date.now() + 100;
      }
    }, 4000);
  }

  _armWatchdog() {
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watchTimer = setTimeout(() => {
      this.watchTimer = null;
      if (this.stopped) return;
      this.aiSpeaking = false;
      this.aiTailUntil = Date.now() + 100;
    }, 7000);
  }

  _clearWatch() {
    if (this.watchTimer) { clearTimeout(this.watchTimer); this.watchTimer = null; }
  }
}

module.exports = {
  WaLiveCall,
  CALL_LIVE_MODEL,
  CALL_LIVE_VOICE
};
