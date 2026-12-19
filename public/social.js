// language: JavaScript, file: public/social.js — Facebook + WhatsApp auto-reply control page (/facebook, /whatsapp)
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const TOKEN_KEY = 'awz_admin_token';
  const MODE = /whatsapp/i.test(location.pathname) ? 'whatsapp' : 'facebook';
  const FB_LABEL = { idle: 'Not connected', connecting: 'Connecting…', connected: 'Listening', error: 'Error — retrying', disabled: 'Disabled', no_cookies: 'No cookies saved' };
  const WA_LABEL = { idle: 'Not started', starting: 'Starting…', qr: 'Scan QR to link', connected: 'Connected', reconnecting: 'Reconnecting…', logged_out: 'Logged out — new QR needed', disabled: 'Disabled', error: 'Error — retrying' };

  let token = localStorage.getItem(TOKEN_KEY) || '';
  let last = null;
  let cfgFilled = false;
  let lastQrAt = 0;
  let polling = null;
  let loading = false;
  let busy = false;

  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function fmtTime(ts) {
    if (!ts) return '—';
    const d = new Date(Number(ts));
    if (isNaN(d.getTime())) return '—';
    const p = n => String(n).padStart(2, '0');
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  function ago(ts) {
    if (!ts) return '—';
    const s = Math.max(0, Math.round((Date.now() - Number(ts)) / 1000));
    if (s < 60) return s + 's ago';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    return Math.floor(s / 86400) + 'd ago';
  }

  function setMsg(id, text, kind) {
    const el = $(id);
    if (!el) return;
    el.textContent = text || '';
    el.className = 'soc-msg' + (kind ? ' ' + kind : '');
  }

  function showLogin() {
    $('loginWrap').classList.remove('hidden');
    $('appWrap').classList.add('hidden');
    if (polling) { clearInterval(polling); polling = null; }
  }
  function showApp() {
    $('loginWrap').classList.add('hidden');
    $('appWrap').classList.remove('hidden');
    if (!polling) polling = setInterval(() => { if (!document.hidden) loadStatus(false); }, 2500);
  }
  function logoutLocal() {
    token = '';
    last = null;
    cfgFilled = false;
    localStorage.removeItem(TOKEN_KEY);
    showLogin();
  }

  async function api(path, body, method) {
    const opts = { headers: { authorization: 'Bearer ' + token } };
    if (body !== undefined) {
      opts.method = method || 'POST';
      opts.headers['content-type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(path, opts);
    let json = null;
    try { json = await res.json(); } catch (e) { /* ignore */ }
    if (res.status === 401) { logoutLocal(); throw new Error('Admin session expired — abar login korun'); }
    return { status: res.status, json: json || {} };
  }

  // ---------- login ----------
  async function doLogin() {
    const username = $('adUser').value.trim();
    const password = $('adPass').value;
    $('adErr').textContent = '';
    if (!username || !password) { $('adErr').textContent = 'Username and password required.'; return; }
    const btn = $('adLoginBtn');
    btn.disabled = true; btn.textContent = 'Checking…';
    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password })
      });
      const json = await res.json().catch(() => ({}));
      if (!json.ok) { $('adErr').textContent = json.msg || 'Login failed'; return; }
      token = json.token;
      localStorage.setItem(TOKEN_KEY, token);
      $('adPass').value = '';
      showApp();
      cfgFilled = false;
      await loadStatus(true);
    } catch (e) {
      $('adErr').textContent = 'Network error — try again';
    } finally {
      btn.disabled = false; btn.textContent = 'Enter auto-reply panel';
    }
  }
  $('adLoginBtn').addEventListener('click', doLogin);
  $('adPass').addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
  $('adUser').addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
  $('logoutBtn').addEventListener('click', () => {
    if (!confirm('Admin panel theke logout korben?')) return;
    logoutLocal();
  });
  $('refreshBtn').addEventListener('click', () => { cfgFilled = false; loadStatus(true); });

  // ---------- render helpers ----------
  function pill(el, text, cls) {
    el.textContent = text;
    el.className = 'soc-pill ' + (cls || 'mut');
  }
  function fbPillClass(status) {
    if (status === 'connected') return 'ok';
    if (status === 'connecting') return 'info';
    if (status === 'error') return 'bad';
    if (status === 'disabled' || status === 'no_cookies') return 'mut';
    return 'warn';
  }
  function waPillClass(status) {
    if (status === 'connected') return 'ok';
    if (status === 'qr' || status === 'starting' || status === 'reconnecting') return 'info';
    if (status === 'error' || status === 'logged_out') return 'bad';
    if (status === 'disabled') return 'mut';
    return 'warn';
  }

  function fillConfig(cfg, force) {
    if (!cfg || (cfgFilled && !force)) return;
    $('cfgAutoReply').checked = !!cfg.autoReply;
    syncAiMode(!!cfg.autoReply);
    $('cfgPlatformEnabled').checked = MODE === 'facebook' ? !!cfg.fbEnabled : !!cfg.waEnabled;
    if ($('cfgWaCallAi')) $('cfgWaCallAi').checked = cfg.waCallAi !== false;
    if ($('cfgFbCallAi')) $('cfgFbCallAi').checked = cfg.fbCallAi === true;
    $('cfgOwner').value = cfg.ownerName || 'Adiat';
    $('cfgBot').value = cfg.botName || 'AI Adiat';
    $('cfgCooldown').value = Number(cfg.cooldownMin) || 0;
    $('cfgNote').value = cfg.replyNote || '';
    cfgFilled = true;
  }

  function syncAiMode(on) {
    const b = $('fbAiToggle');
    if (!b) return;
    b.classList.toggle('on', !!on);
    b.classList.toggle('off', !on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.textContent = 'AI MODE: ' + (on ? 'ON' : 'OFF');
  }

  function renderFeed(list) {
    const feed = $('feed');
    const rows = (Array.isArray(list) ? list : []).filter(r => r && r.platform === MODE).slice(0, 25);
    if (!rows.length) {
      feed.innerHTML = '<div class="soc-feed-empty">Ekhono kono reply hoyni — keu message korle ekhane incoming + reply dekhabe.</div>';
      return;
    }
    feed.innerHTML = rows.map(r => {
      const src = r.source === 'gemini' ? 'gemini' : 'fallback';
      const tagCls = MODE === 'facebook' ? 'fb' : 'wa';
      return '<div class="soc-reply">' +
        '<div class="soc-reply-top"><span class="soc-tag ' + tagCls + '">' + (MODE === 'facebook' ? 'FB' : 'WA') + '</span>' +
        '<b>' + esc(r.from || 'unknown') + '</b>' +
        '<span class="soc-tag ' + src + '">' + (src === 'gemini' ? 'Gemini' : 'Instant') + '</span>' +
        '<span>' + (Number(r.ms) || 0) + 'ms</span><span>' + fmtTime(r.at) + ' · ' + ago(r.at) + '</span></div>' +
        '<div class="soc-reply-in">' + esc(r.text || '') + '</div>' +
        '<div class="soc-reply-out">' + esc(r.reply || '') + '</div>' +
        '</div>';
    }).join('');
  }

  function renderLogs(list) {
    const box = $('logs');
    const rows = (Array.isArray(list) ? list : []).filter(l => l && (l.platform === MODE || l.platform === 'system')).slice(0, 40);
    if (!rows.length) {
      box.innerHTML = '<div class="soc-feed-empty">Log ekhono khaali.</div>';
      return;
    }
    box.innerHTML = rows.map(l => {
      const cls = l.platform === 'system' ? 'system' : (MODE === 'facebook' ? 'fb' : 'wa');
      const name = l.platform === 'system' ? 'SYS' : (MODE === 'facebook' ? 'FB' : 'WA');
      return '<div class="soc-log-row"><span class="soc-log-time">' + fmtTime(l.at) + '</span>' +
        '<span class="soc-tag ' + cls + '">' + name + '</span>' +
        '<span class="soc-log-msg">' + esc(l.msg || '') + '</span></div>';
    }).join('');
  }

  function render() {
    const s = last;
    if (!s) return;
    const cfg = s.config || {};
    const fb = s.facebook || {};
    const wa = s.whatsapp || {};

    // Facebook card
    pill($('fbStatusPill'), FB_LABEL[fb.status] || fb.status || 'idle', fbPillClass(fb.status));
    $('fbUid').textContent = fb.uid || '—';
    $('fbCookieCount').textContent = fb.hasCookies ? (fb.cookieCount + ' cookie' + (fb.cookieCount === 1 ? '' : 's') + ' saved') : 'none saved';
    $('fbLastEvent').textContent = fb.lastEventAt ? (fmtTime(fb.lastEventAt) + ' · ' + ago(fb.lastEventAt)) : '—';
    const fbErr = $('fbError');
    fbErr.textContent = fb.lastError || '—';
    fbErr.className = 'v' + (fb.lastError ? ' err' : '');
    const fbCallState = $('fbCallState');
    if (fbCallState) {
      if (fb.callActive) {
        fbCallState.textContent = 'On call · Messenger · ' + (Number(fb.callTurns) || 0) + ' turns';
      } else if (cfg.fbCallAi !== true) {
        fbCallState.textContent = 'Off — call AI toggle bondho';
      } else if (fb.callEngine) {
        fbCallState.textContent = 'Ready — Messenger call ele AI phone tule kotha bolbe';
      } else if (fb.callLastError) {
        fbCallState.textContent = 'Not running — ' + fb.callLastError.slice(0, 60);
      } else {
        fbCallState.textContent = 'Starting…';
      }
      const fbCallCount = $('fbCallCount');
      if (fbCallCount) {
        fbCallCount.textContent = String(Number(fb.callsAnswered) || 0) + (fb.callLastError ? ' · err: ' + fb.callLastError.slice(0, 50) : '');
      }
    }

    // WhatsApp card
    pill($('waStatusPill'), WA_LABEL[wa.status] || wa.status || 'idle', waPillClass(wa.status));
    $('waMe').textContent = wa.me || '—';
    $('waLastEvent').textContent = wa.lastEventAt ? (fmtTime(wa.lastEventAt) + ' · ' + ago(wa.lastEventAt)) : '—';
    const waErr = $('waError');
    waErr.textContent = wa.lastError || '—';
    waErr.className = 'v' + (wa.lastError ? ' err' : '');
    const callState = $('waCallState');
    if (callState) {
      if (wa.callActive) {
        callState.textContent = 'On call · ' + (wa.callFrom || 'caller') + ' · ' + (Number(wa.callTurns) || 0) + ' turns';
      } else if (cfg.waCallAi === false) {
        callState.textContent = 'Off — call AI toggle bondho';
      } else if (wa.callEngine) {
        callState.textContent = 'Ready — 1:1 voice call ele AI phone tule kotha bolbe';
      } else if (wa.connected) {
        callState.textContent = 'Starting…';
      } else {
        callState.textContent = 'WhatsApp connect hole ready hobe';
      }
      const callCount = $('waCallCount');
      if (callCount) {
        callCount.textContent = String(Number(wa.callsAnswered) || 0) + (wa.callLastError ? ' · err: ' + wa.callLastError.slice(0, 50) : '');
      }
    }

    // QR panel
    const qrImg = $('waQrImg');
    const qrEmpty = $('waQrEmpty');
    const qrHint = $('waQrHint');
    if (wa.connected) {
      qrImg.classList.add('hidden');
      qrImg.removeAttribute('src');
      lastQrAt = 0;
      qrEmpty.innerHTML = '✅ WhatsApp connected — QR scan lagbe na. Ekhon personal message e auto-reply chalu.';
      qrHint.innerHTML = '<b>Connected.</b> Bot 24/7 message watch korche.';
    } else if (wa.qrDataUrl) {
      if (lastQrAt !== wa.qrAt || !qrImg.getAttribute('src')) {
        qrImg.src = wa.qrDataUrl;
        lastQrAt = wa.qrAt || 0;
      }
      qrImg.classList.remove('hidden');
      qrEmpty.classList.add('hidden');
      qrHint.innerHTML = '<b>WhatsApp → Linked Devices → Link a Device</b> · QR ' + (wa.qrAt ? ago(wa.qrAt) : 'just now') + ' banano, expire hoye gele auto-refresh hobe.';
    } else {
      qrImg.classList.add('hidden');
      qrImg.removeAttribute('src');
      lastQrAt = 0;
      qrEmpty.classList.remove('hidden');
      if (wa.status === 'starting' || wa.status === 'connecting') {
        qrEmpty.innerHTML = 'QR generate hocche… ektu wait korun.';
      } else if (wa.status === 'logged_out') {
        qrEmpty.innerHTML = 'Session logout hoyeche. <b>Generate / Refresh QR</b> chapun, notun QR asbe.';
      } else if (wa.status === 'disabled') {
        qrEmpty.innerHTML = 'WhatsApp listener OFF ache — niche "Platform listener ON" tick kore save korun ba <b>Generate / Refresh QR</b> chapun.';
      } else {
        qrEmpty.innerHTML = 'QR ekhono nei — <b>Generate / Refresh QR</b> chapun, tarpor phone-er WhatsApp → Linked Devices → Link a Device diye scan korun.';
      }
      qrHint.innerHTML = '<b>WhatsApp → Linked Devices → Link a Device</b> · QR rotate hoy, expire hoye gele refresh hobe.';
    }

    // pairing code display
    const pairEl = $('waPairCode');
    if (pairEl) {
      if (wa.connected) {
        pairEl.classList.add('hidden');
        pairEl.textContent = '';
      } else if (wa.pairingCode) {
        pairEl.textContent = wa.pairingCode;
        pairEl.classList.remove('hidden');
      } else {
        pairEl.classList.add('hidden');
        pairEl.textContent = '';
      }
    }

    // Settings / stats
    fillConfig(cfg, false);
    const platformOn = MODE === 'facebook' ? cfg.fbEnabled !== false : cfg.waEnabled !== false;
    pill($('autoPill'), cfg.autoReply ? (platformOn ? 'on' : 'platform off') : 'off', cfg.autoReply ? (platformOn ? 'ok' : 'warn') : 'mut');
    syncAiMode(!!cfg.autoReply);
    const stat = MODE === 'facebook' ? fb : wa;
    $('stReplied').textContent = String(stat.replied || 0);
    $('stSkipped').textContent = String(stat.skipped || 0);
    $('stLastReply').textContent = stat.lastReplyAt ? (fmtTime(stat.lastReplyAt) + ' · ' + ago(stat.lastReplyAt)) : '—';

    // Gemini key state
    const src = cfg.geminiKeySource || 'none';
    if (cfg.geminiKeySet) pill($('gemPill'), src === 'env' ? 'env key' : 'key saved', 'ok');
    else pill($('gemPill'), 'no key', 'warn');

    renderFeed(s.recentReplies);
    renderLogs(s.logs);
  }

  async function loadStatus(manual) {
    if (!token || loading) return;
    loading = true;
    try {
      const r = await api('/api/social/status');
      if (r.status === 200 && r.json && r.json.ok !== false) {
        last = r.json;
        render();
        if (manual) setMsg(MODE === 'facebook' ? 'fbMsg' : 'waMsg', 'Status refreshed · ' + fmtTime(Date.now()), 'ok');
      }
    } catch (e) {
      if (token) setMsg(MODE === 'facebook' ? 'fbMsg' : 'waMsg', e.message || 'Network error', 'err');
    } finally {
      loading = false;
    }
  }

  async function action(fn) {
    if (busy) return;
    busy = true;
    try { await fn(); } catch (e) {
      setMsg(MODE === 'facebook' ? 'fbMsg' : 'waMsg', e.message || 'Request failed', 'err');
    } finally { busy = false; }
  }

  // ---------- platform actions ----------
  $('fbConnectBtn').addEventListener('click', () => action(async () => {
    const raw = $('fbCookies').value.trim();
    const msgId = 'fbMsg';
    setMsg(msgId, 'Facebook login + MQTT connect hocche…', 'warn');
    const body = raw ? { cookies: raw } : {};
    const r = await api('/api/social/facebook/connect', body);
    if (r.status !== 200 || !r.json.ok) {
      if (r.json && r.json.status) { last = r.json.status; render(); }
      setMsg(msgId, (r.json && r.json.msg) || 'Connect failed', 'err');
      return;
    }
    $('fbCookies').value = '';
    last = r.json;
    render();
    setMsg(msgId, 'Cookies saved — Facebook connect hocche, status ektu por update hobe.', 'ok');
  }));
  $('fbDisconnectBtn').addEventListener('click', () => action(async () => {
    const r = await api('/api/social/facebook/disconnect', {});
    if (r.json && r.json.ok !== false) { last = r.json; render(); setMsg('fbMsg', 'Facebook listener bondho kora hoyeche.', 'ok'); }
  }));
  $('fbClearBtn').addEventListener('click', () => action(async () => {
    if (!confirm('Saved Facebook cookies clear korben? Listener bondho hobe, abar connect korte notun cookies lagbe.')) return;
    const r = await api('/api/social/facebook/clear', {});
    if (r.json && r.json.ok !== false) { last = r.json; render(); setMsg('fbMsg', 'Facebook cookies clear kora hoyeche.', 'ok'); }
  }));

  $('waConnectBtn').addEventListener('click', () => action(async () => {
    setMsg('waMsg', 'WhatsApp socket start hocche — QR ektu por ashbe…', 'warn');
    const r = await api('/api/social/whatsapp/connect', {});
    if (r.json && r.json.ok) { last = r.json; render(); setMsg('waMsg', 'QR generate hocche — niche image ashbe, phone diye scan korun.', 'ok'); }
    else setMsg('waMsg', (r.json && r.json.msg) || 'Connect failed', 'err');
  }));
  $('waPairBtn').addEventListener('click', () => action(async () => {
    const phone = String($('waPhoneInput').value || '').replace(/\D/g, '');
    if (phone.length < 10) { setMsg('waMsg', 'Puro number din country code soho (jemon 8801XXXXXXXXX)', 'warn'); return; }
    setMsg('waMsg', 'Pairing code banano hocche… ektu wait korun', 'warn');
    const r = await api('/api/social/whatsapp/pair', { phone });
    if (r.json && r.json.ok) {
      if (r.json.status) { last = r.json.status; render(); }
      if (r.json.code) { $('waPairCode').textContent = r.json.code; $('waPairCode').classList.remove('hidden'); }
      setMsg('waMsg', 'Pairing code ready: ' + (r.json.code || '') + ' — phone e WhatsApp → Linked Devices → Link with phone number e enter korun.', 'ok');
    } else {
      setMsg('waMsg', (r.json && r.json.msg) || 'Pairing code failed', 'err');
    }
  }));
  $('waLogoutBtn').addEventListener('click', () => action(async () => {
    if (!confirm('WhatsApp session logout kore auth clear korben? Notun QR scan korte hobe.')) return;
    const r = await api('/api/social/whatsapp/logout', {});
    if (r.json && r.json.ok !== false) { last = r.json; render(); setMsg('waMsg', 'WhatsApp logout hoyeche — notun QR scan korle abar connect hobe.', 'ok'); }
  }));

  // ---------- settings actions ----------
  $('fbAiToggle').addEventListener('click', () => action(async () => {
    const cur = !!(last && last.config && last.config.autoReply);
    const next = !cur;
    syncAiMode(next);
    const r = await api('/api/social/config', { autoReply: next });
    if (r.json && r.json.ok) {
      last = r.json;
      render();
      setMsg('fbMsg', next ? 'AI MODE ON — ekhon sob message er reply jabe.' : 'AI MODE OFF — kono message er reply jabe na.', 'ok');
    } else {
      syncAiMode(cur);
      setMsg('fbMsg', (r.json && r.json.msg) || 'AI mode change failed', 'err');
    }
  }));
  $('cfgSaveBtn').addEventListener('click', () => action(async () => {
    const body = {
      autoReply: $('cfgAutoReply').checked,
      ownerName: $('cfgOwner').value.trim(),
      botName: $('cfgBot').value.trim(),
      cooldownMin: Number($('cfgCooldown').value),
      replyNote: $('cfgNote').value.trim()
    };
    if (MODE === 'facebook') {
      body.fbEnabled = $('cfgPlatformEnabled').checked;
      if ($('cfgFbCallAi')) body.fbCallAi = $('cfgFbCallAi').checked;
    } else {
      body.waEnabled = $('cfgPlatformEnabled').checked;
      if ($('cfgWaCallAi')) body.waCallAi = $('cfgWaCallAi').checked;
    }
    const r = await api('/api/social/config', body);
    if (r.json && r.json.ok) {
      last = r.json;
      render();
      fillConfig(last.config, true);
      setMsg(MODE === 'facebook' ? 'fbMsg' : 'waMsg', 'Settings save hoyeche.', 'ok');
    } else {
      setMsg(MODE === 'facebook' ? 'fbMsg' : 'waMsg', (r.json && r.json.msg) || 'Save failed', 'err');
    }
  }));

  $('gemSaveBtn').addEventListener('click', () => action(async () => {
    const key = $('gemKey').value.trim();
    if (!key) { setMsg('gemMsg', 'Age Gemini API key paste korun.', 'warn'); return; }
    const r = await api('/api/social/config', { geminiKey: key });
    if (r.json && r.json.ok) {
      $('gemKey').value = '';
      last = r.json;
      render();
      setMsg('gemMsg', 'Gemini key save hoyeche (server-side, page e dekhano hobe na).', 'ok');
    } else setMsg('gemMsg', (r.json && r.json.msg) || 'Key save failed', 'err');
  }));
  $('gemClearBtn').addEventListener('click', () => action(async () => {
    const r = await api('/api/social/config', { clearGeminiKey: true });
    if (r.json && r.json.ok) {
      last = r.json;
      render();
      setMsg('gemMsg', 'Saved key remove kora hoyeche — ekhon instant Bangla fallback reply chalu.', 'ok');
    }
  }));

  $('testBtn').addEventListener('click', async () => {
    if (busy) return;
    const text = $('testText').value.trim() || 'ভাই কেমন আছেন?';
    const btn = $('testBtn');
    const out = $('testOut');
    busy = true; btn.disabled = true; btn.textContent = 'Testing…';
    try {
      const r = await api('/api/social/test', { text, platform: MODE });
      const j = r.json || {};
      if (j.ok) {
        const src = j.source === 'gemini' ? 'Gemini · ' + (j.model || '') : 'Instant Bangla fallback';
        out.innerHTML = esc(j.reply || '') + '<div class="soc-test-meta">' + esc(src) + ' · ' + (Number(j.ms) || 0) + 'ms</div>';
        out.classList.add('show');
      } else {
        out.textContent = j.msg || 'Test failed';
        out.classList.add('show');
      }
    } catch (e) {
      out.textContent = e.message || 'Network error';
      out.classList.add('show');
    } finally {
      busy = false; btn.disabled = false; btn.textContent = 'Test';
    }
  });
  $('testText').addEventListener('keydown', e => { if (e.key === 'Enter') $('testBtn').click(); });

  // ---------- boot ----------
  if (MODE === 'whatsapp') {
    document.title = 'WhatsApp Auto-Reply · Adiat Wingo Trading Zone';
    $('brandSub').textContent = 'Social auto-reply · WhatsApp';
    $('loginTitle').textContent = 'WhatsApp Auto-Reply';
    $('cfgPlatformLabel').textContent = 'WhatsApp listener ON (QR session)';
    if ($('fbCallAiRow')) $('fbCallAiRow').classList.add('hidden');
    $('feedTag').textContent = 'whatsapp';
    $('fbCard').classList.add('hidden');
    $('waCard').classList.remove('hidden');
  } else {
    $('cfgPlatformLabel').textContent = 'Facebook listener ON (Messenger MQTT)';
    if ($('waCallAiRow')) $('waCallAiRow').classList.add('hidden');
  }
  $('tabFb').classList.toggle('active', MODE === 'facebook');
  $('tabWa').classList.toggle('active', MODE === 'whatsapp');

  if (token) {
    showApp();
    loadStatus(false);
  } else {
    showLogin();
  }
})();
