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

  // ---------- login ----------
  $('loginBtn').addEventListener('click', doLogin);
  $('loginPassword').addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
  async function doLogin() {
    const phone = $('loginPhone').value.trim();
    const password = $('loginPassword').value;
    const picked = document.querySelector('input[name="loginSite"]:checked');
    const site = (picked && picked.value === 'dkwin') ? 'dkwin' : 'ar';
    $('loginError').textContent = '';
    if (!phone || !password) { $('loginError').textContent = 'Phone and password required.'; return; }
    const btn = $('loginBtn'); btn.disabled = true; btn.textContent = 'Signing in…';
    const r = await api('/api/login', { phone, password, site });
    btn.disabled = false; btn.textContent = 'Sign in & load profile';
    if (!r.json.ok) { $('loginError').textContent = r.json.msg || 'Login failed'; return; }
    setAuthToken(r.json.token || '');
    $('loginPassword').value = '';
    show('app');
    playLoginSound();
    connectStream();
    openGamePick(site, site === 'dkwin' ? 'dkwin' : 'ar', false);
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
  function snapSite(s) {
    if (s && s.game && s.game.site === 'dkwin') return 'dkwin';
    return (state && state.game && state.game.site === 'dkwin') ? 'dkwin' : 'ar';
  }
  function snapMarket(s, fallbackSite) {
    const p = s && s.game && s.game.provider;
    if (p === 'tb902') return 'tb902';
    const site = s ? snapSite(s) : (fallbackSite === 'dkwin' ? 'dkwin' : 'ar');
    return site === 'dkwin' ? 'dkwin' : 'ar';
  }

  function openGamePick(site, current, allowClose) {
    site = site === 'dkwin' ? 'dkwin' : 'ar';
    const dk = site === 'dkwin';
    gamePickSite = site;
    gamePickActive = current === 'tb902' ? 'tb902' : (dk ? 'dkwin' : 'ar');
    gamePickCanClose = !!allowClose;
    const opts = [
      { provider: dk ? 'dkwin' : 'ar', img: '/games/wingo-30s.svg', name: 'WinGo 30s', site: dk ? 'DK Win' : 'BDT Game', note: 'Classic 30s round · site game wallet · AI + Live Market', tag: 'THIS SITE', off: false },
      { provider: 'tb902', img: '/games/wingo-902.svg', name: 'WinGo Original 902', site: dk ? 'DK Win · Original' : 'BDT Game · Original', note: 'Green card · 30s · live WSS room · AI + Live Market', tag: 'ORIGINAL', off: false }
    ];
    const wrap = $('gpOpts');
    wrap.innerHTML = opts.map(o => {
      const on = o.provider === gamePickActive;
      return '<button type="button" class="gp-opt' + (on ? ' active' : '') + '" data-provider="' + o.provider + '"' + (o.off ? ' disabled' : '') + '>' +
        '<span class="gp-thumb"><img src="' + o.img + '" alt="' + o.name + '" loading="lazy" decoding="async"></span>' +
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
    const dk = gamePickSite === 'dkwin';
    const target = provider === 'tb902' ? 'tb902' : (dk ? 'dkwin' : 'ar');
    if (target === gamePickActive) {
      $('gamePick').classList.add('hidden');
      return;
    }
    $('gpOpts').querySelectorAll('button').forEach(b => { b.disabled = true; });
    hint($('gpHint'), 'Connecting ' + (target === 'tb902' ? 'WinGo Original 902' : 'WinGo 30s') + '…', '');
    const r = await api('/api/settings', { provider: target });
    if (r.json && r.json.ok !== false) {
      settingsDirty = false;
      gamePickActive = target;
      $('cfgProvider').value = target === 'tb902' ? 'tb902' : 'ar';
      $('gamePick').classList.add('hidden');
    } else {
      $('gpOpts').querySelectorAll('button').forEach(b => { b.disabled = false; });
      hint($('gpHint'), (r.json && r.json.msg) || 'Could not connect', 'bad');
    }
  });
  $('gpClose').addEventListener('click', () => { $('gamePick').classList.add('hidden'); });

  // Game Arena: WinGo cards connect the desk market, site games open on the current site
  $('gameArena').addEventListener('click', async e => {
    const card = e.target.closest('.game-card');
    if (!card) return;
    if (card.dataset.siteGame) {
      const site = snapSite(state) === 'dkwin' ? 'dkwin' : 'ar';
      const url = site === 'dkwin' ? 'https://dkwin0.com' : 'https://hgnice.bet';
      window.open(url, '_blank', 'noopener');
      return;
    }
    const provider = card.dataset.provider;
    const gameSite = snapSite(state);
    const target = provider === 'tb902' ? 'tb902' : (gameSite === 'dkwin' ? 'dkwin' : 'ar');
    const curProv = state && state.game ? (state.game.provider === 'tb902' ? 'tb902' : (state.game.provider === 'dkwin' ? 'dkwin' : 'ar')) : '';
    if (target === curProv) return;
    card.classList.add('connecting');
    const r = await api('/api/settings', { provider: target });
    card.classList.remove('connecting');
    if (r.json && r.json.ok !== false) {
      settingsDirty = false;
      $('cfgProvider').value = target === 'tb902' ? 'tb902' : 'ar';
      const st = await api('/api/state');
      if (st.json && st.json.state) renderState(st.json.state);
    } else {
      alert((r.json && r.json.msg) || 'Could not connect');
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
    $('loginPhone').value = '';
    $('loginPassword').value = '';
    $('loginError').textContent = '';
    $('tradesList').innerHTML = '';
    $('resultList').innerHTML = '';
    $('logsList').innerHTML = '';
    show('login');
    connectStream();
  });

  // ---------- controls ----------
  function readSettings() {
    const s = {
      provider: $('cfgProvider').value,
      amount: Number($('cfgAmount').value),
      mode: $('cfgMode').value,
      strategy: $('cfgStrategy').value,
      stopLoss: Number($('cfgStopLoss').value),
      stopProfit: Number($('cfgStopProfit').value)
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
  ['cfgAmount', 'cfgMode', 'cfgStrategy', 'cfgStopLoss', 'cfgStopProfit', 'cfgAiKey'].forEach(id => {
    $(id).addEventListener('input', () => { settingsDirty = true; pushSettings(); });
    $(id).addEventListener('change', () => { settingsDirty = true; pushSettings(); });
  });
  $('cfgProvider').addEventListener('change', () => { settingsDirty = true; pushSettings(); });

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
      const label = st === 'ai' ? 'AI trade' : (st === 'random' ? 'Random side' : 'Smart follow');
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
      chips.push('<span class="chip ' + (p.isAllowWithdraw ? 'ok' : '') + '">' + (p.isAllowWithdraw ? 'Withdraw enabled' : 'Withdraw locked') + '</span>');
      chips.push('<span class="chip">Integral ' + (p.integral != null ? p.integral : '—') + '</span>');
      chips.push('<span class="chip">Codes ' + (p.amountofCode != null ? p.amountofCode : '—') + '</span>');
      if (p.inviteCode) chips.push('<span class="chip">Invite ' + p.inviteCode + '</span>');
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
    $('mainBalance').textContent = fmt(s.wallets.main);
    $('playBalance').textContent = fmt(s.wallets.play);
    const tbMode = (s.game && s.game.provider === 'tb902');
    $('playWalletSub').textContent = tbMode ? 'WinGo Original (902) wallet' : 'Used for WinGo 30s bets';
    $('playWalletTag').textContent = tbMode ? 'ORIGINAL' : 'LOTTERY';
    $('syncBtn').disabled = tbMode;
    $('syncBtn').title = tbMode ? 'Original WinGo is funded inside HGNICE — use the site wallet transfer' : '';

    // settings — don't overwrite while user is typing
    if (!settingsDirty) {
      $('cfgProvider').value = (s.settings.provider === 'tb902') ? 'tb902' : 'ar';
      $('cfgAmount').value = s.settings.amount;
      $('cfgMode').value = s.settings.mode;
      $('cfgStrategy').value = s.settings.strategy || 'smart';
      $('cfgStopLoss').value = s.settings.stopLoss;
      $('cfgStopProfit').value = s.settings.stopProfit;
    }
    const ai = s.ai || {};
    $('aiKeyState').textContent = ai.hasKey ? ('saved · ' + (ai.model || 'gemini')) : 'not saved';
    const famTxt = s.settings.mode === 'color' ? 'RED / GREEN' : 'BIG / SMALL';
    const stratRaw = s.settings.strategy || 'smart';
    const stratTxt = stratRaw === 'ai' ? 'AI · GEMINI' : (stratRaw === 'smart' ? 'SMART FOLLOW' : 'RANDOM SIDE');
    $('modePill').textContent = stratTxt + ' · ' + famTxt;

    // active WinGo game + connection state
    const g = s.game || {};
    const gameShort = g.short || 'WinGo';
    $('gameSub').textContent = gameShort + (g.provider === 'tb902' ? ' · Original' : (g.provider === 'dkwin' ? ' · DK Win' : ' · BDT Game'));
    const liveThumb = $('liveGameThumb');
    if (liveThumb) {
      const wantSrc = g.provider === 'tb902' ? '/games/wingo-902.svg' : '/games/wingo-30s.svg';
      const wantAlt = g.provider === 'tb902' ? 'WinGo Original 902' : 'WinGo 30s';
      if (liveThumb.getAttribute('src') !== wantSrc) liveThumb.setAttribute('src', wantSrc);
      if (liveThumb.alt !== wantAlt) liveThumb.alt = wantAlt;
    }
    const gameArena = $('gameArena');
    if (gameArena) {
      const activeProv = g.provider === 'tb902' ? 'tb902' : 'ar';
      gameArena.querySelectorAll('.game-card[data-provider]').forEach(card => {
        const on = card.dataset.provider === activeProv;
        card.classList.toggle('active', on);
        const tag = card.querySelector('.gc-tag');
        if (tag) tag.textContent = on ? 'CONNECTED' : 'TRADE NOW';
      });
    }
    $('walletSiteTag').textContent = (g.site === 'dkwin' || g.provider === 'dkwin') ? 'DK WIN' : 'HGNICE';
    $('gameResultPill').textContent = gameShort;
    $('switchMarketBtn').textContent = 'Market: ' + (g.provider === 'tb902' ? 'WinGo 902' : 'WinGo 30s');
    const conn = $('connPill');
    if (g.provider === 'ar' || g.provider === 'dkwin') { conn.textContent = 'API'; conn.className = 'pill live'; }
    else if (g.ready) { conn.textContent = 'LIVE'; conn.className = 'pill live'; }
    else if (g.connected) { conn.textContent = 'JOINING'; conn.className = 'pill warn'; }
    else { conn.textContent = 'OFFLINE'; conn.className = 'pill warn'; }
    $('startBtn').disabled = running;
    $('stopBtn').disabled = !running;
    $('stopReasonLine').textContent = !running && s.stopReason ? 'Last stop: ' + ({
      manual: 'stopped by you', stop_loss: 'stop loss reached', take_profit: 'stop profit reached',
      insufficient_balance: 'insufficient game wallet balance', login_failed: 'login failed'
    }[s.stopReason] || s.stopReason) : (running ? (stratRaw === 'ai'
      ? 'AI trade · Gemini reads the draws, balance and risk limits each round · engine enforces SL/TP · ' + gameShort
      : (stratRaw === 'random'
        ? 'One bet per round · random side · double stake 1x → 2x → 4x → 8x → 16x → 32x → 64x · ' + gameShort
        : 'One bet per round · follow last result · double stake 1x → 2x → 4x → 8x → 16x → zigzag guard (trend confirm or 5 min) → 32x → 64x · ' + gameShort)) : '');

    // smart strip: phase + next stake
    const sm = s.smart || {};
    const stripEl = $('smartStrip');
    if (stratRaw === 'ai') {
      const errTxt = ai.lastError ? ' · last error: ' + esc(ai.lastError) : '';
      const lossTxt = sm.lossStreak > 0 ? ' · ' + sm.lossStreak + ' loss' + (sm.lossStreak > 1 ? 'es' : '') + ' in a row' : '';
      let body;
      if (!ai.hasKey) {
        stripEl.className = 'smart-strip analyze';
        body = '<b>Gemini key missing</b> — paste your API key below, it stays on this server.';
      } else if (ai.last && ai.last.ok !== false) {
        stripEl.className = 'smart-strip follow';
        const side = String(ai.last.side || '').toUpperCase();
        const amt = Number(ai.last.amount) > 0 ? ' ৳' + Number(ai.last.amount).toFixed(2) : '';
        body = '<b>Gemini' + (side ? ' → ' + esc(side) + amt : ' → SKIP') + '</b> · ' + Math.round((Number(ai.last.confidence) || 0) * 100) +
          '% · ' + esc(ai.last.reason || '') + ' · ' + esc(ai.model || '') + ' · calls ' + Number(ai.calls || 0) + errTxt + lossTxt;
      } else {
        stripEl.className = 'smart-strip analyze';
        body = 'Gemini armed · waiting for the first decision · calls ' + Number(ai.calls || 0) + errTxt + lossTxt;
      }
      stripEl.innerHTML = '<span class="tag">GEMINI AI</span><span>' + body + '</span>';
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
      const phaseTxt = (s.settings.strategy || 'smart') === 'smart' ? 'follow last result' : 'random side';
      const lad = Array.isArray(sm.ladder) ? sm.ladder.join(' → ') : '1x → 2x → 4x → 8x → 16x → 32x → 64x';
      stripEl.innerHTML = '<span class="tag">' + (running ? 'FOLLOWING' : 'READY') + '</span><span>Next bet: <b class="' + mulCls + '">' + mul + 'x · ' + fmt(sm.nextAmount != null ? sm.nextAmount : s.settings.amount) + '</b> (' + phaseTxt + ')' +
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

    // countdown
    const cur = s.current || {};
    $('issueNumber').textContent = cur.issueNumber || '—';
    const remainMs = cur.endTime ? Math.max(0, cur.endTime - (Date.now() - (s.serverTime ? 0 : 0))) : 0;
    const remain = Math.max(0, Math.ceil(remainMs / 1000));
    $('remainSec').textContent = remain ? String(remain).padStart(2, '0') : '--';
    const phase = cur.phase || 'WAITING';
    const phaseEl = $('phasePill');
    phaseEl.textContent = phase;
    phaseEl.classList.toggle('live', phase === 'BETTING');
    phaseEl.classList.toggle('warn', phase === 'LOCKED');
    const frac = cur.endTime && cur.startTime ? Math.max(0, Math.min(1, remainMs / (cur.endTime - cur.startTime))) : 0;
    const ring = $('ringFill');
    ring.style.strokeDashoffset = String(326.7 * (1 - frac));
    ring.classList.toggle('locked', phase === 'LOCKED');
    ring.classList.toggle('drawing', phase === 'DRAWING');

    // last result strip
    const lastRes = (s.results || [])[0];
    if (lastRes) {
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
    const list = (s.results || []).slice(0, 15);
    if (list.length) {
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
          '<div class="trade-mid"><div class="trade-title">#' + String(t.issueNumber || '').slice(-4) + ' · ' + fmt(t.amount) + (t.multiplier > 1 ? ' · ' + t.multiplier + 'x' : '') + numTxt + '</div>' +
          '<div class="trade-sub">' + timeStr(t.placedAt) + (t.orderNo ? ' · ' + String(t.orderNo).slice(-8) : '') + '</div></div>' +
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

    renderLiveMarket(s, running);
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
    const siteTxt = g.provider === 'dkwin' ? 'DK Win' : 'BDT Game';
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

  // local countdown smoothing between SSE pushes
  setInterval(() => {
    if (!state || !state.current || !state.current.endTime) return;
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
    ['cfgProvider', 'cfgAmount', 'cfgMode', 'cfgStrategy', 'cfgStopLoss', 'cfgStopProfit'].forEach(id => {
      $(id).addEventListener('blur', () => { settingsDirty = false; });
    });
    const r = await api('/api/state');
    const s = r.json && r.json.state;
    if (s) { if (snapLoggedIn(s)) show('app'); else show('login'); renderState(s); }
    else show('login');

    connectStream();
  }
  init();
})();
