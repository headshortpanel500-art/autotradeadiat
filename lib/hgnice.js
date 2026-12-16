// language: JavaScript, file: lib/hgnice.js, target: HGNICE webapi (api.hgnicepayapi.com)
// Signed POST client: md5(JSON.stringify(sorted params + language/random)).upper() + timestamp.
'use strict';
const crypto = require('crypto');

// Two front-ends of the same platform family. Only the webapi host and the site origin differ;
// the signed login, the lottery token and the SaaS game API stay identical.
const SITES = {
  ar: { key: 'ar', name: 'BDT Game', base: 'https://api.hgnicepayapi.com/api/webapi/', origin: 'https://hgnice.bet' },
  dkwin: { key: 'dkwin', name: 'DK Win', base: 'https://api.dkwinapi.com/api/webapi/', origin: 'https://dkwin0.com' }
};
const DEFAULT_SITE = 'ar';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';

function randomHex() {
  return 'xxxxxxxxxxxx4xxxyxxxxxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function signParams(params) {
  const t = Object.assign({}, params);
  delete t.signature;
  delete t.timestamp;
  delete t.track;
  t.language = 0;
  t.random = randomHex();
  const sorted = {};
  Object.keys(t).sort().forEach(k => {
    const v = t[k];
    if (v !== null && v !== '' && v !== undefined) sorted[k] = v === 0 ? 0 : v;
  });
  t.signature = crypto.createHash('md5').update(JSON.stringify(sorted)).digest('hex').toUpperCase().slice(0, 32);
  t.timestamp = Math.floor(Date.now() / 1000);
  return t;
}

class HgniceClient {
  constructor(site) {
    this.site = SITES[site] ? site : DEFAULT_SITE;
    this.base = SITES[this.site].base;
    this.origin = SITES[this.site].origin;
    this.siteName = SITES[this.site].name;
    this.token = '';
    this.refreshToken = '';
    this.expiresAt = 0;
    this.deviceId = '185c7651ce9ce2ea26ba51bfee0005de';
  }

  async call(method, params = {}, withAuth = true) {
    const body = JSON.stringify(signParams(params));
    const headers = {
      'accept': 'application/json, text/plain, */*',
      'ar-origin': this.origin,
      'authorization': 'Bearer ' + (withAuth ? this.token : ''),
      'content-type': 'application/json;charset=UTF-8',
      'origin': this.origin,
      'referer': this.origin + '/',
      'x-app-type': 'PC',
      'user-agent': UA
    };
    let res;
    try {
      res = await fetch(this.base + method, { method: 'POST', headers, body });
    } catch (e) {
      return { status: 0, json: null, text: String(e && e.message || e), networkError: true };
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* non-json */ }
    return { status: res.status, json, text };
  }

  async login(username, pwd) {
    const params = {
      username,
      pwd,
      phonetype: 0,
      logintype: 'mobile',
      packId: '',
      deviceId: this.deviceId,
      pixelId: '',
      fbcId: '',
      fbc: '',
      fbp: '',
      adId: '',
      language: 0
    };
    const r = await this.call('Login', params, false);
    const j = r.json || {};
    if (j.code === 0 && j.data && j.data.token) {
      this.token = j.data.token;
      this.refreshToken = j.data.refreshToken || '';
      const exp = Number(j.data.expiresIn);
      this.expiresAt = Number.isFinite(exp) && exp > 1e9 ? exp * 1000 : Date.now() + 30 * 60 * 1000;
      const loginUrl = j.data.lotteryLoginUrl || '';
      let lotteryToken = '';
      try { lotteryToken = new URL(loginUrl).searchParams.get('Token') || ''; } catch (e) { lotteryToken = ''; }
      return { ok: true, data: j.data, lotteryToken, lotteryLoginUrl: loginUrl };
    }
    return { ok: false, code: j.code, msg: j.msg || ('HTTP ' + r.status), raw: r };
  }

  isTokenFresh() {
    return !!this.token && Date.now() < this.expiresAt - 90 * 1000;
  }
}

// The site's profile API returns userPhoto as a preset avatar id ("1".."20"), not a URL.
// The avatar PNGs are content-hashed assets inside the site bundle, so resolve the map from the
// bundle once per site (cache 6h) with a static fallback; URLs are hotlink-safe.
const AVATAR_FALLBACK = {
  1: '1-Cz2mt-nl.png', 2: '2-DzTtSgI1.png', 3: '3-CieZaTkx.png', 4: '4-FzE5GskB.png', 5: '5-BE1kalqa.png',
  6: '6-BptTdCuy.png', 7: '7-OCP1Ruci.png', 8: '8-4L9YXhCn.png', 9: '9-iOf3oyEz.png', 10: '10-BcpE5fen.png',
  11: '11-DBjki8Hc.png', 12: '12-DZNy4n9Y.png', 13: '13-DEwaMq4g.png', 14: '14-DwyWmQfy.png', 15: '15-CLyM484-.png',
  16: '16-BSWOqo6F.png', 17: '17-q-XMVoEb.png', 18: '18-nEcSw01G.png', 19: '19-B4g10rGY.png', 20: '20-jsNPML4j.png'
};
const avatarCache = {}; // site -> { map, at }

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'user-agent': UA, 'accept': '*/*' } });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.text();
}

async function avatarMap(site) {
  const key = SITES[site] ? site : DEFAULT_SITE;
  const origin = SITES[key].origin;
  const cached = avatarCache[key];
  if (cached && Date.now() - cached.at < 6 * 3600 * 1000) return cached.map;
  try {
    const html = await fetchText(origin + '/');
    const m = html.match(/src="([^"]*\/assets\/js\/index-[^"]+\.js)"/);
    if (!m) throw new Error('bundle not found');
    const js = await fetchText(m[1].startsWith('http') ? m[1] : origin + m[1]);
    const at = js.indexOf('getAvatarUrl:');
    if (at < 0) throw new Error('avatar map not found');
    const region = js.slice(Math.max(0, at - 8000), at);
    const vars = {};
    for (const v of region.matchAll(/([A-Za-z_$][\w$]*)="(\/assets\/png\/[^"]+)"/g)) vars[v[1]] = v[2];
    const xye = region.match(/Xye=\{([^}]+)\}/);
    const map = {};
    if (xye) {
      for (const pair of xye[1].split(',')) {
        const [id, v] = pair.split(':');
        if (vars[v]) map[id.trim()] = origin + vars[v];
      }
    }
    if (!Object.keys(map).length) throw new Error('empty avatar map');
    avatarCache[key] = { map, at: Date.now() };
    return map;
  } catch (e) {
    return null;
  }
}

async function resolveAvatarUrl(site, rawPhoto) {
  const raw = rawPhoto == null ? '' : String(rawPhoto).trim();
  if (!raw) return '';
  if (/^(https?:|data:)/i.test(raw)) return raw;
  const origin = (SITES[SITES[site] ? site : DEFAULT_SITE] || SITES[DEFAULT_SITE]).origin;
  if (/^\//.test(raw)) return origin + raw;
  if (!/^\d+$/.test(raw)) return '';
  const map = await avatarMap(site);
  const hit = map && (map[raw] || map[String(Number(raw))]);
  if (hit) return hit;
  return AVATAR_FALLBACK[raw] ? (origin + '/assets/png/' + AVATAR_FALLBACK[raw]) : '';
}

function siteClient(site) {
  return new HgniceClient(site);
}

module.exports = { HgniceClient, signParams, SITES, DEFAULT_SITE, siteClient, resolveAvatarUrl };
