// language: JavaScript, file: public/admin.js — admin panel (users, passwords, login history, actions)
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const TOKEN_KEY = 'awz_admin_token';
  const BACKUP_KEY = 'awz_admin_users_backup';
  const DELETED_KEY = 'awz_admin_deleted_keys';
  let token = localStorage.getItem(TOKEN_KEY) || '';
  let users = [];
  let showPw = true;
  let currentKey = '';
  let qTimer = null;
  let backupAt = 0;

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

  // Browser-side user backup: the admin panel keeps a snapshot of every user it has seen so a
  // Render restart (ephemeral disk / Mongo outage) or expired admin token never loses the list.
  function readBackup() {
    try {
      const b = JSON.parse(localStorage.getItem(BACKUP_KEY) || 'null');
      return b && Array.isArray(b.users) ? b.users : [];
    } catch (e) { return []; }
  }
  function writeBackup(list) {
    try {
      if (!Array.isArray(list) || !list.length) return;
      localStorage.setItem(BACKUP_KEY, JSON.stringify({ at: Date.now(), users: list }));
    } catch (e) { /* storage blocked or full */ }
  }
  function deletedKeySet() {
    try { return new Set(JSON.parse(localStorage.getItem(DELETED_KEY) || '[]')); } catch (e) { return new Set(); }
  }
  function markDeletedKey(key) {
    try {
      const s = deletedKeySet();
      s.add(key);
      localStorage.setItem(DELETED_KEY, JSON.stringify(Array.from(s).slice(-1000)));
    } catch (e) { /* ignore */ }
    writeBackup(readBackup().filter(u => u && u.key !== key));
  }
  async function restoreBackupIfNeeded() {
    const deleted = deletedKeySet();
    const backup = readBackup().filter(u => u && u.key && !deleted.has(u.key));
    if (!backup.length) return;
    try {
      const r = await api('/api/admin/users/restore', { users: backup });
      if (r.json && r.json.restored > 0) console.log('[admin] restored ' + r.json.restored + ' user(s) from browser backup');
    } catch (e) { /* handled by api() */ }
  }
  async function refreshBackup(force) {
    if (!token) return;
    const now = Date.now();
    if (!force && now - backupAt < 20000) return;
    backupAt = now;
    try {
      const r = await api('/api/admin/backup');
      const list = (r.json && r.json.users) || [];
      if (!list.length) return;
      const byKey = {};
      for (const u of readBackup()) if (u && u.key) byKey[u.key] = u;
      for (const u of list) if (u && u.key) byKey[u.key] = u; // newer server copy wins
      writeBackup(Object.values(byKey));
    } catch (e) { /* backup refresh is best-effort */ }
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
      await restoreBackupIfNeeded();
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
    if (!info) { pill.textContent = 'db'; pill.className = 'ad-pill'; return; }
    if (info.mode === 'mongo') { pill.textContent = 'MongoDB · ' + (info.db || 'live'); pill.className = 'ad-pill mongo'; }
    else { pill.textContent = 'Local JSON fallback'; pill.className = 'ad-pill local'; }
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
      refreshBackup().catch(() => {});
    } catch (e) { /* handled in api */ }
  }

  function renderStats(s) {
    const cells = [
      ['Total users', s.totalUsers || 0, ''],
      ['Logins (24h)', s.logins24 || 0, 'green'],
      ['Total logins', s.totalLogins || 0, ''],
      ['Pending approval', s.pending || 0, s.pending ? 'red' : ''],
      ['Blocked', s.blocked || 0, s.blocked ? 'red' : ''],
      ['BDT Game', s.ar || 0, ''],
      ['DK Win', s.dkwin || 0, ''],
      ['AmarClub', s.amarclub || 0, ''],
      ['BGD88', s.bgd88 || 0, ''],
      ['Quotex', s.quotex || 0, '']
    ];
    $('stats').innerHTML = cells.map(c =>
      '<div class="ad-stat"><div class="k">' + esc(c[0]) + '</div><div class="v ' + c[2] + '">' + esc(c[1]) + '</div></div>'
    ).join('');
  }

  function renderUsers() {
    const body = $('usersBody');
    if (!users.length) {
      body.innerHTML = '<tr><td colspan="9" class="ad-empty">No users yet — accounts appear here as soon as someone logs in on the website.</td></tr>';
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
        ? '<div class="ad-pw">' + esc(u.password || '—') + '</div>'
        : '<div class="ad-pw masked">••••••••</div>';
      const siteTag = u.site === 'dkwin'
        ? '<span class="ad-tag dkwin">DK Win</span>'
        : (u.site === 'amarclub' ? '<span class="ad-tag amarclub">AmarClub</span>'
          : (u.site === 'bgd88' ? '<span class="ad-tag bgd88">BGD88</span>'
            : (u.site === 'quotex' ? '<span class="ad-tag quotex">Quotex</span>' : '<span class="ad-tag ar">BDT Game</span>')));
      const pending = u.approved === false;
      const statusTag = u.blocked
        ? '<span class="ad-tag blocked">Blocked</span>'
        : (pending ? '<span class="ad-tag blocked">Pending</span>'
          : (u.botOff ? '<span class="ad-tag blocked">Bot OFF</span>' : '<span class="ad-tag ok">Active</span>'));
      const wal = u.wallets || {};
      const hasWal = wal.main != null || wal.play != null;
      const money = n => '৳' + (Number(n) || 0).toFixed(2);
      const balCell = hasWal
        ? '<div class="ad-bal"><span class="ad-bal-play">' + money(wal.play) + '</span><small>play</small></div>' +
          '<div class="ad-usub" style="font-size:10.5px;color:var(--text-faint)">main ' + money(wal.main) + '</div>'
        : '<span class="ad-usub" style="font-size:11px;color:var(--text-faint)">—</span>';
      return '<tr>' +
        '<td><div class="ad-user"><div class="ad-av">' + av + '</div><div><div class="ad-uname">' + esc(name) + '</div>' +
          '<div class="ad-usub">' + (prof.userId != null ? ('UID ' + esc(prof.userId)) : esc(u.key || '')) + '</div></div></div></td>' +
        '<td><div class="ad-phone">' + esc(u.phone || '—') + '</div></td>' +
        '<td>' + pwCell + '</td>' +
        '<td>' + siteTag + '</td>' +
        '<td>' + balCell + '</td>' +
        '<td><div class="ad-phone" style="font-size:12px">' + esc(u.loginCount || 0) + (u.failCount ? ' <span style="color:var(--text-faint);font-size:10.5px">(' + esc(u.failCount) + ' fail)</span>' : '') + '</div></td>' +
        '<td><div class="ad-usub" style="font-size:11.5px;color:var(--text-dim)">' + esc(fmt(u.lastLoginAt)) + '</div>' +
          (u.lastIp ? '<div class="ad-usub" style="font-size:10.5px;color:var(--text-faint)">' + esc(u.lastIp) + '</div>' : '') + '</td>' +
        '<td>' + statusTag + '</td>' +
        '<td><div class="ad-row-actions">' +
          '<button class="btn btn-ghost" data-act="view" data-key="' + esc(u.key) + '">View</button>' +
          '<button class="btn ' + (pending ? 'ad-ok' : 'ad-warn') + '" data-act="approve" data-key="' + esc(u.key) + '" data-approved="' + (pending ? '0' : '1') + '">' + (pending ? 'Approve' : 'Revoke') + '</button>' +
          '<button class="btn ' + (u.botOff ? 'ad-ok' : 'ad-warn') + '" data-act="botoff" data-key="' + esc(u.key) + '" data-botoff="' + (u.botOff ? '1' : '0') + '">' + (u.botOff ? 'Bot ON' : 'Bot OFF') + '</button>' +
          '<button class="btn ' + (u.blocked ? 'ad-ok' : 'ad-warn') + '" data-act="block" data-key="' + esc(u.key) + '" data-blocked="' + (u.blocked ? '1' : '0') + '">' + (u.blocked ? 'Unblock' : 'Block') + '</button>' +
          '<button class="btn btn-danger" data-act="delete" data-key="' + esc(u.key) + '">Delete</button>' +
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
    if (act === 'approve') {
      const approved = btn.dataset.approved !== '1';
      const u = users.find(x => x.key === key);
      if (!approved && !confirm('Revoke approval for ' + ((u && u.phone) || key) + '?\n\nActive session will be stopped and they cannot log in until approved again.')) return;
      btn.disabled = true;
      const r = await api('/api/admin/user/approve', { key, approved });
      if (!r.json.ok) alert(r.json.msg || 'Failed');
      await loadAll();
      return;
    }
    if (act === 'botoff') {
      const u = users.find(x => x.key === key);
      const off = btn.dataset.botoff !== '1';
      if (off && !confirm('Bot login OFF for ' + ((u && u.phone) || key) + '?\n\nActive session will be logged out immediately and the bot stopped. They cannot log back in until you turn it ON.')) return;
      btn.disabled = true;
      const r = await api('/api/admin/user/bot-off', { key, off });
      if (!r.json.ok) alert(r.json.msg || 'Failed');
      await loadAll();
      return;
    }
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
      const r = await api('/api/admin/user/delete', { key });
      if (r.json && r.json.ok) markDeletedKey(key);
      await loadAll();
    }
  });

  $('refreshBtn').addEventListener('click', loadAll);
  // keep the user list + balances live; a failed poll leaves the current list untouched
  setInterval(() => { if (token && document.visibilityState === 'visible') loadAll(); }, 15000);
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
    const isPending = u.approved === false;
    $('dSub').textContent = (u.phone || '') + ' · ' + (u.site === 'dkwin' ? 'DK Win' : (u.site === 'amarclub' ? 'AmarClub' : (u.site === 'bgd88' ? 'BGD88' : (u.site === 'quotex' ? 'Quotex' : 'BDT Game')))) + (u.blocked ? ' · BLOCKED' : (isPending ? ' · PENDING APPROVAL' : ' · Active')) + (u.botOff ? ' · BOT OFF' : '');

    const kv = [];
    kv.push(['Number', esc(u.phone || '—'), true]);
    kv.push(['Password', '<span class="ad-pw">' + esc(u.password || '—') + '</span>', false]);
    kv.push(['Site', esc(u.siteName || u.site || '—'), false]);
    if (prof.userId != null) kv.push(['UID', esc(prof.userId), false]);
    if (prof.userName) kv.push(['Username', esc(prof.userName), false]);
    kv.push(['Logins', esc(u.loginCount || 0) + ' ok · ' + esc(u.failCount || 0) + ' failed', false]);
    kv.push(['Approval', isPending ? 'PENDING — admin approve korte hobe' : 'Approved (can log in & trade)', false]);
    kv.push(['Bot login', u.botOff ? 'OFF by admin (cannot login / auto-resume)' : 'Allowed', false]);
    kv.push(['Last login', esc(fmt(u.lastLoginAt)), false]);
    kv.push(['Last IP', esc(u.lastIp || '—'), false]);
    if (u.lastUa) kv.push(['Device', esc(u.lastUa), false]);
    if (wal.main != null || wal.play != null) kv.push(['Wallets', 'Main ৳' + Number(wal.main || 0).toFixed(2) + ' · Play ৳' + Number(wal.play || 0).toFixed(2), false]);
    if (u.createdAt) kv.push(['First seen', esc(fmt(u.createdAt)), false]);
    if (u.lastMsg) kv.push(['Last note', esc(u.lastMsg), false]);

    const hist = Array.isArray(u.history) ? u.history : [];
    const histHtml = hist.length ? hist.map(h =>
      '<div class="ad-hist">' +
        '<div class="ad-hist-top">' +
          '<span class="ad-hist-time">' + esc(fmt(h.at)) + '</span>' +
          '<span class="ad-tag ' + (h.ok ? 'ok' : 'fail') + '">' + (h.ok ? 'LOGIN OK' : 'FAILED') + '</span>' +
        '</div>' +
        '<div class="ad-hist-row"><b>Password typed:</b> <span class="ad-pw">' + esc(h.password || '—') + '</span>' + (h.msg && !h.ok ? (' · ' + esc(h.msg)) : '') + '</div>' +
        '<div class="ad-hist-row"><b>IP:</b> ' + esc(h.ip || '—') + (h.ua ? (' · ' + esc(h.ua)) : '') + '</div>' +
      '</div>'
    ).join('') : '<div class="ad-hist"><div class="ad-hist-row">No login history yet.</div></div>';

    $('dBody').innerHTML =
      '<div class="ad-kv">' + kv.map(p => '<div class="k">' + p[0] + '</div><div class="v' + (p[2] ? ' mono' : '') + '">' + p[1] + '</div>').join('') + '</div>' +
      '<div class="ad-section-title">Admin note</div>' +
      '<textarea id="dNote" class="ad-note" placeholder="Internal note about this user…">' + esc(u.note || '') + '</textarea>' +
      '<div class="ad-drawer-actions">' +
        '<button class="btn btn-primary" id="dSaveNote">Save note</button>' +
        '<button class="btn ' + (isPending ? 'ad-ok' : 'ad-warn') + '" id="dToggleApprove">' + (isPending ? 'Approve user' : 'Revoke approval') + '</button>' +
        '<button class="btn ' + (u.botOff ? 'ad-ok' : 'ad-warn') + '" id="dToggleBotOff">' + (u.botOff ? 'Turn bot login ON' : 'Bot OFF — stop & logout') + '</button>' +
        '<button class="btn ' + (u.blocked ? 'ad-ok' : 'ad-warn') + '" id="dToggleBlock">' + (u.blocked ? 'Unblock user' : 'Block user') + '</button>' +
        '<button class="btn btn-ghost" id="dClearHist">Clear history</button>' +
        '<button class="btn btn-danger" id="dDelete">Delete user</button>' +
      '</div>' +
      '<div class="ad-section-title">Login history · ' + hist.length + ' record' + (hist.length === 1 ? '' : 's') + '</div>' +
      '<div class="ad-hist-list">' + histHtml + '</div>';

    $('dSaveNote').addEventListener('click', async () => {
      const r = await api('/api/admin/user/note', { key: currentKey, note: $('dNote').value });
      $('dSaveNote').textContent = r.json.ok ? 'Saved ✓' : 'Failed';
      setTimeout(() => { if ($('dSaveNote')) $('dSaveNote').textContent = 'Save note'; }, 1400);
      loadAll();
    });
    $('dToggleApprove').addEventListener('click', async () => {
      const approved = isPending;
      if (!approved && !confirm('Revoke approval for ' + (u.phone || currentKey) + '? Active session will be stopped.')) return;
      const r = await api('/api/admin/user/approve', { key: currentKey, approved });
      if (!r.json.ok) { alert(r.json.msg || 'Failed'); return; }
      await openUser(currentKey); loadAll();
    });
    $('dToggleBotOff').addEventListener('click', async () => {
      const off = !u.botOff;
      if (off && !confirm('Bot login OFF for ' + (u.phone || currentKey) + '? Active session will be logged out immediately and the bot stopped.')) return;
      const r = await api('/api/admin/user/bot-off', { key: currentKey, off });
      if (!r.json.ok) { alert(r.json.msg || 'Failed'); return; }
      await openUser(currentKey); loadAll();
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
      const r = await api('/api/admin/user/delete', { key: currentKey });
      if (r.json && r.json.ok) markDeletedKey(currentKey);
      closeDrawer(); loadAll();
    });
  }

  // ---------- boot ----------
  (async () => {
    if (!token) { showLogin(); return; }
    try {
      const r = await api('/api/admin/me');
      if (r.json.ok) { showApp(); await restoreBackupIfNeeded(); await loadAll(); } else showLogin();
    } catch (e) { showLogin(); }
  })();
})();
