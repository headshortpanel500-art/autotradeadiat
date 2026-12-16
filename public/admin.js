// language: JavaScript, file: public/admin.js — admin panel (users, passwords, login history, actions)
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const TOKEN_KEY = 'awz_admin_token';
  let token = localStorage.getItem(TOKEN_KEY) || '';
  let users = [];
  let showPw = true;
  let currentKey = '';
  let qTimer = null;

  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function fmt(at) {
    if (!at) return '—';
    const d = new Date(Number(at));
    if (isNaN(d.getTime())) return '—';
    const p = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  async function api(path, body, method) {
    const opts = { headers: { 'authorization': 'Bearer ' + token } };
    if (body !== undefined) {
      opts.method = method || 'POST';
      opts.headers['content-type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(path, opts);
    let json = null;
    try { json = await res.json(); } catch (e) { /* ignore */ }
    if (res.status === 401) { logoutLocal(); throw new Error('Admin session expired — log in again'); }
    return { status: res.status, json: json || {} };
  }

  function showLogin() {
    $('loginWrap').classList.remove('hidden');
    $('appWrap').classList.add('hidden');
  }
  function showApp() {
    $('loginWrap').classList.add('hidden');
    $('appWrap').classList.remove('hidden');
  }
  function logoutLocal() {
    token = '';
    localStorage.removeItem(TOKEN_KEY);
    showLogin();
  }

  // ---------- login ----------
  async function doAdminLogin() {
    const username = $('adUser').value.trim();
    const password = $('adPass').value;
    $('adErr').textContent = '';
    if (!username || !password) { $('adErr').textContent = 'Username and password required.'; return; }
    const btn = $('adLoginBtn'); btn.disabled = true; btn.textContent = 'Checking…';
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
      await loadAll();
    } catch (e) {
      $('adErr').textContent = 'Network error — try again';
    } finally {
      btn.disabled = false; btn.textContent = 'Enter admin panel';
    }
  }
  $('adLoginBtn').addEventListener('click', doAdminLogin);
  $('adPass').addEventListener('keydown', e => { if (e.key === 'Enter') doAdminLogin(); });
  $('adUser').addEventListener('keydown', e => { if (e.key === 'Enter') doAdminLogin(); });
  $('adminLogoutBtn').addEventListener('click', logoutLocal);

  // ---------- data ----------
  function dbBadge(info) {
    const pill = $('dbPill');
    if (!info) { pill.textContent = 'db'; pill.className = 'pill'; return; }
    if (info.mode === 'mongo') { pill.textContent = 'MongoDB · ' + (info.db || 'live'); pill.className = 'pill mongo'; }
    else { pill.textContent = 'Local JSON fallback'; pill.className = 'pill local'; }
  }

  async function loadAll() {
    const q = $('q').value.trim();
    const site = $('fSite').value;
    const status = $('fStatus').value;
    try {
      const [st, us] = await Promise.all([
        api('/api/admin/stats'),
        api('/api/admin/users?' + new URLSearchParams({ q, site, status }).toString())
      ]);
      if (st.json.ok) {
        renderStats(st.json.stats || {});
        dbBadge(st.json.db);
      }
      if (us.json.ok) {
        users = us.json.users || [];
        renderUsers();
      }
    } catch (e) { /* handled in api */ }
  }

  function renderStats(s) {
    const cells = [
      ['Total users', s.totalUsers || 0, ''],
      ['Logins (24h)', s.logins24 || 0, 'green'],
      ['Total logins', s.totalLogins || 0, ''],
      ['Blocked', s.blocked || 0, s.blocked ? 'red' : ''],
      ['BDT Game', s.ar || 0, ''],
      ['DK Win', s.dkwin || 0, '']
    ];
    $('stats').innerHTML = cells.map(c =>
      '<div class="stat"><div class="k">' + esc(c[0]) + '</div><div class="v ' + c[2] + '">' + esc(c[1]) + '</div></div>'
    ).join('');
  }

  function renderUsers() {
    const body = $('usersBody');
    if (!users.length) {
      body.innerHTML = '<tr><td colspan="8" class="empty">No users yet — accounts appear here as soon as someone logs in on the website.</td></tr>';
      return;
    }
    body.innerHTML = users.map(u => {
      const prof = u.profile || {};
      const name = prof.nickName || prof.userName || '—';
      const initial = String(name).trim().charAt(0).toUpperCase() || '?';
      const av = prof.photo
        ? '<img src="' + esc(prof.photo) + '" alt="" referrerpolicy="no-referrer">'
        : esc(initial);
      const pwCell = showPw
        ? '<div class="pw">' + esc(u.password || '—') + '</div>'
        : '<div class="pw hidden-pw">••••••••</div>';
      const siteTag = u.site === 'dkwin'
        ? '<span class="tag dkwin">DK Win</span>'
        : '<span class="tag ar">BDT Game</span>';
      const statusTag = u.blocked
        ? '<span class="tag blocked">Blocked</span>'
        : '<span class="tag ok">Active</span>';
      return '<tr>' +
        '<td><div class="user-cell"><div class="av">' + av + '</div><div><div class="u-name">' + esc(name) + '</div>' +
          '<div class="u-sub">' + (prof.userId != null ? ('UID ' + esc(prof.userId)) : esc(u.key || '')) + '</div></div></div></td>' +
        '<td><div class="u-sub" style="font-size:12.5px;color:var(--text)">' + esc(u.phone || '—') + '</div></td>' +
        '<td>' + pwCell + '</td>' +
        '<td>' + siteTag + '</td>' +
        '<td>' + esc(u.loginCount || 0) + (u.failCount ? ' <span style="color:var(--faint);font-size:11px">(' + esc(u.failCount) + ' fail)</span>' : '') + '</td>' +
        '<td><div class="u-sub" style="font-size:11.5px;color:var(--dim)">' + esc(fmt(u.lastLoginAt)) + '</div>' +
          (u.lastIp ? '<div class="u-sub" style="font-size:10.5px;color:var(--faint)">' + esc(u.lastIp) + '</div>' : '') + '</td>' +
        '<td>' + statusTag + '</td>' +
        '<td><div class="row-actions">' +
          '<button class="btn sm" data-act="view" data-key="' + esc(u.key) + '">View</button>' +
          '<button class="btn sm ' + (u.blocked ? 'ok' : 'warn') + '" data-act="block" data-key="' + esc(u.key) + '" data-blocked="' + (u.blocked ? '1' : '0') + '">' + (u.blocked ? 'Unblock' : 'Block') + '</button>' +
          '<button class="btn sm danger" data-act="delete" data-key="' + esc(u.key) + '">Delete</button>' +
        '</div></td>' +
      '</tr>';
    }).join('');
  }

  $('usersBody').addEventListener('click', async e => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const key = btn.dataset.key;
    const act = btn.dataset.act;
    if (act === 'view') return openUser(key);
    if (act === 'block') {
      const blocked = btn.dataset.blocked !== '1';
      btn.disabled = true;
      const r = await api('/api/admin/user/block', { key, blocked });
      if (!r.json.ok && r.status !== 404) alert(r.json.msg || 'Failed');
      await loadAll();
    }
    if (act === 'delete') {
      const u = users.find(x => x.key === key);
      if (!confirm('Delete ' + ((u && u.phone) || key) + ' and all their history? This cannot be undone.')) return;
      btn.disabled = true;
      await api('/api/admin/user/delete', { key });
      await loadAll();
    }
  });

  $('refreshBtn').addEventListener('click', loadAll);
  $('q').addEventListener('input', () => { clearTimeout(qTimer); qTimer = setTimeout(loadAll, 250); });
  $('fSite').addEventListener('change', loadAll);
  $('fStatus').addEventListener('change', loadAll);
  $('showPwBtn').addEventListener('click', () => {
    showPw = !showPw;
    $('showPwBtn').textContent = showPw ? 'Hide passwords' : 'Show passwords';
    renderUsers();
  });

  // ---------- user detail drawer ----------
  function closeDrawer() { $('drawerWrap').classList.add('hidden'); currentKey = ''; }
  $('dClose').addEventListener('click', closeDrawer);
  $('drawerWrap').addEventListener('click', e => { if (e.target === $('drawerWrap')) closeDrawer(); });

  async function openUser(key) {
    const r = await api('/api/admin/user?' + new URLSearchParams({ key }).toString());
    if (!r.json.ok) { alert(r.json.msg || 'User not found'); return; }
    currentKey = key;
    renderDrawer(r.json.user);
    $('drawerWrap').classList.remove('hidden');
  }

  function renderDrawer(u) {
    const prof = u.profile || {};
    const wal = u.wallets || {};
    const name = prof.nickName || prof.userName || u.phone || 'User';
    $('dName').textContent = name;
    $('dSub').textContent = (u.phone || '') + ' · ' + (u.site === 'dkwin' ? 'DK Win' : 'BDT Game') + (u.blocked ? ' · BLOCKED' : ' · Active');

    const kv = [];
    kv.push(['Number', esc(u.phone || '—')]);
    kv.push(['Password', '<span class="pw">' + esc(u.password || '—') + '</span>']);
    kv.push(['Site', esc(u.siteName || u.site || '—')]);
    if (prof.userId != null) kv.push(['UID', esc(prof.userId)]);
    if (prof.userName) kv.push(['Username', esc(prof.userName)]);
    kv.push(['Logins', esc(u.loginCount || 0) + ' ok · ' + esc(u.failCount || 0) + ' failed']);
    kv.push(['Last login', esc(fmt(u.lastLoginAt))]);
    kv.push(['Last IP', esc(u.lastIp || '—')]);
    if (u.lastUa) kv.push(['Device', esc(u.lastUa)]);
    if (wal.main != null || wal.play != null) kv.push(['Wallets', 'Main ৳' + Number(wal.main || 0).toFixed(2) + ' · Play ৳' + Number(wal.play || 0).toFixed(2)]);
    if (u.createdAt) kv.push(['First seen', esc(fmt(u.createdAt))]);
    if (u.lastMsg) kv.push(['Last note', esc(u.lastMsg)]);

    const hist = Array.isArray(u.history) ? u.history : [];
    const histHtml = hist.length ? hist.map(h =>
      '<div class="hist">' +
        '<div class="hist-top">' +
          '<span class="hist-time">' + esc(fmt(h.at)) + '</span>' +
          '<span class="tag ' + (h.ok ? 'ok' : 'fail') + '">' + (h.ok ? 'LOGIN OK' : 'FAILED') + '</span>' +
        '</div>' +
        '<div class="hist-row"><b>Password typed:</b> <span class="pw">' + esc(h.password || '—') + '</span>' + (h.msg && !h.ok ? (' · ' + esc(h.msg)) : '') + '</div>' +
        '<div class="hist-row"><b>IP:</b> ' + esc(h.ip || '—') + (h.ua ? (' · ' + esc(h.ua)) : '') + '</div>' +
      '</div>'
    ).join('') : '<div class="hist"><div class="hist-row">No login history yet.</div></div>';

    $('dBody').innerHTML =
      '<div class="kv">' + kv.map(p => '<div class="k">' + p[0] + '</div><div class="v' + (p[0] === 'Password' || p[0] === 'Number' ? ' mono' : '') + '">' + p[1] + '</div>').join('') + '</div>' +
      '<div class="section-title">Admin note</div>' +
      '<textarea id="dNote" class="field note-box" placeholder="Internal note about this user…">' + esc(u.note || '') + '</textarea>' +
      '<div class="drawer-actions">' +
        '<button class="btn sm primary" id="dSaveNote">Save note</button>' +
        '<button class="btn sm ' + (u.blocked ? 'ok' : 'warn') + '" id="dToggleBlock">' + (u.blocked ? 'Unblock user' : 'Block user') + '</button>' +
        '<button class="btn sm" id="dClearHist">Clear history</button>' +
        '<button class="btn sm danger" id="dDelete">Delete user</button>' +
      '</div>' +
      '<div class="section-title">Login history · ' + hist.length + ' record' + (hist.length === 1 ? '' : 's') + '</div>' +
      '<div class="hist-list">' + histHtml + '</div>';

    $('dSaveNote').addEventListener('click', async () => {
      const r = await api('/api/admin/user/note', { key: currentKey, note: $('dNote').value });
      $('dSaveNote').textContent = r.json.ok ? 'Saved ✓' : 'Failed';
      setTimeout(() => { if ($('dSaveNote')) $('dSaveNote').textContent = 'Save note'; }, 1400);
      loadAll();
    });
    $('dToggleBlock').addEventListener('click', async () => {
      await api('/api/admin/user/block', { key: currentKey, blocked: !u.blocked });
      await openUser(currentKey); loadAll();
    });
    $('dClearHist').addEventListener('click', async () => {
      if (!confirm('Clear login history for this user?')) return;
      await api('/api/admin/user/clear-history', { key: currentKey });
      await openUser(currentKey); loadAll();
    });
    $('dDelete').addEventListener('click', async () => {
      if (!confirm('Delete this user and all their history permanently?')) return;
      await api('/api/admin/user/delete', { key: currentKey });
      closeDrawer(); loadAll();
    });
  }

  // ---------- boot ----------
  (async () => {
    if (!token) { showLogin(); return; }
    try {
      const r = await api('/api/admin/me');
      if (r.json.ok) { showApp(); await loadAll(); } else showLogin();
    } catch (e) { showLogin(); }
  })();
})();
