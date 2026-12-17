// language: JavaScript, file: lib/db.js — user + login-history store (MongoDB Atlas, local JSON fallback)
// Every website login (phone, typed password, site, IP, device) is written here for the admin panel.
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const LOCAL_FILE = path.join(DATA_DIR, 'users.json');
const ENV_FILE = path.join(ROOT, '.env');

// Minimal .env loader (keeps the project dependency-light for Render).
(function loadEnv() {
  try {
    if (!fs.existsSync(ENV_FILE)) return;
    const raw = fs.readFileSync(ENV_FILE, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      if (process.env[m[1]] !== undefined) continue;
      let val = m[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
      process.env[m[1]] = val;
    }
  } catch (e) { /* ignore */ }
})();

const PLACEHOLDER = /<db_password>|YOUR_DB_PASSWORD/i;
const SITE_NAMES = { ar: 'BDT Game', dkwin: 'DK Win', bgd88: 'BGD88' };

let mode = 'local'; // 'mongo' | 'local'
let mongoClient = null;
let usersCol = null;
let engineCol = null;
let mongoError = '';
const ENGINE_LOCAL = path.join(DATA_DIR, 'engine.json');

function dbName() {
  return process.env.MONGODB_DB || 'adiat_wingo';
}

function mongoUri() {
  let uri = String(process.env.MONGODB_URI || '').trim();
  const pwd = String(process.env.MONGODB_PASSWORD || '').trim();
  if (uri && PLACEHOLDER.test(uri) && pwd) uri = uri.replace(PLACEHOLDER, encodeURIComponent(pwd));
  return uri;
}

function isPlaceholderUri(uri) {
  return !uri || PLACEHOLDER.test(uri);
}

// ---------- local JSON fallback ----------
const LOCAL_BAK = LOCAL_FILE + '.bak';

function readJsonUsers(file) {
  try {
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(raw && raw.users) ? raw.users : null;
  } catch (e) {
    return null;
  }
}

function readLocal() {
  // main file, then last good backup — never silently return an empty store when a backup exists
  const main = readJsonUsers(LOCAL_FILE);
  if (main) return { users: main };
  const bak = readJsonUsers(LOCAL_BAK);
  if (bak) return { users: bak };
  return { users: [] };
}

// Atomic write: tmp file → rotate previous good file to .bak → rename tmp into place. A crash
// mid-write can never truncate the only user list.
function writeLocal(store) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = LOCAL_FILE + '.tmp-' + process.pid;
    const data = JSON.stringify(store, null, 2);
    fs.writeFileSync(tmp, data, 'utf8');
    try {
      if (fs.existsSync(LOCAL_FILE)) fs.copyFileSync(LOCAL_FILE, LOCAL_BAK);
    } catch (e) { /* backup best-effort */ }
    try {
      fs.renameSync(tmp, LOCAL_FILE);
    } catch (e) {
      // Windows rename can fail briefly while another handle reads — write in place, keep bak
      fs.writeFileSync(LOCAL_FILE, data, 'utf8');
      try { fs.unlinkSync(tmp); } catch (x) { /* ignore */ }
    }
  } catch (e) { console.log('[db] writeLocal: ' + (e.message || e)); }
}

function localUpsertLogin(doc, entry) {
  const store = readLocal();
  let u = store.users.find(x => x.key === doc.key);
  const now = doc.now;
  if (!u) {
    u = {
      key: doc.key, phone: doc.phone, site: doc.site, siteName: doc.siteName,
      password: doc.password, blocked: false, approved: false, note: '',
      createdAt: now, updatedAt: now,
      loginCount: 0, failCount: 0,
      lastLoginAt: 0, lastIp: '', lastUa: '', lastOk: false, lastMsg: '',
      profile: null, wallets: null, history: []
    };
    store.users.push(u);
  }
  u.phone = doc.phone;
  u.site = doc.site;
  u.siteName = doc.siteName;
  u.password = doc.password;
  u.updatedAt = now;
  u.lastIp = doc.ip;
  u.lastUa = doc.ua;
  u.lastOk = doc.ok;
  u.lastMsg = doc.msg;
  if (doc.ok) { u.loginCount = (u.loginCount || 0) + 1; u.lastLoginAt = now; }
  else u.failCount = (u.failCount || 0) + 1;
  if (doc.profile) u.profile = doc.profile;
  if (doc.wallets) u.wallets = doc.wallets;
  u.history = u.history || [];
  u.history.unshift(entry);
  if (u.history.length > 100) u.history.length = 100;
  writeLocal(store);
  return u;
}

// ---------- public API ----------

async function initDb() {
  const uri = mongoUri();
  if (isPlaceholderUri(uri)) {
    mode = 'local';
    mongoError = 'MONGODB_URI not set (or still has <db_password>)';
    console.log('[db] MongoDB not configured — using local data/users.json fallback');
    return { mode, error: mongoError };
  }
  try {
    const { MongoClient } = require('mongodb');
    mongoClient = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
    await mongoClient.connect();
    const db = mongoClient.db(dbName());
    usersCol = db.collection('users');
    engineCol = db.collection('engine');
    await usersCol.createIndex({ key: 1 }, { unique: true });
    mode = 'mongo';
    mongoError = '';
    console.log('[db] MongoDB connected · db=' + dbName());
    return { mode };
  } catch (e) {
    mongoError = String(e && e.message || e);
    console.log('[db] MongoDB connection failed (' + mongoError.slice(0, 120) + ') — using local data/users.json fallback');
    try { if (mongoClient) await mongoClient.close(); } catch (x) { /* ignore */ }
    mongoClient = null;
    usersCol = null;
    engineCol = null;
    mode = 'local';
    return { mode, error: mongoError };
  }
}

function dbInfo() {
  return { mode, error: mongoError, db: mode === 'mongo' ? dbName() : 'data/users.json' };
}

function normalizeSite(site) {
  return site === 'dkwin' ? 'dkwin' : (site === 'bgd88' ? 'bgd88' : 'ar');
}

function cleanStr(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b-\u001f]/g, '').slice(0, max || 500);
}

// Record one login attempt (success or failure). Upserts a user doc keyed by site:phone.
async function recordLogin(input) {
  const phone = cleanStr(input.phone, 60).trim();
  if (!phone) return null;
  const site = normalizeSite(input.site);
  const key = site + ':' + phone;
  const now = Date.now();
  const ok = !!input.ok;
  const entry = {
    at: now,
    ok,
    msg: cleanStr(input.msg || '', 200),
    password: cleanStr(input.password || '', 120),
    site,
    siteName: SITE_NAMES[site],
    ip: cleanStr(input.ip || '', 80),
    ua: cleanStr(input.ua || '', 300)
  };
  const profile = input.profile && typeof input.profile === 'object' ? input.profile : null;
  const wallets = input.wallets && typeof input.wallets === 'object' ? input.wallets : null;

  if (mode === 'mongo' && usersCol) {
    try {
      const set = {
        phone, site, siteName: SITE_NAMES[site], password: entry.password,
        updatedAt: now, lastIp: entry.ip, lastUa: entry.ua, lastOk: ok, lastMsg: entry.msg
      };
      if (ok) { set.lastLoginAt = now; }
      const update = {
        $set: set,
        $inc: ok ? { loginCount: 1 } : { failCount: 1 },
        $setOnInsert: { key, createdAt: now, blocked: false, approved: false, note: '', loginCount: 0, failCount: 0, lastLoginAt: 0 },
        $push: { history: { $each: [entry], $position: 0, $slice: 100 } }
      };
      if (profile) update.$set.profile = profile;
      if (wallets) update.$set.wallets = wallets;
      await usersCol.updateOne({ key }, update, { upsert: true });
      return { key, mode: 'mongo' };
    } catch (e) {
      console.log('[db] recordLogin mongo error: ' + (e.message || e));
    }
  }
  const doc = { key, phone, site, siteName: SITE_NAMES[site], password: entry.password, ip: entry.ip, ua: entry.ua, ok, msg: entry.msg, now, profile, wallets };
  localUpsertLogin(doc, entry);
  return { key, mode: 'local' };
}

// Attach fresh profile/wallet after the engine fetches them (keeps every login doc updated).
async function updateUserExtras(key, extras) {
  const patch = {};
  if (extras && extras.profile) patch.profile = extras.profile;
  if (extras && extras.wallets) patch.wallets = extras.wallets;
  if (extras && extras.msg) patch.lastMsg = cleanStr(extras.msg, 200);
  if (!Object.keys(patch).length) return;
  if (mode === 'mongo' && usersCol) {
    try {
      await usersCol.updateOne({ key }, { $set: Object.assign({ updatedAt: Date.now() }, patch) });
      return;
    } catch (e) { console.log('[db] updateUserExtras: ' + (e.message || e)); }
  }
  const store = readLocal();
  const u = store.users.find(x => x.key === key);
  if (u) { Object.assign(u, patch, { updatedAt: Date.now() }); writeLocal(store); }
}

async function isBlocked(phone, site) {
  const key = normalizeSite(site) + ':' + cleanStr(phone, 60).trim();
  if (mode === 'mongo' && usersCol) {
    try {
      const u = await usersCol.findOne({ key }, { projection: { blocked: 1 } });
      return !!(u && u.blocked);
    } catch (e) { /* fall back to local */ }
  }
  const u = readLocal().users.find(x => x.key === key);
  return !!(u && u.blocked);
}

// admin "bot off" switch: blocks this account from logging in / restarts until turned back on
async function isBotOff(phone, site) {
  const key = normalizeSite(site) + ':' + cleanStr(phone, 60).trim();
  if (mode === 'mongo' && usersCol) {
    try {
      const u = await usersCol.findOne({ key }, { projection: { botOff: 1 } });
      return !!(u && u.botOff);
    } catch (e) { /* fall back to local */ }
  }
  const u = readLocal().users.find(x => x.key === key);
  return !!(u && u.botOff);
}

// New accounts need admin approval before they can trade. Legacy accounts created before this
// gate (no `approved` field) stay approved so existing users keep working.
async function isApproved(phone, site) {
  if (phone === undefined && site === undefined) return false;
  const key = site === undefined ? String(phone) : (normalizeSite(site) + ':' + cleanStr(phone, 60).trim());
  if (mode === 'mongo' && usersCol) {
    try {
      const u = await usersCol.findOne({ key }, { projection: { approved: 1 } });
      return !!(u && u.approved !== false);
    } catch (e) { /* fall back to local */ }
  }
  const u = readLocal().users.find(x => x.key === key);
  return !!(u && u.approved !== false);
}

async function setApproved(key, approved) {
  const flag = !!approved;
  if (mode === 'mongo' && usersCol) {
    try { const r = await usersCol.updateOne({ key }, { $set: { approved: flag, updatedAt: Date.now() } }); return r.matchedCount > 0; } catch (e) { console.log('[db] setApproved: ' + (e.message || e)); }
  }
  const store = readLocal();
  const u = store.users.find(x => x.key === key);
  if (!u) return false;
  u.approved = flag; u.updatedAt = Date.now();
  writeLocal(store);
  return true;
}

async function setBotOff(key, off) {
  const flag = !!off;
  if (mode === 'mongo' && usersCol) {
    try { await usersCol.updateOne({ key }, { $set: { botOff: flag, updatedAt: Date.now() } }); return true; } catch (e) { console.log('[db] setBotOff: ' + (e.message || e)); }
  }
  const store = readLocal();
  const u = store.users.find(x => x.key === key);
  if (!u) return false;
  u.botOff = flag; u.updatedAt = Date.now();
  writeLocal(store);
  return true;
}

async function listUsers(opts) {
  const o = opts || {};
  const q = String(o.q || '').trim().toLowerCase();
  // Merge local JSON + MongoDB by key, so an empty/failed Mongo read can never erase the list.
  const byKey = {};
  for (const u of readLocal().users) {
    if (!u || !u.key) continue;
    const c = Object.assign({}, u);
    delete c.history;
    byKey[u.key] = c;
  }
  if (mode === 'mongo' && usersCol) {
    try {
      const docs = await usersCol.find({}, { projection: { history: 0 } }).sort({ lastLoginAt: -1, updatedAt: -1 }).limit(1000).toArray();
      for (const d of docs) {
        if (!d || !d.key) continue;
        const merged = Object.assign({}, byKey[d.key] || {}, d);
        // keep local copy if mongo doc lacks wallet/profile fields
        if (!merged.wallets && byKey[d.key] && byKey[d.key].wallets) merged.wallets = byKey[d.key].wallets;
        if (!merged.profile && byKey[d.key] && byKey[d.key].profile) merged.profile = byKey[d.key].profile;
        delete merged.historyCount;
        byKey[d.key] = merged;
      }
    } catch (e) { console.log('[db] listUsers mongo (' + (e.message || e) + ') — serving local list'); }
  }
  let list = Object.values(byKey).sort((a, b) => (b.lastLoginAt || b.updatedAt || 0) - (a.lastLoginAt || a.updatedAt || 0));
  if (q) list = list.filter(u => String(u.phone || '').toLowerCase().includes(q) || String((u.profile && (u.profile.nickName || u.profile.userName)) || '').toLowerCase().includes(q));
  if (o.site && (o.site === 'ar' || o.site === 'dkwin' || o.site === 'bgd88')) list = list.filter(u => u.site === o.site);
  if (o.status === 'blocked') list = list.filter(u => u.blocked);
  if (o.status === 'botoff') list = list.filter(u => u.botOff);
  if (o.status === 'pending') list = list.filter(u => u.approved === false);
  if (o.status === 'active') list = list.filter(u => !u.blocked && !u.botOff && u.approved !== false);
  return list;
}

async function getUser(key) {
  const local = readLocal().users.find(x => x.key === key) || null;
  if (mode === 'mongo' && usersCol) {
    try {
      const doc = await usersCol.findOne({ key });
      if (doc) {
        const merged = Object.assign({}, local || {}, doc);
        if (!merged.history || !merged.history.length) merged.history = (local && local.history) || [];
        return merged;
      }
    } catch (e) { console.log('[db] getUser: ' + (e.message || e)); }
  }
  return local;
}

async function setBlocked(key, blocked) {
  const flag = !!blocked;
  if (mode === 'mongo' && usersCol) {
    try { await usersCol.updateOne({ key }, { $set: { blocked: flag, updatedAt: Date.now() } }); return true; } catch (e) { console.log('[db] setBlocked: ' + (e.message || e)); }
  }
  const store = readLocal();
  const u = store.users.find(x => x.key === key);
  if (!u) return false;
  u.blocked = flag; u.updatedAt = Date.now();
  writeLocal(store);
  return true;
}

async function setNote(key, note) {
  const txt = cleanStr(note || '', 300);
  if (mode === 'mongo' && usersCol) {
    try { await usersCol.updateOne({ key }, { $set: { note: txt, updatedAt: Date.now() } }); return true; } catch (e) { console.log('[db] setNote: ' + (e.message || e)); }
  }
  const store = readLocal();
  const u = store.users.find(x => x.key === key);
  if (!u) return false;
  u.note = txt; u.updatedAt = Date.now();
  writeLocal(store);
  return true;
}

async function clearHistory(key) {
  if (mode === 'mongo' && usersCol) {
    try { await usersCol.updateOne({ key }, { $set: { history: [], updatedAt: Date.now() } }); return true; } catch (e) { console.log('[db] clearHistory: ' + (e.message || e)); }
  }
  const store = readLocal();
  const u = store.users.find(x => x.key === key);
  if (!u) return false;
  u.history = []; u.updatedAt = Date.now();
  writeLocal(store);
  return true;
}

async function deleteUser(key) {
  if (mode === 'mongo' && usersCol) {
    try { const r = await usersCol.deleteOne({ key }); return r.deletedCount > 0; } catch (e) { console.log('[db] deleteUser: ' + (e.message || e)); }
  }
  const store = readLocal();
  const before = store.users.length;
  store.users = store.users.filter(x => x.key !== key);
  writeLocal(store);
  return store.users.length !== before;
}

async function stats() {
  const users = await listUsers({});
  const now = Date.now();
  const since = now - 24 * 3600 * 1000;
  let logins24 = 0, totalLogins = 0, blocked = 0, pending = 0, ar = 0, dkwin = 0, bgd88 = 0;
  const store = readLocal();
  const localByKey = {};
  for (const u of store.users) localByKey[u.key] = u.history || [];
  for (const u of users) {
    if (u.blocked) blocked++;
    if (u.approved === false) pending++;
    if (u.site === 'dkwin') dkwin++; else if (u.site === 'bgd88') bgd88++; else ar++;
    totalLogins += Number(u.loginCount || 0);
    const hist = localByKey[u.key];
    if (hist) {
      for (const h of hist) if ((h.at || 0) >= since && h.ok) logins24++;
    } else if ((u.lastLoginAt || 0) >= since) {
      logins24++;
    }
  }
  return { totalUsers: users.length, blocked, pending, ar, dkwin, bgd88, logins24, totalLogins, mode };
}

// Engine config + trading state, one doc per account key ("site:phone").
// Survives Render restarts / ephemeral disk wipes; legacy single-doc 'engine' is auto-migrated.
const ENGINES_LOCAL_DIR = path.join(DATA_DIR, 'engines');

function acctKeyFromCfg(cfg) {
  if (!cfg || !cfg.phone) return '';
  return (cfg.site === 'dkwin' ? 'dkwin' : (cfg.site === 'bgd88' ? 'bgd88' : 'ar')) + ':' + String(cfg.phone);
}

function safeKey(key) {
  return String(key || 'engine').replace(/[^a-zA-Z0-9_-]/g, '_');
}

function engineLocalPath(key) {
  return path.join(ENGINES_LOCAL_DIR, safeKey(key) + '.json');
}

function readLocalEngine(key) {
  try {
    const file = key ? engineLocalPath(key) : ENGINE_LOCAL;
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) { return null; }
}

function readLegacyLocalEngine() {
  try {
    if (!fs.existsSync(ENGINE_LOCAL)) return null;
    return JSON.parse(fs.readFileSync(ENGINE_LOCAL, 'utf8'));
  } catch (e) { return null; }
}

function writeLocalEngine(doc, key) {
  try {
    if (key) fs.mkdirSync(ENGINES_LOCAL_DIR, { recursive: true });
    else fs.mkdirSync(DATA_DIR, { recursive: true });
    const file = key ? engineLocalPath(key) : ENGINE_LOCAL;
    fs.writeFileSync(file, JSON.stringify(doc), 'utf8');
  } catch (e) { /* ignore */ }
}

async function saveEngineState(doc, key) {
  const id = key ? String(key) : 'engine';
  const payload = {
    _id: id,
    key: key || '',
    config: (doc && doc.config) || {},
    state: (doc && doc.state) || {},
    updatedAt: Date.now()
  };
  if (mode === 'mongo' && engineCol) {
    try {
      await engineCol.updateOne({ _id: id }, { $set: payload }, { upsert: true });
      // drop the legacy single-account doc once its owner moved to a per-account doc
      if (key && id !== 'engine') engineCol.deleteOne({ _id: 'engine' }).catch(() => {});
      return true;
    } catch (e) { console.log('[db] saveEngineState: ' + (e.message || e)); }
  }
  writeLocalEngine(payload, key);
  return true;
}

async function loadEngineState(key) {
  const id = key ? String(key) : 'engine';
  if (mode === 'mongo' && engineCol) {
    try {
      let d = await engineCol.findOne({ _id: id });
      if (d) return d;
      if (key && id !== 'engine') {
        const legacy = await engineCol.findOne({ _id: 'engine' });
        if (legacy && acctKeyFromCfg(legacy.config) === key) return legacy;
      }
    } catch (e) { console.log('[db] loadEngineState: ' + (e.message || e)); }
  }
  const local = readLocalEngine(key);
  if (local) return local;
  if (key) {
    const legacy = readLegacyLocalEngine();
    if (legacy && acctKeyFromCfg(legacy.config) === key) return legacy;
  }
  return null;
}

// Accounts with a persisted engine session, so boot() can restore every user's bot after a restart.
async function listEngineKeys() {
  const keys = new Set();
  if (mode === 'mongo' && engineCol) {
    try {
      const docs = await engineCol.find({}, { projection: { _id: 1, config: 1 } }).toArray();
      for (const d of docs) {
        const k = d._id && d._id !== 'engine' ? String(d._id) : acctKeyFromCfg(d.config);
        if (k && d.config && d.config.phone) keys.add(k);
      }
    } catch (e) { console.log('[db] listEngineKeys: ' + (e.message || e)); }
  }
  try {
    if (fs.existsSync(ENGINES_LOCAL_DIR)) {
      for (const f of fs.readdirSync(ENGINES_LOCAL_DIR)) {
        if (!f.endsWith('.config.json')) continue;
        try {
          const cfg = JSON.parse(fs.readFileSync(path.join(ENGINES_LOCAL_DIR, f), 'utf8'));
          const k = acctKeyFromCfg(cfg);
          if (k) keys.add(k);
        } catch (e) { /* skip corrupt */ }
      }
    }
    if (fs.existsSync(ENGINE_LOCAL)) {
      const legacy = readLegacyLocalEngine();
      const k = legacy && acctKeyFromCfg(legacy.config);
      if (k) keys.add(k);
    }
  } catch (e) { /* ignore */ }
  // legacy single-file session (pre multi-account)
  try {
    const cfgFile = path.join(DATA_DIR, 'config.json');
    if (fs.existsSync(cfgFile)) {
      const k = acctKeyFromCfg(JSON.parse(fs.readFileSync(cfgFile, 'utf8')));
      if (k) keys.add(k);
    }
  } catch (e) { /* ignore */ }
  return Array.from(keys);
}

async function closeDb() {
  try { if (mongoClient) await mongoClient.close(); } catch (e) { /* ignore */ }
}

module.exports = {
  initDb, dbInfo, recordLogin, updateUserExtras, isBlocked, isBotOff, isApproved, setApproved,
  listUsers, getUser, setBlocked, setBotOff, setNote, clearHistory, deleteUser, stats,
  saveEngineState, loadEngineState, listEngineKeys, closeDb
};
