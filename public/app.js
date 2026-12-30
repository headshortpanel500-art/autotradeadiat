// language: JavaScript, file: public/app.js — ADI Trade Zone client (SSE state + controls)
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const fmt = n => '৳' + (Number(n) || 0).toFixed(2);
  const signed = n => (Number(n) >= 0 ? '+' : '-') + '৳' + Math.abs(Number(n) || 0).toFixed(2);
  const timeStr = t => { const d = new Date(t); return d.toLocaleTimeString('en-GB', { hour12: false }); };
  const shortIssue = s => String(s || '').slice(-4);

  let state = null;
  let settingsDirty = false;
  let lastSessionId = null;
  let settingsTimer = null;

  function show(view) {
    $('loginView').classList.toggle('hidden', view !== 'login');
    $('appView').classList.toggle('hidden', view !== 'app');
  }

  const TOKEN_KEY = 'awt_token';
  function authToken() {
    try { return localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; }
  }
  function setAuthToken(t) {
    try { if (t) localStorage.setItem(TOKEN_KEY, t); else localStorage.removeItem(TOKEN_KEY); } catch (e) { /* storage blocked */ }
  }

  async function api(path, body) {
    const headers = {};
    const tok = authToken();
    if (tok) headers.authorization = 'Bearer ' + tok;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(path, body === undefined ? { method: 'GET', headers } : {
      method: 'POST', headers, body: JSON.stringify(body || {})
    });
    let json = null;
    try { json = await res.json(); } catch (e) { /* ignore */ }
    return { status: res.status, json: json || { ok: false, msg: 'Bad response' } };
  }

  function hint(el, text, kind) {
    el.textContent = text || '';
    el.classList.remove('good', 'bad');
    if (kind) el.classList.add(kind);
  }

  // model text goes into innerHTML, so escape it
  function esc(t) {
    return String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // ---------- Gemini Live Talk: one persistent socket, continuous real-time mic + natural Bangla replies ----------
  let live = null;           // current browser socket attempt
  let liveWanted = false;    // true from Start until Stop (auto-reconnect stays on)
  let livePlayCtx = null;    // shared playback AudioContext for the whole conversation
  let liveRetryTimer = null;
  let liveRetryMs = 500;
  function ltLog(text, cls) {
    const box = $('liveTalkLog');
    if (!box) return null;
    const el = document.createElement('div');
    el.className = 'lt-bubble ' + (cls === 'user' ? 'lt-user' : (cls === 'ai' ? 'lt-ai' : 'lt-status'));
    el.textContent = text || '';
    box.appendChild(el);
    while (box.children.length > 40) box.removeChild(box.firstChild);
    box.scrollTop = box.scrollHeight;
    return el;
  }
  function setLiveStatus(text) {
    const el = $('liveTalkState');
    if (el) el.textContent = text || '';
  }
  function downsample16k(input, inRate) {
    const ratio = Number(inRate || 48000) / 16000;
    const outLen = Math.max(1, Math.floor(input.length / ratio));
    const out = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j++) sum += input[j];
      const s = Math.max(-1, Math.min(1, sum / Math.max(1, end - start)));
      out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    }
    return out;
  }
  function stopLivePlayback(obj) {
    if (!obj) return;
    if (obj.sources) {
      for (const src of Array.from(obj.sources)) {
        try { src.onended = null; src.stop(); } catch (e) { /* ignore */ }
        try { src.disconnect(); } catch (e) { /* ignore */ }
      }
      obj.sources.clear();
    }
    obj.nextAt = 0;
    obj.aiUntil = 0;
  }
  function playLivePcm(obj, b64) {
    const ctx = (obj && (obj.playCtx || livePlayCtx)) || livePlayCtx;
    if (!ctx || ctx.state === 'closed' || !b64) return;
    let bin;
    try { bin = atob(b64); } catch (e) { return; }
    const len = bin.length;
    if (len < 2) return;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    const dv = new DataView(bytes.buffer);
    const n = Math.floor(len / 2);
    const f32 = new Float32Array(n);
    for (let i = 0; i < n; i++) f32[i] = dv.getInt16(i * 2, true) / 32768;
    try {
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      const buf = ctx.createBuffer(1, n, 24000);
      buf.copyToChannel(f32, 0);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      const now = ctx.currentTime;
      // strictly append chunks in order; never pull a queued chunk back over audio already playing
      const at = Math.max(now + 0.04, Number(obj.nextAt || 0));
      src.start(at);
      obj.nextAt = at + buf.duration;
      // keep mic echo-gated for a short tail after the last buffered chunk
      obj.aiUntil = Math.max(Number(obj.aiUntil || 0), obj.nextAt + 0.28);
      obj.sources.add(src);
      src.onended = () => { try { obj.sources.delete(src); } catch (e) { /* ignore */ } try { src.disconnect(); } catch (e) { /* ignore */ } };
    } catch (e) { /* ignore audio errors */ }
  }
  function handleLiveMessage(obj, data) {
    if (typeof data !== 'string') {
      try { data = new TextDecoder().decode(data); } catch (e) { return; }
    }
    let msg = null;
    try { msg = JSON.parse(data); } catch (e) { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'pong') return;
    if (msg.type === 'status') {
      const st = String(msg.state || '');
      if (msg.msg) setLiveStatus(msg.msg);
      if (st === 'reconnecting' || st === 'connecting' || st === 'setup') {
        if (st === 'reconnecting') {
          stopLivePlayback(obj);
          obj.ready = false;
          obj.curUserEl = null;
          obj.curAiEl = null;
        }
        return;
      }
      if (msg.msg && st !== 'ready') ltLog(msg.msg, 'status');
      return;
    }
    if (msg.type === 'error') {
      setLiveStatus(msg.msg || 'Live voice error');
      ltLog(msg.msg || 'Live voice error', 'status');
      obj.fatal = true;
      liveWanted = false;
      return;
    }
    if (msg.setupComplete) {
      obj.ready = true;
      setLiveStatus('Live · Bangla te kotha bolo');
      if (!obj.everReady) {
        obj.everReady = true;
        ltLog('Live Talk ready — ekhon Bangla te kotha bolo.', 'status');
      }
      return;
    }
    if (msg.goAway) {
      setLiveStatus('Live session refresh hocche…');
      return;
    }
    if (msg.error) {
      const em = msg.error.message || JSON.stringify(msg.error);
      setLiveStatus('Gemini Live error');
      ltLog('Gemini Live error: ' + em, 'status');
      return;
    }
    const sc = msg.serverContent;
    if (!sc) return;
    const interrupted = !!sc.interrupted;
    if (interrupted) {
      stopLivePlayback(obj);
      obj.curAiEl = null;
    }
    if (sc.inputTranscription && sc.inputTranscription.text) {
      if (!obj.curUserEl) obj.curUserEl = ltLog('', 'user');
      if (obj.curUserEl) obj.curUserEl.textContent += sc.inputTranscription.text;
    }
    if (sc.outputTranscription && sc.outputTranscription.text) {
      if (!obj.curAiEl) obj.curAiEl = ltLog('', 'ai');
      if (obj.curAiEl) obj.curAiEl.textContent += sc.outputTranscription.text;
    }
    const parts = sc.modelTurn && sc.modelTurn.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        if (part.text) {
          if (!obj.curAiEl) obj.curAiEl = ltLog('', 'ai');
          if (obj.curAiEl) obj.curAiEl.textContent += part.text;
        }
        const inl = part.inlineData;
        if (!interrupted && inl && inl.data && (!inl.mimeType || /audio/i.test(String(inl.mimeType)))) {
          playLivePcm(obj, inl.data);
        }
      }
    }
    if (sc.turnComplete) {
      obj.curUserEl = null;
      obj.curAiEl = null;
    }
  }
  async function startLiveCapture(obj) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('mic not supported in this browser');
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    });
    if (live !== obj) { try { stream.getTracks().forEach(t => t.stop()); } catch (e) { /* ignore */ } return; }
    obj.stream = stream;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    let capCtx;
    try { capCtx = new AudioCtx({ sampleRate: 16000, channelCount: 1, latencyHint: 'interactive' }); }
    catch (e) { capCtx = new AudioCtx(); }
    obj.capCtx = capCtx;
    if (capCtx.state === 'suspended') capCtx.resume().catch(() => {});
    const srcNode = capCtx.createMediaStreamSource(stream);
    const proc = capCtx.createScriptProcessor(2048, 1, 1);
    const mute = capCtx.createGain();
    mute.gain.value = 0;
    obj.srcNode = srcNode;
    obj.proc = proc;
    proc.onaudioprocess = ev => {
      if (live !== obj || !obj.ready || !obj.ws || obj.ws.readyState !== 1) return;
      try {
        const ch = ev.inputBuffer.getChannelData(0);
        // Half-duplex while the assistant is talking: drop every mic frame during playback/tail so
        // speaker output can never echo back and trigger extra voices on speakers or phones.
        const aiSpeaking = (obj.sources && obj.sources.size > 0) || capCtx.currentTime < Number(obj.aiUntil || 0);
        if (aiSpeaking) return;
        const pcm = downsample16k(ch, capCtx.sampleRate);
        if (pcm.length) obj.ws.send(pcm.buffer);
      } catch (e) { /* ignore chunk error */ }
    };
    srcNode.connect(proc);
    proc.connect(mute);
    mute.connect(capCtx.destination);
  }
  function teardownLiveResources(obj) {
    if (!obj) return;
    if (obj.heartbeat) { try { clearInterval(obj.heartbeat); } catch (e) { /* ignore */ } obj.heartbeat = null; }
    stopLivePlayback(obj);
    try { if (obj.proc) { obj.proc.onaudioprocess = null; obj.proc.disconnect(); } } catch (e) { /* ignore */ }
    try { if (obj.srcNode) obj.srcNode.disconnect(); } catch (e) { /* ignore */ }
    try { if (obj.stream) obj.stream.getTracks().forEach(t => { try { t.stop(); } catch (e) { /* ignore */ } }); } catch (e) { /* ignore */ }
    try { if (obj.capCtx && obj.capCtx.state !== 'closed') obj.capCtx.close(); } catch (e) { /* ignore */ }
    obj.proc = null; obj.srcNode = null; obj.stream = null; obj.capCtx = null;
    obj.ready = false;
    obj.curUserEl = null;
    obj.curAiEl = null;
  }
  function scheduleLiveReconnect() {
    if (!liveWanted || liveRetryTimer) return;
    const delay = liveRetryMs;
    liveRetryMs = Math.min(Math.round(liveRetryMs * 1.7), 4000);
    liveRetryTimer = setTimeout(() => { liveRetryTimer = null; openLiveSocket(); }, delay);
  }
  function openLiveSocket() {
    if (!liveWanted || live) return;
    if (!('WebSocket' in window)) { liveWanted = false; setLiveStatus('WebSocket not supported'); ltLog('ei browser e Live Talk cholbe na.', 'status'); return; }
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!livePlayCtx) {
      try { livePlayCtx = new AudioCtx({ latencyHint: 'interactive' }); }
      catch (e1) { try { livePlayCtx = new AudioCtx(); } catch (e2) { livePlayCtx = null; } }
      if (!livePlayCtx) {
        liveWanted = false;
        setLiveStatus('Audio not supported in this browser');
        return;
      }
      if (livePlayCtx.state === 'suspended') livePlayCtx.resume().catch(() => {});
    }
    const tok = authToken();
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    let ws;
    try {
      ws = new WebSocket(proto + location.host + '/api/live/voice?token=' + encodeURIComponent(tok));
    } catch (e) {
      setLiveStatus('Reconnecting live voice…');
      scheduleLiveReconnect();
      return;
    }
    ws.binaryType = 'arraybuffer';
    const obj = {
      ws, playCtx: livePlayCtx, sources: new Set(), nextAt: 0, aiUntil: 0, ready: false, everReady: false,
      heartbeat: null, stream: null, capCtx: null, proc: null, srcNode: null, curUserEl: null, curAiEl: null
    };
    live = obj;
    const btn = $('liveTalkBtn');
    if (btn) { btn.textContent = 'Stop Voice'; btn.classList.add('on'); }
    setLiveStatus('Connecting to Gemini Live…');
    ws.onopen = async () => {
      if (live !== obj) return;
      liveRetryMs = 500;
      setLiveStatus('Connected · mic starting…');
      try {
        obj.heartbeat = setInterval(() => {
          if (live !== obj || !obj.ws || obj.ws.readyState !== 1) return;
          try { obj.ws.send(JSON.stringify({ type: 'ping' })); } catch (e) { /* ignore */ }
        }, 20000);
      } catch (e) { /* ignore */ }
      try {
        await startLiveCapture(obj);
      } catch (e) {
        if (live !== obj) return;
        ltLog('Mic off: ' + (e && e.message ? e.message : e) + ' — nicher box e text likhe o kotha bolte paro.', 'status');
        setLiveStatus('Mic off · text chat ready');
      }
    };
    ws.onmessage = ev => { if (live === obj) handleLiveMessage(obj, ev.data); };
    ws.onerror = () => { if (live === obj) setLiveStatus('Connection error · auto reconnect hocche…'); };
    ws.onclose = ev => {
      if (live !== obj) return;
      teardownLiveResources(obj);
      live = null;
      if (liveWanted) {
        setLiveStatus('Reconnecting live voice…');
        if (obj.everReady) ltLog('Live voice reconnect hocche…', 'status');
        scheduleLiveReconnect();
      } else {
        if (livePlayCtx) { try { livePlayCtx.close(); } catch (e) { /* ignore */ } livePlayCtx = null; }
        if (btn) { btn.textContent = 'Start Voice'; btn.classList.remove('on'); }
        if (!obj.fatal) setLiveStatus('mic off · Start Voice chepe natural Bangla te kotha bolo');
      }
    };
  }
  function stopLiveTalk() {
    liveWanted = false;
    if (liveRetryTimer) { clearTimeout(liveRetryTimer); liveRetryTimer = null; }
    const obj = live;
    live = null;
    if (obj) {
      teardownLiveResources(obj);
      try { if (obj.ws) obj.ws.close(1000, 'user stopped'); } catch (e) { /* ignore */ }
    }
    if (livePlayCtx) { try { livePlayCtx.close(); } catch (e) { /* ignore */ } livePlayCtx = null; }
    const btn = $('liveTalkBtn');
    if (btn) { btn.textContent = 'Start Voice'; btn.classList.remove('on'); }
    setLiveStatus('mic off · Start Voice chepe natural Bangla te kotha bolo');
  }
  function startLiveTalk() {
    if (liveWanted) { stopLiveTalk(); return; }
    if (!('WebSocket' in window)) { setLiveStatus('WebSocket not supported'); ltLog('ei browser e Live Talk cholbe na.', 'status'); return; }
    if (typeof speechSynthesis !== 'undefined') { try { speechSynthesis.cancel(); } catch (e) { /* ignore */ } }
    liveWanted = true;
    liveRetryMs = 500;
    ltLog('Live Talk connecting…', 'status');
    openLiveSocket();
  }
  function sendLiveText() {
    const inp = $('liveTalkText');
    const text = String((inp && inp.value) || '').trim();
    if (!text) return;
    if (!live || !live.ws || live.ws.readyState !== 1) {
      ltLog('Age Start Live Talk press koro, tarpor text pathao.', 'status');
      return;
    }
    if (!live.ready) {
      ltLog('Gemini handshake ses hoyni, ektu wait koro.', 'status');
      return;
    }
    try { live.ws.send(JSON.stringify({ type: 'text', text })); } catch (e) { return; }
    ltLog(text, 'user');
    inp.value = '';
  }

  // ---------- login ----------
  let pendingQxToken = '';
  $('loginBtn').addEventListener('click', doLogin);
  $('loginPassword').addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
  $('loginCode').addEventListener('keydown', e => { if (e.key === 'Enter') submitLoginCode(); });
  $('loginCodeBtn').addEventListener('click', submitLoginCode);
  const QX_BOOKMARKLET = "javascript:(()=>{try{const s=window.settings;if(!s||!s.token){alert('Age Quotex e login koro (market-qx.info/en/trade/)');return}const b=btoa(unescape(encodeURIComponent(JSON.stringify(s))));location.href='" + location.origin + "/#qx='+encodeURIComponent(b)}catch(e){alert('Quotex session neoa jayni: '+e.message)}})()";
  $('qxBookmarklet').setAttribute('href', QX_BOOKMARKLET);
  $('qxBookmarklet').addEventListener('click', e => e.preventDefault());
  $('qxOpenBtn').addEventListener('click', () => window.open('https://market-qx.info/en/trade/', '_blank', 'noopener'));
  function syncLoginSite() {
    const picked = document.querySelector('input[name="loginSite"]:checked');
    const val = picked ? picked.value : 'ar';
    const qx = val === 'quotex';
    const bgd = val === 'bgd88';
    const amr = val === 'amarclub';
    $('loginIdLabel').textContent = bgd ? 'BGD88 Username' : (amr ? 'AmarClub Phone Number' : 'Phone Number');
    $('loginPhone').placeholder = bgd ? 'adiatx' : (amr ? '01325198814 or 1325198814' : '');
    $('loginPhone').setAttribute('inputmode', 'text');
    $('loginPhoneWrap').classList.toggle('hidden', qx);
    $('loginPasswordWrap').classList.toggle('hidden', qx);
    $('loginCookiesWrap').classList.toggle('hidden', !qx);
    $('loginBtn').textContent = qx ? 'Verify cookies & sign in' : 'Sign in & load profile';
    pendingQxToken = '';
    $('loginCodeWrap').classList.add('hidden');
    $('loginError').textContent = '';
  }
  document.querySelectorAll('input[name="loginSite"]').forEach(r => r.addEventListener('change', () => { if (r.checked) syncLoginSite(); }));
  syncLoginSite();
  async function submitLoginCode() {
    const code = $('loginCode').value.trim();
    if (!pendingQxToken) { $('loginError').textContent = 'Email/password diye abar login koro.'; return; }
    if (!code) { $('loginError').textContent = 'Email e pathano code ta dao.'; return; }
    const btn = $('loginCodeBtn'); btn.disabled = true; btn.textContent = 'Verifying…';
    const r = await api('/api/login/code', { pendingToken: pendingQxToken, code });
    btn.disabled = false; btn.textContent = 'Verify code & sign in';
    if (!r.json.ok) { $('loginError').textContent = r.json.msg || 'Verification failed'; return; }
    pendingQxToken = '';
    $('loginCodeWrap').classList.add('hidden');
    $('loginCode').value = '';
    setAuthToken(r.json.token || '');
    $('loginPassword').value = '';
    show('app');
    playLoginSound();
    connectStream();
    $('gamePick').classList.add('hidden');
  }
  async function qxJsonLogin(parsed) {
    const btn = $('loginBtn');
    const isCookieArr = Array.isArray(parsed) || !!(parsed && Array.isArray(parsed.cookies));
    const isSession = !!parsed && !Array.isArray(parsed) && typeof parsed === 'object' && !!parsed.token && !!parsed.email;
    if (!isCookieArr && !isSession) {
      $('loginError').textContent = 'Cookies JSON array ba window.settings JSON (token+email) paste koro.'; return false;
    }
    btn.disabled = true; btn.textContent = 'Verifying…';
    const r = await api('/api/login', isSession ? { site: 'quotex', qxSession: parsed } : { site: 'quotex', qxCookies: parsed });
    btn.disabled = false; btn.textContent = 'Verify cookies & sign in';
    if (!r.json.ok) {
      let m = r.json.msg || 'Quotex cookie login failed';
      if (/403|cloudflare/i.test(m)) m += ' — Cookies block hole bookmarklet use koro ba console e copy(JSON.stringify(window.settings)) koro.';
      $('loginError').textContent = m;
      return false;
    }
    $('loginCookies').value = '';
    setAuthToken(r.json.token || '');
    show('app');
    playLoginSound();
    connectStream();
    $('gamePick').classList.add('hidden');
    return true;
  }
  function consumeQxHandoff() {
    const h = location.hash || '';
    if (h.indexOf('#qx=') !== 0) return false;
    let parsed = null;
    try {
      const bin = atob(decodeURIComponent(h.slice(4)));
      const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
      parsed = JSON.parse(new TextDecoder().decode(bytes));
    } catch (e) { parsed = null; }
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }
    if (!parsed || !parsed.token || !parsed.email) return false;
    const rq = document.querySelector('input[name="loginSite"][value="quotex"]');
    if (rq) { rq.checked = true; syncLoginSite(); }
    $('loginError').textContent = 'Quotex session paoa geche — auto login hocche…';
    qxJsonLogin(parsed).then(ok => {
      if (!ok) $('loginError').textContent = ($('loginError').textContent || 'Quotex auto login fail') + ' — bookmarklet abar click koro.';
    }).catch(() => {});
    return true;
  }
  async function doLogin() {
    const picked = document.querySelector('input[name="loginSite"]:checked');
    const site = (picked && picked.value === 'dkwin') ? 'dkwin' : (picked && picked.value === 'amarclub' ? 'amarclub' : (picked && picked.value === 'bgd88' ? 'bgd88' : (picked && picked.value === 'quotex' ? 'quotex' : 'ar')));
    $('loginError').textContent = '';
    const btn = $('loginBtn');
    if (site === 'quotex') {
      const raw = $('loginCookies').value.trim();
      if (!raw) { $('loginError').textContent = 'Quotex cookies JSON ba window.settings JSON paste koro (ba bookmarklet use koro).'; return; }
      let parsed;
      try { parsed = JSON.parse(raw); } catch (e) { $('loginError').textContent = 'JSON invalid — puro JSON paste koro.'; return; }
      await qxJsonLogin(parsed);
      return;
    }
    const phone = $('loginPhone').value.trim();
    const password = $('loginPassword').value;
    if (!phone || !password) { $('loginError').textContent = 'Phone and password required.'; return; }
    btn.disabled = true; btn.textContent = 'Signing in…';
    const r = await api('/api/login', { phone, password, site });
    btn.disabled = false; btn.textContent = 'Sign in & load profile';
    if (r.json.needCode && r.json.pendingToken) {
      pendingQxToken = r.json.pendingToken;
      $('loginCodeWrap').classList.remove('hidden');
      $('loginCode').focus();
      $('loginError').textContent = r.json.msg || 'Email e pathano verification code dao.';
      return;
    }
    if (!r.json.ok) { $('loginError').textContent = r.json.msg || 'Login failed'; return; }
    setAuthToken(r.json.token || '');
    $('loginPassword').value = '';
    show('app');
    playLoginSound();
    connectStream();
    if (site === 'bgd88') {
      // BGD88 is Aviator-only — no WinGo market picker
      $('gamePick').classList.add('hidden');
    } else {
      openGamePick(site, site === 'dkwin' ? 'dkwin' : (site === 'amarclub' ? 'amarclub' : 'ar'), false);
    }
  }

  // login jingle — served from the app so the page can reach it (public/login.mp3)
  function playLoginSound() {
    try {
      const a = new Audio('/login.mp3');
      a.volume = 0.75;
      const p = a.play();
      if (p && p.catch) p.catch(() => {});
    } catch (e) { /* audio blocked */ }
  }

  // right after login (or from the Market button): pick which WinGo market the desk connects to
  let gamePickSite = 'ar';
  let gamePickActive = '';
  let gamePickCanClose = false;

  function snapLoggedIn(s) {
    if (!s) return false;
    if (typeof s.loggedIn === 'boolean') return s.loggedIn;
    return !!(s.profile || s.status === 'running' || (s.session && s.session.id));
  }
  function siteLabel(site) {
    return site === 'bgd88' ? 'BGD88' : (site === 'dkwin' ? 'DK Win' : (site === 'amarclub' ? 'AmarClub' : (site === 'quotex' ? 'Quotex' : 'BDT Game')));
  }
  function snapSite(s) {
    if (s && s.game && (s.game.site === 'dkwin' || s.game.site === 'amarclub' || s.game.site === 'bgd88' || s.game.site === 'quotex')) return s.game.site;
    return (state && state.game && (state.game.site === 'dkwin' || state.game.site === 'amarclub' || state.game.site === 'bgd88' || state.game.site === 'quotex')) ? state.game.site : 'ar';
  }
  function snapMarket(s, fallbackSite) {
    const p = s && s.game && s.game.provider;
    if (p === 'tb902') return 'tb902';
    if (p === 'aviator') return 'aviator';
    if (p === 'quotex') return 'quotex';
    const site = s ? snapSite(s) : (fallbackSite === 'dkwin' ? 'dkwin' : (fallbackSite === 'amarclub' ? 'amarclub' : 'ar'));
    return site === 'dkwin' ? 'dkwin' : (site === 'amarclub' ? 'amarclub' : 'ar');
  }

  function openGamePick(site, current, allowClose) {
    site = site === 'dkwin' ? 'dkwin' : (site === 'amarclub' ? 'amarclub' : (site === 'bgd88' ? 'bgd88' : (site === 'quotex' ? 'quotex' : 'ar')));
    const dk = site === 'dkwin';
    const amr = site === 'amarclub';
    const bgd = site === 'bgd88';
    const qx = site === 'quotex';
    gamePickSite = site;
    gamePickActive = current === 'tb902' ? 'tb902' : (current === 'aviator' ? 'aviator' : (qx ? 'quotex' : (bgd ? 'aviator' : (amr ? 'amarclub' : (dk ? 'dkwin' : 'ar')))));
    gamePickCanClose = !!allowClose;
    const sfx = dk ? 'dk' : 'ar';
    const opts = qx ? [
      { provider: 'quotex', img: '/games/aviator-ar.png', name: 'Quotex Call / Put', site: 'Quotex · OTC options', note: '1 minute + fast 5s markets · demo/live · AI reads real candles', tag: 'THIS SITE', off: false }
    ] : (bgd ? [
      { provider: 'aviator', img: '/games/aviator-' + sfx + '.png', name: 'Aviator', site: 'BGD88 · Spribe', note: 'Smart Trade bot · low ≤2x / mid ≤3.5x / high ≤5x dynamic cashout · stake from ৳10', tag: 'BOT', off: false }
    ] : [
      { provider: amr ? 'amarclub' : (dk ? 'dkwin' : 'ar'), img: '/games/wingo30s-' + sfx + '.png', name: 'WinGo 30s', site: amr ? 'AmarClub' : (dk ? 'DK Win' : 'BDT Game'), note: 'Classic 30s round · site game wallet · AI + Live Market', tag: 'THIS SITE', off: false },
      { provider: 'tb902', img: '/games/wingo902-' + sfx + '.png', name: 'WinGo Original 902', site: amr ? 'AmarClub · Original' : (dk ? 'DK Win · Original' : 'BDT Game · Original'), note: 'Green card · 30s · live WSS room · AI + Live Market', tag: 'ORIGINAL', off: false },
      { provider: 'aviator', img: '/games/aviator-' + sfx + '.png', name: 'Aviator', site: amr ? 'AmarClub · Spribe' : (dk ? 'DK Win · Spribe' : 'BDT Game · Spribe'), note: 'Smart Trade bot · low ≤2x / mid ≤3.5x / high ≤5x dynamic cashout · stake from ৳10', tag: 'BOT', off: false }
    ]);
    if (!qx && !bgd && !dk && !amr) {
      // MotoRace early result is BDT Game only — read-only board, no trade
      opts.push({ provider: 'motorace', img: '/games/wingo30s-ar.png', name: 'Moto Race', site: 'BDT Game · Early Result', note: 'Result countdown shesh howar 15–25s agei dekha jay · 1st–10th finishing order · kono bet nei', tag: 'EARLY', off: false });
      // Goal grid bot is BDT Game only — TB_Chess appid 105, AI Global / Random / Smart Follow
      opts.push({ provider: 'goal', img: '/games/wingo902-ar.png', name: 'Goal', site: 'BDT Game · TB_Chess 105', note: 'Grid cashout bot · AI Global / Random / Smart Follow · fast 0-tick monitor', tag: 'BOT', off: false });
      opts.push({ provider: 'goalwave', img: '/games/wingo30s-ar.png', name: 'Goal Wave', site: 'BDT Game · TB_Chess 502', note: 'L/M/R penalty survival · fixed side + crowd follow/fade · x1.5 per wave', tag: 'BOT', off: false });
    }
    const wrap = $('gpOpts');
    wrap.innerHTML = opts.map(o => {
      const on = o.provider === gamePickActive;
      return '<button type="button" class="gp-opt' + (on ? ' active' : '') + '" data-provider="' + o.provider + '"' + (o.off ? ' disabled' : '') + '>' +
        '<span class="gp-thumb"><img src="' + o.img + '" alt="' + o.name + '" loading="eager" decoding="async"></span>' +
        '<span class="gp-site">' + o.site + '</span>' +
        '<span class="gp-name">' + o.name + '</span>' +
        '<span class="gp-note">' + o.note + '</span>' +
        '<span class="gp-tag">' + (on ? 'CONNECTED' : o.tag) + '</span></button>';
    }).join('');
    $('gpHint').textContent = '';
    $('gpClose').classList.toggle('hidden', !gamePickCanClose);
    $('gamePick').classList.remove('hidden');
  }

  $('gpOpts').addEventListener('click', async e => {
    const btn = e.target.closest('.gp-opt');
    if (!btn || btn.disabled) return;
    const provider = btn.dataset.provider;
    if (provider === 'motorace') {
      $('gamePick').classList.add('hidden');
      openMoto();
      return;
    }
    if (provider === 'goal') {
      $('gamePick').classList.add('hidden');
      openGoal();
      return;
    }
    if (provider === 'goalwave') {
      $('gamePick').classList.add('hidden');
      openGoalWave();
      return;
    }
    const dk = gamePickSite === 'dkwin';
    const amr = gamePickSite === 'amarclub';
    const target = provider === 'tb902' ? 'tb902' : (provider === 'aviator' ? 'aviator' : (provider === 'quotex' ? 'quotex' : (amr ? 'amarclub' : (dk ? 'dkwin' : 'ar'))));
    if (target === gamePickActive) {
      $('gamePick').classList.add('hidden');
      return;
    }
    $('gpOpts').querySelectorAll('button').forEach(b => { b.disabled = true; });
    hint($('gpHint'), 'Connecting ' + (target === 'tb902' ? 'WinGo Original 902' : (target === 'aviator' ? 'Aviator' : (target === 'quotex' ? 'Quotex' : 'WinGo 30s'))) + '…', '');
    const r = await api('/api/settings', { provider: target });
    if (r.json && r.json.ok !== false) {
      settingsDirty = false;
      gamePickActive = target;
      $('cfgProvider').value = target === 'tb902' ? 'tb902' : (target === 'aviator' ? 'aviator' : (target === 'quotex' ? 'quotex' : (target === 'amarclub' ? 'amarclub' : 'ar')));
      $('gamePick').classList.add('hidden');
    } else {
      $('gpOpts').querySelectorAll('button').forEach(b => { b.disabled = false; });
      hint($('gpHint'), (r.json && r.json.msg) || 'Could not connect', 'bad');
    }
  });
  $('gpClose').addEventListener('click', () => { $('gamePick').classList.add('hidden'); });

  // Real Aviator game (scraped site launch URL) inside a full overlay; fallback link opens a tab
  function openAviator(url) {
    const modal = $('aviatorModal');
    if (!modal) { window.open(url, '_blank', 'noopener'); return; }
    $('aviatorFrame').src = url;
    $('aviatorOpenTab').href = url;
    modal.classList.remove('hidden');
  }
  $('aviatorClose').addEventListener('click', () => {
    $('aviatorModal').classList.add('hidden');
    $('aviatorFrame').src = 'about:blank';
  });
  $('aviatorModal').addEventListener('click', e => {
    if (e.target === $('aviatorModal')) $('aviatorClose').click();
  });
  $('avOpenGame').addEventListener('click', async () => {
    const btn = $('avOpenGame');
    btn.disabled = true;
    hint($('transferHint'), 'Opening real Aviator game…', '');
    const r = await api('/api/game/launch', { game: 'aviator' });
    btn.disabled = false;
    if (r.json && r.json.ok && r.json.url) {
      hint($('transferHint'), '', '');
      openAviator(r.json.url);
    } else {
      hint($('transferHint'), (r.json && r.json.msg) || 'Could not launch Aviator', 'bad');
    }
  });
  $('switchMarketBtn').addEventListener('click', () => {
    openGamePick(snapSite(state), snapMarket(state), true);
  });
  $('logoutBtn').addEventListener('click', async () => {
    $('logoutBtn').disabled = true;
    $('logoutBtn').textContent = 'Logging out…';
    await api('/api/logout', {});
    setAuthToken('');
    $('logoutBtn').disabled = false;
    $('logoutBtn').textContent = 'Logout';
    state = null;
    settingsDirty = false;
    lastSessionId = null;
    if (liveWanted || live) stopLiveTalk();
    $('liveTalkLog').innerHTML = '';
    setLiveStatus('mic off · Start Voice chepe natural Bangla te kotha bolo');
    $('loginPhone').value = '';
    $('loginPassword').value = '';
    $('loginCookies').value = '';
    $('loginError').textContent = '';
    $('tradesList').innerHTML = '';
    $('resultList').innerHTML = '';
    $('logsList').innerHTML = '';
    show('login');
    connectStream();
  });

  // ---------- controls ----------
  const QX_DUR_PRESETS = [5, 10, 15, 30, 60, 120, 180, 300, 600, 900, 1800, 3600, 14400];
  function qxDurLabel(sec) {
    const n = Math.round(Number(sec) || 0);
    if (!(n > 0)) return '—';
    if (n === 3) return '3s → 5s min';
    if (n < 60) return n + 's';
    const h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60), s = n % 60;
    const parts = [];
    if (h) parts.push(h + 'h');
    if (m) parts.push(m + 'm');
    if (s) parts.push(s + 's');
    return parts.join(' ') || (n + 's');
  }
  function qxRiskKey(qs, settings) {
    const r = (qs && qs.risk) || (settings && settings.qxRisk) || 'normal';
    return r === 'high' ? 'high' : (r === 'mid' ? 'mid' : 'normal');
  }
  function qxRiskLabel(r) { return r === 'high' ? 'HIGH' : (r === 'mid' ? 'MID' : 'NORMAL'); }
  function qxRiskNote(r) {
    return r === 'high' ? 'hold kore na · no skip, no chop wait'
      : (r === 'mid' ? 'ektu risk · chance ≥45%' : 'skip weak setups · chance ≥55%');
  }
  function qxExpText(qs, settings) {
    const st = settings || {};
    const q = qs || {};
    const fixed = st.qxTimeMode === 'fixed' || q.timeMode === 'fixed';
    const ft = (st.qxFixedTime || (q.fixedTime != null ? q.fixedTime : '') || '').trim();
    if (fixed && ft) return 'fixed ' + ft + ' Dhaka';
    const d = q.duration != null ? q.duration : st.qxDuration;
    return qxDurLabel(d);
  }
  function qxFixedNextText(hhmm) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
    if (!m) return 'HH:MM dao (24h, Dhaka) ex: 14:30';
    const hh = Number(m[1]), mm = Number(m[2]);
    if (hh > 23 || mm > 59) return 'Invalid time — HH:MM (24h Dhaka)';
    const now = Date.now();
    const BD = 6 * 3600 * 1000;
    const bd = new Date(now + BD);
    let target = Date.UTC(bd.getUTCFullYear(), bd.getUTCMonth(), bd.getUTCDate(), hh, mm, 0) - BD;
    while (target < now + 65000) target += 86400000;
    const diff = Math.max(0, Math.round((target - now) / 1000));
    const h = Math.floor(diff / 3600), mn = Math.floor((diff % 3600) / 60), sc = diff % 60;
    return 'Next expiry ' + String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0') + ' Dhaka · in ' +
      (h ? h + 'h ' : '') + mn + 'm ' + sc + 's';
  }
  function markQxDuration(durRaw, keepCustom) {
    const inp = $('cfgQxDuration');
    if (!inp) return;
    let d = Math.round(Number(durRaw));
    if (!Number.isFinite(d) || d < 1) d = 60;
    if (d !== 3) d = Math.max(5, Math.min(14400, d));
    inp.value = String(d);
    const isPreset = QX_DUR_PRESETS.includes(d);
    document.querySelectorAll('#qxDurPresets .qx-chip').forEach(b => {
      b.classList.toggle('active', Number(b.dataset.qxDur) === d);
    });
    const cust = $('cfgQxCustom');
    if (cust && !keepCustom && document.activeElement !== cust) cust.value = isPreset ? '' : String(d);
    if ($('qxDurationState')) $('qxDurationState').textContent = (isPreset ? 'preset ' : 'custom ') + qxDurLabel(d);
  }
  function markQxTimeMode(mode) {
    const m = mode === 'fixed' ? 'fixed' : 'timer';
    if ($('cfgQxTimeMode')) $('cfgQxTimeMode').value = m;
    document.querySelectorAll('#qxTimeModes .qx-chip').forEach(b => {
      b.classList.toggle('active', b.dataset.qxTimemode === m);
    });
    if ($('qxFixedRow')) $('qxFixedRow').classList.toggle('hidden', m !== 'fixed');
    if ($('qxTimeModeState')) $('qxTimeModeState').textContent = m === 'fixed'
      ? 'fixed time · expiry at HH:MM Asia/Dhaka'
      : 'timer · expiry = entry + duration';
    refreshFixedNext();
  }
  function refreshFixedNext() {
    if (!$('qxFixedNext')) return;
    const fixed = $('cfgQxTimeMode') && $('cfgQxTimeMode').value === 'fixed';
    $('qxFixedNext').textContent = fixed ? qxFixedNextText($('cfgQxFixedTime') ? $('cfgQxFixedTime').value : '') : '';
  }
  function markQxRisk(risk) {
    const r = risk === 'high' ? 'high' : (risk === 'mid' ? 'mid' : 'normal');
    if ($('cfgQxRisk')) $('cfgQxRisk').value = r;
    document.querySelectorAll('#qxRiskBtns .qx-risk-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.qxRisk === r);
    });
    if ($('qxRiskState')) $('qxRiskState').textContent = qxRiskLabel(r) + ' · ' + qxRiskNote(r);
  }
  function readSettings() {
    const s = {
      provider: $('cfgProvider').value,
      amount: Number($('cfgAmount').value),
      avAmount: Number($('cfgAvAmount').value),
      avRisk: $('cfgAvRisk').value || 'mid',
      mode: $('cfgStrategy').value === 'less' ? 'bigsmall' : $('cfgMode').value,
      strategy: $('cfgStrategy').value,
      tbLeadMs: Number($('cfgTbLead') ? $('cfgTbLead').value : 1500),
      demoMode: $('cfgDemoMode') ? $('cfgDemoMode').value === '1' : false,
      stopLoss: Number($('cfgStopLoss').value),
      stopProfit: Number($('cfgStopProfit').value),
      qxAsset: $('cfgQxAsset').value,
      qxDuration: Number($('cfgQxDuration').value) === 3 ? 3 : Math.max(5, Math.min(14400, Math.round(Number($('cfgQxDuration').value) || 60))),
      qxTimeMode: $('cfgQxTimeMode') ? ($('cfgQxTimeMode').value === 'fixed' ? 'fixed' : 'timer') : 'timer',
      qxFixedTime: $('cfgQxFixedTime') ? String($('cfgQxFixedTime').value || '').trim() : '',
      qxRisk: $('cfgQxRisk') ? ($('cfgQxRisk').value || 'normal') : 'normal',
      qxDemo: $('cfgQxDemo').value === '1'
    };
    // write-only: only send a key when the field actually holds one
    const k = ($('cfgAiKey').value || '').trim();
    if (k) s.aiKey = k;
    return s;
  }
  function pushSettings() {
    if (settingsTimer) clearTimeout(settingsTimer);
    settingsTimer = setTimeout(async () => {
      const r = await api('/api/settings', readSettings());
      // the key is stored server-side; never keep it sitting in the field
      if (r.json && r.json.ok !== false && $('cfgAiKey').value) $('cfgAiKey').value = '';
      if (r.json && r.json.ok !== false) settingsDirty = false;
    }, 260);
  }
  if ($('qxDurPresets')) {
    $('qxDurPresets').addEventListener('click', e => {
      const btn = e.target.closest ? e.target.closest('.qx-chip[data-qx-dur]') : null;
      if (!btn) return;
      const d = Number(btn.dataset.qxDur);
      if (!Number.isFinite(d) || d < 5) return;
      if ($('cfgQxCustom')) $('cfgQxCustom').value = '';
      markQxDuration(d, false);
      settingsDirty = true;
      pushSettings();
    });
  }
  if ($('cfgQxCustom')) {
    const applyCustom = (clampDisplay) => {
      const raw = Number(String($('cfgQxCustom').value || '').trim());
      if (!Number.isFinite(raw) || raw <= 0) return;
      const d = Math.max(5, Math.min(14400, Math.round(raw)));
      $('cfgQxDuration').value = String(d);
      document.querySelectorAll('#qxDurPresets .qx-chip').forEach(b => b.classList.toggle('active', Number(b.dataset.qxDur) === d));
      if ($('qxDurationState')) $('qxDurationState').textContent = 'custom ' + qxDurLabel(d);
      if (clampDisplay) {
        markQxDuration(d, false);
        if ($('cfgQxCustom')) $('cfgQxCustom').value = String(d);
      }
      settingsDirty = true;
      pushSettings();
    };
    $('cfgQxCustom').addEventListener('input', () => applyCustom(false));
    $('cfgQxCustom').addEventListener('change', () => applyCustom(true));
  }
  if ($('qxTimeModes')) {
    $('qxTimeModes').addEventListener('click', e => {
      const btn = e.target.closest ? e.target.closest('.qx-chip[data-qx-timemode]') : null;
      if (!btn) return;
      const mode = btn.dataset.qxTimemode === 'fixed' ? 'fixed' : 'timer';
      if (mode === 'fixed' && $('cfgQxFixedTime') && !String($('cfgQxFixedTime').value || '').trim()) {
        const BD = 6 * 3600 * 1000;
        const step = 5 * 60000;
        const next = Math.ceil((Date.now() + BD + 90000) / step) * step;
        const dt = new Date(next);
        $('cfgQxFixedTime').value = String(dt.getUTCHours()).padStart(2, '0') + ':' + String(dt.getUTCMinutes()).padStart(2, '0');
      }
      markQxTimeMode(mode);
      settingsDirty = true;
      pushSettings();
    });
  }
  if ($('cfgQxFixedTime')) {
    $('cfgQxFixedTime').addEventListener('input', refreshFixedNext);
    $('cfgQxFixedTime').addEventListener('change', () => {
      const v = String($('cfgQxFixedTime').value || '').trim();
      const m = /^(\d{1,2}):(\d{2})$/.exec(v);
      if (m && Number(m[1]) <= 23 && Number(m[2]) <= 59) {
        $('cfgQxFixedTime').value = String(Number(m[1])).padStart(2, '0') + ':' + m[2];
      }
      refreshFixedNext();
    });
  }
  if ($('qxRiskBtns')) {
    $('qxRiskBtns').addEventListener('click', e => {
      const btn = e.target.closest ? e.target.closest('.qx-risk-btn[data-qx-risk]') : null;
      if (!btn) return;
      markQxRisk(btn.dataset.qxRisk);
      settingsDirty = true;
      pushSettings();
    });
  }
  ['cfgAmount', 'cfgAvAmount', 'cfgMode', 'cfgStrategy', 'cfgTbLead', 'cfgDemoMode', 'cfgStopLoss', 'cfgStopProfit', 'cfgAiKey', 'cfgQxAsset', 'cfgQxDuration', 'cfgQxFixedTime', 'cfgQxDemo'].forEach(id => {
    if (!$(id)) return;
    $(id).addEventListener('input', () => { settingsDirty = true; pushSettings(); });
    $(id).addEventListener('change', () => { settingsDirty = true; pushSettings(); });
  });
  if ($('cfgDemoMode')) {
    $('cfgDemoMode').addEventListener('change', () => {
      if ($('demoBalWrap')) $('demoBalWrap').classList.toggle('hidden', $('cfgDemoMode').value !== '1');
    });
  }
  async function applyDemoBalance(v, el) {
    if (!Number.isFinite(v) || v < 0) return;
    const r = await api('/api/settings', { demoBalance: v });
    if (r.json && r.json.ok !== false) {
      if (state) {
        state.demo = Object.assign({}, state.demo || {}, { balance: Math.round(v * 100) / 100, mode: !!(state.settings && state.settings.demoMode) });
        renderState(state);
      }
      if (el) el.blur();
    }
  }
  async function applyDemoMode(on) {
    const r = await api('/api/settings', { demoMode: !!on });
    if (r.json && r.json.ok !== false && state) {
      state.settings = Object.assign({}, state.settings || {}, { demoMode: !!on });
      state.demo = Object.assign({}, state.demo || {}, { mode: !!on });
      if ($('cfgDemoMode')) $('cfgDemoMode').value = on ? '1' : '0';
      renderState(state);
    }
  }
  async function setDemoBalance() {
    const el = $('cfgDemoBalance');
    if (!el) return;
    await applyDemoBalance(Number(el.value), el);
  }
  if ($('demoSetBtn')) $('demoSetBtn').addEventListener('click', setDemoBalance);
  if ($('cfgDemoBalance')) {
    $('cfgDemoBalance').addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); setDemoBalance(); }
    });
  }
  // Demo Wallet card (top of the dashboard): edit balance + LIVE/DEMO toggle in one place
  if ($('demoBalanceSetBtn')) {
    $('demoBalanceSetBtn').addEventListener('click', () => {
      const el = $('demoBalanceInput');
      if (el) applyDemoBalance(Number(el.value), el);
    });
  }
  if ($('demoBalanceInput')) {
    $('demoBalanceInput').addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); const el = $('demoBalanceInput'); applyDemoBalance(Number(el.value), el); }
    });
  }
  if ($('demoLiveBtn')) $('demoLiveBtn').addEventListener('click', () => applyDemoMode(false));
  if ($('demoTradeBtn')) $('demoTradeBtn').addEventListener('click', () => applyDemoMode(true));
  if ($('cfgStrategy')) {
    $('cfgStrategy').addEventListener('change', () => {
      const lessSel = $('cfgStrategy').value === 'less';
      if (lessSel && $('cfgMode')) $('cfgMode').value = 'bigsmall';
      if ($('cfgMode')) {
        $('cfgMode').disabled = lessSel;
        $('cfgMode').title = lessSel ? 'Less-money strategy trades BIG/SMALL only' : '';
      }
    });
  }
  if ($('qxManualAmount')) {
    $('qxManualAmount').addEventListener('input', () => { $('qxManualAmount').dataset.touched = '1'; });
  }
  async function manualQx(side) {
    const el = $('qxManualAmount');
    const amt = Number(el ? el.value : 0);
    const msg = $('qxManualMsg');
    if (!Number.isFinite(amt) || amt < 1) { if (msg) msg.textContent = 'Stake min $1'; return; }
    if (msg) msg.textContent = 'Placing ' + (side === 'call' ? 'CALL' : 'PUT') + ' $' + amt + '…';
    for (const id of ['qxCallBtn', 'qxPutBtn']) if ($(id)) $(id).disabled = true;
    const r = await api('/api/bet', { side, amount: amt });
    if (msg) msg.textContent = (r.json && (r.json.msg || (r.json.ok ? 'Order placed' : 'Rejected'))) || 'Order failed';
    for (const id of ['qxCallBtn', 'qxPutBtn']) if ($(id)) $(id).disabled = false;
  }
  if ($('qxCallBtn')) $('qxCallBtn').addEventListener('click', () => manualQx('call'));
  if ($('qxPutBtn')) $('qxPutBtn').addEventListener('click', () => manualQx('put'));
  $('liveTalkBtn').addEventListener('click', startLiveTalk);
  $('liveTalkSend').addEventListener('click', sendLiveText);
  $('liveTalkText').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); sendLiveText(); }
  });
  $('cfgProvider').addEventListener('change', () => { settingsDirty = true; pushSettings(); });
  const AV_RISK = {
    low: { label: 'LOW', cap: 2.0 },
    mid: { label: 'MID', cap: 3.5 },
    high: { label: 'HIGH', cap: 5.0 }
  };
  function markRiskButtons(risk) {
    const r = AV_RISK[risk] ? risk : 'mid';
    $('cfgAvRisk').value = r;
    $('avRiskBtns').querySelectorAll('button[data-av-risk]').forEach(b => {
      b.classList.toggle('active', b.dataset.avRisk === r);
    });
  }
  $('avRiskBtns').addEventListener('click', e => {
    const btn = e.target.closest('button[data-av-risk]');
    if (!btn) return;
    markRiskButtons(btn.dataset.avRisk);
    settingsDirty = true;
    pushSettings();
  });

  $('startBtn').addEventListener('click', async () => {
    const body = readSettings();
    $('startBtn').disabled = true;
    const r = await api('/api/start', body);
    $('startBtn').disabled = false;
    if (!r.json.ok) hint($('transferHint'), r.json.msg || 'Could not start', 'bad');
    else hint($('transferHint'), '', '');
  });
  $('saveBtn').addEventListener('click', async () => {
    if (settingsTimer) clearTimeout(settingsTimer);
    const btn = $('saveBtn');
    btn.disabled = true;
    const body = readSettings();
    const r = await api('/api/settings', body);
    btn.disabled = false;
    if (r.json && r.json.ok !== false) {
      settingsDirty = false;
      if ($('cfgAiKey').value) $('cfgAiKey').value = '';
      const st = (r.json.settings && r.json.settings.strategy) || body.strategy;
      const label = st === 'autopilot' ? 'AI Autopilot' : (st === 'ai' ? 'AI trade' : (st === 'random' ? 'Random side' : 'Smart follow'));
      btn.textContent = 'Saved ✓';
      hint($('transferHint'), 'Saved · ' + label + ' · ' + body.amount + ' taka/round · SL ' + body.stopLoss + ' · TP ' + body.stopProfit, 'good');
      setTimeout(() => { btn.textContent = 'Save'; }, 1800);
    } else {
      hint($('transferHint'), (r.json && r.json.msg) || 'Save failed', 'bad');
    }
  });
  $('stopBtn').addEventListener('click', async () => {
    $('stopBtn').disabled = true;
    await api('/api/stop', {});
  });
  $('syncBtn').addEventListener('click', async () => {
    $('syncBtn').disabled = true;
    hint($('transferHint'), 'Moving main wallet balance to game wallet…', '');
    const r = await api('/api/sync-wallet', {});
    $('syncBtn').disabled = false;
    if (r.json.ok) hint($('transferHint'), 'Transfer complete.', 'good');
    else hint($('transferHint'), r.json.msg || 'Transfer failed', 'bad');
  });
  $('refreshBtn').addEventListener('click', async () => {
    $('refreshBtn').disabled = true;
    await api('/api/refresh', {});
    $('refreshBtn').disabled = false;
  });

  // ---------- render ----------
  function renderState(s) {
    state = s;
    if (!snapLoggedIn(s)) {
      // not logged in
      show('login');
      return;
    }
    if ($('appView').classList.contains('hidden')) show('app');

    // topbar status
    const running = s.status === 'running';
    const isAv = (s.game && s.game.provider === 'aviator') || (s.settings && s.settings.provider === 'aviator');
    const siteNow = snapSite(s);
    const bgd = siteNow === 'bgd88';
    const isQx = siteNow === 'quotex' || (s.game && s.game.provider === 'quotex') || (s.settings && s.settings.provider === 'quotex');
    const qs = s.quotex || {};
    $('statusPill').classList.toggle('running', running);
    $('statusText').textContent = running ? 'RUNNING' : 'STOPPED';

    // profile
    const p = s.profile;
    if (p) {
      const nick = p.nickName || p.userName || 'Account';
      $('profileName').textContent = nick;
      const initial = String(nick).trim().charAt(0).toUpperCase() || 'A';
      const photo = p.userPhoto ? String(p.userPhoto) : '';
      const av = $('avatar');
      if (photo) {
        av.innerHTML = '<img src="' + photo.replace(/"/g, '&quot;') + '" alt="" referrerpolicy="no-referrer">';
        const img = av.querySelector('img');
        if (img) img.addEventListener('error', () => { av.textContent = initial; });
      } else {
        av.textContent = initial;
      }
      av.title = p.userPhoto ? 'profile photo' : 'initial';
      $('profileMeta').textContent = 'ID ' + (p.userId || '—') + ' · ' + (p.userName || '') + ' · joined ' + (p.addTime || '—');
      const chips = [];
      chips.push('<span class="chip ok">UID ' + (p.userId != null ? p.userId : '—') + '</span>');
      if (bgd) {
        chips.push('<span class="chip">BGD88 · Aviator only</span>');
        chips.push('<span class="chip">Wallet SAFE_BOX · BDT</span>');
      } else if (isQx) {
        chips.push('<span class="chip">Quotex · Call/Put options</span>');
        chips.push('<span class="chip">' + (qs.demo !== false ? 'DEMO account' : 'LIVE real money') + ' · ' + esc(qs.asset || s.settings.qxAsset || 'EURUSD_otc') + '</span>');
      } else {
        chips.push('<span class="chip ' + (p.isAllowWithdraw ? 'ok' : '') + '">' + (p.isAllowWithdraw ? 'Withdraw enabled' : 'Withdraw locked') + '</span>');
        chips.push('<span class="chip">Integral ' + (p.integral != null ? p.integral : '—') + '</span>');
        chips.push('<span class="chip">Codes ' + (p.amountofCode != null ? p.amountofCode : '—') + '</span>');
        if (p.inviteCode) chips.push('<span class="chip">Invite ' + p.inviteCode + '</span>');
      }
      $('profileChips').innerHTML = chips.join('');
    }
    if (s.vip) {
      const v = s.vip;
      $('vipLabel').textContent = (v.currentName || 'VIP') + (v.nextName ? ' → ' + v.nextName : ' · max');
      let pct = 100;
      if (v.nextUpgrade && v.nextUpgrade > 0) {
        // rough progress between current level threshold and next
        pct = Math.max(0, Math.min(100, Math.round((Number(v.exp || 0) / v.nextUpgrade) * 100)));
      }
      $('vipFill').style.width = pct + '%';
      $('vipSub').textContent = 'EXP ' + Number(v.exp || 0).toLocaleString() + (v.nextUpgrade ? ' / ' + Number(v.nextUpgrade).toLocaleString() : '');
    }

    // wallets (number animation omitted: direct set for accuracy)
    const demoOn = !isQx && !isAv && !!(s.settings && s.settings.demoMode === true);
    const demoBal = s.demo ? (Number(s.demo.balance) || 0) : 0;
    $('mainBalance').textContent = isQx ? ('$' + (Number(s.wallets.main) || 0).toFixed(2)) : fmt(s.wallets.main);
    $('playBalance').textContent = isQx ? ('$' + (Number(s.wallets.play) || 0).toFixed(2)) : fmt(demoOn ? demoBal : s.wallets.play);
    const tbMode = (s.game && s.game.provider === 'tb902');
    $('playWalletSub').textContent = isQx
      ? ('Quotex ' + (qs.demo !== false ? 'Demo' : 'Live') + ' balance · $' + (Number(qs.demoBalance) || 0).toFixed(2) + ' demo / $' + (Number(qs.liveBalance) || 0).toFixed(2) + ' live')
      : (demoOn ? 'Demo balance · test only (no real bet) · editable in Execution Desk'
        : (isAv ? 'Used for Aviator bets (Spribe)' : (tbMode ? 'WinGo Original (902) wallet' : 'Used for WinGo 30s bets')));
    $('playWalletTag').textContent = isQx ? 'QUOTEX' : (isAv ? 'AVIATOR' : (demoOn ? 'DEMO' : (tbMode ? 'ORIGINAL' : 'LOTTERY')));
    $('playWalletTag').classList.toggle('demo', demoOn);
    // Demo Wallet card
    if ($('demoWalletCard')) $('demoWalletCard').classList.toggle('on', demoOn);
    if ($('demoWalletTag')) $('demoWalletTag').textContent = demoOn ? 'DEMO ON' : 'TEST · OFF';
    if ($('demoLiveBtn')) $('demoLiveBtn').classList.toggle('active', !demoOn);
    if ($('demoTradeBtn')) $('demoTradeBtn').classList.toggle('active', demoOn);
    if ($('demoBalanceInput') && document.activeElement !== $('demoBalanceInput')) $('demoBalanceInput').value = demoBal;
    if ($('demoWalletSub')) {
      const dTrades = (s.trades || []).filter(t => t && t.demo && (t.status === 'won' || t.status === 'lost'));
      const dWins = dTrades.filter(t => t.status === 'won').length;
      const dLoss = dTrades.length - dWins;
      const dAcc = dTrades.length ? Math.round((dWins / dTrades.length) * 100) : 0;
      $('demoWalletSub').textContent = demoOn
        ? ('Demo trade ' + dWins + 'W/' + dLoss + 'L · accuracy ' + dAcc + '% · test only, real bet jay na')
        : 'Balance edit koro · DEMO TRADE select koro · real bet jay na';
    }
    $('syncBtn').disabled = tbMode || bgd || isQx || demoOn;
    $('syncBtn').title = bgd ? 'BGD88 has one SAFE_BOX wallet — top up there directly'
      : (isQx ? 'Quotex demo/live wallet switches with the Quotex Account setting' : (demoOn ? 'Demo mode is on — the demo balance is edited in Execution Desk' : (tbMode ? 'Original WinGo is funded inside HGNICE — use the site wallet transfer' : '')));

    // show the right execution fields for the chosen market
    document.querySelectorAll('.wg-field').forEach(el => el.classList.toggle('hidden', isAv || isQx));
    const wrapDemo = settingsDirty && $('cfgDemoMode') ? $('cfgDemoMode').value === '1' : !!(s.settings && s.settings.demoMode === true);
    if ($('demoBalWrap')) $('demoBalWrap').classList.toggle('hidden', isAv || isQx || !wrapDemo);
    if ($('cfgDemoBalance') && document.activeElement !== $('cfgDemoBalance')) $('cfgDemoBalance').value = demoBal;
    document.querySelectorAll('.av-field').forEach(el => el.classList.toggle('hidden', !isAv));
    document.querySelectorAll('.qx-field').forEach(el => el.classList.toggle('hidden', !isQx));
    if ($('stakeLabel')) $('stakeLabel').textContent = isQx ? 'Base Stake ($)' : 'Base Stake (৳)';
    const provLabel = $('cfgProvider').closest('label');
    if (provLabel) provLabel.classList.toggle('hidden', bgd || isQx);

    // settings — don't overwrite while user is typing
    if (!settingsDirty) {
      const pv = bgd ? 'aviator' : (isQx ? 'quotex' : (s.settings.provider === 'aviator' ? 'aviator' : (s.settings.provider === 'tb902' ? 'tb902' : ((s.settings.provider === 'amarclub' || siteNow === 'amarclub') ? 'amarclub' : 'ar'))));
      $('cfgProvider').value = pv;
      $('cfgAmount').value = s.settings.amount;
      $('cfgAvAmount').value = s.settings.avAmount != null ? s.settings.avAmount : 10;
      markRiskButtons(s.settings.avRisk || 'mid');
      const stratVal = s.settings.strategy || 'smart';
      $('cfgStrategy').value = stratVal;
      $('cfgMode').value = stratVal === 'less' ? 'bigsmall' : s.settings.mode;
      $('cfgMode').disabled = stratVal === 'less';
      $('cfgMode').title = stratVal === 'less' ? 'Less-money strategy trades BIG/SMALL only' : '';
      if ($('cfgTbLead')) {
        const lead = String(Math.round(Number(s.settings.tbLeadMs) || 1500));
        const hasOpt = Array.from($('cfgTbLead').options).some(o => o.value === lead);
        $('cfgTbLead').value = hasOpt ? lead : '1500';
      }
      if ($('cfgDemoMode')) $('cfgDemoMode').value = s.settings.demoMode === true ? '1' : '0';
      $('cfgStopLoss').value = s.settings.stopLoss;
      $('cfgStopProfit').value = s.settings.stopProfit;
      const qxAssetEl = $('cfgQxAsset');
      const wantAsset = s.settings.qxAsset || qs.asset || 'EURUSD_otc';
      if (qxAssetEl) qxAssetEl.value = wantAsset;
      if ($('cfgQxFixedTime') && document.activeElement !== $('cfgQxFixedTime')) {
        $('cfgQxFixedTime').value = s.settings.qxFixedTime || '';
      }
      if ($('cfgQxDuration')) markQxDuration(s.settings.qxDuration != null ? s.settings.qxDuration : 60);
      if ($('cfgQxTimeMode')) markQxTimeMode(s.settings.qxTimeMode === 'fixed' ? 'fixed' : 'timer');
      if ($('cfgQxRisk')) markQxRisk(qxRiskKey(qs, s.settings));
      if ($('cfgQxDemo')) $('cfgQxDemo').value = s.settings.qxDemo === false ? '0' : '1';
      if ($('qxManualAmount') && !$('qxManualAmount').dataset.touched && document.activeElement !== $('qxManualAmount')) {
        $('qxManualAmount').value = Number(s.settings.amount) || 10;
      }
    }
    const ai = s.ai || {};
    $('aiKeyState').textContent = ai.hasKey ? ('saved · ' + (ai.model || 'gemini')) : 'not saved';
    const famTxt = s.settings.mode === 'color' ? 'RED / GREEN' : 'BIG / SMALL';
    const stratRaw = s.settings.strategy || 'smart';
    const stratTxt = stratRaw === 'autopilot' ? 'AI AUTOPILOT'
      : (stratRaw === 'ai' ? 'AI · GEMINI' : (stratRaw === 'smart' ? 'SMART FOLLOW' : (stratRaw === 'less' ? 'LESS MONEY' : 'RANDOM SIDE')));
    const avSettingsRisk = AV_RISK[s.settings.avRisk] ? s.settings.avRisk : 'mid';
    const qxRiskNow = qxRiskKey(qs, s.settings);
    const qxExpNow = qxExpText(qs, s.settings);
    $('modePill').textContent = isQx
      ? ('QUOTEX · ' + qs.asset + ' · ' + (stratRaw === 'autopilot' ? 'AI AUTO' : qxExpNow) + ' · ' + (qs.demo !== false ? 'DEMO' : 'LIVE') + ' · ' + stratTxt)
      : (isAv
        ? ('AVIATOR · SMART ' + AV_RISK[avSettingsRisk].label + ' (≤' + AV_RISK[avSettingsRisk].cap.toFixed(2) + 'x) · ৳' + Number(s.settings.avAmount || 10))
        : (stratTxt + ' · ' + famTxt + (demoOn ? ' · DEMO' : '')));

    // active game + connection state
    const g = s.game || {};
    const gameShort = g.short || 'WinGo';
    $('gameSub').textContent = isQx
      ? ('Quotex · ' + (qs.asset || 'EURUSD_otc') + ' · ' + (stratRaw === 'autopilot' ? 'AI Autopilot (market + expiry auto)' : qxExpNow) + ' · ' + (qs.demo !== false ? 'DEMO' : 'LIVE'))
      : (isAv ? ('Aviator · ' + siteLabel(g.site) + ' · Spribe')
        : (gameShort + (g.provider === 'tb902' ? ' · Original' : (g.provider === 'dkwin' ? ' · DK Win' : (g.provider === 'amarclub' ? ' · AmarClub' : ' · BDT Game')))));
    $('walletSiteTag').textContent = isQx ? 'QUOTEX' : (g.site === 'bgd88' ? 'BGD88' : ((g.site === 'dkwin' || g.provider === 'dkwin') ? 'DK WIN' : ((g.site === 'amarclub' || g.provider === 'amarclub') ? 'AMARCLUB' : 'HGNICE')));
    $('gameResultPill').textContent = isQx ? 'CALL / PUT' : gameShort;
    $('switchMarketBtn').textContent = 'Market: ' + (isQx ? 'Quotex' : (g.provider === 'tb902' ? 'WinGo 902' : (isAv ? 'Aviator' : 'WinGo 30s')));
    $('switchMarketBtn').classList.toggle('hidden', bgd || isQx);
    if ($('motoBtn')) $('motoBtn').classList.toggle('hidden', (g.site || 'ar') !== 'ar');
    if ($('goalBtn')) $('goalBtn').classList.toggle('hidden', (g.site || 'ar') !== 'ar');
    if ($('goalWaveBtn')) $('goalWaveBtn').classList.toggle('hidden', (g.site || 'ar') !== 'ar');
    const conn = $('connPill');
    if (g.provider === 'ar' || g.provider === 'dkwin' || g.provider === 'amarclub') { conn.textContent = 'API'; conn.className = 'pill live'; }
    else if (g.ready) { conn.textContent = 'LIVE'; conn.className = 'pill live'; }
    else if (g.connected) { conn.textContent = 'JOINING'; conn.className = 'pill warn'; }
    else { conn.textContent = 'OFFLINE'; conn.className = 'pill warn'; }
    $('startBtn').disabled = running;
    $('stopBtn').disabled = !running;
    $('stopReasonLine').textContent = !running && s.stopReason ? 'Last stop: ' + ({
      manual: 'stopped by you', stop_loss: 'stop loss reached', take_profit: 'stop profit reached',
      one_shot: 'single direct trade placed — auto bot off',
      insufficient_balance: 'insufficient game wallet balance', login_failed: 'login failed',
      session_expired: 'site session expired — website e abar login koro'
    }[s.stopReason] || s.stopReason) : (running ? (isQx
      ? 'Quotex ' + (qs.asset || 'EURUSD_otc') + ' · ' + (stratRaw === 'autopilot' ? 'AI Autopilot (market/expiry/side/stake auto)' : qxExpNow) + ' · ' + (qs.demo !== false ? 'DEMO' : 'LIVE') +
        ' · ' + (stratRaw === 'autopilot' ? 'AI ' + qxRiskLabel(qxRiskNow) + ' risk (' + qxRiskNote(qxRiskNow) + ')' : (stratRaw === 'ai' ? 'AI trade · ' + qxRiskLabel(qxRiskNow) + ' risk (' + qxRiskNote(qxRiskNow) + ')' : (stratRaw === 'random' ? 'random CALL/PUT every expiry' : 'smart follow last candle direction'))) + ' · SL $' + Number(s.settings.stopLoss || 0).toFixed(2) + ' · TP $' + Number(s.settings.stopProfit || 0).toFixed(2)
      : (isAv
        ? 'Aviator Smart Trade · ' + AV_RISK[avSettingsRisk].label + ' risk (dynamic cashout under ' + AV_RISK[avSettingsRisk].cap.toFixed(2) + 'x) · ৳' + Number(s.settings.avAmount || 10) + ' every round · engine enforces SL/TP'
        : (stratRaw === 'ai'
          ? 'AI trade · Gemini reads the draws, balance and risk limits, skips weak rounds · engine enforces SL/TP · ' + gameShort
          : (stratRaw === 'less'
            ? 'One bet per round · BIG/SMALL only · LESS money side at final call (' + ((Number(s.settings.tbLeadMs) || 1500) / 1000) + 's before close) · loss double 1x → 2x → 4x → 8x → 16x → 32x · ' + gameShort
            : (stratRaw === 'random'
              ? 'One bet per round · fully random side every round (no zigzag guard) · double stake 1x → 2x → 4x → 8x → 16x → 32x → 64x · ' + gameShort
              : 'One bet per round · follow last result · double stake 1x → 2x → 4x → 8x → 16x → zigzag guard (trend confirm or 5 min) → 32x → 64x · ' + gameShort))))) : '');

    // smart strip: phase + next stake
    const sm = s.smart || {};
    const stripEl = $('smartStrip');
    if (isAv) {
      const av = s.aviator || {};
      const rp = AV_RISK[avSettingsRisk];
      stripEl.className = 'smart-strip follow';
      const act = av.activeBet;
      const planTxt = av.plannedTarget ? '<b>' + Number(av.plannedTarget).toFixed(2) + 'x</b>' : '—';
      let stateTxt;
      if (act && act.cashed) stateTxt = '<b>cashed out</b>';
      else if (act) stateTxt = 'bet live · ' + Number(av.multiplier || 1).toFixed(2) + 'x';
      else if (av.stage === 1 && running) stateTxt = '<b>betting open</b> · plan ' + planTxt;
      else if (av.stage === 2 && running) stateTxt = 'flying · plan ' + planTxt;
      else stateTxt = running ? 'waiting next round' : 'press Start auto-trade to begin';
      stripEl.innerHTML = '<span class="tag">SMART TRADE · ' + rp.label + '</span><span>' +
        'Stake <b>৳' + Number(s.settings.avAmount || 10) + '</b> · cap <b>≤' + rp.cap.toFixed(2) + 'x</b> · this round plan ' + planTxt + ' · ' + stateTxt +
        ' · balance ' + fmt(av.balance != null ? av.balance : s.wallets.play) + '</span>';
    } else if (isQx && stratRaw !== 'ai' && stratRaw !== 'autopilot') {
      stripEl.className = 'smart-strip follow';
      stripEl.innerHTML = '<span class="tag">QUOTEX</span><span>' +
        '<b>' + esc(qs.asset || s.settings.qxAsset || 'EURUSD_otc') + '</b> · ' + qxExpNow +
        ' · ' + (qs.demo !== false ? 'DEMO' : 'LIVE') + ' · price <b>' + Number(qs.price || 0).toFixed(5) + '</b> · payout ' + Math.round(Number(qs.payout || 0)) + '%' +
        ' · ' + (stratRaw === 'random' ? 'random CALL/PUT each expiry' : (stratRaw === 'smart' ? 'smart follow last candle · loss double ladder 1x→2x→4x→8x' : 'smart follow last candle direction')) +
        (qs.lastError ? ' · last error: ' + esc(qs.lastError) : '') + '</span>';
    } else if (stratRaw === 'ai' || stratRaw === 'autopilot') {
      const isAuto = stratRaw === 'autopilot';
      const errTxt = ai.lastError ? ' · last error: ' + esc(ai.lastError) : '';
      const lossTxt = sm.lossStreak > 0 ? ' · ' + sm.lossStreak + ' loss' + (sm.lossStreak > 1 ? 'es' : '') + ' in a row' : '';
      const chopSince = isAuto ? 0 : Number((s.session && s.session.chopSince) || 0);
      const chopSecs = chopSince ? Math.max(0, Math.round((90000 - (Date.now() - chopSince)) / 1000)) : 0;
      let body;
      if (!isAuto && chopSince) {
        stripEl.className = 'smart-strip analyze';
        body = '<b>Standing aside — choppy market</b> · ' + (isQx ? 'candles alternating with no trend' : 'sides alternating with no trend') + ', so no bet against the pattern. ' +
          'Resumes when a direction repeats twice or in <b>' + chopSecs + 's</b>' + lossTxt;
      } else if (!ai.hasKey) {
        stripEl.className = 'smart-strip analyze';
        body = '<b>Gemini key missing</b> — paste your API key below, it stays on this server.';
      } else if (ai.last && ai.last.ok !== false) {
        stripEl.className = 'smart-strip follow';
        const side = String(ai.last.side || '').toUpperCase();
        const amt = Number(ai.last.amount) > 0 ? (isQx ? ' $' : ' ৳') + Number(ai.last.amount).toFixed(2) : '';
        body = '<b>Gemini' + (side ? ' → ' + esc(side) + amt : ' → SKIP') + '</b> · ' + Math.round((Number(ai.last.confidence) || 0) * 100) +
          '% · ' + esc(ai.last.reason || '') + ' · ' + esc(ai.model || '') + ' · calls ' + Number(ai.calls || 0) + errTxt + lossTxt +
          (ai.last.say ? '<span class="ai-say">VOICE · ' + esc(ai.last.say) + '</span>' : '');
      } else {
        stripEl.className = 'smart-strip analyze';
        body = 'Gemini armed · waiting for the first decision · calls ' + Number(ai.calls || 0) + errTxt + lossTxt;
      }
      const autoTxt = isAuto && qs.auto && qs.auto.last
        ? ('AI Autopilot · market ' + esc(qs.auto.last.asset || '') + ' · ' + qxDurLabel(qs.auto.last.duration || 0) + ' · $' + Number(qs.auto.last.amount || 0).toFixed(2) + ' · ')
        : '';
      stripEl.innerHTML = '<span class="tag">' + (chopSince ? 'AI WAIT' : (isAuto ? 'AI AUTOPILOT' : 'GEMINI AI')) + '</span><span>' + autoTxt + body + '</span>';
    } else if (sm.phase === 'ANALYZING') {
      const famTxt = s.settings.mode === 'color' ? 'GREEN GREEN or RED RED' : 'BIG BIG or SMALL SMALL';
      stripEl.className = 'smart-strip analyze';
      const remainMin = sm.guardRemainMs > 0 ? Math.ceil(sm.guardRemainMs / 60000) : 0;
      const waitTxt = remainMin > 0 ? ' or auto-resumes in <b>' + remainMin + ' min</b>' : ' or after 5 min';
      stripEl.innerHTML = '<span class="tag">ZIGZAG GUARD</span><span><b>Paused</b> after ' + (sm.lossStreak || 5) + ' losses in a row. Waiting for two identical results (' + famTxt + ') to confirm the trend' + waitTxt + ', then resumes at <b>' + Number(sm.nextMultiplier || 32) + 'x</b> (' + fmt(sm.nextAmount != null ? sm.nextAmount : Number(s.settings.amount) * 32) + ') — no reset to 1x.</span>';
    } else {
      stripEl.className = 'smart-strip follow';
      const mul = Number(sm.nextMultiplier || 1);
      const mulCls = mul >= 8 ? 'x4' : (mul === 4 ? 'x3' : (mul === 2 ? 'x2' : ''));
      const ladQx = Array.isArray(sm.ladder) ? sm.ladder.join(' → ') : '1x → 2x → 4x → 8x → 16x → 32x → 64x';
      const phaseTxt = (s.settings.strategy || 'smart') === 'smart'
        ? (isQx ? 'follow last candle · loss double ladder ' + ladQx : 'follow last result')
        : ((s.settings.strategy || '') === 'less'
          ? 'BIG/SMALL only · less-money side · last moment before close (' + ((Number(s.settings.tbLeadMs) || 1500) / 1000) + 's) · 2x after loss'
          : 'fully random every round · no guard');
      const lad = Array.isArray(sm.ladder) ? sm.ladder.join(' → ') : '1x → 2x → 4x → 8x → 16x → 32x → 64x';
      stripEl.innerHTML = '<span class="tag">' + (running ? ((s.settings.strategy || '') === 'less' ? 'LESS MONEY' : 'FOLLOWING') : 'READY') + '</span><span>Next bet: <b class="' + mulCls + '">' + mul + 'x · ' + fmt(sm.nextAmount != null ? sm.nextAmount : s.settings.amount) + '</b> (' + phaseTxt + ')' +
        (sm.lossStreak > 0 ? ' · consecutive losses: ' + sm.lossStreak + ' · ladder ' + lad : '') + '</span>';
    }

    // session
    const ses = s.session || {};
    $('sessionIdPill').textContent = ses.id ? '#' + String(ses.id).slice(0, 6) : 'no session';
    if (ses.id && ses.id !== lastSessionId) {
      // new session started -> force settings refresh
      lastSessionId = ses.id;
      settingsDirty = false;
    }
    const pnl = Number(ses.pnl || 0);
    const pnlEl = $('statPnl');
    pnlEl.textContent = (pnl > 0 ? '+' : '') + fmt(pnl);
    pnlEl.classList.toggle('good', pnl > 0);
    pnlEl.classList.toggle('bad', pnl < 0);
    $('statRounds').textContent = ses.rounds || 0;
    $('statWL').textContent = (ses.wins || 0) + ' / ' + (ses.losses || 0);
    const rate = ses.rounds ? Math.round(((ses.wins || 0) / ses.rounds) * 100) + '%' : '—';
    $('statRate').textContent = rate;
    $('statStaked').textContent = fmt(ses.staked || 0);
    const streak = Number(ses.streak || 0);
    $('statStreak').textContent = streak > 0 ? streak + 'W' : (streak < 0 ? Math.abs(streak) + 'L' : '—');

    // P&L bar: range = [-SL, +TP]
    const sl = Number(s.settings.stopLoss || 0);
    const tp = Number(s.settings.stopProfit || 0);
    $('slLabel').textContent = 'SL -' + fmt(sl);
    $('tpLabel').textContent = 'TP +' + fmt(tp);
    let pos = 50;
    if (sl > 0 && tp > 0) pos = 50 + (Math.max(-sl, Math.min(tp, pnl)) / (sl + tp)) * 100;
    else if (sl > 0) pos = pnl <= 0 ? 50 + (Math.max(-sl, pnl) / sl) * 50 : 100;
    else if (tp > 0) pos = pnl >= 0 ? 50 + (Math.min(tp, pnl) / tp) * 50 : 0;
    $('clBar').style.left = Math.max(0, Math.min(100, pos)) + '%';

    // countdown (WinGo) or live multiplier (Aviator)
    const cur = s.current || {};
    const phaseEl = $('phasePill');
    const ring = $('ringFill');
    if (isAv) {
      const av = s.aviator || {};
      const rp = AV_RISK[avSettingsRisk];
      const mult = Number(av.multiplier || 1);
      const tgt = Number(av.plannedTarget || av.plannedRisk && (AV_RISK[av.plannedRisk] || rp).cap || rp.cap);
      const stage = av.stageName || 'WAITING';
      const lr = av.lastRound;
      const crashed = stage === 'WAITING' && lr && !lr.won;
      $('issueNumber').textContent = av.roundId ? ('Aviator #' + String(av.roundId).slice(-6)) : 'Aviator';
      phaseEl.textContent = stage;
      phaseEl.classList.toggle('live', stage === 'BETTING' || stage === 'FLYING');
      phaseEl.classList.toggle('warn', stage === 'WAITING');
      const remEl = $('remainSec');
      if (stage === 'FLYING') {
        remEl.textContent = mult.toFixed(2) + 'x';
        remEl.classList.remove('crashed');
        $('ringUnit').textContent = av.plannedTarget ? ('plan ' + Number(av.plannedTarget).toFixed(2) + 'x') : 'flying';
        const p = Math.max(0, Math.min(1, mult / Math.max(tgt, 1.01)));
        ring.style.strokeDashoffset = String(326.7 * (1 - p));
      } else if (stage === 'BETTING') {
        remEl.textContent = av.plannedTarget != null ? Number(av.plannedTarget).toFixed(2) + 'x' : '--';
        remEl.classList.remove('crashed');
        $('ringUnit').textContent = 'betting · ' + Math.max(0, Math.ceil((av.timeLeft || 0) / 1000)) + 's';
        const p = Math.max(0, Math.min(1, mult / Math.max(tgt, 1.01)));
        ring.style.strokeDashoffset = String(326.7 * (1 - p));
      } else {
        remEl.textContent = 'WAIT';
        remEl.classList.remove('crashed');
        $('ringUnit').textContent = 'next round';
        ring.style.strokeDashoffset = String(326.7);
      }
      // keep the ring text inside the 110px circle: long multipliers shrink
      const len = String(remEl.textContent || '').length;
      remEl.style.fontSize = (stage === 'WAITING') ? '15px' : (len >= 6 ? '16px' : (len >= 5 ? '19px' : ''));
      ring.classList.toggle('locked', stage === 'BETTING');
      ring.classList.toggle('drawing', stage === 'FLYING');
      ring.classList.toggle('crash', !!crashed);
    } else {
      $('issueNumber').textContent = cur.issueNumber || '—';
      const remainMs = cur.endTime ? Math.max(0, cur.endTime - Date.now()) : 0;
      const remain = Math.max(0, Math.ceil(remainMs / 1000));
      $('remainSec').textContent = remain ? String(remain).padStart(2, '0') : '--';
      $('remainSec').classList.remove('crashed');
      $('remainSec').style.fontSize = '';
      $('ringUnit').textContent = 'sec left';
      const phase = cur.phase || 'WAITING';
      phaseEl.textContent = phase;
      phaseEl.classList.toggle('live', phase === 'BETTING');
      phaseEl.classList.toggle('warn', phase === 'LOCKED');
      const frac = cur.endTime && cur.startTime ? Math.max(0, Math.min(1, remainMs / (cur.endTime - cur.startTime))) : 0;
      ring.style.strokeDashoffset = String(326.7 * (1 - frac));
      ring.classList.toggle('locked', phase === 'LOCKED');
      ring.classList.toggle('drawing', phase === 'DRAWING');
    }

    // last result strip
    const lastRes = isAv ? null : (s.results || [])[0];
    if (isAv) {
      const av = s.aviator || {};
      const lr = av.lastRound;
      const histTop = (Array.isArray(av.history) && av.history[0]) || null;
      if (lr) {
        $('lastResultStrip').innerHTML = '<span class="round-label" style="text-transform:none">Last</span> <b>' +
          (lr.won ? 'cashed ' + Number(lr.multiplier || 0).toFixed(2) + 'x' : 'crashed ' + Number(lr.crashX || 0).toFixed(2) + 'x') +
          '</b> · ' + (lr.won ? '+' : '') + fmt(lr.pnl || 0);
      } else if (histTop) {
        $('lastResultStrip').innerHTML = '<span class="round-label" style="text-transform:none">Last round</span> <b>' +
          Number(histTop.maxMultiplier || 0).toFixed(2) + 'x</b>';
      } else {
        $('lastResultStrip').innerHTML = '<span>Waiting for first Aviator round…</span>';
      }
    } else if (lastRes) {
      const col = String(lastRes.color || '').toLowerCase();
      const numCls = col.includes('violet') ? 'n-violet' : (col.includes('red') ? 'n-red' : 'n-green');
      const num = lastRes.number != null ? lastRes.number : '?';
      const big = parseInt(num, 10) >= 5;
      $('lastResultStrip').innerHTML = '<span class="round-label" style="text-transform:none">Latest</span>' +
        '<span class="num-ball ' + numCls + '">' + num + '</span>' +
        '<span>#' + String(lastRes.issueNumber || '').slice(-4) + ' · <b>' + (big ? 'Big' : 'Small') + '</b> · <b>' + String(lastRes.color || '—').split(',').join(' + ') + '</b></span>';
    } else {
      $('lastResultStrip').innerHTML = '<span>Waiting for first settled draw…</span>';
    }

    // results list
    const rl = $('resultList');
    const list = isAv ? [] : (s.results || []).slice(0, 15);
    if (isAv) {
      const av = s.aviator || {};
      const hist = Array.isArray(av.history) ? av.history.slice(0, 15) : [];
      const rp = AV_RISK[avSettingsRisk];
      if (hist.length) {
        rl.innerHTML = hist.map(x => {
          const m = Number(x.maxMultiplier || 0);
          const hit = x.won !== undefined ? !!x.won : (m >= Number(x.target || rp.cap));
          const tgtTxt = x.target ? ('tgt ' + Number(x.target).toFixed(2) + 'x') : ('cap ' + rp.cap.toFixed(2) + 'x');
          return '<div class="res-item"><div class="res-issue">…' + String(x.roundId || '').slice(-5) + '</div>' +
            '<div class="res-mult ' + (hit ? 'hit' : 'miss') + '" title="' + tgtTxt + '">' + m.toFixed(2) + 'x</div>' +
            '<div class="res-tags"><div class="res-tag ' + (hit ? 'green' : 'red') + '">' + (x.won === undefined ? tgtTxt.toUpperCase() : (hit ? 'CASHED OUT' : 'CRASHED')) + '</div></div></div>';
        }).join('');
      } else {
        rl.innerHTML = '<div class="empty" style="grid-column:1/-1">No Aviator rounds loaded yet.</div>';
      }
    } else if (list.length) {
      rl.innerHTML = list.map(x => {
        const col = String(x.color || '').toLowerCase();
        const cls = col.includes('violet') ? 'n-violet' : (col.includes('red') ? 'n-red' : 'n-green');
        const num = x.number != null ? x.number : '?';
        const big = parseInt(num, 10) >= 5;
        const nNum = parseInt(num, 10);
        const colTag = Number.isFinite(nNum) ? (nNum % 2 === 0 ? 'RED' : 'GREEN') : (col.includes('green') ? 'GREEN' : 'RED');
        return '<div class="res-item"><div class="res-issue">…' + shortIssue(x.issueNumber) + '</div>' +
          '<div class="res-ball ' + cls + '">' + num + '</div>' +
          '<div class="res-tags"><div class="res-tag ' + (big ? 'big' : 'small') + '">' + (big ? 'BIG' : 'SMALL') + '</div>' +
          '<div class="res-tag ' + colTag.toLowerCase() + '">' + colTag + '</div></div></div>';
      }).join('');
    } else {
      rl.innerHTML = '<div class="empty" style="grid-column:1/-1">No draws loaded yet.</div>';
    }

    // trades
    const trades = s.trades || [];
    $('tradesCount').textContent = trades.length + (trades.length === 1 ? ' trade' : ' trades');
    const tl = $('tradesList');
    if (trades.length) {
      tl.innerHTML = trades.slice(0, 60).map(t => {
        const sideCls = 'side-' + String(t.side || '').toUpperCase();
        const numTxt = t.number != null ? ' · result ' + t.number + (t.color ? ' ' + t.color : '') : '';
        const pnlCls = t.status === 'won' ? 'good' : (t.status === 'lost' ? 'bad' : '');
        const pnlTxt = t.status === 'pending' ? '…' : (t.status === 'error' ? '—' : signed(t.pnl));
        const stateTxt = t.status === 'pending' ? 'pending' : (t.status === 'won' ? 'win' : (t.status === 'lost' ? 'loss' : t.status));
        return '<div class="trade ' + t.status + '">' +
          '<div class="trade-side ' + sideCls + '">' + (t.label || t.side || '—') + '</div>' +
          '<div class="trade-mid"><div class="trade-title">' + (t.demo ? '<span class="trade-demo">DEMO</span> ' : '') + '#' + String(t.issueNumber || '').slice(-4) + ' · ' + fmt(t.amount) + (t.multiplier > 1 ? ' · ' + t.multiplier + 'x' : '') + numTxt + '</div>' +
          '<div class="trade-sub">' + timeStr(t.placedAt) + (t.demo ? ' · simulated' : (t.orderNo ? ' · ' + String(t.orderNo).slice(-8) : '')) + '</div></div>' +
          '<div class="trade-right"><div class="trade-pnl ' + pnlCls + '">' + pnlTxt + '</div><div class="trade-state">' + stateTxt + '</div></div></div>';
      }).join('');
    } else {
      tl.innerHTML = '<div class="empty">No bets placed in this session yet. Press Start auto-trade to begin.</div>';
    }

    // logs
    const ll = $('logsList');
    const logs = s.logs || [];
    if (logs.length) {
      ll.innerHTML = logs.map(l => '<div class="log"><time>' + timeStr(l.t) + '</time><span class="lv lv-' + l.level + '">' + l.level + '</span><span>' + escapeHtml(l.msg) + '</span></div>').join('');
    } else {
      ll.innerHTML = '<div class="empty">No engine activity yet.</div>';
    }

    // session-bound settings input lock state
    if (running) { /* keep editable: server logs changes live */ }

    // WinGo 902 live crowd totals: BIG/SMALL + GREEN/VIOLET/RED money and player counts
    const totalsEl = $('tbTotals');
    if (totalsEl) {
      const isTb = !!(s.game && s.game.provider === 'tb902');
      const tot = (isTb && s.game.ready && s.game.totals) ? s.game.totals : null;
      totalsEl.classList.toggle('hidden', !(isTb && s.game.ready));
      if (tot) {
        const shortMoney = v => {
          const n = Number(v) || 0;
          if (Math.abs(n) >= 1000000) return (n / 1000000).toFixed(2) + 'M';
          if (Math.abs(n) >= 1000) return (n / 1000).toFixed(2) + 'K';
          return String(Math.round(n * 100) / 100);
        };
        const setCard = (key, val) => {
          const amtEl = $('tb' + key + 'Amt');
          const plEl = $('tb' + key + 'Players');
          if (amtEl) amtEl.textContent = shortMoney(val && val.amount);
          if (plEl) plEl.textContent = String((val && val.players) || 0);
        };
        setCard('Green', tot.green); setCard('Violet', tot.violet); setCard('Red', tot.red);
        setCard('Big', tot.big); setCard('Small', tot.small);
        if ($('tbTotalLine')) $('tbTotalLine').textContent = '৳' + shortMoney(tot.totalAmount) + ' · ' + (tot.totalPlayers || 0) + ' players';
        const gA = tot.green ? Number(tot.green.amount) || 0 : 0;
        const rA = tot.red ? Number(tot.red.amount) || 0 : 0;
        const bA = tot.big ? Number(tot.big.amount) || 0 : 0;
        const sA = tot.small ? Number(tot.small.amount) || 0 : 0;
        const colorLess = gA !== rA ? (gA < rA ? 'Green' : 'Red') : '';
        const bsLess = bA !== sA ? (bA < sA ? 'Big' : 'Small') : '';
        const stratLess = (s.settings && s.settings.strategy) === 'less';
        ['Green', 'Violet', 'Red', 'Big', 'Small'].forEach(k => {
          const card = $('tbCard' + k);
          if (card) card.classList.toggle('less', stratLess ? (k === bsLess) : (k === colorLess || k === bsLess));
        });
        if ($('tbLessNote')) {
          const mode = stratLess ? 'bigsmall' : ((s.settings && s.settings.mode) === 'color' ? 'color' : 'bigsmall');
          const lessLbl = mode === 'color' ? colorLess : bsLess;
          $('tbLessNote').textContent = (stratLess ? 'Less-money strategy · BIG/SMALL only · final-call side: ' : 'Less money: ') +
            (lessLbl ? lessLbl.toUpperCase() : 'tie') + (stratLess ? ' (waits till last moment)' : '');
        }
      }
    }

    $('liveMarketPanel').classList.toggle('hidden', isAv || isQx);
    $('avPanel').classList.toggle('hidden', !isAv);
    if ($('qxDesk')) {
      $('qxDesk').classList.toggle('hidden', !isQx);
      if (isQx) { renderQxPanel(s); renderQxMarkets(s); }
    }
    if (isAv) renderAviator(s, running);
    else if (!isQx) renderLiveMarket(s, running);
  }

  // ---------- Quotex markets side list ----------
  const QX_FALLBACK_UI = [
    { symbol: 'EURUSD_otc', name: 'EUR/USD (OTC)', category: 'currency', payout: 0, otc: true },
    { symbol: 'GBPUSD_otc', name: 'GBP/USD (OTC)', category: 'currency', payout: 0, otc: true },
    { symbol: 'USDJPY_otc', name: 'USD/JPY (OTC)', category: 'currency', payout: 0, otc: true },
    { symbol: 'AUDUSD_otc', name: 'AUD/USD (OTC)', category: 'currency', payout: 0, otc: true },
    { symbol: 'USDCAD_otc', name: 'USD/CAD (OTC)', category: 'currency', payout: 0, otc: true },
    { symbol: 'NZDUSD_otc', name: 'NZD/USD (OTC)', category: 'currency', payout: 0, otc: true },
    { symbol: 'EURGBP_otc', name: 'EUR/GBP (OTC)', category: 'currency', payout: 0, otc: true },
    { symbol: 'BTCUSD_otc', name: 'BTC/USD (OTC)', category: 'cryptocurrency', payout: 0, otc: true }
  ];
  let qxSearch = '';
  let qxFilter = 'all';
  let qxMktSig = '';
  function qxMktList(s) {
    const ins = (s.quotex && Array.isArray(s.quotex.instruments) && s.quotex.instruments.length)
      ? s.quotex.instruments : QX_FALLBACK_UI;
    return ins.slice().sort((a, b) => {
      // open markets first so closed rows never hide the tradable ones
      if ((a.active === false) !== (b.active === false)) return a.active === false ? 1 : -1;
      if (!!b.otc !== !!a.otc) return b.otc ? 1 : -1;
      if ((b.payout || 0) !== (a.payout || 0)) return (b.payout || 0) - (a.payout || 0);
      return String(a.name || a.symbol).localeCompare(String(b.name || b.symbol));
    });
  }
  function qxSelected(s) {
    return (s && s.settings && s.settings.qxAsset) || (s && s.quotex && s.quotex.asset) || $('cfgQxAsset').value || 'EURUSD_otc';
  }
  function syncQxAssetLabels(s) {
    const sym = qxSelected(s);
    const list = qxMktList(s || {});
    const item = list.find(x => x.symbol === sym);
    if ($('cfgQxAsset')) $('cfgQxAsset').value = sym;
    if ($('cfgQxAssetLabel')) $('cfgQxAssetLabel').textContent = item ? item.name : sym;
    if ($('cfgQxAssetCode')) $('cfgQxAssetCode').textContent = sym;
    return { sym, list };
  }
  function setQxAsset(sym) {
    if (!sym) return;
    if ($('cfgQxAsset')) $('cfgQxAsset').value = sym;
    const cur = state || {};
    if (!cur.settings) cur.settings = {};
    cur.settings.qxAsset = sym;
    syncQxAssetLabels(cur);
    settingsDirty = true;
    pushSettings();
    renderQxMarkets(cur);
    if (typeof renderState === 'function') {
      // update the live desk header right away while the server confirms
      if ($('qxAssetLine')) $('qxAssetLine').textContent = sym + ' · ' + qxExpText(cur.quotex, cur.settings);
    }
  }
  function renderQxMarkets(s) {
    const listEl = $('qxMarketList');
    if (!listEl) return;
    const { sym, list } = syncQxAssetLabels(s);
    const q = qxSearch;
    let pool = list;
    if (qxFilter === 'open') pool = pool.filter(x => x.active !== false);
    else if (qxFilter === 'otc') pool = pool.filter(x => !!x.otc);
    else if (qxFilter === 'live') pool = pool.filter(x => !x.otc);
    const shown = q ? pool.filter(x => (String(x.symbol) + ' ' + String(x.name) + ' ' + String(x.category || '')).toLowerCase().includes(q)) : pool;
    const sig = sym + '|' + q + '|' + qxFilter + '|' + list.length + '|' + shown.length + '|' + list.map(x => x.symbol + ':' + (x.payout || 0) + ':' + (x.active === false ? '0' : '1')).join(',');
    if (sig === qxMktSig) return;
    qxMktSig = sig;
    if ($('qxMarketCount')) $('qxMarketCount').textContent = shown.length + ' / ' + list.length;
    const openCount = list.filter(x => x.active !== false).length;
    const filters = $('qxMarketFilters');
    if (filters) {
      const counts = { all: list.length, open: openCount, otc: list.filter(x => !!x.otc).length, live: list.filter(x => !x.otc).length };
      filters.querySelectorAll('.qx-filter').forEach(btn => {
        const key = btn.getAttribute('data-qx-filter') || 'all';
        btn.classList.toggle('active', key === qxFilter);
        btn.textContent = ({ all: 'All', open: 'Open', otc: 'OTC', live: 'Live' })[key] + ' ' + (counts[key] || 0);
      });
    }
    const scroll = listEl.scrollTop;
    if (!shown.length) {
      listEl.innerHTML = '<div class="qx-mkt-empty">Kono market match koreni — onno naam ba symbol search koro.</div>';
      return;
    }
    listEl.innerHTML = shown.map(x => {
      const pay = Number(x.payout) > 0 ? Math.round(Number(x.payout)) + '%' : '—';
      const active = x.symbol === sym;
      const off = x.active === false;
      return '<button type="button" class="qx-mkt' + (active ? ' active' : '') + (off ? ' is-off' : '') + '" data-symbol="' + esc(x.symbol) + '" title="' + esc(x.name + ' · ' + x.symbol + (off ? ' · market closed' : '')) + '">' +
        '<span class="qx-mkt-main"><span class="qx-mkt-name">' + esc(x.name || x.symbol) + '</span>' +
        '<span class="qx-mkt-code">' + esc(x.symbol) + (x.otc ? ' · OTC' : '') + (off ? ' · closed' : '') + '</span></span>' +
        '<span class="qx-mkt-pay">' + pay + '</span>' +
        '<span class="qx-mkt-pick">' + (active ? '✓' : '') + '</span></button>';
    }).join('');
    listEl.scrollTop = scroll;
  }
  if ($('qxMarketList')) {
    $('qxMarketList').addEventListener('click', e => {
      const btn = e.target.closest ? e.target.closest('.qx-mkt') : null;
      if (!btn) return;
      setQxAsset(btn.getAttribute('data-symbol') || '');
    });
  }
  if ($('qxMarketFilters')) {
    $('qxMarketFilters').addEventListener('click', e => {
      const btn = e.target.closest ? e.target.closest('.qx-filter') : null;
      if (!btn) return;
      qxFilter = btn.getAttribute('data-qx-filter') || 'all';
      if (state) renderQxMarkets(state);
    });
  }
  if ($('qxMarketSearch')) {
    $('qxMarketSearch').addEventListener('input', () => {
      qxSearch = String($('qxMarketSearch').value || '').trim().toLowerCase();
      if (state) renderQxMarkets(state);
    });
  }

  // ---------- Quotex live desk ----------
  function renderQxChart(q) {
    const line = $('qxChartLine');
    const area = $('qxChartArea');
    if (!line || !area) return;
    const series = (Array.isArray(q.series) ? q.series : []).filter(p => Number.isFinite(Number(p && p.p)));
    if (series.length < 2) {
      line.setAttribute('d', '');
      area.setAttribute('d', '');
      if ($('qxChartEmpty')) $('qxChartEmpty').classList.remove('hidden');
      if ($('qxChartLabel')) $('qxChartLabel').textContent = (q.asset || 'Market') + ' · live quotes';
      if ($('qxChartRange')) $('qxChartRange').textContent = '—';
      return;
    }
    if ($('qxChartEmpty')) $('qxChartEmpty').classList.add('hidden');
    const vals = series.map(p => Number(p.p));
    const min = Math.min.apply(null, vals);
    const max = Math.max.apply(null, vals);
    const span = (max - min) || Math.max(0.00001, Math.abs(max) * 0.0001);
    const H = 160;
    const pad = 8;
    const x = i => (i / (vals.length - 1)) * 600;
    const y = v => H - pad - ((v - min) / span) * (H - pad * 2);
    let d = 'M' + x(0).toFixed(2) + ' ' + y(vals[0]).toFixed(2);
    for (let i = 1; i < vals.length; i++) d += ' L' + x(i).toFixed(2) + ' ' + y(vals[i]).toFixed(2);
    line.setAttribute('d', d);
    area.setAttribute('d', d + ' L600 ' + H + ' L0 ' + H + ' Z');
    const up = vals[vals.length - 1] >= vals[0];
    line.setAttribute('stroke', up ? '#34d399' : '#fb7185');
    area.setAttribute('fill', up ? 'rgba(52,211,153,0.16)' : 'rgba(251,113,133,0.14)');
    if ($('qxChartLabel')) $('qxChartLabel').textContent = (q.asset || 'Market') + ' · ' + series.length + ' ticks';
    if ($('qxChartRange')) $('qxChartRange').textContent = min.toFixed(5) + ' – ' + max.toFixed(5);
  }

  function renderQxPanel(s) {
    const q = s.quotex || {};
    const qsSet = s.settings || {};
    const running = s.status === 'running';
    const isAuto = String(qsSet.strategy || '') === 'autopilot';
    const auto = q.auto || {};
    const autoDur = Number(auto.last && auto.last.duration) || Number(auto.duration) || 0;
    const durTxt = isAuto
      ? ('AI Autopilot · expiry auto' + (autoDur ? (' · last ' + qxDurLabel(autoDur)) : ''))
      : qxExpText(q, qsSet);
    const riskNow = qxRiskKey(q, qsSet);
    const ins = Array.isArray(q.instruments) ? q.instruments : [];
    const item = ins.find(x => x && x.symbol === (q.asset || ''));
    const closed = item && item.active === false;
    if ($('qxClosedPill')) $('qxClosedPill').classList.toggle('hidden', !closed);
    if ($('qxSub')) $('qxSub').textContent = 'Call/Put · real candles · ' + (q.asset || 'EURUSD_otc') + ' · ' + durTxt + ' · ' + qxRiskLabel(riskNow) + ' risk';
    if ($('qxAssetLine')) $('qxAssetLine').textContent = (q.asset || 'EURUSD_otc') + ' · ' + durTxt;
    if ($('qxPrice')) $('qxPrice').textContent = q.price ? Number(q.price).toFixed(5) : '—';
    if ($('qxPayout')) $('qxPayout').textContent = q.payout ? Math.round(Number(q.payout)) + '%' : '—';
    if ($('qxExpiry')) $('qxExpiry').textContent = durTxt;
    const cur = s.current || {};
    const rem = cur.endTime ? Math.max(0, Math.ceil((cur.endTime - Date.now()) / 1000)) : 0;
    if ($('qxTimer')) $('qxTimer').textContent = rem ? rem + 's left' : 'waiting';
    const conn = $('qxConn');
    if (conn) {
      if (q.ready) { conn.textContent = 'LIVE'; conn.className = 'pill live'; }
      else if (q.connected) { conn.textContent = 'JOINING'; conn.className = 'pill warn'; }
      else { conn.textContent = 'OFFLINE'; conn.className = 'pill warn'; }
    }
    if ($('qxAccount')) {
      $('qxAccount').textContent = q.demo !== false ? 'DEMO' : 'LIVE REAL';
      $('qxAccount').className = 'pill ' + (q.demo !== false ? 'warn' : 'live');
    }
    if ($('qxState')) {
      if (closed) $('qxState').textContent = 'Market closed · pick an active market';
      else if (!q.ready) $('qxState').textContent = q.lastError ? ('Quotex: ' + q.lastError) : 'Connecting to Quotex…';
      else if (isAuto) $('qxState').textContent = running ? 'AI Autopilot running · ' + qxRiskLabel(riskNow) + ' risk' : 'Quotex ready · AI Autopilot armed';
      else $('qxState').textContent = running
        ? ('Auto-trade running · ' + String(qsSet.strategy || 'smart') + ' · stake $' + Number(qsSet.amount || 1).toFixed(2))
        : 'Quotex ready · bot stopped';
    }
    if ($('qxDetail')) {
      let detail;
      if (closed) detail = 'This market is not active right now — choose an open market from the side list before trading.';
      else if (isAuto) detail = 'AI Autopilot scans active markets by payout, checks balance $' + Number(q.demo !== false ? q.demoBalance : q.liveBalance).toFixed(2) +
        ' + target profit $' + Number(qsSet.stopProfit || 0).toFixed(2) + ' / stop loss $' + Number(qsSet.stopLoss || 0).toFixed(2) +
        ' and picks market, expiry, CALL/PUT and stake itself (' + qxRiskLabel(riskNow) + ' risk · ' + qxRiskNote(riskNow) + ').';
      else detail = q.demo !== false ? 'DEMO account — practice balance, no real money at risk.' : 'LIVE account — real money USD balance.';
      $('qxDetail').textContent = detail;
    }
    if ($('qxBalances')) $('qxBalances').textContent = 'Demo $' + Number(q.demoBalance || 0).toFixed(2) + ' · Live $' + Number(q.liveBalance || 0).toFixed(2);
    const canManual = !!(q.ready && !closed);
    for (const id of ['qxCallBtn', 'qxPutBtn']) {
      if ($(id)) {
        $(id).disabled = !canManual;
        $(id).title = closed ? 'Market closed — pick an active market' : (!q.ready ? 'Quotex not connected yet' : 'Manual Call/Put on current expiry settings');
      }
    }
    renderQxChart(q);
  }

  // ---------- Aviator live desk ----------
  function renderAviator(s, running) {
    const av = s.aviator || {};
    const g = s.game || {};
    const riskKey = AV_RISK[av.risk || s.settings.avRisk] ? (av.risk || s.settings.avRisk) : 'mid';
    const rp = AV_RISK[riskKey];
    const stage = av.stageName || 'WAITING';
    const mult = Number(av.multiplier || 1);
    const lr = av.lastRound;
    const plan = av.plannedTarget != null ? Number(av.plannedTarget) : null;
    const refTarget = plan || rp.cap;
    const crashed = stage === 'WAITING' && lr && !lr.won;
    const wonLast = stage === 'WAITING' && lr && lr.won;

    // dynamic state on the panel (drives glow + animations)
    $('avPanel').dataset.state = stage === 'FLYING' ? 'fly'
      : (stage === 'BETTING' ? 'bet' : (crashed ? 'crash' : (wonLast ? 'win' : 'wait')));

    $('avSub').textContent = 'Spribe · ' + siteLabel(g.site) + ' · Smart Trade ' + rp.label + ' risk (cap ' + rp.cap.toFixed(2) + 'x) · ৳' + Number(s.settings.avAmount || 10) + '/round';
    const conn = $('avConn');
    if (av.ready) { conn.textContent = 'LIVE'; conn.className = 'pill live'; }
    else if (av.connected) { conn.textContent = 'CONNECTING'; conn.className = 'pill warn'; }
    else { conn.textContent = 'OFFLINE'; conn.className = 'pill warn'; }
    const st = $('avStage');
    st.textContent = stage;
    st.className = 'pill ' + ((stage === 'BETTING' || stage === 'FLYING') ? 'live' : 'warn');
    $('avRound').textContent = av.roundId
      ? ('Round #' + String(av.roundId).slice(-6) + (plan ? ' · plan ' + plan.toFixed(2) + 'x' : ''))
      : 'Round —';

    // big display: WAITING while no round is live; once the round starts show the number
    // (betting = plan target, flying = live multiplier)
    const mEl = $('avMult');
    const inRound = (stage === 'BETTING' && plan != null) || stage === 'FLYING';
    mEl.classList.remove('over', 'flying', 'plan', 'crashed', 'won', 'waiting');
    if (stage === 'BETTING' && plan != null) {
      mEl.textContent = plan.toFixed(2) + 'x';
      mEl.classList.add('plan');
    } else if (stage === 'FLYING') {
      mEl.textContent = mult.toFixed(2) + 'x';
      mEl.classList.add('flying');
      if (mult >= refTarget) mEl.classList.add('over');
    } else {
      mEl.textContent = 'WAITING';
      mEl.classList.add('waiting');
    }
    mEl.classList.toggle('wait-text', !inRound);

    const showPlan = plan != null && stage !== 'WAITING';
    $('avTargetLabel').textContent = showPlan ? plan.toFixed(2) + 'x' : 'WAITING';
    $('avTargetLabel').classList.toggle('waiting', !showPlan);
    $('avRiskLabel').textContent = 'SMART ' + rp.label + ' ≤' + rp.cap.toFixed(2) + 'x';
    $('avTime').textContent = stage === 'BETTING'
      ? (showPlan ? 'betting closes in ' + Math.max(0, Math.ceil((av.timeLeft || 0) / 1000)) + 's' : 'waiting for round start…')
      : (stage === 'FLYING'
        ? (showPlan ? 'in flight · cashout @ ' + plan.toFixed(2) + 'x' : 'in flight')
        : (crashed ? 'last crashed ' + Number(lr.crashX || 0).toFixed(2) + 'x · waiting next round'
          : (wonLast ? 'last cashed ' + Number(lr.multiplier || 0).toFixed(2) + 'x · waiting next round' : 'waiting next round…')));

    const bar = $('avBar');
    let pct = 0;
    if (stage === 'BETTING') pct = plan ? 100 : 0;
    else if (stage === 'FLYING') pct = Math.max(0, Math.min(100, Math.round((mult / Math.max(refTarget, 1.01)) * 100)));
    bar.style.width = pct + '%';
    bar.classList.toggle('hit', stage === 'FLYING' ? mult >= refTarget : (stage === 'BETTING' && plan != null));
    bar.classList.toggle('crash', false);

    const act = av.activeBet;
    const bs = $('avBetState');
    const bd = $('avBetDetail');
    if (act) {
      if (act.cashed) {
        bs.textContent = 'Cashed out · +' + fmt((act.winAmount || 0) - (act.amount || 0));
        bs.className = 'av-status-title good';
        bd.textContent = 'Bet ' + fmt(act.amount) + ' · target ' + Number(act.target).toFixed(2) + 'x · payout ' + fmt(act.winAmount || 0);
      } else {
        bs.textContent = 'Bet live · ' + fmt(act.amount) + ' → cashout ' + Number(act.target).toFixed(2) + 'x';
        bs.className = 'av-status-title live';
        bd.textContent = 'Waiting for multiplier to reach ' + Number(act.target).toFixed(2) + 'x — auto cashout armed.';
      }
    } else if (running && stage === 'BETTING') {
      bs.textContent = plan != null ? ('Betting ' + fmt(s.settings.avAmount || 10) + ' · plan ' + plan.toFixed(2) + 'x…') : 'Placing bet for this round…';
      bs.className = 'av-status-title live';
      bd.textContent = 'Smart Trade ' + rp.label + ' risk · target picked from recent market history under ' + rp.cap.toFixed(2) + 'x cap.';
    } else if (running && stage === 'FLYING') {
      bs.textContent = 'In flight · waiting cashout @ ' + (plan != null ? plan.toFixed(2) : '—') + 'x';
      bs.className = 'av-status-title live';
      bd.textContent = 'Plane is flying at ' + mult.toFixed(2) + 'x.';
    } else if (running) {
      bs.textContent = 'WAITING — next round soon…';
      bs.className = 'av-status-title waiting';
      bd.textContent = 'Next round: ' + fmt(s.settings.avAmount || 10) + ' · Smart Trade ' + rp.label + ' risk (cap ' + rp.cap.toFixed(2) + 'x) — new plan target will show when betting opens.';
    } else if (!av.ready) {
      bs.textContent = av.lastError ? ('Connection issue: ' + esc(av.lastError)) : 'Connecting to Aviator…';
      bs.className = 'av-status-title';
      bd.textContent = 'Spribe socket will connect automatically — press Start auto-trade when LIVE.';
    } else {
      bs.textContent = 'Bot stopped';
      bs.className = 'av-status-title';
      bd.textContent = 'Press Start auto-trade to run Smart Trade (' + rp.label + ' risk, dynamic cashout under ' + rp.cap.toFixed(2) + 'x).';
    }
    $('avLast').textContent = lr
      ? ('Last round #' + String(lr.roundId || '').slice(-6) + ' · plan ' + Number(lr.target || 0).toFixed(2) + 'x · ' + (lr.won ? 'cashed ' + Number(lr.multiplier || 0).toFixed(2) + 'x' : 'crashed ' + Number(lr.crashX || 0).toFixed(2) + 'x') + ' · P&L ' + (Number(lr.pnl) >= 0 ? '+' : '') + fmt(lr.pnl || 0))
      : 'No settled rounds yet.';

    const hist = Array.isArray(av.history) ? av.history.slice(0, 12) : [];
    const hEl = $('avHistory');
    if (hist.length) {
      const withMeta = hist.filter(x => x.won !== undefined);
      const hits = withMeta.filter(x => x.won).length;
      $('avHistNote').textContent = hist.length + ' rounds' + (withMeta.length ? ' · our bets ' + hits + ' win / ' + (withMeta.length - hits) + ' loss' : '');
      hEl.innerHTML = hist.map(x => {
        const m = Number(x.maxMultiplier || 0);
        const hit = x.won !== undefined ? !!x.won : m >= rp.cap;
        const tip = x.target ? ('plan ' + Number(x.target).toFixed(2) + 'x') : ('cap ' + rp.cap.toFixed(2) + 'x');
        return '<span class="av-chip ' + (hit ? 'hit' : 'miss') + (x.won !== undefined ? ' ours' : '') + '" title="' + tip + '">' + m.toFixed(2) + 'x</span>';
      }).join('');
    } else {
      $('avHistNote').textContent = '—';
      hEl.innerHTML = '<span class="lm-hist-empty">No rounds loaded yet.</span>';
    }
  }

  // ---------- live market desk ----------
  let lmIssue = '';
  let lmPreview = null;
  let lmBusy = false;

  function renderLiveButtons() {
    const wrap = $('lmButtons');
    const colorWrap = $('lmColorButtons');
    if (wrap && !wrap.dataset.ready) {
      wrap.dataset.ready = '1';
      wrap.innerHTML = [['big', 'BIG'], ['small', 'SMALL']]
        .map(p => '<button class="lm-btn lm-' + p[0] + '" data-side="' + p[0] + '" type="button">' + p[1] + '</button>').join('');
    }
    if (colorWrap && !colorWrap.dataset.ready) {
      colorWrap.dataset.ready = '1';
      colorWrap.innerHTML = [['red', 'RED'], ['green', 'GREEN']]
        .map(p => '<button class="lm-btn lm-' + p[0] + '" data-side="' + p[0] + '" type="button">' + p[1] + '</button>').join('');
    }
  }

  function renderAiCard() {
    if (!lmPreview) {
      $('lmConf').textContent = '—';
      $('lmConfFill').style.width = '0%';
      $('lmSide').textContent = 'waiting';
      $('lmSide').className = 'lm-ai-side';
      $('lmReason').textContent = 'reading the market…';
      return;
    }
    const a = lmPreview || {};
    const pct = Math.max(0, Math.min(100, Math.round(Number(a.confidence || 0) * 100)));
    $('lmConf').textContent = a.ok === false && !a.confidence ? '—' : pct + '%';
    $('lmConfFill').style.width = pct + '%';
    const sideEl = $('lmSide');
    const label = String(a.label || 'waiting').toUpperCase();
    sideEl.textContent = label;
    sideEl.className = 'lm-ai-side ' + (a.action === 'bet' ? 's-' + String(a.side || '').toLowerCase() : 's-skip');
    const amt = Number(a.amount || 0);
    const bits = [];
    if (a.action === 'bet') bits.push('stake ' + fmt(amt));
    bits.push(a.reason || 'no note');
    if (a.model) bits.push(a.model);
    $('lmReason').textContent = bits.join(' · ');
  }

  async function fetchPreview(issue, force) {
    if (lmBusy) return;
    if (!force && issue && issue === lmIssue) return;
    if (!$('lmAiToggle').checked) return;
    lmBusy = true;
    lmIssue = issue || '';
    try {
      const r = await api('/api/ai/preview');
      if (r.status === 200) { lmPreview = r.json; renderAiCard(); }
      else { lmPreview = { ok: false, confidence: 0 }; $('lmReason').textContent = (r.json && r.json.msg) || 'AI hint unavailable'; }
    } catch (e) {
      lmPreview = { ok: false, confidence: 0 };
      $('lmReason').textContent = 'AI hint failed: ' + (e.message || e);
    } finally {
      lmBusy = false;
    }
  }

  function renderLiveMarket(s) {
    const cur = s.current || {};
    const g = s.game || {};
    const tb = g.provider === 'tb902';
    const siteTxt = g.provider === 'amarclub' ? 'AmarClub' : (g.provider === 'dkwin' ? 'DK Win' : 'BDT Game');
    $('lmSub').textContent = tb ? 'WinGo 902 · Original' : ('WinGo 30s · ' + siteTxt);
    renderLiveButtons();
    $('lmIssue').textContent = cur.issueNumber || '—';
    const remainMs = cur.endTime ? Math.max(0, cur.endTime - Date.now()) : 0;
    $('lmRemain').textContent = cur.endTime ? String(Math.max(0, Math.ceil(remainMs / 1000))).padStart(2, '0') : '--';
    $('lmPhase').textContent = cur.phase || 'WAITING';
    $('lmPhase').classList.toggle('live', cur.phase === 'BETTING');
    $('lmPhase').classList.toggle('warn', cur.phase === 'LOCKED');
    const last = (s.results || [])[0];
    $('lmLast').textContent = last
      ? 'last draw #' + String(last.issueNumber || '').slice(-4) + ' · ' + last.number + ' · ' + String(last.color || '—').split(',').join(' + ')
      : 'last draw —';
    const open = !!cur.issueNumber && cur.phase === 'BETTING' && remainMs > 5000;
    Array.from(document.querySelectorAll('#lmButtons button, #lmColorButtons button')).forEach(b => { b.disabled = !open; });
    renderLiveHistory(s);
    if (cur.issueNumber) fetchPreview(cur.issueNumber, false);
    else if (!lmPreview) renderAiCard();
  }

  // previous rounds, kept small: issue number + BIG / SMALL, newest first
  let trendKey = '';
  function renderLiveHistory(s) {
    const draws = (s.results || []).slice(0, 12);
    const key = draws.map(x => String(x.issueNumber || '') + ':' + String(x.number)).join('|');
    if (key === trendKey) return;
    trendKey = key;

    const rowsEl = $('lmBsRows');
    if (!draws.length) {
      rowsEl.innerHTML = '<span class="lm-hist-empty">No draws recorded yet.</span>';
      $('lmDrawNote').textContent = '—';
      return;
    }

    rowsEl.innerHTML = draws.map((x, i) => {
      const col = String(x.color || '').toLowerCase();
      const cls = col.includes('violet') ? 'n-violet' : (col.includes('red') ? 'n-red' : 'n-green');
      const n = parseInt(x.number, 10);
      const big = n >= 5;
      return '<div class="lm-bs-row' + (i === 0 ? ' latest' : '') + '" title="issue ' + (x.issueNumber || '') + ' · ' + (x.number != null ? x.number : '?') + ' · ' + (x.color || '—') + '">' +
        '<span class="lm-bs-issue">' + String(x.issueNumber || '').slice(-4) + '</span>' +
        '<span class="lm-bs-num ' + cls + '">' + (isNaN(n) ? '?' : n) + '</span>' +
        '<span class="lm-bs-tag ' + (big ? 'b' : 's') + '">' + (big ? 'BIG' : 'SMALL') + '</span></div>';
    }).join('');

    const bigs = draws.filter(x => parseInt(x.number, 10) >= 5).length;
    $('lmDrawNote').textContent = draws.length + ' rounds · BIG ' + bigs + ' / SMALL ' + (draws.length - bigs);
  }
  window.addEventListener('resize', () => { trendKey = ''; if (state) renderLiveHistory(state); });

  $('lmAiToggle').addEventListener('change', () => {
    if ($('lmAiToggle').checked) fetchPreview(state && state.current ? state.current.issueNumber : '', true);
    else { lmPreview = null; $('lmConf').textContent = '—'; $('lmConfFill').style.width = '0%'; $('lmSide').textContent = 'off'; $('lmSide').className = 'lm-ai-side'; $('lmReason').textContent = 'AI hint hidden'; }
  });

  document.querySelector('.lm-trade').addEventListener('click', async e => {
    const btn = e.target.closest('button[data-side]');
    if (!btn || btn.disabled) return;
    const side = btn.dataset.side;
    const amount = Math.max(1, Math.round(Number($('lmAmount').value) || 0));
    btn.disabled = true;
    hint($('lmHint'), 'Placing ' + side.toUpperCase() + ' ' + fmt(amount) + '…', '');
    const r = await api('/api/bet', { side, amount });
    hint($('lmHint'), (r.json && r.json.msg) || (r.json && r.json.ok ? 'Bet placed' : 'Bet failed'), r.json && r.json.ok ? 'good' : 'bad');
    if (!r.json || !r.json.ok) btn.disabled = false;
  });

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // ---------- Moto Race read-only early result board (BDT Game public draw JSON, no login needed) ----------
  let motoOpen = false;
  let motoBusy = false;
  let motoData = null;
  let motoPoll = null;
  let motoTick = null;
  let motoOffset = 0;
  let motoFetchedAt = 0;

  function motoRemainSec() {
    if (!motoData || !motoData.endTime) return 0;
    return Math.max(0, Math.ceil((Number(motoData.endTime) - (Date.now() + motoOffset)) / 1000));
  }

  function motoBalls(ranks) {
    const labels = ['1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th', '9th', '10th'];
    return (ranks || []).map((n, i) =>
      '<div class="moto-ball' + (i < 3 ? ' big' : '') + '"><span>' + esc(n) + '</span><span class="rk">' + labels[i] + '</span></div>'
    ).join('');
  }

  function motoPacketRanks(ranks) {
    return (ranks || []).join(' · ');
  }

  function renderMoto() {
    const d = motoData;
    if (!d) return;
    const pill = $('motoLivePill');
    const state = $('motoState');
    if (!d.ok) {
      pill.textContent = 'OFFLINE';
      pill.className = 'pill';
      state.textContent = d.msg || 'MotoRace data load hocche na';
      state.className = 'moto-state bad';
      return;
    }
    pill.textContent = 'LIVE';
    pill.className = 'pill live';
    $('motoIssue').textContent = d.current.issueNumber || '—';
    const remain = motoRemainSec();
    $('motoCount').textContent = String(Math.floor(remain / 60)).padStart(2, '0') + ':' + String(remain % 60).padStart(2, '0');
    if (d.current.ranks && d.early) {
      state.textContent = '⚡ EARLY RESULT — countdown sesh howar agei result chole esheche (' + remain + 's baki)';
      state.className = 'moto-state early';
    } else if (d.current.ranks) {
      state.textContent = 'RESULT READY · issue ' + d.current.issueNumber;
      state.className = 'moto-state early';
    } else {
      state.textContent = 'Result ekhono ashe nai — countdown sesh howar kichu second age auto dekha jabe';
      state.className = 'moto-state';
    }
    $('motoCurResult').innerHTML = d.current.ranks ? motoBalls(d.current.ranks) : '';
    const pv = d.previous && d.previous.ranks;
    $('motoPrev').innerHTML = pv
      ? ('<span>Previous ' + esc(String(d.previous.issueNumber || '').slice(-6)) + ':</span> <span class="num">' + esc(motoPacketRanks(pv)) + '</span>')
      : '';
    const hist = Array.isArray(d.history) ? d.history : [];
    $('motoHist').innerHTML = hist.length
      ? hist.map(h =>
        '<div class="moto-row"><span class="iss" title="' + esc(h.issueNumber) + '">' + esc(String(h.issueNumber || '').slice(-6)) + '</span>' +
        motoBalls(h.ranks) + '</div>'
      ).join('')
      : '<div class="moto-row"><span style="color:var(--text-faint)">History ekhono khali</span></div>';
  }

  async function refreshMoto() {
    if (!motoOpen || motoBusy) return;
    motoBusy = true;
    try {
      const r = await api('/api/motorace');
      const d = r.json || { ok: false, msg: 'MotoRace unreachable' };
      if (d && d.ok && d.now) motoOffset = Number(d.now) - Date.now();
      motoData = d;
      motoFetchedAt = Date.now();
      if (motoOpen) renderMoto();
    } catch (e) {
      motoData = { ok: false, msg: 'Network error: MotoRace data pawa jacche na' };
      if (motoOpen) renderMoto();
    } finally {
      motoBusy = false;
    }
  }

  function motoTickFn() {
    if (!motoOpen || !motoData || !motoData.ok) return;
    const remain = motoRemainSec();
    $('motoCount').textContent = String(Math.floor(remain / 60)).padStart(2, '0') + ':' + String(remain % 60).padStart(2, '0');
    // zero-cross: round just ended, pull fresh issue quickly
    if (remain <= 0 && Date.now() - motoFetchedAt > 900) refreshMoto();
  }

  function openMoto() {
    const modal = $('motoModal');
    if (!modal) return;
    modal.classList.remove('hidden');
    motoOpen = true;
    motoData = null;
    $('motoLivePill').textContent = 'CONNECTING';
    $('motoLivePill').className = 'pill';
    $('motoState').textContent = 'Loading MotoRace data…';
    $('motoState').className = 'moto-state';
    $('motoCurResult').innerHTML = '';
    $('motoPrev').innerHTML = '';
    $('motoHist').innerHTML = '';
    refreshMoto();
    if (motoPoll) clearInterval(motoPoll);
    if (motoTick) clearInterval(motoTick);
    motoPoll = setInterval(refreshMoto, 2000);
    motoTick = setInterval(motoTickFn, 250);
  }

  function closeMoto() {
    const modal = $('motoModal');
    if (modal) modal.classList.add('hidden');
    motoOpen = false;
    if (motoPoll) { clearInterval(motoPoll); motoPoll = null; }
    if (motoTick) { clearInterval(motoTick); motoTick = null; }
  }

  if ($('motoBtn')) $('motoBtn').addEventListener('click', openMoto);
  if ($('motoLoginBtn')) $('motoLoginBtn').addEventListener('click', openMoto);
  if ($('motoClose')) $('motoClose').addEventListener('click', closeMoto);
  if ($('motoModal')) $('motoModal').addEventListener('click', e => { if (e.target === $('motoModal')) closeMoto(); });

  // ---------- Goal grid bot (BDT Game · TB_Chess appid 105) ----------
  let goalOpen = false;
  let goalPoll = null;
  let goalBusy = false;
  let goalState = null;
  let goalFormInit = false;
  let goalSettingsTimer = null;

  function goalFormValues() {
    return {
      strategy: $('goalStrategy').value,
      stake: Number($('goalStake').value) || 1,
      field: Number($('goalField').value) || 0,
      goals: Number($('goalGoals').value) || 0,
      steps: Number($('goalSteps').value) || 0,
      crowd: ($('goalCrowd') && $('goalCrowd').value) || 'off',
      stopLoss: Number($('goalSL').value) || 0,
      stopProfit: Number($('goalTP').value) || 0,
      maxRounds: Number($('goalMaxRounds').value) || 0,
      fast: !!($('goalFast') && $('goalFast').checked)
    };
  }

  function goalFillForm(s) {
    if (!s || !s.settings) return;
    const st = s.settings;
    $('goalStrategy').value = st.strategy || 'ai';
    if (document.activeElement !== $('goalStake')) $('goalStake').value = st.stake != null ? st.stake : 1;
    $('goalField').value = String(st.field || 0);
    $('goalGoals').value = String(st.goals || 0);
    $('goalSteps').value = String(st.steps || 0);
    if ($('goalCrowd')) $('goalCrowd').value = st.crowd || 'off';
    if (document.activeElement !== $('goalSL')) $('goalSL').value = st.stopLoss || 0;
    if (document.activeElement !== $('goalTP')) $('goalTP').value = st.stopProfit || 0;
    if (document.activeElement !== $('goalMaxRounds')) $('goalMaxRounds').value = st.maxRounds || 0;
    if ($('goalFast')) $('goalFast').checked = st.fast !== false;
  }

  function goalPushSettings() {
    if (!goalOpen) return;
    if (goalSettingsTimer) clearTimeout(goalSettingsTimer);
    goalSettingsTimer = setTimeout(async () => {
      goalSettingsTimer = null;
      if (!goalOpen) return;
      const r = await api('/api/goal/settings', goalFormValues());
      if (r.json && r.json.state) { goalState = r.json.state; renderGoal(goalState); }
    }, 180);
  }

  function goalGridHtml(r) {
    if (!r) return '<div class="goal-round-foot">Kono round nei — Start chapo, bot nije setup choose korbe.</div>';
    const rows = Number(r.rows) || 3;
    const cols = Number(r.cols) || 4;
    const picked = Array.isArray(r.picked) ? r.picked : (Array.isArray(r.seq) ? r.seq : []);
    const finish = Array.isArray(r.finish) ? r.finish : [];
    let html = '';
    for (let c = 0; c < cols; c++) {
      const colHead = c < picked.length ? 'OPEN' : ('#' + (c + 1));
      html += '<div class="goal-col"><div class="goal-col-head">' + colHead + '</div>';
      for (let rr = 0; rr < rows; rr++) {
        let cls = 'goal-cell';
        const isPicked = c < picked.length && Number(picked[c]) === rr;
        const finCol = finish[c] != null ? String(finish[c]) : '';
        const revealed = finCol.length > rr;
        const isGoal = revealed && (finCol[rr] === '1');
        if (isPicked) cls += ' picked';
        if (revealed && isGoal) cls += ' goal';
        else if (revealed && !isGoal && !isPicked) cls += ' open-ok';
        const label = isGoal ? '✕' : (isPicked ? '●' : (rr + 1));
        html += '<div class="' + cls + '">' + label + '</div>';
      }
      html += '</div>';
    }
    return html;
  }

  function renderGoal(s) {
    if (!s) return;
    goalState = s;
    const c = s.connected;
    const st = s.status || 'idle';
    const pill = $('goalPill');
    pill.textContent = st === 'running' ? 'RUNNING' : (st === 'stopping' ? 'STOPPING' : (c ? 'READY' : 'OFFLINE'));
    pill.className = 'pill' + (st === 'running' ? ' live' : (c ? '' : ' warn'));
    $('goalWallet').textContent = s.balance != null ? fmt(s.balance) : '—';
    const init = s.init || {};
    $('goalLimits').textContent = 'min ' + (init.im != null ? init.im : 1) + ' · max ' + (init.am != null ? init.am : 2000) + ' · fee ' + ((Number(init.dt) || 30) / 10).toFixed(1) + '%';
    const stats = s.stats || {};
    $('goalStats').textContent = 'rounds ' + (stats.rounds || 0) + ' · W/L ' + (stats.wins || 0) + '/' + (stats.losses || 0);
    const pnl = Number(stats.pnl || 0);
    const pnlEl = $('goalPnl');
    pnlEl.textContent = (pnl >= 0 ? '+' : '-') + '৳' + Math.abs(pnl).toFixed(2);
    pnlEl.className = 'goal-pnl' + (pnl > 0 ? ' good' : (pnl < 0 ? ' bad' : ''));
    const r = s.round || null;
    const lr = s.lastRound || null;
    if (r) {
      $('goalRoundTitle').textContent = 'Field ' + r.field + ' · ' + r.rows + ' rows × ' + r.cols + ' cols · goals ' + r.goals + ' · ' + r.opened + '/' + r.targetSteps + ' open';
      const mult = Number(r.mult || 0);
      $('goalMult').textContent = mult > 0 ? mult.toFixed(2) + 'x' : '—';
      $('goalGrid').innerHTML = goalGridHtml(r);
      const cash = Number(r.cashout || 0), nxt = Number(r.nextCashout || 0);
      $('goalRoundFoot').textContent = 'Stake ' + fmt(r.stake) + (cash > 0 ? ' · cashout ' + fmt(cash) : '') + (nxt > 0 ? ' · next ' + fmt(nxt) : '') + ' · ' + (r.reason || '');
    } else if (lr) {
      $('goalRoundTitle').textContent = 'Last: Field ' + lr.field + ' · goals ' + lr.goals + ' · opened ' + lr.steps + '/' + lr.targetSteps + (lr.won ? ' · WIN' : ' · LOSS');
      $('goalMult').textContent = (Number(lr.pnl) >= 0 ? '+' : '-') + '৳' + Math.abs(Number(lr.pnl) || 0).toFixed(2);
      $('goalGrid').innerHTML = goalGridHtml(lr);
      $('goalRoundFoot').textContent = 'Stake ' + fmt(lr.stake) + ' · rm ' + fmt(lr.rm) + ' · ' + (lr.reason || '');
    } else {
      $('goalRoundTitle').textContent = '—';
      $('goalMult').textContent = '—';
      $('goalGrid').innerHTML = goalGridHtml(null);
      $('goalRoundFoot').textContent = c ? 'Ready — wallet e balance thakle Start chapo.' : 'Connect hocche…';
    }
    const ai = s.ai || {};
    const aiTxt = ai.hasKey
      ? ('AI ' + (ai.lastModel || 'Gemini') + (ai.lastReason ? ' · "' + ai.lastReason + '"' : '') + (ai.lastError ? ' · fallback: ' + ai.lastError : ''))
      : 'AI key set nei — AI Global mode smart fallback use korbe';
    $('goalAiNote').textContent = aiTxt;
    const hist = Array.isArray(s.history) ? s.history : [];
    $('goalHist').innerHTML = hist.length
      ? hist.slice(0, 12).map(h => '<div class="goal-hist-row"><span class="' + (h.won ? 'w' : 'l') + '">' + (h.won ? 'WIN' : 'LOSS') + '</span>' +
          '<span>F' + (h.field || '?') + ' G' + (h.goals || '?') + ' ' + (h.steps || 0) + '/' + (h.targetSteps || 0) + '</span>' +
          '<span>stake ' + Number(h.stake || 0).toFixed(2) + '</span>' +
          '<span class="' + (Number(h.pnl) >= 0 ? 'w' : 'l') + '">' + (Number(h.pnl) >= 0 ? '+' : '') + Number(h.pnl || 0).toFixed(2) + '</span>' +
          '<span>' + timeStr(h.at) + '</span></div>').join('')
      : '<div class="goal-hist-row"><span>History ekhono khali</span></div>';
    const logs = Array.isArray(s.logs) ? s.logs.slice(-14).reverse() : [];
    $('goalLogs').innerHTML = logs.length
      ? logs.map(l => '<div class="' + esc(l.level || '') + '">' + timeStr(l.at) + ' · ' + esc(l.msg || '') + '</div>').join('')
      : '<div>Log ekhono khali</div>';
    $('goalStart').disabled = st === 'running' || st === 'stopping';
    $('goalStop').disabled = st !== 'running' && st !== 'stopping';
    if (s.lastError && st !== 'running') hint($('goalHint'), s.lastError, 'bad');
  }

  async function refreshGoal() {
    if (!goalOpen || goalBusy) return;
    goalBusy = true;
    try {
      const r = await api('/api/goal/state');
      if (r.json && r.json.state && goalOpen) {
        renderGoal(r.json.state);
        if (!goalFormInit) { goalFormInit = true; goalFillForm(r.json.state); }
      }
    } catch (e) { /* ignore */ } finally { goalBusy = false; }
  }

  function goalSetPoll(ms) {
    if (goalPoll) clearInterval(goalPoll);
    goalPoll = setInterval(refreshGoal, ms);
  }

  async function openGoal() {
    const modal = $('goalModal');
    if (!modal) return;
    modal.classList.remove('hidden');
    goalOpen = true;
    goalFormInit = false;
    goalState = null;
    $('goalPill').textContent = 'CONNECTING';
    $('goalPill').className = 'pill';
    hint($('goalHint'), 'Goal connect hocche…', '');
    $('goalGrid').innerHTML = '';
    $('goalHist').innerHTML = '';
    $('goalLogs').innerHTML = '';
    goalSetPoll(450);
    const r = await api('/api/goal/connect', {});
    if (!goalOpen) return;
    if (r.json && r.json.state) {
      renderGoal(r.json.state);
      if (!goalFormInit) { goalFormInit = true; goalFillForm(r.json.state); }
    }
    if (r.json && r.json.ok) hint($('goalHint'), '', '');
    else hint($('goalHint'), (r.json && r.json.msg) || 'Goal connect fail', 'bad');
  }

  async function closeGoal() {
    const modal = $('goalModal');
    if (modal) modal.classList.add('hidden');
    goalOpen = false;
    goalFormInit = false;
    if (goalPoll) { clearInterval(goalPoll); goalPoll = null; }
    if (goalSettingsTimer) { clearTimeout(goalSettingsTimer); goalSettingsTimer = null; }
    await api('/api/goal/close', {});
  }

  async function startGoal() {
    if (!goalOpen) return;
    $('goalStart').disabled = true;
    hint($('goalHint'), 'Goal bot start hocche…', '');
    const body = goalFormValues();
    const r = await api('/api/goal/start', body);
    if (r.json && r.json.state) renderGoal(r.json.state);
    if (r.json && r.json.ok) { hint($('goalHint'), r.json.msg || 'Goal bot started', 'good'); goalSetPoll(300); }
    else { hint($('goalHint'), (r.json && r.json.msg) || 'Goal start fail', 'bad'); $('goalStart').disabled = false; }
  }

  async function stopGoal() {
    hint($('goalHint'), 'Stop requested — current round settle hobe…', '');
    const r = await api('/api/goal/stop', {});
    if (r.json && r.json.state) renderGoal(r.json.state);
    goalSetPoll(450);
  }

  if ($('goalBtn')) $('goalBtn').addEventListener('click', () => openGoal());
  if ($('goalClose')) $('goalClose').addEventListener('click', closeGoal);
  if ($('goalModal')) $('goalModal').addEventListener('click', e => { if (e.target === $('goalModal')) closeGoal(); });
  if ($('goalStart')) $('goalStart').addEventListener('click', startGoal);
  if ($('goalStop')) $('goalStop').addEventListener('click', stopGoal);
  ['goalStrategy','goalStake','goalField','goalGoals','goalSteps','goalCrowd','goalSL','goalTP','goalMaxRounds','goalFast'].forEach(id => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('change', goalPushSettings);
    if (el.tagName === 'INPUT') el.addEventListener('input', goalPushSettings);
  });

  // ---------- Goal Wave penalty ladder bot (BDT Game · TB_Chess appid 502) ----------
  let gwOpen = false;
  let gwPoll = null;
  let gwBusy = false;
  let gwState = null;
  let gwFormInit = false;
  let gwSettingsTimer = null;

  function gwFormValues() {
    return {
      strategy: $('gwStrategy').value,
      stake: Number($('gwStake').value) || 1,
      side: $('gwSide').value,
      crowd: $('gwCrowd').value,
      step: Number($('gwStep').value) || 0,
      stopLoss: Number($('gwSL').value) || 0,
      stopProfit: Number($('gwTP').value) || 0,
      maxBets: Number($('gwMaxBets').value) || 0,
      fast: !!($('gwFast') && $('gwFast').checked)
    };
  }

  function gwFillForm(s) {
    if (!s || !s.settings) return;
    const st = s.settings;
    $('gwStrategy').value = st.strategy || 'ai';
    if (document.activeElement !== $('gwStake')) $('gwStake').value = st.stake != null ? st.stake : 1;
    $('gwSide').value = st.side || 'auto';
    $('gwCrowd').value = st.crowd || 'off';
    $('gwStep').value = String(st.step || 0);
    if (document.activeElement !== $('gwSL')) $('gwSL').value = st.stopLoss || 0;
    if (document.activeElement !== $('gwTP')) $('gwTP').value = st.stopProfit || 0;
    if (document.activeElement !== $('gwMaxBets')) $('gwMaxBets').value = st.maxBets || 0;
    if ($('gwFast')) $('gwFast').checked = st.fast !== false;
  }

  function gwPushSettings() {
    if (!gwOpen) return;
    if (gwSettingsTimer) clearTimeout(gwSettingsTimer);
    gwSettingsTimer = setTimeout(async () => {
      gwSettingsTimer = null;
      if (!gwOpen) return;
      const r = await api('/api/goalwave/settings', gwFormValues());
      if (r.json && r.json.state) { gwState = r.json.state; renderGoalWave(gwState); }
    }, 180);
  }

  function gwLanesHtml(s) {
    const r = (s && s.round) || {};
    const bd = Array.isArray(r.bd) ? r.bd : [0, 0, 0];
    const gsRaw = String(r.gs || '');
    const gs = gsRaw ? gsRaw.split(',') : [];
    const bet = r.bet;
    const pick = r.nextPick;
    const names = [['L', 'Left'], ['M', 'Middle'], ['R', 'Right']];
    let html = '';
    for (let i = 0; i < 3; i++) {
      let cls = 'goal-lane';
      if (bet && bet.pos === i) cls += ' picked';
      if (gs[i] === '1') cls += ' saved';
      else if (gs[i] === '0') cls += ' open';
      const flag = gs[i] === '1' ? 'SAVED ✕' : (gs[i] === '0' ? 'OPEN ✓' : '');
      const crowd = Number(bd[i] || 0);
      html += '<div class="' + cls + '">' +
        '<div class="goal-lane-head">' + names[i][1] + ' · ' + names[i][0] + '</div>' +
        '<div class="goal-lane-crowd">৳' + crowd.toFixed(2) + '</div>' +
        '<div class="goal-lane-flag">' + flag + (bet && bet.pos === i ? ' · BET' : (pick && pick.pos === i && !bet ? ' · NEXT' : '')) + '</div>' +
        '</div>';
    }
    return html;
  }

  function renderGoalWave(s) {
    if (!s) return;
    gwState = s;
    const c = s.connected;
    const st = s.status || 'idle';
    const pill = $('gwPill');
    pill.textContent = st === 'running' ? 'RUNNING' : (st === 'stopping' ? 'STOPPING' : (c ? 'READY' : 'OFFLINE'));
    pill.className = 'pill' + (st === 'running' ? ' live' : (c ? '' : ' warn'));
    $('gwWallet').textContent = s.balance != null ? fmt(s.balance) : '—';
    const init = s.init || {};
    $('gwLimits').textContent = 'min ' + (init.im != null ? init.im : 1) + ' · max ' + (init.am != null ? init.am : 2000) + ' · cap ' + (init.mwm != null ? init.mwm : 200000) + ' · fee ' + ((Number(init.dt) || 30) / 10).toFixed(1) + '%';
    const stats = s.stats || {};
    $('gwStats').textContent = 'bets ' + (stats.bets || 0) + ' · W/L ' + (stats.wins || 0) + '/' + (stats.losses || 0);
    const pnl = Number(stats.pnl || 0);
    const pnlEl = $('gwPnl');
    pnlEl.textContent = (pnl >= 0 ? '+' : '-') + '৳' + Math.abs(pnl).toFixed(2);
    pnlEl.className = 'goal-pnl' + (pnl > 0 ? ' good' : (pnl < 0 ? ' bad' : ''));
    const r = s.round || {};
    const staName = r.sta === 1 ? 'BETTING OPEN' : (r.sta === 2 ? 'SHOOT RESULT' : (r.sta === 3 ? 'SETTLED' : (r.sta === 4 ? 'NEXT WAVE / CASHOUT' : 'WAITING')));
    const bet = r.bet;
    const tl = Number(r.tl || 0);
    $('gwRoundTitle').textContent = 'Round ' + (r.rbd || '—') + ' · ' + staName + (tl > 0 ? ' · ' + tl.toFixed(1) + 's' : '') + (bet ? ' · wave ' + bet.steps + '/' + bet.targetStep : '');
    const cash = Number(r.cashout || 0);
    $('gwMult').textContent = cash > 0 ? fmt(cash) : (bet ? 'open' : '—');
    $('gwLanes').innerHTML = gwLanesHtml(s);
    const np = r.nextPick;
    $('gwRoundFoot').textContent = (bet
      ? 'Bet ' + bet.brd + ' · stake ' + fmt(bet.stake) + ' · pick ' + (bet.pos != null ? ['L','M','R'][bet.pos] : '—') + ' · mult ' + Number(bet.mul || 0) + 'x · next ' + fmt(r.nextPayout || 0)
      : (np ? 'Next pick: ' + np.label + ' · ' + (np.reason || '') : 'Kono active bet nei')) +
      ' · lanes ' + ((r.laneRates || []).join('/') || '0/0/0') + '% saved · ' + (r.tbm ? '৳' + Number(r.tbm).toFixed(0) + ' total' : '');
    const ai = s.ai || {};
    const aiTxt = ai.hasKey
      ? ('AI ' + (ai.lastModel || 'Gemini') + (ai.lastReason ? ' · "' + ai.lastReason + '"' : '') + (ai.lastError ? ' · fallback: ' + ai.lastError : ''))
      : 'AI key set nei — AI Global mode smart fallback use korbe';
    $('gwAiNote').textContent = aiTxt;
    const hist = Array.isArray(s.history) ? s.history : [];
    $('gwHist').innerHTML = hist.length
      ? hist.slice(0, 12).map(h => '<div class="goal-hist-row"><span class="' + (h.won ? 'w' : 'l') + '">' + (h.won ? 'WIN' : 'LOSS') + '</span>' +
          '<span>' + ((h.picks || []).map(p => ['L','M','R'][p] || '?').join('>') || '—') + ' · waves ' + (h.steps || 0) + '/' + (h.targetStep || 0) + '</span>' +
          '<span>stake ' + Number(h.stake || 0).toFixed(2) + '</span>' +
          '<span class="' + (Number(h.pnl) >= 0 ? 'w' : 'l') + '">' + (Number(h.pnl) >= 0 ? '+' : '') + Number(h.pnl || 0).toFixed(2) + '</span>' +
          '<span>' + timeStr(h.at) + '</span></div>').join('')
      : '<div class="goal-hist-row"><span>History ekhono khali</span></div>';
    const logs = Array.isArray(s.logs) ? s.logs.slice(-14).reverse() : [];
    $('gwLogs').innerHTML = logs.length
      ? logs.map(l => '<div class="' + esc(l.level || '') + '">' + timeStr(l.at) + ' · ' + esc(l.msg || '') + '</div>').join('')
      : '<div>Log ekhono khali</div>';
    $('gwStart').disabled = st === 'running' || st === 'stopping';
    $('gwStop').disabled = st !== 'running' && st !== 'stopping';
    if (s.lastError && st !== 'running') hint($('gwHint'), s.lastError, 'bad');
  }

  async function refreshGoalWave() {
    if (!gwOpen || gwBusy) return;
    gwBusy = true;
    try {
      const r = await api('/api/goalwave/state');
      if (r.json && r.json.state && gwOpen) {
        renderGoalWave(r.json.state);
        if (!gwFormInit) { gwFormInit = true; gwFillForm(r.json.state); }
      }
    } catch (e) { /* ignore */ } finally { gwBusy = false; }
  }

  function gwSetPoll(ms) {
    if (gwPoll) clearInterval(gwPoll);
    gwPoll = setInterval(refreshGoalWave, ms);
  }

  async function openGoalWave() {
    const modal = $('goalWaveModal');
    if (!modal) return;
    modal.classList.remove('hidden');
    gwOpen = true;
    gwFormInit = false;
    gwState = null;
    $('gwPill').textContent = 'CONNECTING';
    $('gwPill').className = 'pill';
    hint($('gwHint'), 'Goal Wave connect hocche…', '');
    $('gwLanes').innerHTML = '';
    $('gwHist').innerHTML = '';
    $('gwLogs').innerHTML = '';
    gwSetPoll(450);
    const r = await api('/api/goalwave/connect', {});
    if (!gwOpen) return;
    if (r.json && r.json.state) {
      renderGoalWave(r.json.state);
      if (!gwFormInit) { gwFormInit = true; gwFillForm(r.json.state); }
    }
    if (r.json && r.json.ok) hint($('gwHint'), '', '');
    else hint($('gwHint'), (r.json && r.json.msg) || 'Goal Wave connect fail', 'bad');
  }

  async function closeGoalWave() {
    const modal = $('goalWaveModal');
    if (modal) modal.classList.add('hidden');
    gwOpen = false;
    gwFormInit = false;
    if (gwPoll) { clearInterval(gwPoll); gwPoll = null; }
    if (gwSettingsTimer) { clearTimeout(gwSettingsTimer); gwSettingsTimer = null; }
    await api('/api/goalwave/close', {});
  }

  async function startGoalWave() {
    if (!gwOpen) return;
    $('gwStart').disabled = true;
    hint($('gwHint'), 'Goal Wave bot start hocche…', '');
    const body = gwFormValues();
    const r = await api('/api/goalwave/start', body);
    if (r.json && r.json.state) renderGoalWave(r.json.state);
    if (r.json && r.json.ok) { hint($('gwHint'), r.json.msg || 'Goal Wave bot started', 'good'); gwSetPoll(300); }
    else { hint($('gwHint'), (r.json && r.json.msg) || 'Goal Wave start fail', 'bad'); $('gwStart').disabled = false; }
  }

  async function stopGoalWave() {
    hint($('gwHint'), 'Stop requested — active bet settle/cashout hobe…', '');
    const r = await api('/api/goalwave/stop', {});
    if (r.json && r.json.state) renderGoalWave(r.json.state);
    gwSetPoll(450);
  }

  if ($('goalWaveBtn')) $('goalWaveBtn').addEventListener('click', () => openGoalWave());
  if ($('gwClose')) $('gwClose').addEventListener('click', closeGoalWave);
  if ($('goalWaveModal')) $('goalWaveModal').addEventListener('click', e => { if (e.target === $('goalWaveModal')) closeGoalWave(); });
  if ($('gwStart')) $('gwStart').addEventListener('click', startGoalWave);
  if ($('gwStop')) $('gwStop').addEventListener('click', stopGoalWave);
  ['gwStrategy','gwStake','gwSide','gwCrowd','gwStep','gwSL','gwTP','gwMaxBets','gwFast'].forEach(id => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('change', gwPushSettings);
    if (el.tagName === 'INPUT') el.addEventListener('input', gwPushSettings);
  });

  // local countdown smoothing between SSE pushes
  setInterval(() => {
    if (!state || !state.current || !state.current.endTime) return;
    if (state.game && state.game.provider === 'aviator') return;
    const remainMs = Math.max(0, state.current.endTime - Date.now());
    $('remainSec').textContent = remainMs > 0 ? String(Math.ceil(remainMs / 1000)).padStart(2, '0') : '--';
    const frac = state.current.endTime > state.current.startTime ? remainMs / (state.current.endTime - state.current.startTime) : 0;
    $('ringFill').style.strokeDashoffset = String(326.7 * (1 - Math.max(0, Math.min(1, frac))));
  }, 250);

  // ---------- boot ----------
  let es = null;
  function connectStream() {
    if (es) { try { es.close(); } catch (e) { /* closed */ } }
    const tok = authToken();
    es = new EventSource('/api/stream' + (tok ? '?token=' + encodeURIComponent(tok) : ''));
    es.addEventListener('state', ev => {
      try {
        const snap = JSON.parse(ev.data);
        if (!snapLoggedIn(snap)) {
          // account is logged out (logout / another tab) — drop to the login form
          if ($('loginView').classList.contains('hidden')) show('login');
          state = snap;
          return;
        }
        if ($('appView').classList.contains('hidden')) show('app');
        renderState(snap);
      } catch (e) { /* ignore malformed frame */ }
    });
    es.onerror = () => { /* EventSource auto-reconnects */ };
  }

  async function init() {
    // clear stale dirty flag when inputs lose focus so remote settings can re-sync
    ['cfgProvider', 'cfgAmount', 'cfgAvAmount', 'cfgMode', 'cfgStrategy', 'cfgStopLoss', 'cfgStopProfit'].forEach(id => {
      $(id).addEventListener('blur', () => { settingsDirty = false; });
    });
    const r = await api('/api/state');
    const s = r.json && r.json.state;
    if (s) { if (snapLoggedIn(s)) show('app'); else show('login'); renderState(s); }
    else show('login');

    connectStream();
    consumeQxHandoff();
  }
  init();
})();
