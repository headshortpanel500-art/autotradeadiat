// language: JavaScript, file: lib/saas.js, target: AR Lottery SaaS API (api.ar-lottery01.com)
// Signing mirrors the h5 bundle: random -> sorted scalar keys -> MD5 upper -> signature + timestamp.
'use strict';
const crypto = require('crypto');
const { siteFetch } = require('./net');

const API_BASE = 'https://api.ar-lottery01.com/api';
const DRAW_BASE = 'https://draw.ar-lottery01.com';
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
    const url = API_BASE + path;
    let res;
    try {
      if (String(method).toUpperCase() === 'GET') {
        const qs = new URLSearchParams();
        Object.keys(body).forEach(k => {
          if (body[k] !== undefined && body[k] !== null) qs.set(k, String(body[k]));
        });
        res = await siteFetch(url + '?' + qs.toString(), { method: 'GET', headers });
      } else {
        res = await siteFetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
      }
    } catch (e) {
      return { status: 0, json: null, text: String(e && e.message || e), networkError: true };
    }
    const hdr = res.headers.get('authorization');
    if (hdr && hdr.startsWith('Bearer ')) this.setToken(hdr.slice(7).trim());
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* non-json */ }
    return { status: res.status, json, text };
  }

  get(path, params = {}) { return this.request('GET', path, params); }
  post(path, params = {}) { return this.request('POST', path, params); }

  async drawJson(path) {
    try {
      const res = await siteFetch(DRAW_BASE + path + (path.includes('?') ? '&' : '?') + 'ts=' + Date.now());
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch (e) { /* non-json */ }
      return { status: res.status, json, text };
    } catch (e) {
      return { status: 0, json: null, text: String(e && e.message || e), networkError: true };
    }
  }
}

module.exports = { SaasClient, signPayload, md5Upper, rand12, API_BASE, DRAW_BASE };
