// language: JavaScript, file: lib/saas.js, target: AR Lottery SaaS API (signed API on api.ar-lottery01.com, draw JSON on draw.ar-lottery06.com)
// Signing mirrors the h5 bundle: random -> sorted scalar keys -> MD5 upper -> signature + timestamp.
'use strict';
const crypto = require('crypto');
const { siteFetch } = require('./net');

const API_BASES = ['https://h5.ar-lottery06.com/api', 'https://api.ar-lottery01.com/api'];
const API_BASE = API_BASES[0];
// The h5 bundle moved its public draw files to ar-lottery06; the old draw.*01 host returns 403 to cloud IPs (Render).
const DRAW_BASES = ['https://draw.ar-lottery06.com', 'https://draw.ar-lottery01.com'];
const DRAW_BASE = DRAW_BASES[0];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';

function rand12() {
  return Math.floor(100000000000 + Math.random() * 900000000000);
}

function md5Upper(s) {
  return crypto.createHash('md5').update(s).digest('hex').toUpperCase().slice(0, 32);
}

function signPayload(obj) {
  const t = Object.assign({}, obj);
  delete t.signature;
  delete t.timestamp;
  t.random = rand12();
  const sorted = {};
  Object.keys(t).sort().forEach(k => {
    const v = t[k];
    if (v !== null && v !== undefined && v !== '' && typeof v !== 'object') sorted[k] = v;
  });
  t.signature = md5Upper(JSON.stringify(sorted));
  t.timestamp = Math.floor(Date.now() / 1000);
  return t;
}

class SaasClient {
  constructor(token = '', lang = 'en') {
    this.token = token || '';
    this.lang = lang || 'en';
    this.onToken = null;
  }

  setToken(t) {
    if (t && t !== this.token) {
      this.token = t;
      if (this.onToken) { try { this.onToken(t); } catch (e) { /* ignore */ } }
    }
  }

  // Every SaaS response may carry a refreshed "authorization: Bearer ..." header; keep the newest token.
  async request(method, path, params = {}) {
    const body = signPayload(Object.assign({}, params, { language: this.lang }));
    const headers = {
      'accept': 'application/json, text/plain, */*',
      'authorization': 'Bearer ' + this.token,
      'content-type': 'application/json;charset=UTF-8',
      'origin': 'https://hgnice.bet',
      'referer': 'https://hgnice.bet/',
      'user-agent': UA,
      'x-app-type': 'PC'
    };
    const isGet = String(method).toUpperCase() === 'GET';
    // GETs may fall back to the old host; writes stay on the new host only (a retried POST could double-bet).
    const bases = isGet ? API_BASES : [API_BASES[0]];
    let last = { status: 0, json: null, text: 'no API host tried', networkError: true };
    for (const base of bases) {
      const url = base + path;
      let res;
      try {
        if (isGet) {
          const qs = new URLSearchParams();
          Object.keys(body).forEach(k => {
            if (body[k] !== undefined && body[k] !== null) qs.set(k, String(body[k]));
          });
          res = await siteFetch(url + '?' + qs.toString(), { method: 'GET', headers });
        } else {
          res = await siteFetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
        }
      } catch (e) {
        last = { status: 0, json: null, text: String(e && e.message || e), networkError: true };
        continue;
      }
      const hdr = res.headers.get('authorization');
      if (hdr && hdr.startsWith('Bearer ')) this.setToken(hdr.slice(7).trim());
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch (e) { /* non-json */ }
      last = { status: res.status, json, text };
      // datacenter IPs get a Cloudflare HTML 403 from the old host — try the next base for reads
      const blocked = res.status === 403 && /cloudflare|forbidden/i.test(text);
      if (!blocked) return last;
    }
    return last;
  }

  get(path, params = {}) { return this.request('GET', path, params); }
  post(path, params = {}) { return this.request('POST', path, params); }

  async drawJson(path) {
    const q = path + (path.includes('?') ? '&' : '?') + 'ts=' + Date.now();
    let last = { status: 0, json: null, text: 'no draw host tried', networkError: true };
    for (const base of DRAW_BASES) {
      try {
        const res = await siteFetch(base + q, { signal: AbortSignal.timeout(8000) });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* non-json */ }
        last = { status: res.status, json, text };
        if (res.status === 200 && json) return last;
      } catch (e) {
        last = { status: 0, json: null, text: String(e && e.message || e), networkError: true };
      }
    }
    return last;
  }
}

module.exports = { SaasClient, signPayload, md5Upper, rand12, API_BASE, DRAW_BASE, DRAW_BASES };
