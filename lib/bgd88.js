// language: JavaScript, file: lib/bgd88.js, target: BGD88 white-label API (www.bgd88.day)
// Login payload is single-DES-ECB encrypted (key = first 8 chars of a random 16-char string);
// the key string itself is raw-RSA (no padding, e=65537) signed with the site's ephemeral public key,
// sent as the `encryption` header. Token then authorizes /wps/* GET APIs incl. Spribe Aviator launch.
'use strict';
const crypto = require('crypto');
const { siteFetch } = require('./net');

const ORIGIN = 'https://www.bgd88.day';
const MERCHANT = 'bgd88bdth1';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';
const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const AVIATOR_FALLBACK = { nodeId: 179284, vassalage: 'SPB', roomId: 'GAME_LIST$SEARCH,179284' };

function qs(obj) {
  const parts = [];
  for (const k of Object.keys(obj || {})) {
    const v = obj[k];
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) v.forEach((x, i) => parts.push(encodeURIComponent(k + '[' + i + ']') + '=' + encodeURIComponent(x)));
    else if (typeof v === 'object') parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(JSON.stringify(v)));
    else parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
  }
  return parts.join('&');
}

function rndKey16() {
  let s = '';
  const b = crypto.randomBytes(16);
  for (let i = 0; i < 16; i++) s += ALPHA[b[i] % ALPHA.length];
  return s;
}

class Bgd88Client {
  constructor(site) {
    this.site = 'bgd88';
    this.origin = ORIGIN;
    this.merchant = MERCHANT;
    this.siteName = 'BGD88';
    this.token = '';
    this.expiresAt = 0;
    this.account = null;
    this.game = null;
    this.gameAt = 0;
  }

  baseHeaders() {
    return {
      'accept': 'application/json, text/plain, */*',
      'content-type': 'application/json',
      'origin': this.origin,
      'referer': this.origin + '/',
      'user-agent': UA,
      'language': 'EN',
      'device': 'web',
      'merchant': this.merchant
    };
  }

  // Raw-RSA the 16-char key string with the site's ephemeral public key (modulus from /wps/session/key/rsa)
  // and DES-ECB/PKCS7 encrypt the JSON payload with that key's first 8 bytes.
  async encrypt(payload) {
    const kr = await siteFetch(this.origin + '/wps/session/key/rsa?t=' + Date.now(), { headers: Object.assign(this.baseHeaders(), { 'cache-control': 'no-cache' }) });
    const modHex = (await kr.text()).trim();
    if (!/^[0-9a-fA-F]+$/.test(modHex) || modHex.length < 64) throw new Error('BGD88 RSA key fetch failed');
    const jwk = {
      kty: 'RSA',
      n: Buffer.from(modHex, 'hex').toString('base64url'),
      e: Buffer.from('010001', 'hex').toString('base64url')
    };
    const pub = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    const keyStr = rndKey16();
    const kb = modHex.length / 2;
    const blk = Buffer.alloc(kb);
    Buffer.from(keyStr, 'utf8').copy(blk, kb - 16);
    const rsa = crypto.publicEncrypt({ key: pub, padding: crypto.constants.RSA_NO_PADDING }, blk).toString('hex');
    const k8 = Buffer.from(keyStr.slice(0, 8), 'utf8');
    // Node 24 OpenSSL 3 ships no single-DES cipher: 3DES EDE with K1=K2=K3 equals single DES.
    const cipher = crypto.createCipheriv('des-ede3-ecb', Buffer.concat([k8, k8, k8]), null);
    cipher.setAutoPadding(true);
    const des = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]).toString('base64');
    return { RSA: rsa, DES: des };
  }

  async request(method, link, data, opts = {}) {
    const headers = this.baseHeaders();
    if (this.token) headers.authorization = this.token;
    let url = this.origin + link;
    let body;
    if (method === 'GET') {
      const q = qs(data);
      if (q) url += '?' + q;
    } else if (opts.encrypt) {
      const e = await this.encrypt(data || {});
      headers.encryption = e.RSA;
      body = JSON.stringify({ value: e.DES });
    } else {
      body = JSON.stringify(data || {});
    }
    let res;
    try {
      res = await siteFetch(url, { method, headers, body });
    } catch (e) {
      return { status: 0, json: null, text: String(e && e.message || e), networkError: true };
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* non-json */ }
    return { status: res.status, json, text };
  }

  async login(username, pwd) {
    const user = String(username || '').trim();
    const password = String(pwd || '');
    if (!user || !password) return { ok: false, msg: 'Username and password required' };
    let r = null;
    let j = null;
    // BGD88 rejects a second login submitted too quickly ("Please Do not Submit Your Request Twice") — backoff once or twice.
    for (let attempt = 0; attempt < 3; attempt++) {
      r = await this.request('POST', '/wps/session/login', {
        username: user,
        password,
        captcha: null,
        type: 'username',
        isSms: false,
        loginDeviceId: crypto.randomBytes(16).toString('hex')
      }, { encrypt: true });
      j = r.json || {};
      if (j.success && j.value && j.value.token) break;
      if (!/submit your request twice|too frequent|too many|try again/i.test(String(j.message || ''))) break;
      await new Promise(res => setTimeout(res, 1500 * (attempt + 1)));
    }
    const v = (j && j.value) || {};
    if (j && j.success && v.token) {
      this.token = String(v.token);
      this.expiresAt = Date.now() + 45 * 60 * 1000;
      this.account = {
        id: v.id != null ? String(v.id) : '',
        userName: v.userName || user,
        token: this.token
      };
      return { ok: true, data: v, account: this.account, lotteryToken: '' };
    }
    let msg = j.message || j.errorCode || ('BGD88 HTTP ' + r.status);
    if (j.errorCode === 'decryption.err' || /information you entered is incorrect/i.test(String(j.message || ''))) {
      msg = 'Wrong BGD88 username or password';
    }
    return { ok: false, msg, raw: r };
  }

  isTokenFresh() {
    return !!this.token && Date.now() < this.expiresAt - 90 * 1000;
  }

  // Wallet API returns a SAFE_BOX wallet list + aggregate balances. Map the spendable play balance to `play`.
  async getWallet() {
    const r = await this.request('GET', '/wps/v2/wallets/balance', {});
    const v = (r.json && r.json.value) || {};
    const list = Array.isArray(v.balance) ? v.balance : (Array.isArray(v.balances) ? v.balances : (Array.isArray(v.wallets) ? v.wallets : []));
    let safe = null;
    for (const w of list) {
      if (!w || typeof w !== 'object') continue;
      if (String(w.walletType || w.type || w.name || '').toUpperCase().indexOf('SAFE') >= 0) { safe = w; break; }
    }
    const first = safe || list[0] || null;
    const num = x => { const n = Number(x); return Number.isFinite(n) ? n : 0; };
    const safeBal = first ? num(first.balance !== undefined ? first.balance : (first.amount !== undefined ? first.amount : first.value)) : 0;
    const sum = v.sumBalance !== undefined ? num(v.sumBalance) : (v.totalBalance !== undefined ? num(v.totalBalance) : (list.length ? list.reduce((a, w) => a + num(w && (w.balance !== undefined ? w.balance : w.amount)), 0) : 0));
    const main = v.mainWalletBalance !== undefined ? num(v.mainWalletBalance) : sum;
    const j = r.json || {};
    const jmsg = String(j.errorCode || j.message || j.msg || ('HTTP ' + r.status));
    const authError = r.status === 401 || r.status === 403 ||
      (j.success === false && /token|session|login|expired|unauthor|permission|invalid/i.test(jmsg));
    return {
      ok: !!(j.success !== false && r.status >= 200 && r.status < 300),
      status: r.status,
      authError,
      msg: jmsg,
      main,
      play: sum,
      safe: safeBal,
      currency: v.currency || 'BDT',
      raw: v
    };
  }

  async getAviatorGame() {
    if (this.game && Date.now() - this.gameAt < 10 * 60 * 1000) return this.game;
    const r = await this.request('GET', '/wps/relay/GCSGAME_gameList', {
      clientType: 3,
      platform: 'flash,html5-desktop',
      merchant: this.merchant,
      gameType: '',
      vassalage: '',
      gameClassify: '',
      gameName: 'aviator',
      minBet: '',
      minLineNum: '',
      pageNo: 1,
      pageSize: 20,
      language: 'EN'
    });
    const list = (r.json && r.json.value && Array.isArray(r.json.value.games)) ? r.json.value.games : [];
    const g = list.find(x => x && String(x.nodeName || '').toLowerCase() === 'aviator') || list.find(x => x && x.nodeId);
    if (g) {
      this.game = {
        nodeId: g.nodeId,
        vassalage: g.vassalage || 'SPB',
        roomId: g.roomId || ('GAME_LIST$SEARCH,' + g.nodeId)
      };
      this.gameAt = Date.now();
      return this.game;
    }
    return AVIATOR_FALLBACK;
  }

  async launchAviator() {
    if (!this.token) throw new Error('BGD88 not logged in');
    const g = await this.getAviatorGame();
    const r = await this.request('GET', '/wps/game/launchGame', {
      gameId: g.roomId,
      nodeId: g.nodeId,
      accountType: 1,
      confirmTrans: 0,
      vassalage: g.vassalage,
      launchMode: 'GLS',
      platform: 'html5-desktop',
      clientType: 3,
      language: 'EN',
      token: this.token,
      merchantCode: this.merchant
    });
    const v = (r.json && r.json.value) || {};
    const url = v.content && v.content.game_url;
    if (!r.json || !r.json.success || !url) {
      throw new Error((v.errorDesc && v.errorDesc !== 'Success' ? v.errorDesc : '') || ((r.json && r.json.errorCode) || ('launchGame HTTP ' + r.status)));
    }
    return url;
  }

  // Engine-compatible method surface (mirrors HgniceClient.call for the calls engine makes).
  async call(method, params = {}) {
    if (method === 'GetGameUrl') {
      try {
        const url = await this.launchAviator();
        return { status: 200, json: { code: 0, data: { url } }, text: '' };
      } catch (e) {
        const msg = (e && e.message) || String(e);
        const expired = /not\.?session|token|not logged/i.test(msg);
        return { status: expired ? 401 : 502, json: { code: expired ? 401 : 1, msg }, text: '' };
      }
    }
    if (method === 'GetBalance') {
      const w = await this.getWallet();
      return { status: 200, json: { code: 0, data: { amount: w.main, play: w.play, main: w.main, safe: w.safe } }, text: '' };
    }
    if (method === 'GetUserInfo') {
      const a = this.account || {};
      return {
        status: 200,
        json: {
          code: 0,
          data: {
            userId: a.id || '', nickName: a.userName || '', userName: a.userName || '',
            userPhoto: '', inviteCode: '', addTime: '', integral: 0, amountofCode: 0,
            userLoginDate: '', isAllowWithdraw: false, googleVerify: false, regType: 'bgd88',
            userRechargeTimes: 0, verifyMethods: {}
          }
        },
        text: ''
      };
    }
    return { status: 200, json: { code: 0, data: {} }, text: '' };
  }
}

module.exports = { Bgd88Client, BGD88_ORIGIN: ORIGIN, BGD88_MERCHANT: MERCHANT };
