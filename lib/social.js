// language: JavaScript, file: lib/social.js — Facebook Messenger + WhatsApp auto-reply manager
// Listens on dj's own logged-in chats (FB cookies / WhatsApp QR multi-device) and answers incoming
// personal messages with a fast Gemini lite reply (or instant Bangla fallback) as "AI Adiat":
// Adiat is busy, note anything they want to ask and it will be passed on to Adiat.
'use strict';

const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const db = require('./db');
const Voice = require('./voice');
const { FbCallAgent } = require('./fbcall');
const { WaLiveCall } = require('./walive');

const ROOT = path.join(__dirname, '..');
const SOCIAL_DIR = path.join(ROOT, 'data', 'social');
const SEED_CONFIG = path.join(SOCIAL_DIR, 'config.json');
const SEED_FB_COOKIES = path.join(SOCIAL_DIR, 'facebook.cookies.json');
// fca-nx stores its Signal/Noise E2EE device keys under cwd/.fca-nx; we persist those
// in the social state (Mongo/file) so encrypted Messenger DMs work after Render restarts.
const FB_E2EE_FILE = path.join(process.cwd(), '.fca-nx', 'e2ee_device.json');

const FAST_MODELS = ['gemini-3.1-flash-lite', 'gemini-2.5-flash-lite', 'gemini-2.0-flash-lite'];
const API_ROOT = 'https://generativelanguage.googleapis.com/v1beta/models';

const DEFAULT_CONFIG = {
  geminiKey: '',
  autoReply: true,
  ownerName: 'Adiat',
  botName: 'AI Adiat',
  cooldownMin: 0,
  fbEnabled: true,
  fbCallAi: false,
  waEnabled: true,
  waCallAi: true,
  replyNote: 'কিছু জানার থাকলে বলতে পারেন, আমি Adiat-কে জানিয়ে দেব।'
};

const FB_FALLBACK_BN = [
  'হ্যালো! 👋 বলুন, কী জানতে চান?',
  'আসসালামু আলাইকুম! 😊 কীভাবে সাহায্য করতে পারি?',
  'হাই! 🙌 আপনার প্রশ্ন বা কথা বলুন।'
];

function keywordFallback(text, owner) {
  const o = owner || 'Adiat';
  const t = String(text || '').toLowerCase();
  const greetOnly = /^(hi+|hello+|hey+|halo+|yo+|assalamu?\s*alaikum|salam|কেমন\s*আছ|কেমন\s*আছেন|কেমনে\s*আছ)[\s!.?]*$/i.test(t);
  if (greetOnly || /^(hi+|hello+|hey+|halo+|yo+)(\s|$)/i.test(t)) {
    return ''; // handled by rotating natural greeting fallbacks
  }
  if (/(kemon|kemne|bhalo\s*acho|valo\s*acho|kemon\s*achen|কেমন|কেমনে|ভালো\s*আছ)/.test(t)) {
    return `ভালো আছি, ধন্যবাদ! 😊 আপনি কেমন আছেন? ${o}-এর বিষয়ে কী জানতে চান?`;
  }
  if (/(line|online|অনলাইন|লাইনে|ashbe|asben|shbe|সেবে|আসবে|আসবেন)/.test(t) && /(kokhon|khokon|kobe|koton|কখন|কবে|কত|somoy|সময়)/.test(t)) {
    return `${o} একটু ব্যস্ত, খুব শিগগিরই আসবেন ⏳ আপনার কথা ওঁকে জানিয়ে দিচ্ছি ✨`;
  }
  if (/(koto somoy|kotokkhon|kobe|কত সময়|কতক্ষণ|কবে|কখন)/.test(t)) {
    return `${o} একটু ব্যস্ত ⏳ সাধারণত অল্প সময়েই দেখে উত্তর দেন 😊`;
  }
  if (/(ki koro|ki korteco|ki korchen|কি করো|কি করছ|কী করছ|কি করছেন|কী করছেন)/.test(t)) {
    return `${o}-এর মেসেজগুলো দেখাশোনা করছি 🤖 কী জানতে চান?`;
  }
  if (/(koto\s*ta\s*baje|kotota\s*baje|time\s*koto|somoy\s*koto|সময়\s*কত|কয়টা\s*বাজে|এখন\s*কয়টা)/.test(t)) {
    try {
      const now = new Date().toLocaleTimeString('bn-BD', { timeZone: 'Asia/Dhaka', hour: '2-digit', minute: '2-digit', hour12: true });
      return `এখন ঢাকার সময় ${now} 🕒`;
    } catch (e) { /* fall through */ }
  }
  if (/(aj\s*ki\s*tarikh|ajker\s*tarikh|today.*date|আজ\s*কি\s*তারিখ|আজকের\s*তারিখ)/.test(t)) {
    try {
      const d = new Date().toLocaleDateString('bn-BD', { timeZone: 'Asia/Dhaka', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
      return `আজ ${d} 📅`;
    } catch (e) { /* fall through */ }
  }
  if (/(game|গেম|account|akount|একাউন্ট|password|পাসওয়ার্ড|otp|login|লগইন|uid|আইডি|bkash|nagad|rocket|বিকাশ|নগদ|রকেট)/.test(t)) {
    return `এটা ${o} নিজেই দেখেন 🎮 আপনার কথা ওঁকে জানিয়ে দিচ্ছি ✨`;
  }
  if (/(tumi ke|tomake ke|ke tumi|তুমি কে|তোমাকে কে|কে তুমি|who are you)/i.test(t)) {
    return `আমি AI Adiat — ${o}-এর personal AI assistant 🤖`;
  }
  if (/(salam|assalam|আসসালাম|সালাম)/.test(t)) {
    return `ওয়া আলাইকুমুস সালাম! 😊 কী জানতে চান?`;
  }
  if (/(dhonnobad|thanks|thank you|ধন্যবাদ|থ্যাংক)/.test(t)) {
    return `আপনাকেও ধন্যবাদ! 😊 আর কিছু জানার থাকলে বলুন।`;
  }
  if (/(taka|tk|টাকা|payment|পেমেন্ট|balance|ব্যালেন্স|withdraw|উইথড্র|deposit|ডিপোজিট)/.test(t)) {
    return `টাকার বিষয়টা ${o} নিজেই দেখেন 💰 আপনার কথা ওঁকে জানিয়ে দিচ্ছি ✨`;
  }
  return '';
}

const cleanStr = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max || 200);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function envGeminiKey() {
  return String(process.env.SOCIAL_GEMINI_KEY || process.env.GEMINI_API_KEY || '').trim();
}

function normalizeCookieList(input) {
  let arr = input;
  if (typeof input === 'string') {
    const text = input.trim();
    if (!text) throw new Error('Empty cookies');
    if (text.startsWith('[') || text.startsWith('{')) {
      let parsed;
      try { parsed = JSON.parse(text); } catch (e) { throw new Error('Cookie JSON parse failed — check the brackets/quotes'); }
      if (parsed && Array.isArray(parsed.cookies)) arr = parsed.cookies;
      else if (Array.isArray(parsed)) arr = parsed;
      else if (parsed && typeof parsed === 'object') arr = [parsed];
      else throw new Error('Cookie JSON must be an array');
    } else {
      // cookie header string: "c_user=...; xs=...; ..."
      arr = text.split(';').map(part => {
        const i = part.indexOf('=');
        if (i < 0) return null;
        const name = part.slice(0, i).trim();
        const value = part.slice(i + 1).trim();
        return name && value ? { name, value, domain: '.facebook.com', path: '/' } : null;
      }).filter(Boolean);
    }
  }
  if (!Array.isArray(arr)) throw new Error('Cookies must be a JSON array or cookie header string');
  const out = [];
  const seen = new Set();
  for (const raw of arr) {
    if (!raw || typeof raw !== 'object') continue;
    const name = String(raw.name || raw.key || raw.Name || '').trim();
    const value = String(raw.value !== undefined ? raw.value : (raw.Value !== undefined ? raw.Value : '')).trim();
    if (!name || !value) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    const c = {
      name,
      key: name,
      value,
      domain: String(raw.domain || '.facebook.com'),
      path: String(raw.path || '/'),
      hostOnly: !!raw.hostOnly,
      httpOnly: raw.httpOnly === undefined ? true : !!raw.httpOnly,
      secure: raw.secure === undefined ? true : !!raw.secure,
      session: !!raw.session,
      sameSite: raw.sameSite === undefined ? 'no_restriction' : (raw.sameSite === null ? null : String(raw.sameSite)),
      expirationDate: Number(raw.expirationDate || raw.expires || 0) || undefined,
      storeId: raw.storeId === undefined ? null : raw.storeId
    };
    out.push(c);
  }
  if (!seen.has('c_user') || !seen.has('xs')) throw new Error('Cookies must include c_user and xs from a logged-in Facebook session');
  return out;
}

function cookiesToAppState(cookies) {
  return (Array.isArray(cookies) ? cookies : []).map(c => {
    const o = {
      key: String(c.name || c.key || ''),
      value: String(c.value || ''),
      domain: String(c.domain || '.facebook.com'),
      path: String(c.path || '/')
    };
    if (c.hostOnly !== undefined) o.hostOnly = !!c.hostOnly;
    if (c.httpOnly !== undefined) o.httpOnly = !!c.httpOnly;
    if (c.secure !== undefined) o.secure = !!c.secure;
    if (c.session !== undefined) o.session = !!c.session;
    if (c.sameSite !== undefined) o.sameSite = c.sameSite;
    if (c.expirationDate) o.expirationDate = c.expirationDate;
    return o;
  });
}

function fbExpirySec(v) {
  if (v === undefined || v === null || v === '' || v === false) return undefined;
  if (v === Infinity || v === 'Infinity' || v === -1 || v === '-1') return undefined;
  let n;
  if (v instanceof Date) n = v.getTime() / 1000;
  else {
    n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return undefined;
    if (n > 1e11) n = n / 1000; // ms -> seconds (browser cookie export format is seconds)
  }
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n;
}

function appStateToCookies(appState) {
  return (Array.isArray(appState) ? appState : []).map(c => ({
    name: String(c.key || c.name || ''),
    key: String(c.key || c.name || ''),
    value: String(c.value || ''),
    domain: String(c.domain || '.facebook.com'),
    path: String(c.path || '/'),
    hostOnly: !!c.hostOnly,
    httpOnly: c.httpOnly === undefined ? true : !!c.httpOnly,
    secure: c.secure === undefined ? true : !!c.secure,
    session: !!c.session,
    sameSite: c.sameSite === undefined ? 'no_restriction' : c.sameSite,
    expirationDate: fbExpirySec(c.expirationDate !== undefined ? c.expirationDate : c.expires)
  })).filter(c => c.name && c.value);
}

// Explicit checkpoint / manual review signals: retrying login would only raise account risk.
function isFbEnforcementError(text) {
  return /(SESSION_VERIFICATION_REQUIRED|manual account review|automatic login and reconnect stopped|checkpoint|account\s+(?:is|has been|was)\s+(?:temporarily\s+)?(?:restricted|suspended|disabled|locked))/i
    .test(String(text || ''));
}

function fbErrText(err) {
  if (!err) return 'Facebook login failed';
  if (typeof err === 'string') return err.slice(0, 200);
  if (err.error) return String(err.error).slice(0, 200);
  if (err.message) return String(err.message).slice(0, 200);
  try { return JSON.stringify(err).slice(0, 200); } catch (e) { return 'Facebook login failed'; }
}

function ensureEmojiShort(text) {
  let t = String(text || '').trim();
  if (!t) return t;
  if (t.length > 170) {
    t = t.slice(0, 167).replace(/[\s,;:.!?…]+$/u, '') + '…';
  }
  const hasEmoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}]/u.test(t);
  if (!hasEmoji) t += ' 😊';
  return t;
}

function cleanAiReply(text) {
  let t = String(text || '').trim();
  if (!t) return '';
  t = t.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/i, '');
  t = t.replace(/^["'“”‘’\s]+|["'“”‘’\s]+$/g, '');
  t = t.replace(/^(AI Adiat|Assistant|Reply|উত্তর|রিপ্লাই)\s*[:：\-—–]\s*/i, '');
  t = t.replace(/^["'“”‘’\s]+|["'“”‘’\s]+$/g, '');
  t = t.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (t.length > 320) t = t.slice(0, 317).trim() + '…';
  return t;
}

// Shared with tools/fbcall-worker.js (PC-side call agent when the server has no Chrome).
function buildCallReplyPrompt(owner, bot, history, text, senderName) {
  const hist = (Array.isArray(history) ? history : []).slice(-6)
    .map(h => `- ${h.role === 'caller' ? 'কলার' : 'তুমি'}: ${String(h.text || '').slice(0, 180)}`).join('\n');
  return [
    `তুমি "${bot}" — ${owner}-এর personal AI assistant। এখন ${owner}-এর WhatsApp/Facebook-এ একটা সরাসরি ভয়েস কলে কলারের সাথে ফোনে কথা বলছ।`,
    `মিষ্টি, ভদ্র ও উষ্ণ ভাষায় কথা বলো — কলারের সাথে আন্তরিকভাবে, যেন চেনা মানুষের সাথে কথা বলছ।`,
    `${owner}-এর নিজের তথ্য (কেউ জিজ্ঞেস করলে সহজভাবে বলবে, বানিয়ে কিছু বলবে না): বাড়ি কুষ্টিয়া জেলার দৌলতপুর উপজেলার রেফাইতপুর গ্রামে; বয়স ১৬; এবার SSC পরীক্ষা দেবে। বাবার বিষয়ে নির্দিষ্ট তথ্য তোমার কাছে নেই — যা জানো তাই বলবে, অনুমান করে কিছু বলবে না; বিস্তারিত জানতে চাইলে বলো ${owner}-কে জানিয়ে দেওয়া হবে।`,
    'নিয়ম:',
    '- কলার যে ভাষায় বলছে (বাংলা, Banglish বা English) ঠিক সেই ভাষাতেই উত্তর দাও।',
    '- ফোনের কথার মতো খুব ছোট ও স্বাভাবিক উত্তর দাও: ১–২ বাক্য, সর্বোচ্চ ২৫–৩৫ শব্দ।',
    '- উত্তর শুনে শোনানো হবে, তাই কোনো ইমোজি, বুলেট, মার্কডাউন, লিংক, তালিকা বা বন্ধনী দিও না — শুধু বলা যায় এমন সাধারণ বাক্য লেখো।',
    `- সাধারণ প্রশ্নের সহজ উত্তর দাও। ${owner}-এর নামে কিছু প্রতিশ্রুতি দিও না; টাকা, পাসওয়ার্ড বা গোপন তথ্য চাইলে দিও না।`,
    `- কেউ ${owner}-কে ডাকলে বা এমন কিছু চাইলে যা তুমি করতে পারবে না, ভদ্রভাবে বলো তুমি ${bot} এবং ${owner}-কে জানিয়ে দেবে।`,
    '- কলার বিদায় নিলে ভদ্রভাবে বিদায় দাও।',
    hist ? `এ পর্যন্ত কথা:\n${hist}` : '',
    `কলার এখন বলল${senderName ? ' (' + senderName + ')' : ''}: "${String(text || '').slice(0, 400)}"`,
    'তোমার ছোট মৌখিক উত্তর:'
  ].filter(Boolean).join('\n');
}

class SocialManager {
  constructor() {
    this.state = {
      config: Object.assign({}, DEFAULT_CONFIG),
      fbCookies: [],
      fbCookiesAt: 0,
      fbE2eeDevice: '',
      fbCookieSig: '',
      waAuth: null
    };
    this.fb = {
      status: 'idle', connected: false, ready: false, e2ee: false, uid: '', lastError: '',
      lastEventAt: 0, replied: 0, skipped: 0, lastReplyAt: 0
    };
    this.wa = {
      status: 'idle', connected: false, me: '', qr: '', qrDataUrl: '', qrAt: 0,
      lastError: '', lastEventAt: 0, replied: 0, skipped: 0, lastReplyAt: 0,
      pairingCode: '', pairingAt: 0,
      callActive: false, callFrom: '', callStartedAt: 0, callsAnswered: 0, callTurns: 0,
      callLastError: '', callLastAt: 0, callEngine: false
    };
    this.fbApi = null;
    this.fbGen = 0;
    this.fbCallAgent = null;
    this.fbCallRetryTimer = null;
    this.fbCall = {
      running: false, active: false, callsAnswered: 0, turns: 0,
      lastError: '', lastAt: 0, chrome: '', headless: true
    };
    this.fbRetryTimer = null;
    this.fbReadyTimer = null;
    this.fbE2eeTimer = null;
    this._fbFailStreak = 0;
    this._fbCooldownLoggedAt = 0;
    this._fbCookieCheckedAt = 0;
    this._fbStarting = false;
    this._fbStartQueued = false;
    this._chatChains = new Map();
    this.waSock = null;
    this.waCalls = null;
    this._waCall = null;
    this._V = null;
    this.waGen = 0;
    this.waRetryTimer = null;
    this._wa401Retry = false;
    this._waCloseCount = 0;
    this._waHeartbeatTimer = null;
    this._B = null;
    this._persistTimer = null;
    this._persistBusy = false;
    this._persistAgain = false;
    this._seenFb = new Set();
    this._seenWa = new Set();
    this._cooldown = new Map();
    this._fbReplyTimes = [];
    this._chatLog = new Map();
    this._voiceCount = new Map();
    this._fallbackIdx = 0;
    this._geminiBlock = { key: '', until: 0 };
    this.recent = [];
    this.logs = [];
    this.started = false;
  }

  log(platform, msg) {
    const line = { at: Date.now(), platform, msg: String(msg || '').slice(0, 220) };
    this.logs.unshift(line);
    if (this.logs.length > 80) this.logs.length = 80;
  }

  _remember(set, id) {
    if (!id) return false;
    if (set.has(id)) return true;
    set.add(id);
    if (set.size > 3000) {
      const first = set.values().next().value;
      set.delete(first);
    }
    return false;
  }

  schedulePersist(ms) {
    if (this._persistTimer) return;
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      this._persist().catch(() => {});
    }, Math.max(100, Number(ms) || 700));
  }

  async _persist() {
    if (this._persistBusy) { this._persistAgain = true; return; }
    this._persistBusy = true;
    try {
      await db.saveSocialState({
        config: this.state.config,
        fbCookies: this.state.fbCookies,
        fbCookiesAt: this.state.fbCookiesAt || 0,
        fbE2eeDevice: this.state.fbE2eeDevice || '',
        fbCookieSig: this.state.fbCookieSig || '',
        waAuth: this.state.waAuth
      });
    } catch (e) { /* db logs internally */ }
    this._persistBusy = false;
    if (this._persistAgain) { this._persistAgain = false; this.schedulePersist(); }
  }

  persistNow() {
    if (this._persistTimer) { clearTimeout(this._persistTimer); this._persistTimer = null; }
    return this._persist();
  }

  _readSeedConfig() {
    try {
      if (!fs.existsSync(SEED_CONFIG)) return null;
      const j = JSON.parse(fs.readFileSync(SEED_CONFIG, 'utf8'));
      return j && typeof j === 'object' ? j : null;
    } catch (e) { return null; }
  }

  _readSeedCookies() {
    try {
      if (!fs.existsSync(SEED_FB_COOKIES)) return [];
      const raw = JSON.parse(fs.readFileSync(SEED_FB_COOKIES, 'utf8'));
      return normalizeCookieList(raw);
    } catch (e) { return []; }
  }

  async init() {
    if (this.started) return;
    this.started = true;
    let saved = null;
    try { saved = await db.loadSocialState(); } catch (e) { saved = null; }
    const seed = this._readSeedConfig() || {};
    const cfg = Object.assign({}, DEFAULT_CONFIG, seed, (saved && saved.config) || {});
    cfg.geminiKey = String(cfg.geminiKey || '').trim();
    cfg.ownerName = cleanStr(cfg.ownerName || 'Adiat', 40) || 'Adiat';
    cfg.botName = cleanStr(cfg.botName || 'AI Adiat', 40) || 'AI Adiat';
    cfg.cooldownMin = Math.max(0, Math.min(1440, Math.round(Number(cfg.cooldownMin)) || 0));
    cfg.autoReply = cfg.autoReply !== false;
    cfg.fbEnabled = cfg.fbEnabled !== false;
    cfg.fbCallAi = cfg.fbCallAi === true;
    cfg.waEnabled = cfg.waEnabled !== false;
    cfg.waCallAi = cfg.waCallAi !== false;
    cfg.replyNote = cleanStr(cfg.replyNote || DEFAULT_CONFIG.replyNote, 160) || DEFAULT_CONFIG.replyNote;
    this.state.config = cfg;

    // Repo-seeded cookies (data/social/facebook.cookies.json) take priority when present so
    // Render restarts/redeploys without MongoDB still get fresh cookies from code.
    const seedCookies = this._readSeedCookies();
    let savedCookies = [];
    if (saved && Array.isArray(saved.fbCookies) && saved.fbCookies.length) {
      try { savedCookies = normalizeCookieList(saved.fbCookies); } catch (e) { savedCookies = []; }
    }
    let cookies = seedCookies;
    let cookiesAt = 0;
    if (!cookies.length) {
      cookies = savedCookies;
      cookiesAt = Number((saved && saved.fbCookiesAt) || 0) || 0;
    } else if (savedCookies.length && Number((saved && saved.fbCookiesAt) || 0) > 0 &&
               this._fbCookieSig(savedCookies) === this._fbCookieSig(seedCookies)) {
      // Same login session: cookies refreshed at runtime (rotated fr/xs) are newer than the repo seed.
      cookies = savedCookies;
      cookiesAt = Number(saved.fbCookiesAt) || 0;
    } else {
      cookiesAt = Date.now();
    }
    this.state.fbCookies = cookies;
    this.state.fbCookiesAt = cookiesAt;
    this.state.fbCookieSig = this._fbCookieSig(cookies);
    this.state.fbE2eeDevice = (saved && typeof saved.fbE2eeDevice === 'string' && saved.fbE2eeDevice.length > 20)
      ? saved.fbE2eeDevice : '';
    const sigChanged = !!this.state.fbCookieSig && String((saved && saved.fbCookieSig) || '') !== this.state.fbCookieSig;
    if (sigChanged) {
      // Fresh cookie session (rotated seed / new login): old E2EE keys can fail decryption.
      this.state.fbE2eeDevice = '';
      try { fs.unlinkSync(FB_E2EE_FILE); } catch (e) { /* ignore */ }
      this.log('facebook', 'Notun cookie session — purano E2EE device keys clear kora holo');
    }
    this.state.waAuth = (saved && saved.waAuth && typeof saved.waAuth === 'object') ? saved.waAuth : null;

    // Heartbeat snapshot of the WhatsApp session (creds + Signal keys) every 45s so a sudden
    // restart/network drop never loses the latest auth state for 24/7 operation.
    if (!this._waHeartbeatTimer) {
      this._waHeartbeatTimer = setInterval(() => {
        if (this.started && this.state.config.waEnabled && this.state.waAuth) this.persistNow().catch(() => {});
      }, 45000);
      if (this._waHeartbeatTimer.unref) this._waHeartbeatTimer.unref();
    }

    if (!(saved && saved.config) || sigChanged) await this.persistNow().catch(() => {});
    this.log('system', 'Social auto-reply manager started');
    if (cfg.fbEnabled && cookies.length) {
      this.startFacebook().catch(e => this.log('facebook', 'start error: ' + (e.message || e)));
    } else if (!cookies.length) {
      this.fb.status = 'no_cookies';
    }
    if (cfg.fbCallAi && cfg.fbEnabled && cfg.autoReply && cookies.length) {
      setTimeout(() => {
        if (!this.started || !this.state.config.fbCallAi) return;
        this._startFbCallAgent().catch(() => {});
      }, 2500);
    }
    if (cfg.waEnabled) {
      setTimeout(() => {
        if (!this.started || !this.state.config.waEnabled) return;
        this.startWhatsApp().catch(e => this.log('whatsapp', 'start error: ' + (e.message || e)));
      }, 1200);
    }
  }

  // ---------- reply generation (fast lite Gemini, instant Bangla fallback) ----------
  _fallbackReply(text, opts) {
    opts = opts || {};
    const o = this.state.config.ownerName || 'Adiat';
    if (opts.isLike || /^(like|\+1|👍|❤️|❤|😍|😆|😮|😢|😡|thumbs?\s*up|like dilam|like dilum)$/i.test(String(text || '').trim())) {
      const lv = [
        `ধন্যবাদ! 😊`,
        `থ্যাংকস! 🙏`
      ];
      return lv[this._fallbackIdx++ % lv.length];
    }
    const snippet = cleanStr(text, 60).replace(/[\r\n]+/g, ' ');
    const plain = String(text || '').trim().toLowerCase();
    const isGreeting = /^((hi+|hello+|hey+|halo+|yo+|assalamu?\s*alaikum|salam|kemon|kemne|কেমন|কেমনে|কেমন\s*আছ|কেমন\s*আছেন|কেমনে\s*আছ)[\s\w!?.]{0,24})$/i.test(plain) || /^(hi+|hello+|hey+|halo+|yo+)(\s|$)/i.test(plain);
    if (opts.first && isGreeting) {
      return `হ্যালো! 👋 আমি ${o}-এর AI assistant — ${o} এখন ব্যস্ত। ${o}-এর বিষয়ে কী জানতে চান? 😊`;
    }
    const kw = keywordFallback(text, o);
    if (kw) return kw;
    if (isGreeting) {
      const gv = [
        `হ্যালো! 👋 ${o}-এর বিষয়ে কী জানতে চান?`,
        `হাই! 😊 ${o}-এর ব্যাপারে কী জানতে চান?`,
        `আসসালামু আলাইকুম! 🌙 কী জানতে চান?`
      ];
      return gv[this._fallbackIdx++ % gv.length];
    }
    const isQuestion = /[?？]/.test(snippet) || /(ki|kivabe|kano|keno|kothay|kokhon|kobe|koto|tumi|apni|কি|কীভাবে|কেন|কোথায়|কখন|কবে|কত|তুমি|আপনি)/i.test(snippet);
    const isPersonal = /(adiat|আদিয়াত|account|akount|একাউন্ট|password|পাসওয়ার্ড|otp|login|uid|id\b|আইডি|number|নাম্বার|taka|টাকা|payment|পেমেন্ট|balance|ব্যালেন্স|withdraw|deposit|বিকাশ|নগদ|রকেট|bkash|nagad|rocket|personal|privet|প্রাইভেট|dete|দিতে|kore\s*dai|করে\s*দাও|delete|ডিলিট)/i.test(String(text || ''));
    if (isPersonal) {
      const pv = [
        `এটা ${o} নিজেই দেখেন 🙏 আপনার কথা ওঁকে জানিয়ে দিচ্ছি ✨`,
        `বিষয়টা ${o}-এর নিজের 🙏 জানিয়ে দিচ্ছি ✨`
      ];
      return pv[this._fallbackIdx++ % pv.length];
    }
    if (snippet && isQuestion) {
      const qv = [
        `ভালো প্রশ্ন! 🙂 একটু খুলে বললে আরও ভালো উত্তর দিতে পারব।`,
        `বুঝলাম 🙂 একটু বিস্তারিত বললে সহজে বুঝিয়ে দেব।`
      ];
      return qv[this._fallbackIdx++ % qv.length];
    }
    if (snippet) {
      const variants = [
        `বুঝেছি! 😊 আর কী জানতে চান?`,
        `ঠিক আছে 👍 আর কিছু বলার থাকলে বলুন।`,
        `দারুণ! ✨ আর কী জানতে চান?`
      ];
      return variants[this._fallbackIdx++ % variants.length];
    }
    const i = this._fallbackIdx++ % FB_FALLBACK_BN.length;
    return FB_FALLBACK_BN[i];
  }

  _chatHistory(chatId) {
    const key = String(chatId || '');
    let arr = this._chatLog.get(key);
    if (!arr) { arr = []; this._chatLog.set(key, arr); if (this._chatLog.size > 500) this._chatLog.delete(this._chatLog.keys().next().value); }
    return arr;
  }

  _rememberChatLine(chatId, who, text) {
    if (!chatId) return;
    const arr = this._chatHistory(chatId);
    arr.push({ who, text: String(text || '').slice(0, 300) });
    if (arr.length > 8) arr.splice(0, arr.length - 8);
  }

  _buildReplyPrompt(ctx) {
    const cfg = this.state.config;
    const owner = cfg.ownerName || 'Adiat';
    const bot = cfg.botName || ('AI ' + owner);
    const platform = ctx.platform === 'whatsapp' ? 'WhatsApp' : 'Facebook Messenger';
    const note = cfg.replyNote || DEFAULT_CONFIG.replyNote;
    const hist = Array.isArray(ctx.history) ? ctx.history : [];
    const histLines = hist.map(h => `- ${h.who === 'them' ? 'তারা' : 'তুমি'}: ${h.text}`);
    return [
      `তুমি "${bot}" — ${owner}-এর personal AI assistant, ${platform}-এ ${owner}-এর হয়ে উত্তর দিচ্ছ।`,
      `সাধারণভাবে একজন সহায়ক, বুদ্ধিমান AI assistant-এর মতো স্বাভাবিকভাবে উত্তর দাও। নিজের পরিচয় ("${owner}-এর personal AI assistant") প্রতি মেসেজে বলবে না — শুধু কেউ জিজ্ঞেস করলে বা প্রথম greetings-এ দরকার হলে একবার বলবে।`,
      `মিষ্টি, ভদ্র ও উষ্ণ ভাষায় কথা বলো — ছোট বাক্যেও যেন আন্তরিকতা বোঝা যায়।`,
      `${owner}-এর নিজের তথ্য (কেউ জিজ্ঞেস করলে সহজভাবে বলবে, বানিয়ে কিছু বলবে না): বাড়ি কুষ্টিয়া জেলার দৌলতপুর উপজেলার রেফাইতপুর গ্রামে; বয়স ১৬; এবার SSC পরীক্ষা দেবে। বাবার বিষয়ে নির্দিষ্ট তথ্য তোমার কাছে নেই — যা জানো তাই বলবে, অনুমান করে কিছু বলবে না; বিস্তারিত জানতে চাইলে বলো ${owner}-কে জানিয়ে দেওয়া হবে।`,
      `${owner} এখন ব্যস্ত থাকতে পারেন — কেউ ${owner}-কে ডাকলে বা এমন কিছু চাইলে যা তুমি করতে পারবে না, তখন ভদ্রভাবে বলো মেসেজটি ${owner}-কে জানিয়ে দেওয়া হবে।`,
      'নিয়ম:',
      '1. প্রশ্নের সরাসরি, প্রাসঙ্গিক ও সহায়ক উত্তর দাও — শুধু "ব্যস্ত আছেন" বলে থেমে যেয়ো না।',
      `2. সাধারণ/সাধারণ জ্ঞানের কথার সরাসরি উত্তর দাও — "Adiat-কে জানিয়ে দেব" বা "${note}" বারবার বলবে না। শুধু যখন বিষয়টা ${owner}-এর ব্যক্তিগত/হিসাব-সংক্রান্ত (টাকা, অ্যাকাউন্ট, পাসওয়ার্ড, গেম/সার্ভিস ডিলিট, ${owner}-এর নিজের সিদ্ধান্ত বা অনুমতি লাগে) বা তুমি যা করতে পারবে না — তখনই ভদ্রভাবে বলো মেসেজটি ${owner}-কে জানিয়ে দেওয়া হবে।`,
      `3. রিপ্লাই একদম ছোট রাখবে — ১টি ছোট বাক্য, ১০০ অক্ষরের নিচে, এবং প্রতিটা রিপ্লাইতে ঠিক ১টি ইমোজি দেবে (যেমন 😊/🙏/✨)। টাকা/লেনদেন/প্রতিশ্রুতির কথা বলবে না।`,
      '4. মেসেজ যে ভাষায় (বাংলা, বাংলিশ বা English) সেই ভাষাতেই উত্তর দাও; বাংলা/বাংলিশ হলে সহজ বাংলায়।',
      '5. শুধু রিপ্লাইয়ের টেক্সট দাও — কোনো উদ্ধৃতি, লেবেল, ব্যাখ্যা বা Markdown নয়, এবং প্রেরকের মেসেজ হুবহু উদ্ধৃত/echo করবে না।',
      '6. আগের মেসেজের সূত্র ধরে প্রাসঙ্গিক উত্তর দাও — একই লাইন বারবার কপি-পেস্ট করবে না; hi/hello হলে ছোট স্বাভাবিক greetings দাও।',
      `7. ${ctx.first ? `এটি এই চ্যাটের প্রথম মেসেজ — কেউ hi/hello/salam দিলে একবার বলবে তুমি ${owner}-এর AI assistant, ${owner} এখন ব্যস্ত, এবং জিজ্ঞেস করবে "${owner}-এর বিষয়ে কী জানতে চান?"` : `এটি চ্যাটের পরের মেসেজ — নিজের পরিচয় আর বলবে না; greeting হলে বলবে "${owner}-এর বিষয়ে কী জানতে চান?", নাহলে সরাসরি স্বাভাবিক ও সহায়ক উত্তর দাও।`}`,
      ...(histLines.length ? ['', 'আগের কথোপকথন:', ...histLines] : []),
      '',
      `প্ল্যাটফর্ম: ${platform}`,
      `প্রেরক: ${ctx.senderName || 'unknown'}`,
      `আসা মেসেজ: "${String(ctx.text || '').slice(0, 600)}"`,
      'রিপ্লাই:'
    ].join('\n');
  }

  async _geminiText(key, model, prompt, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || 4500);
    const t0 = Date.now();
    try {
      const res = await fetch(API_ROOT + '/' + encodeURIComponent(model) + ':generateContent', {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.65, topP: 0.9, maxOutputTokens: 100, thinkingConfig: { thinkingBudget: 0 } },
          safetySettings: []
        })
      });
      const body = await res.text();
      if (res.status !== 200) {
        let msg = 'HTTP ' + res.status;
        try { const j = JSON.parse(body); if (j && j.error && j.error.message) msg += ' ' + j.error.message.slice(0, 120); } catch (e) { /* ignore */ }
        return { ok: false, status: res.status, msg, ms: Date.now() - t0, fatalKey: res.status === 400 || res.status === 401 || res.status === 403 };
      }
      let j;
      try { j = JSON.parse(body); } catch (e) { return { ok: false, status: 0, msg: 'bad json', ms: Date.now() - t0 }; }
      const cand = j && j.candidates && j.candidates[0];
      const parts = cand && cand.content && cand.content.parts;
      const text = Array.isArray(parts) ? parts.map(p => p.text || '').join('') : '';
      return { ok: !!text, text, ms: Date.now() - t0, msg: text ? '' : 'empty reply' };
    } catch (e) {
      return { ok: false, status: 0, msg: e.name === 'AbortError' ? 'timeout' : (e.message || 'fetch error'), ms: Date.now() - t0 };
    } finally {
      clearTimeout(timer);
    }
  }

  async generateReply(ctx) {
    const t0 = Date.now();
    const cfg = this.state.config;
    const keys = [];
    const addKey = k => { k = String(k || '').trim(); if (k && !keys.includes(k)) keys.push(k); };
    addKey(cfg.geminiKey);
    addKey(process.env.SOCIAL_GEMINI_KEY);
    addKey(process.env.GEMINI_API_KEY);
    const prompt = this._buildReplyPrompt(ctx || {});
    let lastErr = '';
    for (const key of keys) {
      const blocked = this._geminiBlock && this._geminiBlock.key === key && Date.now() < this._geminiBlock.until;
      if (blocked) continue;
      for (const model of FAST_MODELS) {
        if (Date.now() - t0 > 6500) break;
        const r = await this._geminiText(key, model, prompt, 4000);
        if (r.ok) {
          const cleaned = ensureEmojiShort(cleanAiReply(r.text));
          if (cleaned) return { text: cleaned, source: 'gemini', model, ms: Date.now() - t0 };
          lastErr = 'empty reply';
          continue;
        }
        lastErr = r.msg || 'error';
        if (r.fatalKey) { this._geminiBlock = { key, until: Date.now() + 10 * 60 * 1000 }; break; } // bad key/quota: skip remaining models for this key
        if (r.status === 404) continue; // model unavailable -> try next lite model
      }
    }
    if (lastErr && !this._geminiBlock.until) {
      const once = this._lastGeminiErr || '';
      if (once !== lastErr) {
        this._lastGeminiErr = lastErr;
        this.log('system', 'Gemini lite reply unavailable (' + lastErr.slice(0, 90) + ') — instant fallback reply use hocche');
      }
    }
    return { text: ensureEmojiShort(this._fallbackReply(ctx && ctx.text, ctx || {})), source: 'fallback', ms: Date.now() - t0 };
  }

  // ---------- shared incoming handler ----------
  _pushReply(rec) {
    this.recent.unshift(rec);
    if (this.recent.length > 30) this.recent.length = 30;
  }

  // Per-chat serial queue: rapid-fire messages from one person are handled one at a time,
  // so replies are spaced naturally instead of firing as a burst from concurrent handlers.
  _serializeChat(key, fn) {
    if (!key) return Promise.resolve().then(fn);
    const prev = this._chatChains.get(key) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {}).finally(() => {
      if (this._chatChains.get(key) === tail) this._chatChains.delete(key);
    });
    this._chatChains.set(key, tail);
    if (this._chatChains.size > 500) {
      this._chatChains.delete(this._chatChains.keys().next().value);
    }
    return run;
  }

  _handleIncoming(platform, info) {
    const key = platform + ':' + String((info && (info.senderId || info.chatId)) || '');
    return this._serializeChat(key, () => this._handleIncomingNow(platform, info));
  }

  async _handleIncomingNow(platform, info) {
    const cfg = this.state.config;
    const pstat = platform === 'facebook' ? this.fb : this.wa;
    pstat.lastEventAt = Date.now();
    const enabled = platform === 'facebook' ? cfg.fbEnabled : cfg.waEnabled;
    if (!enabled || !cfg.autoReply) {
      pstat.skipped++;
      return;
    }
    // Account-safety guard for Facebook: a real person's account replying to unlimited DMs in
    // minutes looks like spam automation. Cap hourly replies (env FB_HOURLY_CAP, default 30).
    if (platform === 'facebook') {
      const cap = Math.max(1, Number(process.env.FB_HOURLY_CAP) || 30);
      const cutoff = Date.now() - 60 * 60 * 1000;
      this._fbReplyTimes = (this._fbReplyTimes || []).filter(t => t > cutoff);
      if (this._fbReplyTimes.length >= cap) {
        pstat.skipped++;
        pstat.lastError = 'Hourly reply cap (' + cap + ') hit — account safe rakhte reply off';
        this.log('facebook', pstat.lastError);
        return;
      }
    }
    const coolKey = platform + ':' + info.chatId;
    const now = Date.now();
    const coolMs = Math.max(0, Number(cfg.cooldownMin) || 0) * 60000;
    const last = Number(this._cooldown.get(coolKey) || 0);
    // Never drop a real message: if the chat is inside a configured cooldown, wait out
    // the remaining gap and still reply (default cooldown is 0 so replies are instant).
    if (last && coolMs > 0 && now - last < coolMs) {
      const waitMs = Math.min(coolMs - (now - last), 60000);
      await sleep(waitMs);
    } else if (platform === 'facebook' && last && now - last < 15000) {
      // Facebook: minimum 15s gap per chat so replies never look like a machine gun.
      await sleep(Math.min(15000 - (now - last), 15000));
    }
    this._cooldown.set(coolKey, Date.now());
    if (this._cooldown.size > 2000) {
      const firstKey = this._cooldown.keys().next().value;
      this._cooldown.delete(firstKey);
    }
    try {
      const chatId = String(info.senderId || info.chatId || '');
      const owner = cfg.ownerName || 'Adiat';
      const vkey = platform + ':' + String(info.chatId || info.senderId || '');
      let voiceCount = 0;
      if (info.isVoice) {
        voiceCount = (this._voiceCount.get(vkey) || 0) + 1;
        this._voiceCount.set(vkey, voiceCount);
        if (this._voiceCount.size > 500) this._voiceCount.delete(this._voiceCount.keys().next().value);
      } else if (vkey) {
        this._voiceCount.delete(vkey);
      }
      const history = this._chatHistory(chatId).slice();
      const isFirst = history.length === 0;
      this._rememberChatLine(chatId, 'them', info.text);
      let gen;
      if (info.isVoice) {
        const vt = voiceCount >= 3
          ? 'দয়া করে টেক্সটে টাইপ করুন 🙏 ভয়েস মেসেজে উত্তর দিচ্ছি না।'
          : (voiceCount === 1 ? `ভয়েস মেসেজ পেয়েছি 🎧 ${owner}-কে জানিয়ে দিচ্ছি ✨` : `আরেকটা ভয়েস মেসেজ পেয়েছি 🎧`);
        gen = { text: vt, source: 'voice', ms: 0 };
      } else {
        gen = await this.generateReply({ platform, senderName: info.senderName || '', text: info.text, history, first: isFirst, isLike: !!info.isLike });
      }
      // Human-like small delay before sending on Facebook (instant machine replies get flagged).
      if (platform === 'facebook' && gen && gen.text) {
        await sleep(1200 + Math.floor(Math.random() * 2000));
      }
      await info.send(gen.text);
      if (platform === 'facebook') this._fbReplyTimes.push(Date.now());
      this._rememberChatLine(chatId, 'me', gen.text);
      pstat.replied++;
      pstat.lastReplyAt = Date.now();
      const rec = {
        platform,
        from: cleanStr(info.senderName || info.senderId || 'unknown', 60),
        text: cleanStr(info.text, 160),
        reply: gen.text,
        source: gen.source,
        model: gen.model || '',
        ms: gen.ms,
        at: Date.now()
      };
      this._pushReply(rec);
      this.log(platform, 'replied to ' + rec.from + ' · ' + gen.source + ' · ' + gen.ms + 'ms');
    } catch (e) {
      this._cooldown.delete(coolKey);
      pstat.lastError = String(e && e.message || e).slice(0, 180);
      this.log(platform, 'reply failed: ' + pstat.lastError);
    }
  }

  // ---------- Facebook Messenger (cookie appState + MQTT + fca-nx E2EE) ----------
  _cookieUid(list) {
    const c = (Array.isArray(list) ? list : []).find(x => (x.name || x.key) === 'c_user');
    return c ? String(c.value || '') : '';
  }

  _fbCookieSig(list) {
    const arr = Array.isArray(list) ? list : [];
    const val = n => {
      const c = arr.find(x => (x.name || x.key) === n);
      return c ? String(c.value || '') : '';
    };
    const uid = val('c_user');
    if (!uid) return '';
    return [uid, val('datr'), val('sb')].join('|');
  }

  _dropForeignFbE2eeFile(uid) {
    try {
      if (!fs.existsSync(FB_E2EE_FILE)) return;
      let j = null;
      try { j = JSON.parse(fs.readFileSync(FB_E2EE_FILE, 'utf8')); } catch (e) { j = null; }
      const devUid = String((j && (j.jid_user || j.uid || j.userID)) || '');
      if (!devUid || (uid && devUid !== uid)) {
        try { fs.unlinkSync(FB_E2EE_FILE); } catch (e) { /* ignore */ }
      }
    } catch (e) { /* ignore */ }
  }

  _restoreFbE2eeDevice(uid) {
    const saved = this.state.fbE2eeDevice || '';
    const currentUid = String(uid || this._cookieUid(this.state.fbCookies) || '');
    if (!saved) {
      this._dropForeignFbE2eeFile(currentUid);
      return;
    }
    try {
      const j = JSON.parse(saved);
      if (!j || typeof j !== 'object') return;
      const devUid = String(j.jid_user || j.uid || j.userID || '');
      if (devUid && currentUid && devUid !== currentUid) {
        // E2EE device keys belong to a previous Facebook account — never restore them on the new account.
        this.state.fbE2eeDevice = '';
        this._dropForeignFbE2eeFile(currentUid);
        this.log('facebook', 'Purano account-er E2EE device bad — notun device key toiri hobe');
        this.persistNow().catch(() => {});
        return;
      }
      fs.mkdirSync(path.dirname(FB_E2EE_FILE), { recursive: true });
      const cur = fs.existsSync(FB_E2EE_FILE) ? fs.readFileSync(FB_E2EE_FILE, 'utf8') : '';
      if (cur !== saved) fs.writeFileSync(FB_E2EE_FILE, saved, { encoding: 'utf8', mode: 0o600 });
    } catch (e) {
      this.log('facebook', 'E2EE device restore failed: ' + cleanStr(e.message || e, 100));
    }
  }

  _captureFbE2eeDevice() {
    try {
      if (!fs.existsSync(FB_E2EE_FILE)) return false;
      const raw = fs.readFileSync(FB_E2EE_FILE, 'utf8');
      const j = JSON.parse(raw);
      if (!j || typeof j !== 'object' || !j.identity_key_priv) return false;
      const fileUid = String(j.jid_user || j.uid || '');
      if (fileUid && this.fb.uid && fileUid !== String(this.fb.uid)) return false;
      if (raw !== (this.state.fbE2eeDevice || '')) {
        this.state.fbE2eeDevice = raw;
        this.schedulePersist();
        this.log('facebook', 'E2EE device keys saved');
      }
      return true;
    } catch (e) { return false; }
  }

  _captureFreshFbCookies(api, gen) {
    if (!api || typeof api.getAppState !== 'function') return false;
    if (gen !== undefined && gen !== this.fbGen) return false;
    try {
      const raw = api.getAppState();
      if (!Array.isArray(raw) || !raw.length) return false;
      const fresh = appStateToCookies(raw);
      if (!fresh.some(c => c.name === 'c_user') || !fresh.some(c => c.name === 'xs')) return false;
      const sig = this._fbCookieSig(fresh);
      if (!sig) return false;
      const prevList = Array.isArray(this.state.fbCookies) ? this.state.fbCookies : [];
      const pairs = arr => arr.map(c => (c.name || c.key) + '=' + c.value).sort().join(';');
      if (pairs(fresh) === pairs(prevList)) return false;
      const prevMap = new Map(prevList.map(c => [c.name || c.key, c]));
      const merged = fresh.map(c => {
        const old = prevMap.get(c.name);
        if (!old) return c;
        return old.value === c.value ? old : c; // keep attributes for unchanged cookies
      });
      this.state.fbCookies = merged;
      this.state.fbCookieSig = sig;
      this.state.fbCookiesAt = Date.now();
      this.schedulePersist();
      this.log('facebook', 'Session cookies refreshed (fr/xs) — saved');
      return true;
    } catch (e) { return false; }
  }

  _clearFbTimers() {
    if (this.fbRetryTimer) { clearTimeout(this.fbRetryTimer); this.fbRetryTimer = null; }
    if (this.fbReadyTimer) { clearTimeout(this.fbReadyTimer); this.fbReadyTimer = null; }
    if (this.fbE2eeTimer) { clearInterval(this.fbE2eeTimer); this.fbE2eeTimer = null; }
  }

  async stopFacebook(nextStatus) {
    this._captureFreshFbCookies(this.fbApi, this.fbGen);
    this.fbGen++;
    this._fbStartQueued = false;
    this._captureFbE2eeDevice();
    this._clearFbTimers();
    this._stopFbCallAgent().catch(() => {});
    const api = this.fbApi;
    this.fbApi = null;
    this.fb.connected = false;
    this.fb.ready = false;
    this.fb.e2ee = false;
    if (nextStatus) this.fb.status = nextStatus;
    else if (this.fb.status !== 'no_cookies' && this.fb.status !== 'error' && this.fb.status !== 'disabled') this.fb.status = 'idle';
    if (api) {
      try { if (typeof api.stopListenMqtt === 'function') await Promise.resolve(api.stopListenMqtt()); } catch (e) { /* ignore */ }
      try { if (api.e2ee && typeof api.e2ee.disconnect === 'function') await api.e2ee.disconnect(); } catch (e) { /* ignore */ }
    }
  }

  async disconnectFacebook() {
    await this.stopFacebook('idle');
    this.log('facebook', 'Listener stopped');
    return this.getStatus();
  }

  async clearFacebook() {
    await this.stopFacebook('idle');
    this.state.fbCookies = [];
    this.state.fbCookiesAt = 0;
    this.fb.uid = '';
    this.fb.lastError = '';
    this.fb.status = 'no_cookies';
    await this.persistNow().catch(() => {});
    this.log('facebook', 'Saved cookies cleared');
    return this.getStatus();
  }

  _fbRetry(gen, delayMs) {
    if (gen !== this.fbGen) return;
    if (!this.state.config.fbEnabled || !this.state.fbCookies.length) return;
    if (this.fbRetryTimer) clearTimeout(this.fbRetryTimer);
    this.fbRetryTimer = setTimeout(() => {
      this.fbRetryTimer = null;
      if (gen !== this.fbGen) return;
      this.startFacebook().catch(() => {});
    }, Math.max(5000, delayMs || 45000));
  }

  _fbFail(gen, msg) {
    if (gen !== this.fbGen) return;
    this.fb.lastError = cleanStr(msg, 180) || 'Facebook error';
    this.fb.connected = false;
    this.fb.ready = false;
    this.fb.status = 'error';
    this._captureFreshFbCookies(this.fbApi, gen);
    this.log('facebook', this.fb.lastError);
    // Checkpoint / manual review: stop auto retries completely — repeated login attempts raise ban risk.
    if (isFbEnforcementError(this.fb.lastError)) {
      this._clearFbTimers();
      this.fb.lastError = 'Facebook account check/verify cheyeche — auto retry band. Facebook e giye confirm koren, tarpor notun cookie save korun. (' + this.fb.lastError.slice(0, 90) + ')';
      this.log('facebook', 'Account safety: review/checkpoint — auto retry bondho');
      return;
    }
    // Login/cookie errors: slow retry so Facebook never sees a login hammer loop.
    const authish = /(login|logged|session|cookie|1357001|1357031|blocked|disabled|consent|approval|invalid|expired|401|403)/i.test(this.fb.lastError) &&
      !/login_in_progress/i.test(this.fb.lastError);
    this._fbFailStreak = (this._fbFailStreak || 0) + 1;
    let delay;
    if (authish) {
      delay = 60 * 60 * 1000 + Math.floor(Math.random() * 15 * 60 * 1000);
    } else {
      // Transient network errors: exponential backoff with jitter (45s -> 15m cap).
      const base = Math.min(45000 * Math.pow(2, Math.max(0, this._fbFailStreak - 1)), 15 * 60 * 1000);
      delay = Math.floor(base * (0.8 + Math.random() * 0.4));
    }
    this._fbRetry(gen, delay);
  }

  async startFacebook() {
    // Serialize login attempts so overlapping triggers never open two sessions on the same account.
    if (this._fbStarting) {
      this._fbStartQueued = true;
      return;
    }
    this._fbStarting = true;
    try {
      await this._startFacebookOnce();
    } finally {
      this._fbStarting = false;
      if (this._fbStartQueued) {
        this._fbStartQueued = false;
        setTimeout(() => { this.startFacebook().catch(() => {}); }, 500);
      }
    }
  }

  async _startFacebookOnce() {
    const prev = this.fbApi;
    this.fbGen++;
    this._clearFbTimers();
    const gen = this.fbGen;
    this.fb.connected = false;
    this.fb.ready = false;
    this.fb.e2ee = false;
    this._fbE2eeLogged = false;
    this._fbCookieCheckedAt = Date.now();
    this.fb.lastError = '';
    if (prev) {
      try { if (typeof prev.stopListenMqtt === 'function') await Promise.race([Promise.resolve(prev.stopListenMqtt()).catch(() => {}), sleep(2000)]); } catch (e) { /* ignore */ }
      try { if (prev.e2ee && typeof prev.e2ee.disconnect === 'function') await Promise.race([Promise.resolve(prev.e2ee.disconnect()).catch(() => {}), sleep(1500)]); } catch (e) { /* ignore */ }
    }
    this.fbApi = null;
    const cfg = this.state.config;
    if (!cfg.fbEnabled) { this.fb.status = 'disabled'; return; }
    const cookies = this.state.fbCookies;
    if (!Array.isArray(cookies) || !cookies.length) {
      this.fb.status = 'no_cookies';
      this.fb.lastError = 'Facebook cookie save kora nei — cookie JSON paste kore save korun';
      return;
    }
    this.fb.status = 'connecting';
    let login;
    try { login = require('fca-nx'); }
    catch (e) {
      this._fbFail(gen, 'FCA module missing: ' + (e.message || e));
      return;
    }
    const appState = cookiesToAppState(cookies);
    const uid = this._cookieUid(cookies);
    this._restoreFbE2eeDevice(uid);
    const opts = {
      listenEvents: true,
      selfListen: false,
      autoMarkRead: false,
      updatePresence: false,
      online: false,
      forceLogin: false,
      autoReconnect: true,
      emitReady: true
    };
    let api;
    try {
      api = await new Promise((resolve, reject) => {
        let done = false;
        const timer = setTimeout(() => { if (!done) { done = true; reject(new Error('Facebook login timeout')); } }, 35000);
        login({ appState, userID: uid }, opts, (err, res) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (err) reject(err); else resolve(res);
        });
      });
    } catch (e) {
      this._fbFail(gen, 'Facebook login failed: ' + fbErrText(e));
      return;
    }
    if (gen !== this.fbGen) {
      if (api && typeof api.stopListenMqtt === 'function') { try { Promise.resolve(api.stopListenMqtt()).catch(() => {}); } catch (e) { /* ignore */ } }
      return;
    }
    this.fbApi = api;
    try {
      this.fb.uid = String(api.getCurrentUserID() || uid || '');
      this.fb.connected = true;
      this.fb.status = 'connected';
      this.fb.lastError = '';
    } catch (e) {
      this.fb.uid = uid;
    }
    try { api.setOptions({ listenEvents: true, selfListen: false, autoMarkRead: false, updatePresence: false, online: false, emitReady: true }); } catch (e) { /* ignore */ }

    if (typeof api.onAppStateChange === 'function') {
      try {
        api.onAppStateChange(nextState => {
          if (gen !== this.fbGen) return;
          try {
            const fresh = appStateToCookies(nextState);
            const hasUser = fresh.some(c => c.name === 'c_user') && fresh.some(c => c.name === 'xs');
            if (hasUser) {
              this.state.fbCookies = fresh;
              this.state.fbCookiesAt = Date.now();
              this.state.fbCookieSig = this._fbCookieSig(fresh);
              this.schedulePersist();
            }
          } catch (e) { /* ignore */ }
        });
      } catch (e) { /* ignore */ }
    }

    this.log('facebook', 'Listening as ' + (this.fb.uid || 'facebook user') + ' · E2EE on');

    const afterReady = () => {
      if (gen !== this.fbGen) return;
      this.fb.ready = true;
      this.fb.connected = true;
      this.fb.status = 'connected';
      this.fb.lastError = '';
      this._fbFailStreak = 0;
      this._fbCooldownLoggedAt = 0;
      this._captureFreshFbCookies(api, gen);
      if (this.fbReadyTimer) { clearTimeout(this.fbReadyTimer); this.fbReadyTimer = null; }
      const noteE2ee = () => {
        if (gen !== this.fbGen) return;
        if (Date.now() - (this._fbCookieCheckedAt || 0) > 10 * 60 * 1000) {
          this._fbCookieCheckedAt = Date.now();
          this._captureFreshFbCookies(api, gen);
        }
        try {
          const on = !!(this.fbApi && this.fbApi.e2ee && typeof this.fbApi.e2ee.isConnected === 'function' && this.fbApi.e2ee.isConnected());
          this.fb.e2ee = on;
          if (on && !this._fbE2eeLogged) { this._fbE2eeLogged = true; this.log('facebook', 'E2EE encrypted DMs active'); }
        } catch (e) { /* ignore */ }
        this._captureFbE2eeDevice();
      };
      setTimeout(noteE2ee, 5000);
      setTimeout(noteE2ee, 12000);
      if (this.fbE2eeTimer) clearInterval(this.fbE2eeTimer);
      this.fbE2eeTimer = setInterval(noteE2ee, 20000);
    };

    this.fbReadyTimer = setTimeout(() => {
      if (gen !== this.fbGen || this.fb.ready) return;
      try { if (api.stopListenMqtt) Promise.resolve(api.stopListenMqtt()).catch(() => {}); } catch (e) { /* ignore */ }
      this._fbFail(gen, 'Facebook MQTT ready hoyni — abar connect korchi');
    }, 25000);

    try {
      api.listenMqtt((err, event) => {
        if (gen !== this.fbGen) return;
        // fca-nx emits ready/stop_listen as a single object argument: callback({type:"ready", error:null})
        if (err && !event && typeof err === 'object' && err.type && ['ready', 'fullyReady', 'stop_listen'].includes(err.type)) {
          event = err;
          err = null;
        }
        if (err) {
          this._fbFail(gen, 'Facebook listen error: ' + fbErrText(err));
          return;
        }
        if (!event) return;
        const type = String(event.type || '');
        if (type === 'ready' || type === 'fullyReady') {
          if (!this.fb.ready) afterReady();
          return;
        }
        if (type === 'stop_listen') {
          const txt = fbErrText(event.error || event);
          // fca-nx retries MQTT internally with backoff and a 10-min cooldown. Forcing a fresh
          // credential login here would interrupt that and look like login hammering.
          if (/Max reconnect attempts|will retry after cooldown/i.test(txt)) {
            const now = Date.now();
            if (!this._fbCooldownLoggedAt || now - this._fbCooldownLoggedAt > 9 * 60 * 1000) {
              this._fbCooldownLoggedAt = now;
              this.log('facebook', 'MQTT network hiccup — auto reconnect cooldown cholche (notun login lagbe na)');
            }
            return;
          }
          this._fbFail(gen, 'Facebook listener stopped: ' + txt);
          return;
        }
        if (type === 'message' || type === 'message_reply' || type === 'message_request') {
          this._onFbMessage(api, gen, event);
        } else if (type === 'message_reaction') {
          this._onFbReaction(api, gen, event);
        }
      });
    } catch (e) {
      this._fbFail(gen, 'listenMqtt error: ' + (e.message || e));
    }
  }

  _onFbMessage(api, gen, event) {
    if (gen !== this.fbGen) return;
    const uid = String(this.fb.uid || '');
    const senderId = String(event.senderID || '');
    if (!senderId || senderId === uid) return;
    if (event.isGroup) return; // personal DMs only
    const msgId = String(event.messageID || '');
    if (msgId && this._remember(this._seenFb, msgId)) return;
    // MQTT sync can replay old unread events on login — only answer fresh messages
    const fbTs = Number(event.timestamp || 0);
    if (fbTs && Date.now() - fbTs > 15 * 60 * 1000) return;
    const body = String(event.body || '').trim();
    const hasAtt = Array.isArray(event.attachments) && event.attachments.length > 0;
    const isSticker = !!(event.sticker || event.isSticker);
    if (!body && !hasAtt && !isSticker) return;
    const attTypes = hasAtt ? event.attachments.map(a => String((a && (a.type || a.mime_type || a.filename || a.mimeType || a.title)) || '').toLowerCase()) : [];
    const attJson = hasAtt ? JSON.stringify(event.attachments || []).toLowerCase() : '';
    const isVoice = !!(event.isVoiceMessage || event.is_voice_message || event.audioMessage) ||
      (hasAtt && /(audio|voice|ogg|opus|m4a|\.mp3|audio_clip|voice_message)/i.test(attTypes.join(' ') + ' ' + attJson));
    const isLike = !isVoice && (/^(like|\+1|👍|❤️|❤|😍|😆|😮|😢|😡|thumbs?\s*up)$/i.test(body) ||
      (hasAtt && attTypes.some(x => /like|thumbs/.test(x))) || (isSticker && /like/i.test(String(event.body || event.sticker || ''))));
    const text = isVoice ? '[ভয়েস মেসেজ]' : (isLike ? 'like' : (body || (isSticker ? '[স্টিকার পাঠিয়েছে]' : (hasAtt ? '[অ্যাটাচমেন্ট / মিডিয়া পাঠিয়েছে]' : ''))));
    const threadId = String(event.threadID || senderId);
    this.log('facebook', (isVoice ? 'Voice received' : (isLike ? 'Like received' : 'DM received')) + (event.isE2EE ? ' (E2EE)' : '') + ' · ' + senderId);
    this._handleIncoming('facebook', {
      chatId: threadId,
      senderId,
      senderName: '',
      text,
      isLike,
      isVoice,
      send: reply => new Promise((resolve, reject) => {
        try {
          api.sendMessage(reply, event.threadID, err => (err ? reject(err) : resolve()));
        } catch (e) { reject(e); }
      })
    }).catch(() => {});
  }

  _onFbReaction(api, gen, event) {
    if (gen !== this.fbGen) return;
    const uid = String(this.fb.uid || '');
    const senderId = String(event.senderID || '');
    if (!senderId || senderId === uid) return;
    if (event.isGroup) return;
    const reaction = String(event.reaction || '').trim();
    if (!reaction) return; // reaction removed
    const ts = Number(event.timestamp || 0);
    if (ts && Date.now() - ts > 15 * 60 * 1000) return;
    const threadId = String(event.threadID || senderId);
    const rk = 'react:' + senderId + ':' + String(event.messageID || '') + ':' + reaction;
    if (this._remember(this._seenFb, rk)) return;
    this.log('facebook', 'Reaction ' + reaction + ' · ' + senderId);
    this._handleIncoming('facebook', {
      chatId: threadId,
      senderId,
      senderName: '',
      text: 'like',
      isLike: true,
      send: reply => new Promise((resolve, reject) => {
        try {
          api.sendMessage(reply, threadId, err => (err ? reject(err) : resolve()));
        } catch (e) { reject(e); }
      })
    }).catch(() => {});
  }

  // ---------- WhatsApp (Baileys multi-device QR + Mongo-backed auth) ----------
  _clearWaTimers() {
    if (this.waRetryTimer) { clearTimeout(this.waRetryTimer); this.waRetryTimer = null; }
  }

  async stopWhatsApp() {
    this.waGen++;
    this._clearWaTimers();
    await this._teardownWaCalls();
    const sock = this.waSock;
    this.waSock = null;
    if (sock) {
      try { sock.end(undefined); } catch (e) { /* ignore */ }
    }
    this.wa.connected = false;
    this.wa.qr = '';
    this.wa.qrDataUrl = '';
    this.wa.callActive = false;
    this.wa.callFrom = '';
    this.wa.callStartedAt = 0;
    this.wa.callEngine = false;
  }

  // ---------- WhatsApp AI voice calls (baileys-voip: Node + WASM + WebRTC, no browser/headless) ----------
  async _loadVoip() {
    if (this._V) return this._V;
    const m = await import('baileys-voip');
    this._V = m;
    return m;
  }

  _geminiKeys() {
    const cfg = this.state.config;
    const keys = [];
    const add = k => { k = String(k || '').trim(); if (k && !keys.includes(k)) keys.push(k); };
    add(cfg.geminiKey);
    add(process.env.SOCIAL_GEMINI_KEY);
    add(process.env.GEMINI_API_KEY);
    return keys;
  }

  async _teardownWaCalls() {
    const sess = this._waCall;
    this._waCall = null;
    if (sess && typeof sess.hangup === 'function') {
      try { await sess.hangup('stop'); } catch (e) { /* ignore */ }
    }
    const mgr = this.waCalls;
    this.waCalls = null;
    if (mgr) {
      try { await mgr.destroy(); } catch (e) { /* ignore */ }
    }
  }

  async _setupWaCalls(sock, gen) {
    let V;
    try {
      V = await this._loadVoip();
    } catch (e) {
      this.log('whatsapp', 'Call AI module load failed: ' + cleanStr(e && e.message || e, 140));
      return;
    }
    if (gen !== this.waGen || this.waSock !== sock) return;
    if (this.waCalls) { try { await this.waCalls.destroy(); } catch (e) { /* ignore */ } this.waCalls = null; }
    let mgr;
    try {
      mgr = V.createCallManager(sock);
    } catch (e) {
      this.wa.callLastError = 'call manager: ' + cleanStr(e && e.message || e, 120);
      this.log('whatsapp', 'Call manager start failed: ' + this.wa.callLastError);
      return;
    }
    this.waCalls = mgr;
    this.wa.callEngine = true;
    mgr.on('incoming', offer => {
      this._onWaCall(offer, gen).catch(e => {
        this.wa.callLastError = cleanStr(e && e.message || e, 140);
        this.log('whatsapp', 'Call AI error: ' + this.wa.callLastError);
      });
    });
    mgr.on('error', e => {
      this.log('whatsapp', 'Call manager error: ' + cleanStr(e && e.message || e, 140));
    });
    mgr.on('missed', (callId, reason, info) => {
      if (this.wa.callActive) return;
      const from = cleanStr((info && info.from) || '', 60);
      this.log('whatsapp', 'Missed call (' + (reason || 'ring') + ')' + (from ? ' · ' + from : ''));
    });
    this.log('whatsapp', 'Call AI ready — 1:1 voice call ele AI uttor dibe');
  }

  async _geminiTranscribe(wav, timeoutMs) {
    const keys = this._geminiKeys();
    if (!keys.length) return { ok: false, msg: 'no gemini key' };
    const t0 = Date.now();
    const models = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-3.1-flash-lite', 'gemini-2.5-flash-lite'];
    const payload = {
      contents: [{
        role: 'user',
        parts: [
          { text: 'Transcribe what the caller says in this WhatsApp voice call. Reply with only the transcription in the same language (Bangla or English), no extra words.' },
          { inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } }
        ]
      }],
      generationConfig: { temperature: 0, maxOutputTokens: 180, thinkingConfig: { thinkingBudget: 0 } },
      safetySettings: []
    };
    let lastErr = '';
    for (const key of keys) {
      const blocked = this._geminiBlock && this._geminiBlock.key === key && Date.now() < this._geminiBlock.until;
      if (blocked) continue;
      for (const model of models) {
        if (Date.now() - t0 > (timeoutMs || 9000)) break;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        try {
          const res = await fetch(API_ROOT + '/' + encodeURIComponent(model) + ':generateContent', {
            method: 'POST',
            signal: ctrl.signal,
            headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
            body: JSON.stringify(payload)
          });
          const body = await res.text();
          if (res.status === 404) { lastErr = model + ' 404'; continue; }
          if (res.status === 401 || res.status === 403) { lastErr = 'HTTP ' + res.status; break; }
          if (res.status !== 200) { lastErr = 'HTTP ' + res.status; continue; }
          let j;
          try { j = JSON.parse(body); } catch (e) { lastErr = 'bad json'; continue; }
          const parts = (j && j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
          const out = (Array.isArray(parts) ? parts.map(p => p.text || '').join('') : '')
            .replace(/^["'\s]+|["'\s]+$/g, '').replace(/\s+/g, ' ').trim();
          if (out) return { ok: true, text: out.slice(0, 400), model };
          lastErr = 'empty transcript';
        } catch (e) {
          lastErr = e && e.name === 'AbortError' ? 'timeout' : String(e && e.message || e);
        } finally {
          clearTimeout(timer);
        }
      }
    }
    return { ok: false, msg: lastErr || 'stt failed' };
  }

  _buildCallReplyPrompt(history, text, senderName) {
    const cfg = this.state.config;
    return buildCallReplyPrompt(
      cfg.ownerName || 'Adiat',
      cfg.botName || ('AI ' + (cfg.ownerName || 'Adiat')),
      history,
      text,
      senderName
    );
  }

  async _geminiCallReply(history, text, senderName) {
    const t0 = Date.now();
    const prompt = this._buildCallReplyPrompt(history, text, senderName);
    const keys = this._geminiKeys();
    const bn = Voice.hasBangla(text);
    const owner = this.state.config.ownerName || 'Adiat';
    let lastErr = '';
    for (const key of keys) {
      const blocked = this._geminiBlock && this._geminiBlock.key === key && Date.now() < this._geminiBlock.until;
      if (blocked) continue;
      for (const model of FAST_MODELS) {
        if (Date.now() - t0 > 6500) break;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 4500);
        try {
          const res = await fetch(API_ROOT + '/' + encodeURIComponent(model) + ':generateContent', {
            method: 'POST',
            signal: ctrl.signal,
            headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
            body: JSON.stringify({
              contents: [{ role: 'user', parts: [{ text: prompt }] }],
              generationConfig: { temperature: 0.7, topP: 0.9, maxOutputTokens: 120, thinkingConfig: { thinkingBudget: 0 } },
              safetySettings: []
            })
          });
          const body = await res.text();
          if (res.status === 404) { lastErr = model + ' 404'; continue; }
          if (res.status !== 200) {
            lastErr = 'HTTP ' + res.status;
            if (res.status === 400 || res.status === 401 || res.status === 403) break;
            continue;
          }
          let j;
          try { j = JSON.parse(body); } catch (e) { lastErr = 'bad json'; continue; }
          const parts = (j && j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
          let out = Array.isArray(parts) ? parts.map(p => p.text || '').join('') : '';
          out = Voice.sanitizeForSpeech(cleanAiReply(out));
          if (out.length > 280) out = out.slice(0, 277).trim() + '...';
          if (out) return { text: out, source: 'gemini', model, ms: Date.now() - t0 };
          lastErr = 'empty reply';
        } catch (e) {
          lastErr = e && e.name === 'AbortError' ? 'timeout' : String(e && e.message || e);
        } finally {
          clearTimeout(timer);
        }
      }
    }
    const fallback = bn
      ? `আপনার কথা আমি ${owner}-কে জানিয়ে দেব। আর কিছু বলার থাকলে বলুন।`
      : `I'll let ${owner} know. Is there anything else you'd like to say?`;
    return { text: fallback, source: 'fallback', ms: Date.now() - t0, err: lastErr };
  }

  async _onWaCall(offer, gen) {
    const stat = this.wa;
    const caller = cleanStr((offer && (offer.name || offer.caller || offer.from)) || 'unknown', 80);
    if (gen !== this.waGen || !this.state.config.waEnabled) return;
    if (offer && offer.isVideo) { this.log('whatsapp', 'Video call ignored · ' + caller); return; }
    if (offer && offer.isGroup) { this.log('whatsapp', 'Group call ignored · ' + caller); return; }
    if (!this.state.config.waCallAi || !this.state.config.autoReply) {
      this.log('whatsapp', 'Call ignored (call AI off) · ' + caller);
      return;
    }
    const keys = this._geminiKeys();
    if (!keys.length) {
      stat.callLastError = 'Gemini key nei — call AI uttor dite parbe na';
      this.log('whatsapp', 'Call ignored — Gemini key nei · ' + caller);
      return;
    }
    if (this._waCall) {
      this.log('whatsapp', 'Call busy — onno call cholche, ei call ring hote thakbe');
      return;
    }
    let V;
    try { V = await this._loadVoip(); } catch (e) {
      stat.callLastError = 'voip load: ' + cleanStr(e && e.message || e, 120);
      this.log('whatsapp', 'Call AI module load failed: ' + stat.callLastError);
      return;
    }
    if (gen !== this.waGen) return;
    const startedAt = Date.now();
    let call = null;
    let player = null;
    let live = null;
    let idleTimer = null;
    let maxTimer = null;
    let ended = false;
    let lastActivity = Date.now();
    const session = { hangup: null };
    this._waCall = session;
    stat.callActive = true;
    stat.callFrom = caller;
    stat.callStartedAt = startedAt;
    stat.callTurns = 0;
    stat.callLastError = '';
    stat.callsAnswered = (Number(stat.callsAnswered) || 0) + 1;

    const cleanup = async reason => {
      if (ended) return;
      ended = true;
      if (idleTimer) { clearInterval(idleTimer); idleTimer = null; }
      if (maxTimer) { clearTimeout(maxTimer); maxTimer = null; }
      if (live) { try { live.stop(); } catch (e) { /* ignore */ } live = null; }
      try { if (player) player.stop(); } catch (e) { /* ignore */ }
      try { if (call && call.status !== V.CallStatus.Ended) await call.hangup(); } catch (e) { /* ignore */ }
      if (this._waCall === session) this._waCall = null;
      stat.callActive = false;
      if (this.wa.callFrom === caller || this.wa.callStartedAt === startedAt) {
        this.wa.callFrom = '';
        this.wa.callStartedAt = 0;
      }
      stat.callLastAt = Date.now();
      this.log('whatsapp', 'Call ended (' + reason + ') · ' + caller + ' · ' + Math.round((Date.now() - startedAt) / 1000) + 's · ' + stat.callTurns + ' turns');
    };
    session.hangup = cleanup;

    this.log('whatsapp', 'Incoming voice call · ' + caller + ' · AI live answer korche');
    try {
      call = await offer.accept();
      session.call = call;
      call.on('error', e => {
        stat.callLastError = cleanStr(e && e.message || e, 140);
        this.log('whatsapp', 'Call error: ' + stat.callLastError);
      });
      call.on('stateChange', (prev, next) => {
        if (next && next.status === V.CallStatus.Ended) {
          const why = next.endReason || {};
          cleanup(why.by ? ('peer ' + (why.reason || why.by)) : 'ended').catch(() => {});
        }
      });
      await V.entersState(call, V.CallStatus.Active, 30000);
      if (ended || gen !== this.waGen) { await cleanup('aborted'); return; }
      player = V.createAudioPlayer();
      call.subscribe(player);
      live = new WaLiveCall({
        V,
        call,
        player,
        keys,
        ownerName: this.state.config.ownerName || 'Adiat',
        botName: this.state.config.botName || 'AI Adiat',
        log: msg => this.log('whatsapp', msg),
        onError: msg => { stat.callLastError = cleanStr(msg, 140); },
        onReady: () => { stat.callLastError = ''; },
        onActivity: () => { lastActivity = Date.now(); },
        onTurn: t => {
          stat.callTurns = (Number(stat.callTurns) || 0) + 1;
          if (t.callerText) this.log('whatsapp', 'Call heard: ' + t.callerText.slice(0, 90));
          this.log('whatsapp', 'Call AI spoke · live · ' + String(t.aiText || '').slice(0, 90));
          this._pushReply({
            platform: 'whatsapp',
            from: caller,
            text: cleanStr('[Call] ' + (t.callerText || 'voice'), 160),
            reply: t.aiText || '',
            source: 'live',
            model: t.model || '',
            ms: Number(t.ms) || 0,
            at: Date.now()
          });
        }
      });
      live.start();
      idleTimer = setInterval(() => {
        if (ended) return;
        if (Date.now() - lastActivity > 50000) {
          this.log('whatsapp', 'Call idle timeout — hangup');
          cleanup('idle timeout').catch(() => {});
        }
      }, 4000);
      maxTimer = setTimeout(() => {
        if (!ended) cleanup('max duration').catch(() => {});
      }, 5 * 60 * 1000);
    } catch (e) {
      stat.callLastError = cleanStr(e && e.message || e, 140);
      this.log('whatsapp', 'Call AI failed: ' + stat.callLastError);
      await cleanup('failed');
    }
  }
  _waRetry(gen, delayMs) {
    if (gen !== this.waGen) return;
    if (!this.state.config.waEnabled) return;
    if (this.waRetryTimer) clearTimeout(this.waRetryTimer);
    this.waRetryTimer = setTimeout(() => {
      this.waRetryTimer = null;
      if (gen !== this.waGen) return;
      this.startWhatsApp(true).catch(() => {});
    }, Math.max(1500, delayMs || 3500));
  }

  async _loadBaileys() {
    if (this._B) return this._B;
    const m = await import('baileys');
    this._B = m.default && m.makeWASocket ? m : (m.default || m);
    return this._B;
  }

  async _waAuthState() {
    const B = await this._loadBaileys();
    const saved = this.state.waAuth || {};
    const revive = v => {
      if (v === undefined || v === null) return v;
      try { return JSON.parse(JSON.stringify(v), B.BufferJSON.reviver); } catch (e) { return v; }
    };
    const serialize = v => {
      try { return JSON.parse(JSON.stringify(v, B.BufferJSON.replacer)); } catch (e) { return v; }
    };
    const creds = saved.creds ? revive(saved.creds) : B.initAuthCreds();
    const keys = (saved.keys && typeof saved.keys === 'object') ? saved.keys : {};
    this.state.waAuth = { creds: serialize(creds), keys };
    const store = {
      get: async (type, ids) => {
        const out = {};
        const bucket = keys[type] || {};
        const list = Array.isArray(ids) ? ids : [ids];
        for (const id of list) {
          if (!Object.prototype.hasOwnProperty.call(bucket, id)) continue;
          let val = revive(bucket[id]);
          if (type === 'app-state-sync-key' && val && B.proto && B.proto.Message && B.proto.Message.AppStateSyncKeyData) {
            try { val = B.proto.Message.AppStateSyncKeyData.fromObject(val); } catch (e) { /* keep plain */ }
          }
          out[id] = val;
        }
        return out;
      },
      set: async data => {
        for (const type of Object.keys(data || {})) {
          if (!keys[type]) keys[type] = {};
          for (const id of Object.keys(data[type] || {})) {
            const val = data[type][id];
            if (val === null || val === undefined) delete keys[type][id];
            else keys[type][id] = serialize(val);
          }
        }
        if (this.state.waAuth) this.state.waAuth.keys = keys;
        this.schedulePersist(200);
      },
      remove: async (type, ids) => {
        const bucket = keys[type] || {};
        for (const id of (Array.isArray(ids) ? ids : [ids])) delete bucket[id];
        if (this.state.waAuth) this.state.waAuth.keys = keys;
        this.schedulePersist(200);
      },
      clear: async () => {
        for (const t of Object.keys(keys)) delete keys[t];
        if (this.state.waAuth) this.state.waAuth.keys = keys;
        this.schedulePersist(200);
      }
    };
    const saveCreds = async () => {
      if (this.state.waAuth) this.state.waAuth.creds = serialize(creds);
      // Immediate flush: device pairing / key rotation must survive an instant restart.
      await this.persistNow().catch(() => {});
    };
    return { state: { creds, keys: store }, saveCreds, serialize };
  }

  async startWhatsApp(force) {
    if (!force && this.waSock && (this.wa.status === 'connected' || this.wa.status === 'qr' || this.wa.status === 'starting' || this.wa.status === 'reconnecting')) {
      return;
    }
    await this.stopWhatsApp();
    const gen = this.waGen;
    this.wa.connected = false;
    this.wa.qr = '';
    this.wa.qrDataUrl = '';
    this.wa.qrAt = 0;
    this.wa.pairingCode = '';
    this.wa.pairingAt = 0;
    if (!this.state.config.waEnabled) { this.wa.status = 'disabled'; return; }
    this.wa.status = 'starting';
    this.wa.lastError = '';
    try {
      const B = await this._loadBaileys();
      let pino;
      try { pino = require('pino'); } catch (e) { pino = null; }
      const logger = pino ? pino({ level: 'silent' }) : { level: 'silent', child() { return this; }, trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} };
      const { state, saveCreds } = await this._waAuthState();
      let version;
      try { const v = await B.fetchLatestBaileysVersion(); if (v && v.version) version = v.version; } catch (e) { /* use default */ }
      const sockOpts = {
        auth: state,
        logger,
        printQRInTerminal: false,
        syncFullHistory: false,
        markOnlineOnConnect: false,
        keepAliveIntervalMs: 20000,
        connectTimeoutMs: 60000,
        retryRequestDelayMs: 500,
        getMessage: async () => undefined
      };
      if (version) sockOpts.version = version;
      if (B.Browsers && typeof B.Browsers.ubuntu === 'function') sockOpts.browser = B.Browsers.ubuntu('Chrome');
      const sock = B.makeWASocket(sockOpts);
      this.waSock = sock;
      if (gen !== this.waGen) { try { sock.end(undefined); } catch (e) { /* ignore */ } return; }
      sock.ev.on('creds.update', () => { saveCreds().catch(() => {}); });
      sock.ev.on('connection.update', async update => {
        if (gen !== this.waGen) return;
        const u = update || {};
        if (u.qr) {
          this.wa.qr = String(u.qr);
          this.wa.qrAt = Date.now();
          this.wa.status = 'qr';
          this.wa.lastError = '';
          try {
            const url = await QRCode.toDataURL(this.wa.qr, { errorCorrectionLevel: 'M', margin: 1, width: 300 });
            if (gen === this.waGen) this.wa.qrDataUrl = url;
          } catch (e) { /* keep qr text; UI can tell reconnect */ }
          return;
        }
        if (u.connection === 'open') {
          this.wa.connected = true;
          this.wa.status = 'connected';
          this.wa.qr = '';
          this.wa.qrDataUrl = '';
          this.wa.qrAt = 0;
          this.wa.pairingCode = '';
          this.wa.pairingAt = 0;
          this.wa.lastError = '';
          this._wa401Retry = false;
          this._waCloseCount = 0;
          try { this.wa.me = sock.user ? String(sock.user.id || '') : ''; } catch (e) { this.wa.me = ''; }
          this.log('whatsapp', 'Connected · ' + (this.wa.me || 'WhatsApp device'));
          this.persistNow().catch(() => {});
          return;
        }
        if (u.connection === 'close') {
          const code = u.lastDisconnect && u.lastDisconnect.error && u.lastDisconnect.error.output
            ? u.lastDisconnect.error.output.statusCode : 0;
          this.wa.connected = false;
          if (this.waSock === sock) {
            this.waSock = null;
            this._teardownWaCalls().catch(() => {});
          }
          this.wa.pairingCode = '';
          this.wa.pairingAt = 0;
          if (code === 401 || code === 403) {
            // One retry with the saved session first (transient conflict/rejection); only clear
            // the auth if WhatsApp rejects the saved credentials a second time.
            if (!this._wa401Retry && this.state.waAuth && this.state.waAuth.creds) {
              this._wa401Retry = true;
              this.wa.status = 'reconnecting';
              this.wa.lastError = 'Session check failed (' + code + ') — saved auth diye abar try korchi';
              this.log('whatsapp', 'Session check failed (' + code + ') — saved auth diye ekbar abar connect korchi');
              this.persistNow().catch(() => {});
              this._waRetry(gen, 5000);
              return;
            }
            // logged out / session invalidated: clear pairing and show fresh QR on next connect
            this.wa.status = 'logged_out';
            this.wa.lastError = 'WhatsApp session logout hoyeche — abar QR scan korte hobe';
            this._wa401Retry = false;
            this.state.waAuth = null;
            this.log('whatsapp', 'Session logged out — fresh QR lagbe');
            this.persistNow().catch(() => {});
            return;
          }
          this._waCloseCount = Number(this._waCloseCount || 0) + 1;
          const retryMs = Math.min(20000, 2000 * (2 ** Math.min(this._waCloseCount - 1, 3)));
          this.wa.status = 'reconnecting';
          this.wa.lastError = cleanStr((u.lastDisconnect && u.lastDisconnect.error && u.lastDisconnect.error.message) || ('connection closed' + (code ? ' (' + code + ')' : '')), 160);
          this.log('whatsapp', 'Connection closed (' + (code || '?') + ') — reconnect korchi ' + Math.round(retryMs / 1000) + 's pore');
          this.persistNow().catch(() => {});
          this._waRetry(gen, retryMs);
        }
      });
      sock.ev.on('messages.upsert', m => {
        if (gen !== this.waGen) return;
        if (!m || m.type !== 'notify') return;
        for (const msg of (Array.isArray(m.messages) ? m.messages : [])) {
          this._onWaMessage(sock, gen, msg);
        }
      });
      this._setupWaCalls(sock, gen).catch(e => {
        this.log('whatsapp', 'Call AI setup failed: ' + cleanStr(e && e.message || e, 140));
      });
    } catch (e) {
      this.wa.status = 'error';
      this.wa.lastError = cleanStr(e && e.message || e, 180);
      this.log('whatsapp', 'start error: ' + this.wa.lastError);
      this._waRetry(gen, 6000);
    }
  }

  async requestWaPairing(phone) {
    let digits = String(phone || '').replace(/\D/g, '');
    // Bangladesh local number auto-format: 01325198814 -> 8801325198814
    if (/^01\d{9}$/.test(digits)) digits = '880' + digits.slice(1);
    else if (/^1\d{9}$/.test(digits)) digits = '880' + digits;
    if (digits.length < 10 || digits.length > 15) {
      return { ok: false, msg: 'Puro number din country code soho (jemon 8801XXXXXXXXX, + chara)' };
    }
    if (this.wa.connected) return { ok: false, msg: 'WhatsApp already connected — logout chara notun pairing lagbe na' };
    if (!this.state.config.waEnabled) this.state.config.waEnabled = true;
    let lastErr = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.wa.connected) return { ok: true, code: this.wa.pairingCode || '', alreadyConnected: true };
      // fresh unregistered creds per pairing attempt (stale/partial session causes Connection Closed)
      this.state.waAuth = null;
      await this.startWhatsApp(true);
      // wait for WhatsApp WebSocket handshake + QR event: pairing code request is valid only after socket is ready
      let sock = null;
      let ready = false;
      for (let i = 0; i < 60; i++) {
        await sleep(300);
        sock = this.waSock;
        if (sock && (this.wa.qr || this.wa.status === 'qr')) { ready = true; break; }
        if (!sock) break;
      }
      if (!sock) { lastErr = 'socket start hoyni'; continue; }
      if (!ready) { await sleep(900); }
      if (typeof sock.requestPairingCode !== 'function') {
        return { ok: false, msg: 'Ei WhatsApp library te pairing code support nei — QR scan korun' };
      }
      try {
        const code = await sock.requestPairingCode(digits);
        if (code) {
          const rawCode = String(code).trim();
          const pretty = /^[A-Za-z0-9]{8}$/.test(rawCode)
            ? rawCode.slice(0, 4).toUpperCase() + '-' + rawCode.slice(4).toUpperCase()
            : rawCode.toUpperCase();
          this.wa.pairingCode = pretty;
          this.wa.pairingAt = Date.now();
          this.wa.lastError = '';
          this.log('whatsapp', 'Pairing code generate hoyeche (' + pretty.slice(0, 4) + '-****) — phone e enter korun');
          return { ok: true, code: pretty, phone: digits };
        }
        lastErr = 'empty pairing code';
      } catch (e) {
        lastErr = cleanStr(e && e.message || e, 160);
      }
      await sleep(1500);
    }
    this.wa.lastError = lastErr || 'pairing failed';
    this.log('whatsapp', 'Pairing code error: ' + this.wa.lastError);
    return { ok: false, msg: 'Pairing code banano jayni: ' + (lastErr || 'try again') + ' — abar click korun ba QR scan korun' };
  }

  _onWaMessage(sock, gen, msg) {
    if (gen !== this.waGen || !msg || !msg.key) return;
    if (msg.key.fromMe) return;
    const remoteJid = String(msg.key.remoteJid || '');
    if (!remoteJid) return;
    if (remoteJid === 'status@broadcast') return;
    if (remoteJid.endsWith('@g.us') || remoteJid.endsWith('@newsletter') || remoteJid.endsWith('@broadcast')) return;
    const msgId = String(msg.key.id || '');
    if (msgId && this._remember(this._seenWa, msgId)) return;
    // ignore old backlog replayed after pairing/reconnect
    const rawTs = msg.messageTimestamp;
    let waTs = 0;
    try {
      if (typeof rawTs === 'number') waTs = rawTs * 1000;
      else if (typeof rawTs === 'string') waTs = Number(rawTs) * 1000;
      else if (rawTs && typeof rawTs.toNumber === 'function') waTs = rawTs.toNumber() * 1000;
      else if (rawTs && rawTs.low !== undefined) waTs = Number(rawTs.low) * 1000;
    } catch (e) { waTs = 0; }
    if (waTs && Date.now() - waTs > 15 * 60 * 1000) return;
    let m = msg.message || {};
    if (m.ephemeralMessage && m.ephemeralMessage.message) m = m.ephemeralMessage.message;
    if (m.viewOnceMessage && m.viewOnceMessage.message) m = m.viewOnceMessage.message;
    if (m.viewOnceMessageV2 && m.viewOnceMessageV2.message) m = m.viewOnceMessageV2.message;
    const text = String(
      m.conversation ||
      (m.extendedTextMessage && m.extendedTextMessage.text) ||
      (m.imageMessage && m.imageMessage.caption) ||
      (m.videoMessage && m.videoMessage.caption) ||
      (m.documentMessage && m.documentMessage.caption) ||
      ''
    ).trim();
    const isVoice = !!(m.audioMessage || (m.documentMessage && /audio|ogg|opus|m4a|mp3/i.test(String(m.documentMessage.mimetype || m.documentMessage.fileName || ''))));
    const hasMedia = !!(m.imageMessage || m.videoMessage || m.audioMessage || m.documentMessage || m.stickerMessage);
    if (!text && !hasMedia) return;
    const body = isVoice ? '[ভয়েস মেসেজ]' : (text || '[মিডিয়া / অ্যাটাচমেন্ট পাঠিয়েছে]');
    const senderId = String(msg.key.participant || remoteJid);
    this.log('whatsapp', (isVoice ? 'Voice received' : 'Message received') + ' · ' + senderId);
    this._handleIncoming('whatsapp', {
      chatId: remoteJid,
      senderId,
      senderName: cleanStr(msg.pushName || '', 60),
      text: body,
      isVoice,
      send: async reply => {
        await sock.sendMessage(remoteJid, { text: reply });
      }
    }).catch(() => {});
  }

  async logoutWhatsApp() {
    const sock = this.waSock;
    if (sock) {
      try { await sock.logout(); } catch (e) { /* ignore */ }
    }
    await this.stopWhatsApp();
    this.state.waAuth = null;
    this.wa.connected = false;
    this.wa.me = '';
    this.wa.status = 'logged_out';
    this.wa.qr = '';
    this.wa.qrDataUrl = '';
    this.wa.qrAt = 0;
    this.wa.lastError = '';
    this.log('whatsapp', 'Logged out — auth clear kora hoyeche');
    await this.persistNow().catch(() => {});
    return { ok: true };
  }

  // ---------- Facebook Messenger call AI (Chrome/CDP via lib/fbcall.js) ----------
  _clearFbCallRetry() {
    if (this.fbCallRetryTimer) { clearTimeout(this.fbCallRetryTimer); this.fbCallRetryTimer = null; }
  }

  _scheduleFbCallRetry(delayMs) {
    if (!this.state.config.fbCallAi || !this.state.config.fbEnabled) return;
    this._clearFbCallRetry();
    this.fbCallRetryTimer = setTimeout(() => {
      this.fbCallRetryTimer = null;
      if (!this.started || !this.state.config.fbCallAi || !this.state.config.fbEnabled) return;
      this._startFbCallAgent().catch(() => {});
    }, Math.max(5000, delayMs || 30000));
    if (this.fbCallRetryTimer.unref) this.fbCallRetryTimer.unref();
  }

  async _stopFbCallAgent() {
    this._clearFbCallRetry();
    const agent = this.fbCallAgent;
    this.fbCallAgent = null;
    this.fbCall.running = false;
    this.fbCall.active = false;
    if (agent) {
      if (Number(agent.callsAnswered)) this.fbCall.callsAnswered = Number(agent.callsAnswered);
      try { await agent.stop(); } catch (e) { /* ignore */ }
    }
  }

  async _startFbCallAgent() {
    const cfg = this.state.config;
    if (!cfg.fbCallAi || !cfg.fbEnabled) return { ok: false, msg: 'Facebook call AI off' };
    if (!cfg.autoReply) {
      this.fbCall.lastError = 'Master auto-reply OFF — call AI o bondho';
      return { ok: false, msg: this.fbCall.lastError };
    }
    if (this.fbCallAgent && this.fbCallAgent.running) return { ok: true, already: true };
    if (!this.state.fbCookies.length) {
      this.fbCall.lastError = 'Facebook cookies nei';
      this._scheduleFbCallRetry(30000);
      return { ok: false, msg: this.fbCall.lastError };
    }
    if (!this._geminiKeys().length) {
      this.fbCall.lastError = 'Gemini key nei — Messenger call AI uttor dite parbe na';
      this._scheduleFbCallRetry(30000);
      return { ok: false, msg: this.fbCall.lastError };
    }
    await this._stopFbCallAgent();
    const agent = new FbCallAgent({
      cookies: this.state.fbCookies,
      headless: String(process.env.FBCALL_HEADLESS || '1') !== '0',
      profileDir: process.env.FBCALL_PROFILE || undefined,
      log: msg => this.log('facebook', 'Call: ' + msg),
      hasBrain: () => this._geminiKeys().length > 0,
      transcribe: (wav, timeout) => this._geminiTranscribe(wav, timeout),
      reply: (history, text, caller) => this._geminiCallReply(history, text, caller),
      tts: text => {
        const keys = this._geminiKeys();
        return Voice.synthesizeSpeech(text, { geminiKey: keys[0] || '', apiRoot: API_ROOT, timeoutMs: 12000 });
      }
    });
    if (!agent.chromePath) {
      this.fbCall.running = false;
      this.fbCall.lastError = 'Chrome nei — ei server e Facebook call AI cholbe na; PC te tools/fbcall-worker.js chalao';
      this.log('facebook', 'Call: ' + this.fbCall.lastError);
      return { ok: false, msg: this.fbCall.lastError };
    }
    agent.on('call-start', () => {
      this.fbCall.active = true;
      this.fbCall.callsAnswered = Number(agent.callsAnswered) || (Number(this.fbCall.callsAnswered) || 0) + 1;
      this.fbCall.turns = 0;
      this.fbCall.lastError = '';
      this.fbCall.lastAt = Date.now();
    });
    agent.on('turn', rec => {
      this.fbCall.turns = Number(agent.turns) || ((Number(this.fbCall.turns) || 0) + 1);
      this.fbCall.lastAt = Date.now();
      this._pushReply({
        platform: 'facebook',
        from: 'Messenger caller',
        text: cleanStr('[Call] ' + rec.text, 160),
        reply: rec.reply,
        source: rec.source,
        model: rec.model || '',
        ms: rec.ms || 0,
        at: rec.at || Date.now()
      });
      this.log('facebook', 'Call replied · ' + rec.source + ' · ' + (rec.ms || 0) + 'ms');
    });
    agent.on('call-end', () => {
      this.fbCall.active = false;
      this.fbCall.lastAt = Date.now();
      this.fbCall.turns = Number(agent.turns) || this.fbCall.turns;
    });
    agent.on('call-error', msg => {
      this.fbCall.lastError = cleanStr(msg, 160);
    });
    agent.on('down', msg => {
      this.fbCall.running = false;
      this.fbCall.active = false;
      this.fbCall.lastError = cleanStr(msg || 'browser closed', 160);
      if (this.state.config.fbCallAi) this._scheduleFbCallRetry(20000);
    });
    this.fbCallAgent = agent;
    try {
      await agent.start();
      this.fbCall.running = true;
      this.fbCall.chrome = agent.chromePath || '';
      this.fbCall.headless = !!agent.headless;
      this.fbCall.lastError = agent.lastError || '';
      return { ok: true };
    } catch (e) {
      this.fbCallAgent = null;
      this.fbCall.running = false;
      this.fbCall.lastError = cleanStr(e && e.message || e, 160);
      this._scheduleFbCallRetry(30000);
      return { ok: false, msg: this.fbCall.lastError };
    }
  }

  // ---------- config / status ----------
  async updateConfig(input) {
    const b = input || {};
    const cfg = this.state.config;
    const prevFbEnabled = cfg.fbEnabled;
    const prevFbCallAi = cfg.fbCallAi === true;
    const prevWaEnabled = cfg.waEnabled;
    const prevUid = this._cookieUid(this.state.fbCookies);
    let fbCookiesChanged = false;
    let waReset = false;
    let fbAccountChanged = false;
    if (b.geminiKey !== undefined) {
      const k = String(b.geminiKey || '').trim();
      if (k) {
        if (k.length < 30) return { ok: false, msg: 'Gemini key ta adhura/masked mone hocche — puro API key (AIza...) paste korun' };
        cfg.geminiKey = k; this._lastGeminiErr = ''; this._geminiBlock = { key: '', until: 0 };
      }
    }
    if (b.clearGeminiKey) { cfg.geminiKey = ''; this._lastGeminiErr = ''; this._geminiBlock = { key: '', until: 0 }; }
    if (b.autoReply !== undefined) cfg.autoReply = !!b.autoReply;
    if (b.ownerName !== undefined) {
      const v = cleanStr(b.ownerName, 40);
      if (v) cfg.ownerName = v;
    }
    if (b.botName !== undefined) {
      const v = cleanStr(b.botName, 40);
      if (v) cfg.botName = v;
    }
    if (b.replyNote !== undefined) {
      const v = cleanStr(b.replyNote, 160);
      cfg.replyNote = v || DEFAULT_CONFIG.replyNote;
    }
    if (b.cooldownMin !== undefined) {
      const n = Number(b.cooldownMin);
      cfg.cooldownMin = Number.isFinite(n) ? Math.max(0, Math.min(1440, Math.round(n))) : 0;
    }
    if (b.fbEnabled !== undefined) cfg.fbEnabled = !!b.fbEnabled;
    if (b.fbCallAi !== undefined) cfg.fbCallAi = !!b.fbCallAi;
    if (b.waEnabled !== undefined) cfg.waEnabled = !!b.waEnabled;
    if (b.waCallAi !== undefined) cfg.waCallAi = !!b.waCallAi;
    if (b.facebookCookies !== undefined && b.facebookCookies !== null && String(b.facebookCookies).trim() !== '') {
      try {
        const list = normalizeCookieList(b.facebookCookies);
        const newUid = this._cookieUid(list);
        const nextSig = this._fbCookieSig(list);
        const prevSig = this.state.fbCookieSig || this._fbCookieSig(this.state.fbCookies);
        this.state.fbCookies = list;
        this.state.fbCookiesAt = Date.now();
        this.state.fbCookieSig = nextSig;
        fbCookiesChanged = true;
        if ((newUid && prevUid && newUid !== prevUid) || (nextSig && prevSig && nextSig !== prevSig)) {
          fbAccountChanged = !!(newUid && prevUid && newUid !== prevUid);
          this.state.fbE2eeDevice = '';
          try { fs.unlinkSync(FB_E2EE_FILE); } catch (e) { /* ignore */ }
        }
      } catch (e) {
        return { ok: false, msg: String(e.message || e) };
      }
    }
    this.state.config = cfg;
    await this.persistNow().catch(() => {});
    if (!cfg.fbEnabled) {
      if (fbCookiesChanged || prevFbEnabled) await this.stopFacebook('disabled');
    } else if (fbCookiesChanged || b.facebookConnect || !prevFbEnabled) {
      this.startFacebook().catch(() => {});
    }
    if (!cfg.fbCallAi || !cfg.fbEnabled || !cfg.autoReply) {
      if (this.fbCallAgent || prevFbCallAi) await this._stopFbCallAgent().catch(() => {});
    } else if (fbCookiesChanged) {
      this._stopFbCallAgent().then(() => this._startFbCallAgent()).catch(() => {});
    } else if ((!this.fbCallAgent || !this.fbCallAgent.running) && (b.fbCallAi !== undefined || b.autoReply !== undefined || b.facebookConnect)) {
      this._startFbCallAgent().catch(() => {});
    }
    let waStart = false;
    if (cfg.waEnabled !== prevWaEnabled) {
      if (cfg.waEnabled) waStart = true;
      else { this.stopWhatsApp().catch(() => {}); this.wa.status = 'disabled'; }
    }
    if (b.whatsappReset) {
      await this.logoutWhatsApp();
      waReset = true;
    } else if (cfg.waEnabled && (b.whatsappConnect || waStart)) {
      if (!this.wa.connected) this.startWhatsApp(true).catch(() => {});
    }
    return Object.assign({ ok: true, waReset }, this.getStatus());
  }

  async replyTest(text, platform) {
    const t = String(text || '').trim() || 'কেমন আছেন?';
    const res = await this.generateReply({ platform: platform === 'whatsapp' ? 'whatsapp' : 'facebook', senderName: 'Test', text: t });
    return { ok: true, input: t, reply: res.text, source: res.source, model: res.model || '', ms: res.ms };
  }

  getStatus() {
    const cfg = this.state.config;
    const envKey = envGeminiKey();
    const hasKey = !!(String(cfg.geminiKey || '').trim() || envKey);
    const cookies = this.state.fbCookies || [];
    return {
      ok: true,
      config: {
        geminiKeySet: hasKey,
        geminiKeySource: String(cfg.geminiKey || '').trim() ? 'saved' : (envKey ? 'env' : 'none'),
        autoReply: cfg.autoReply !== false,
        ownerName: cfg.ownerName || 'Adiat',
        botName: cfg.botName || ('AI ' + (cfg.ownerName || 'Adiat')),
        cooldownMin: Number(cfg.cooldownMin) || 0,
        replyNote: cfg.replyNote || DEFAULT_CONFIG.replyNote,
        fbEnabled: cfg.fbEnabled !== false,
        fbCallAi: cfg.fbCallAi === true,
        waEnabled: cfg.waEnabled !== false,
        waCallAi: cfg.waCallAi !== false
      },
      facebook: {
        status: this.fb.status,
        connected: !!this.fb.connected,
        ready: !!this.fb.ready,
        e2ee: !!this.fb.e2ee,
        uid: this.fb.uid || '',
        hasCookies: cookies.length > 0,
        cookieCount: cookies.length,
        lastError: this.fb.lastError || '',
        lastEventAt: this.fb.lastEventAt || 0,
        replied: Number(this.fb.replied) || 0,
        skipped: Number(this.fb.skipped) || 0,
        lastReplyAt: this.fb.lastReplyAt || 0,
        callEngine: !!(this.fbCallAgent && this.fbCallAgent.running),
        callActive: !!this.fbCall.active,
        callsAnswered: Number(this.fbCall.callsAnswered) || 0,
        callTurns: Number(this.fbCall.turns) || 0,
        callLastError: this.fbCall.lastError || '',
        callLastAt: this.fbCall.lastAt || 0,
        callChrome: this.fbCall.chrome || '',
        callEngineDetail: this.fbCallAgent && typeof this.fbCallAgent.getStatus === 'function' ? this.fbCallAgent.getStatus() : null
      },
      whatsapp: {
        status: this.wa.status,
        connected: !!this.wa.connected,
        me: this.wa.me || '',
        qrDataUrl: this.wa.qrDataUrl || '',
        qrAt: this.wa.qrAt || 0,
        pairingCode: this.wa.pairingCode || '',
        pairingAt: this.wa.pairingAt || 0,
        hasAuth: !!(this.state.waAuth && this.state.waAuth.creds),
        lastError: this.wa.lastError || '',
        lastEventAt: this.wa.lastEventAt || 0,
        replied: Number(this.wa.replied) || 0,
        skipped: Number(this.wa.skipped) || 0,
        lastReplyAt: this.wa.lastReplyAt || 0,
        callActive: !!this.wa.callActive,
        callFrom: this.wa.callFrom || '',
        callStartedAt: this.wa.callStartedAt || 0,
        callsAnswered: Number(this.wa.callsAnswered) || 0,
        callTurns: Number(this.wa.callTurns) || 0,
        callLastError: this.wa.callLastError || '',
        callLastAt: this.wa.callLastAt || 0,
        callEngine: !!this.wa.callEngine
      },
      recentReplies: this.recent.slice(0, 25),
      logs: this.logs.slice(0, 50),
      botName: cfg.botName || ('AI ' + (cfg.ownerName || 'Adiat')),
      ownerName: cfg.ownerName || 'Adiat'
    };
  }

  async stopAll() {
    this.started = false;
    if (this._waHeartbeatTimer) { clearInterval(this._waHeartbeatTimer); this._waHeartbeatTimer = null; }
    await this.persistNow().catch(() => {});
    await this._stopFbCallAgent().catch(() => {});
    await this.stopFacebook().catch(() => {});
    await this.stopWhatsApp().catch(() => {});
  }
}

module.exports = {
  SocialManager,
  buildCallReplyPrompt,
  normalizeCookieList,
  cookiesToAppState,
  appStateToCookies,
  cleanAiReply,
  DEFAULT_CONFIG,
  FB_FALLBACK_BN
};
