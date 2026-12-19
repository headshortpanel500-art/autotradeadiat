// language: JavaScript, file: lib/fbcall.js — Facebook Messenger call AI via Chrome/CDP (puppeteer-core)
// Loads Messenger Web in Chrome, auto-clicks Accept on incoming voice calls, replaces the page
// microphone with a WebAudio stream, taps the remote WebRTC audio track, and bridges both to the
// same VAD + Gemini STT/reply + Edge/Gemini TTS loop used by WhatsApp calls. No native lib exists
// for Messenger calls, so the browser's WebRTC stack is the engine.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const Voice = require('./voice');

const DEFAULT_GREETING = 'আসসালামু আলাইকুম, আমি এ আই আদিয়াত। আদিয়াত এখন ব্যস্ত আছেন, বলুন আপনার কী প্রয়োজন?';

function findChrome() {
  const env = String(process.env.CHROME_PATH || process.env.PUPPETEER_EXECUTABLE_PATH || '').trim();
  const candidates = [];
  if (env) candidates.push(env);
  if (process.platform === 'win32') {
    candidates.push(
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium',
      '/usr/bin/chromium-browser', '/snap/bin/chromium'
    );
  }
  for (const p of candidates) {
    try { if (p && fs.existsSync(p)) return p; } catch (e) { /* ignore */ }
  }
  return '';
}

// Runs in the page before any Facebook script. Everything is plain ES2018, serialized by puppeteer.
function pageHook() {
  if (window.__adiatInstalled) return;
  window.__adiatInstalled = true;
  const st = {
    ctx: null, dest: null, gain: null, queueUntil: 0,
    pcs: new Set(), tapped: new Map(), audioFrames: 0, audioMax: 0, audioBytes: 0, procCalls: 0,
    sendAudio: typeof window.__fbcallAudio === 'function' ? window.__fbcallAudio : null,
    sendEvent: typeof window.__fbcallEvent === 'function' ? window.__fbcallEvent : null
  };

  function ensureCtx() {
    if (st.ctx) return st.ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try {
      st.ctx = new AC({ latencyHint: 'interactive' });
      st.dest = st.ctx.createMediaStreamDestination();
      st.gain = st.ctx.createGain();
      st.gain.gain.value = 1;
      st.gain.connect(st.dest);
    } catch (e) {
      st.ctx = null;
      st.dest = null;
      st.gain = null;
    }
    return st.ctx;
  }

  function resumeCtx() {
    try {
      if (st.ctx && st.ctx.state === 'suspended') st.ctx.resume().catch(function () {});
    } catch (e) { /* ignore */ }
  }

  // Outgoing microphone -> WebAudio destination stream. Node injects TTS PCM into st.gain.
  const md = navigator.mediaDevices;
  if (md && typeof md.getUserMedia === 'function') {
    const origGum = md.getUserMedia.bind(md);
    md.getUserMedia = async function (constraints) {
      try {
        const wantAudio = !constraints || constraints.audio !== false;
        if (wantAudio) {
          const ctx = ensureCtx();
          if (ctx && st.dest) {
            resumeCtx();
            const stream = new MediaStream();
            const track = st.dest.stream.getAudioTracks()[0];
            if (track) stream.addTrack(track);
            if (constraints && constraints.video) {
              try {
                const v = await origGum({ video: constraints.video, audio: false });
                const vt = v.getVideoTracks()[0];
                if (vt) stream.addTrack(vt);
              } catch (e) { /* voice-only */ }
            }
            if (st.sendEvent) { try { st.sendEvent('mic'); } catch (e) {} }
            return stream;
          }
        }
      } catch (e) { /* fall through */ }
      return origGum(constraints);
    };
  }

  function tapRemoteTrack(track) {
    if (!track || track.kind !== 'audio' || st.tapped.has(track)) return;
    const ctx = ensureCtx();
    if (!ctx) return;
    try {
      resumeCtx();
      const src = ctx.createMediaStreamSource(new MediaStream([track]));
      const proc = ctx.createScriptProcessor(2048, 1, 1);
      const zero = ctx.createGain();
      zero.gain.value = 0;
      st.tapped.set(track, { src: src, proc: proc, zero: zero });
      const inRate = ctx.sampleRate || 48000;
      const step = inRate / 16000;
      let carry = new Float32Array(0);
      proc.onaudioprocess = function (ev) {
        try {
          st.procCalls++;
          const input = ev.inputBuffer.getChannelData(0);
          let sq = 0;
          for (let k = 0; k < input.length; k += 8) sq += input[k] * input[k];
          const rms = Math.sqrt(sq / Math.max(1, input.length / 8));
          if (rms > st.audioMax) st.audioMax = rms;
          st.audioFrames++;
          const total = carry.length + input.length;
          const mixed = new Float32Array(total);
          mixed.set(carry, 0);
          mixed.set(input, carry.length);
          const outCount = Math.floor((total - 1) / step);
          if (outCount <= 0) { carry = mixed; return; }
          const out = new Int16Array(outCount);
          for (let i = 0; i < outCount; i++) {
            const pos = i * step;
            const i0 = Math.floor(pos);
            const i1 = Math.min(total - 1, i0 + 1);
            const f = pos - i0;
            const v = mixed[i0] + (mixed[i1] - mixed[i0]) * f;
            let s = Math.round(v * 32767);
            if (s > 32767) s = 32767;
            else if (s < -32768) s = -32768;
            out[i] = s;
          }
          carry = mixed.slice(Math.floor(outCount * step));
          const bytes = new Uint8Array(out.buffer);
          let bin = '';
          for (let i = 0; i < bytes.length; i += 0x8000) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
          }
          if (st.sendAudio) {
            st.audioBytes += bytes.length;
            st.sendAudio(btoa(bin));
          }
        } catch (e) { /* ignore */ }
      };
      src.connect(proc);
      proc.connect(zero);
      zero.connect(ctx.destination);
      if (st.sendEvent) { try { st.sendEvent('remote-track'); } catch (e) {} }
    } catch (e) { /* ignore */ }
  }

  ['RTCPeerConnection', 'webkitRTCPeerConnection'].forEach(function (name) {
    const Orig = window[name];
    if (typeof Orig !== 'function') return;
    function Wrapped(config) {
      const pc = new Orig(config);
      try {
        st.pcs.add(pc);
        if (st.sendEvent) { try { st.sendEvent('pc-new'); } catch (e) {} }
        pc.addEventListener('track', function (ev) {
          try { if (ev && ev.track) tapRemoteTrack(ev.track); } catch (e) { /* ignore */ }
        });
        const done = function () {
          const s = pc.connectionState || pc.iceConnectionState;
          if (s === 'closed' || s === 'failed') {
            if (st.pcs.delete(pc)) {
              if (st.sendEvent) { try { st.sendEvent('pc-closed:' + st.pcs.size); } catch (e) {} }
            }
          }
        };
        pc.addEventListener('connectionstatechange', done);
        pc.addEventListener('iceconnectionstatechange', done);
      } catch (e) { /* ignore */ }
      return pc;
    }
    Wrapped.prototype = Orig.prototype;
    try { Object.setPrototypeOf(Wrapped, Orig); } catch (e) { /* ignore */ }
    window[name] = Wrapped;
  });

  // Called from Node with base64 s16le mono 16 kHz PCM; schedules it into the fake mic stream.
  window.__adiatPlayPcm = function (b64) {
    const ctx = ensureCtx();
    if (!ctx || !st.gain || !b64) return 0;
    resumeCtx();
    let bin;
    try { bin = atob(b64); } catch (e) { return 0; }
    const n = bin.length >> 1;
    if (!n) return 0;
    const input = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let lo = bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8);
      if (lo >= 0x8000) lo -= 0x10000;
      input[i] = lo / 32768;
    }
    const ratio = (ctx.sampleRate || 48000) / 16000;
    const outLen = Math.max(1, Math.round(input.length * ratio));
    const buf = ctx.createBuffer(1, outLen, ctx.sampleRate || 48000);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < outLen; i++) {
      const pos = i / ratio;
      const i0 = Math.floor(pos);
      const i1 = Math.min(input.length - 1, i0 + 1);
      const f = pos - i0;
      ch[i] = input[i0] + (input[i1] - input[i0]) * f;
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(st.gain);
    const startAt = Math.max(ctx.currentTime + 0.03, st.queueUntil || 0);
    try { src.start(startAt); } catch (e) { return 0; }
    st.queueUntil = startAt + buf.duration;
    return buf.duration;
  };

  window.__adiatCallState = function () {
    return {
      mic: !!st.dest, pcs: st.pcs.size, tracks: st.tapped.size,
      audioFrames: st.audioFrames, audioMax: st.audioMax, audioBytes: st.audioBytes, procCalls: st.procCalls,
      ctx: st.ctx ? st.ctx.state : 'none', rate: st.ctx ? st.ctx.sampleRate : 0
    };
  };

  // Heuristic auto-answer: visible Accept / Answer button on Messenger's incoming call overlay.
  function adiatVisible(el) {
    try {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') return false;
      if (r.right < 0 || r.bottom < 0 || r.left > window.innerWidth || r.top > window.innerHeight) return false;
      return true;
    } catch (e) { return false; }
  }
  function adiatAnswerCandidates() {
    const exact = /^(accept|answer|pick\s*up|join|join\s+call|accept\s+call|answer\s+call|accept\s+audio\s+call|গ্রহণ|গ্রহণ করুন|উত্তর|উত্তর দিন|কল ধরুন|aceptar|responder|annehmen|angenommen)$/i;
    const hasWord = /(accept|answer|pick\s*up|join|গ্রহণ|উত্তর|কল\s*ধরুন|aceptar|responder)/i;
    const callish = /(call|কল|llamada|anruf)/i;
    const bad = /(decline|reject|ignore|hang\s*up|end\s*call|dismiss|কেটে|বাতিল|colgar|ablehnen)/i;
    const seen = new Set();
    const out = [];
    function scoreOf(el, label) {
      if (!label || label.length > 48 || bad.test(label)) return 0;
      if (exact.test(label)) return 3;
      if (hasWord.test(label) && callish.test(label)) return 2;
      return 0;
    }
    function push(el, label, base) {
      if (!el || seen.has(el)) return;
      if (!adiatVisible(el)) return;
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return;
      seen.add(el);
      out.push({ el: el, x: Math.round(x), y: Math.round(y), label: String(label || '').slice(0, 90), score: base || 0 });
    }
    const nodes = Array.from(document.querySelectorAll('button, [role="button"], [aria-label], [title]'));
    for (const el of nodes) {
      const aria = (el.getAttribute && (el.getAttribute('aria-label') || '')) || '';
      const title = (el.getAttribute && (el.getAttribute('title') || '')) || '';
      const text = String(el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
      const labels = [aria, title, text].filter(Boolean);
      let best = 0;
      let bestLabel = '';
      for (const l of labels) {
        if (/^(audio|video)\s*call$/i.test(l)) continue;
        const s = scoreOf(el, l);
        if (s > best) { best = s; bestLabel = l; }
      }
      if (best > 0) push(el, bestLabel, best);
    }
    const testEls = Array.from(document.querySelectorAll(
      '[data-testid*="accept" i], [data-testid*="answer" i], [data-testid*="join" i], [aria-label*="accept" i], [aria-label*="answer" i], [aria-label*="join" i]'
    ));
    for (const el of testEls) {
      const label = String(el.getAttribute('data-testid') || el.getAttribute('aria-label') || '');
      if (bad.test(label)) continue;
      const target = el.closest('button, [role="button"]') || el;
      push(target, 'testid/aria:' + label, 2);
    }
    out.sort(function (a, b) { return b.score - a.score; });
    return out;
  }
  // Node calls this and does a real (trusted) page.mouse.click at x,y.
  window.__adiatAnswerTarget = function () {
    if (st.pcs.size > 0 || st.tapped.size > 0) return { skipped: 'in-call' };
    try {
      const list = adiatAnswerCandidates();
      if (!list.length) return null;
      const c = list[0];
      return { x: c.x, y: c.y, label: c.label, score: c.score };
    } catch (e) { return null; }
  };
  // JS fallback used when trusted mouse click fails.
  window.__adiatAnswer = function () {
    if (st.pcs.size > 0 || st.tapped.size > 0) return { skipped: 'in-call' };
    try {
      const list = adiatAnswerCandidates();
      if (!list.length) return { clicked: false };
      const el = list[0].el;
      const r = el.getBoundingClientRect();
      const base = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, view: window };
      if (typeof PointerEvent === 'function') {
        el.dispatchEvent(new PointerEvent('pointerdown', base));
        el.dispatchEvent(new PointerEvent('pointerup', base));
      }
      el.dispatchEvent(new MouseEvent('mousedown', base));
      el.dispatchEvent(new MouseEvent('mouseup', base));
      el.dispatchEvent(new MouseEvent('click', base));
      el.click();
      return { clicked: true, label: list[0].label };
    } catch (e) { return { clicked: false }; }
  };
  // Debug helper: list visible buttons/labels for diagnosing Messenger's call overlay.
  window.__adiatDebug = function () {
    try {
      const els = Array.from(document.querySelectorAll('button, [role="button"], [aria-label]'));
      const out = [];
      for (const el of els) {
        if (!adiatVisible(el)) continue;
        const r = el.getBoundingClientRect();
        out.push({
          tag: el.tagName, role: el.getAttribute('role') || '',
          aria: el.getAttribute('aria-label') || '', title: el.getAttribute('title') || '',
          testid: el.getAttribute('data-testid') || '',
          text: String(el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60),
          x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2)
        });
        if (out.length >= 60) break;
      }
      return { url: location.href.slice(0, 120), title: document.title.slice(0, 80), state: st.pcs.size + '/' + st.tapped.size, els: out };
    } catch (e) { return { error: String(e && e.message || e) }; }
  };

  window.__adiatHangup = function () {
    const rx = /(hang\s*up|end\s*call|end\s+the\s+call|leave\s*call|কল\s*কেটে|কল\s*শেষ|colgar|auflegen|raccrocher)/i;
    const nodes = Array.from(document.querySelectorAll('button, [role="button"], [aria-label]'));
    for (const el of nodes) {
      const aria = (el.getAttribute && (el.getAttribute('aria-label') || '')) || '';
      const title = (el.getAttribute && (el.getAttribute('title') || '')) || '';
      const text = String(el.innerText || el.textContent || '').trim();
      const labels = [aria, title, text].filter(Boolean);
      if (!labels.some(function (l) { return l.length <= 60 && rx.test(l); })) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      try { el.click(); return true; } catch (e) { /* ignore */ }
    }
    return false;
  };
}

class FbCallAgent extends EventEmitter {
  constructor(opts) {
    super();
    const o = opts || {};
    this.cookies = Array.isArray(o.cookies) ? o.cookies : [];
    this.headless = o.headless !== false;
    this.chromePath = o.chromePath || findChrome();
    this.profileDir = o.profileDir || path.join(os.tmpdir(), 'adiat-fbcall-chrome');
    this.startUrl = o.startUrl || 'https://www.facebook.com/messages/';
    this.greeting = o.greeting || DEFAULT_GREETING;
    this.log = typeof o.log === 'function' ? o.log : () => {};
    this.transcribe = typeof o.transcribe === 'function' ? o.transcribe : null;
    this.reply = typeof o.reply === 'function' ? o.reply : null;
    this.tts = typeof o.tts === 'function' ? o.tts : null;
    this.hasBrain = typeof o.hasBrain === 'function' ? o.hasBrain : () => true;
    this.browser = null;
    this.page = null;
    this.running = false;
    this.stopping = false;
    this.startedAt = 0;
    this.inCall = false;
    this.callStartedAt = 0;
    this.callsAnswered = 0;
    this.turns = 0;
    this.lastError = '';
    this.lastActivity = 0;
    this.lastCallAt = 0;
    this.lastEvent = '';
    this._lastAnswerClick = 0;
    this.lastDebug = null;
    this._pageState = null;
    this._sawPc = false;
    this._zeroPc = 0;
    this._history = [];
    this._processing = false;
    this._pollTimer = null;
    this._idleTimer = null;
    this._vad = new Voice.PcmVad({
      threshold: 0.015,
      silenceMs: 850,
      minSpeechMs: 320,
      maxSpeechMs: 12000,
      prerollMs: 200,
      onUtterance: pcm => { this._handleUtterance(pcm).catch(() => {}); }
    });
  }

  getStatus() {
    return {
      running: !!this.running,
      headless: !!this.headless,
      chrome: this.chromePath || '',
      inCall: !!this.inCall,
      callsAnswered: Number(this.callsAnswered) || 0,
      turns: Number(this.turns) || 0,
      lastError: this.lastError || '',
      lastCallAt: Number(this.lastCallAt) || 0,
      lastEvent: this.lastEvent || '',
      pageUrl: (() => { try { return this.page ? this.page.url() : ''; } catch (e) { return ''; } })(),
      pageState: this._pageState || null,
      debug: this.lastDebug || null
    };
  }

  async start() {
    if (this.running) return { ok: true };
    if (!this.chromePath) {
      this.lastError = 'Chrome/Chromium nei — CHROME_PATH env set korun (Render-e Chrome install nei)';
      throw new Error(this.lastError);
    }
    if (!this.cookies.length) {
      this.lastError = 'Facebook cookies nei — age Facebook cookies save korun';
      throw new Error(this.lastError);
    }
    let puppeteer;
    try { puppeteer = require('puppeteer-core'); } catch (e) {
      this.lastError = 'puppeteer-core install nei';
      throw new Error(this.lastError);
    }
    this.running = true;
    this.stopping = false;
    this.lastError = '';
    this.startedAt = Date.now();
    const args = [
      '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
      '--autoplay-policy=no-user-gesture-required',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--lang=en-US',
      '--window-size=1280,900'
    ];
    try {
      this.browser = await puppeteer.launch({
        executablePath: this.chromePath,
        headless: this.headless ? true : false,
        args,
        userDataDir: this.profileDir,
        defaultViewport: { width: 1280, height: 900 }
      });
    } catch (e) {
      this.running = false;
      this.lastError = 'Chrome launch failed: ' + String(e && e.message || e).slice(0, 160);
      throw new Error(this.lastError);
    }
    try {
      const browser = this.browser;
      browser.on('disconnected', () => {
        if (this.running && !this.stopping) {
          this.running = false;
          this.lastError = 'Browser disconnected';
          if (this.inCall) this._endCall('browser closed', false);
          this.log('Browser disconnected');
          this.emit('down', this.lastError);
        }
      });
      const page = await browser.newPage();
      this.page = page;
      let version = 'Chrome/130.0.0.0';
      try { version = String(await browser.version()); } catch (e) { /* default */ }
      const plat = process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64'
        : (process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'X11; Linux x86_64');
      const ua = 'Mozilla/5.0 (' + plat + ') AppleWebKit/537.36 (KHTML, like Gecko) ' + version.replace(/HeadlessChrome/gi, 'Chrome') + ' Safari/537.36';
      try { await page.setUserAgent(ua); } catch (e) { /* ignore */ }
      try { await page.setExtraHTTPHeaders({ 'accept-language': 'en-US,en;q=0.9' }); } catch (e) { /* ignore */ }
      page.on('dialog', d => { try { d.dismiss().catch(() => {}); } catch (e) { /* ignore */ } });
      page.on('error', e => { this.lastError = 'Page crash: ' + String(e && e.message || e).slice(0, 120); });
      await page.exposeFunction('__fbcallAudio', b64 => this._onPageAudio(b64));
      await page.exposeFunction('__fbcallEvent', ev => this._onPageEvent(String(ev || '')));
      await page.evaluateOnNewDocument(pageHook);
      const cookieList = [];
      for (const c of this.cookies) {
        if (!c || !c.name || !c.value) continue;
        const o = {
          name: String(c.name), value: String(c.value),
          domain: c.domain || '.facebook.com', path: c.path || '/',
          httpOnly: c.httpOnly !== false, secure: c.secure !== false
        };
        const ss = String(c.sameSite || '').toLowerCase();
        if (ss === 'no_restriction' || ss === 'none') o.sameSite = 'None';
        else if (ss === 'lax') o.sameSite = 'Lax';
        else if (ss === 'strict') o.sameSite = 'Strict';
        cookieList.push(o);
      }
      if (cookieList.length) {
        try {
          await page.setCookie(...cookieList);
        } catch (e) {
          for (const c of cookieList) {
            try { await page.setCookie(c); } catch (e2) { /* skip invalid single cookie */ }
          }
        }
      }
      this.log('Chrome ready (' + (this.headless ? 'headless' : 'visible') + ') · Messenger web load hocche');
      try {
        await page.goto(this.startUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      } catch (e) {
        this.log('Page load: ' + String(e && e.message || e).slice(0, 100));
      }
      try { await page.bringToFront(); } catch (e) { /* ignore */ }
      await new Promise(r => setTimeout(r, 3500));
      let curUrl = '';
      try { curUrl = page.url(); } catch (e) { /* ignore */ }
      if (/\/login|checkpoint|two_step/i.test(curUrl)) {
        this.lastError = 'Facebook login/checkpoint page — cookies update lagbe';
        this.log(this.lastError);
      } else {
        this.log('Messenger web ready — call ring watch korchi');
      }
      let tick = 0;
      this._pollTimer = setInterval(() => {
        if (this.stopping || !this.page) return;
        const page = this.page;
        page.evaluate(() => (typeof window.__adiatAnswerTarget === 'function' ? window.__adiatAnswerTarget() : null))
          .then(t => {
            if (!t || typeof t.x !== 'number') return;
            const now = Date.now();
            if (this._lastAnswerClick && now - this._lastAnswerClick < 2500) return;
            this._lastAnswerClick = now;
            if (String(process.env.FBCALL_DEBUG || '') === '1') {
              page.evaluate(() => (typeof window.__adiatDebug === 'function' ? window.__adiatDebug() : null))
                .then(d => { if (d) this.log('Debug overlay: ' + JSON.stringify(d).slice(0, 1200)); }).catch(() => {});
            }
            return Promise.resolve()
              .then(() => page.mouse.click(t.x, t.y))
              .then(() => {
                this.log('Incoming call answer click (mouse ' + t.x + ',' + t.y + ') · ' + (t.label || ''));
                this.emit('answer-click', t);
              })
              .catch(() => page.evaluate(() => (typeof window.__adiatAnswer === 'function' ? window.__adiatAnswer() : { clicked: false }))
                .then(ans => { if (ans && ans.clicked) { this.log('Incoming call answer click (js) · ' + (ans.label || '')); this.emit('answer-click', ans); } })
                .catch(() => {}));
          }).catch(() => {});
        if (tick % 8 === 0 && String(process.env.FBCALL_DEBUG || '') === '1') {
          page.evaluate(() => (typeof window.__adiatDebug === 'function' ? window.__adiatDebug() : null))
            .then(d => { this.lastDebug = d; }).catch(() => {});
        }
        tick++;
        if (tick % 4 === 0) {
          page.evaluate(() => (typeof window.__adiatCallState === 'function' ? window.__adiatCallState() : null))
            .then(st => {
              if (!st) return;
              this._pageState = st;
              if (st.pcs > 0) { this._sawPc = true; this._zeroPc = 0; }
              else if (this._sawPc) {
                this._zeroPc++;
                if (this._zeroPc >= 3) {
                  this._sawPc = false;
                  this._zeroPc = 0;
                  if (this.inCall) this._endCall('hangup', false);
                }
              }
            }).catch(() => {});
        }
      }, 650);
      if (this._pollTimer.unref) this._pollTimer.unref();
      this._idleTimer = setInterval(() => {
        if (!this.inCall) return;
        if (Date.now() - this.lastActivity > 60000) this._endCall('idle timeout');
        else if (Date.now() - this.callStartedAt > 5 * 60 * 1000) this._endCall('max duration');
      }, 4000);
      if (this._idleTimer.unref) this._idleTimer.unref();
      return { ok: true };
    } catch (e) {
      this.lastError = 'Call agent start failed: ' + String(e && e.message || e).slice(0, 150);
      await this.stop().catch(() => {});
      throw new Error(this.lastError);
    }
  }

  _onPageEvent(ev) {
    if (!ev || this.stopping) return;
    this.lastEvent = String(ev).slice(0, 80);
    if (ev === 'remote-track') { this._markCall('remote-track'); return; }
    if (ev === 'mic') { this._markCall('mic'); return; }
    if (ev === 'pc-new') {
      this._sawPc = true;
      this._zeroPc = 0;
      if (!this.inCall) this._markCall('webrtc');
      return;
    }
    if (ev.startsWith('pc-closed:')) {
      const n = Number(ev.split(':')[1]) || 0;
      if (n === 0) this._zeroPc = Math.max(this._zeroPc, 1);
    }
  }

  _onPageAudio(b64) {
    if (this.stopping || !this.inCall || this._processing) return;
    let buf;
    try { buf = Buffer.from(String(b64 || ''), 'base64'); } catch (e) { return; }
    if (!buf || buf.length < 640) return;
    try {
      if (Voice.rmsLevel(buf.subarray(0, Math.min(buf.length, 1920))) >= 0.015) this.lastActivity = Date.now();
    } catch (e) { /* ignore */ }
    this._vad.push(buf);
  }

  _markCall(reason) {
    if (this.inCall || this.stopping) return;
    this.inCall = true;
    this.callStartedAt = Date.now();
    this.lastActivity = Date.now();
    this.callsAnswered++;
    this.turns = 0;
    this._history = [];
    this._processing = true;
    this._vad.setEnabled(false);
    this._vad.reset();
    this.emit('call-start', { reason: reason || 'start', at: this.callStartedAt });
    this.log('Call active (' + (reason || 'start') + ') — AI pickup');
    Promise.resolve().then(async () => {
      try {
        if (!this.hasBrain()) {
          this.lastError = 'Gemini key nei — call AI kotha bolte parbe na';
          this.emit('call-error', this.lastError);
        } else {
          await this._speak(this.greeting);
        }
      } catch (e) {
        this.lastError = 'Greeting TTS: ' + String(e && e.message || e).slice(0, 120);
        this.log(this.lastError);
      } finally {
        if (this.inCall && !this.stopping) {
          this._processing = false;
          this._vad.reset();
          this._vad.setEnabled(true);
          this.lastActivity = Date.now();
        }
      }
    });
  }

  _endCall(reason, hangupPage) {
    if (!this.inCall) return;
    const secs = Math.round((Date.now() - this.callStartedAt) / 1000);
    const turns = this.turns;
    this.inCall = false;
    this._processing = false;
    this._vad.setEnabled(false);
    this._vad.reset();
    this._history = [];
    this._sawPc = false;
    this._zeroPc = 0;
    this.lastCallAt = Date.now();
    this.emit('call-end', { reason: reason || 'ended', turns, seconds: secs, at: this.lastCallAt });
    this.log('Call ended (' + (reason || 'ended') + ') · ' + secs + 's · ' + turns + ' turns');
    if (hangupPage !== false && this.page) {
      this.page.evaluate(() => {
        try { if (typeof window.__adiatHangup === 'function') return window.__adiatHangup(); } catch (e) {}
        return false;
      }).catch(() => {});
    }
  }

  async _handleUtterance(pcm) {
    if (this._processing || !this.inCall || this.stopping) return;
    if (!pcm || pcm.length < 6400) return;
    this._processing = true;
    this._vad.setEnabled(false);
    this.lastActivity = Date.now();
    try {
      const wav = Voice.pcmToWav(pcm, Voice.SAMPLE_RATE);
      let stt = { ok: false, msg: 'transcriber nei' };
      if (this.transcribe) stt = await this.transcribe(wav, 9000);
      if (!this.inCall || this.stopping) return;
      const transcript = stt && stt.ok ? String(stt.text || '').replace(/\s+/g, ' ').trim().slice(0, 400) : '';
      if (!stt || !stt.ok || transcript.length < 2) {
        if (stt && !stt.ok) {
          this.lastError = 'STT: ' + String(stt.msg || 'failed').slice(0, 120);
          this.log('Call STT failed: ' + this.lastError);
        }
        const lastCaller = this._history.slice().reverse().find(h => h.role === 'caller');
        const langBn = !lastCaller || Voice.hasBangla(lastCaller.text);
        const ask = langBn
          ? 'মাফ করবেন, ঠিকমতো শুনতে পারিনি। আবার একটু বলবেন?'
          : "Sorry, I didn't catch that. Could you say it again?";
        await this._speak(ask);
        return;
      }
      this._history.push({ role: 'caller', text: transcript });
      if (this._history.length > 12) this._history.splice(0, this._history.length - 12);
      this.log('Heard: ' + transcript.slice(0, 90));
      let gen = { text: '', source: 'fallback', ms: 0 };
      if (this.reply) gen = await this.reply(this._history, transcript, 'Messenger caller');
      if (!this.inCall || this.stopping) return;
      const replyText = Voice.sanitizeForSpeech((gen && gen.text) || '');
      if (!replyText) return;
      this._history.push({ role: 'bot', text: replyText });
      if (this._history.length > 12) this._history.splice(0, this._history.length - 12);
      this.turns++;
      this.emit('turn', {
        text: transcript,
        reply: replyText,
        source: (gen && gen.source) || 'fallback',
        model: (gen && gen.model) || '',
        ms: (gen && gen.ms) || 0,
        at: Date.now()
      });
      await this._speak(replyText);
    } catch (e) {
      this.lastError = String(e && e.message || e).slice(0, 150);
      this.log('Call turn error: ' + this.lastError);
    } finally {
      if (this.inCall && !this.stopping) {
        this._processing = false;
        this._vad.reset();
        this._vad.setEnabled(true);
        this.lastActivity = Date.now();
      }
    }
  }

  async _speak(text) {
    const clean = Voice.sanitizeForSpeech(text);
    if (!clean || !this.page || !this.tts) return false;
    const tts = await this.tts(clean);
    if (!tts || !tts.pcm || tts.pcm.length < 320) return false;
    if (!this.inCall || this.stopping) return false;
    const b64 = tts.pcm.toString('base64');
    if (b64.length > 2200000) return false;
    const dur = await this.page.evaluate(b => (typeof window.__adiatPlayPcm === 'function' ? window.__adiatPlayPcm(b) : 0), b64).catch(() => 0);
    const sec = Number(dur) || (tts.pcm.length / 32 / 1000);
    await new Promise(r => setTimeout(r, Math.max(300, Math.min(20000, Math.ceil(sec * 1000) + 300))));
    this.lastActivity = Date.now();
    this.log('AI spoke · ' + (tts.engine || 'tts') + ' · ' + clean.slice(0, 70));
    return true;
  }

  async stop() {
    this.stopping = true;
    if (this._pollTimer) { clearInterval(this._pollTimer); this._pollTimer = null; }
    if (this._idleTimer) { clearInterval(this._idleTimer); this._idleTimer = null; }
    if (this.inCall) this._endCall('stop', false);
    const browser = this.browser;
    this.browser = null;
    this.page = null;
    if (browser) {
      try { await browser.close(); } catch (e) { /* ignore */ }
    }
    this.running = false;
    this.stopping = false;
  }
}

module.exports = { FbCallAgent, findChrome, DEFAULT_GREETING, pageHook };
