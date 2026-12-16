// language: JavaScript, file: lib/net.js — outbound fetch for site APIs, optional proxy relay
// hgnice / ar-lottery can reject datacenter IPs (Render) with "No operation permission" or 429.
// Set SITE_PROXY to a residential/BD proxy URL (http://user:pass@host:port)
// and every site API + game websocket request tunnels through it. Only SITE_PROXY is honored —
// generic HTTPS_PROXY env vars belong to the host/sandbox, not to this app.
'use strict';

let undici = null;
try { undici = require('undici'); } catch (e) { /* fall back to global fetch */ }

// fetch and ProxyAgent must come from the same undici copy — mixing the npm
// ProxyAgent with Node's built-in fetch throws "invalid onRequestStart method".
const baseFetch = undici ? undici.fetch : fetch;

function proxyUrl() {
  return String(process.env.SITE_PROXY || '').trim();
}

let agent = null;
let agentUrl = '';
function getAgent() {
  const url = proxyUrl();
  if (!url || !undici || !undici.ProxyAgent) return null;
  if (!agent || agentUrl !== url) {
    try {
      agent = new undici.ProxyAgent(url);
      agentUrl = url;
    } catch (e) {
      agent = null;
      agentUrl = '';
    }
  }
  return agent;
}

function siteFetch(url, opts = {}) {
  const dispatcher = getAgent();
  if (!dispatcher) return baseFetch(url, opts);
  return baseFetch(url, Object.assign({}, opts, { dispatcher }));
}

function proxyActive() {
  return !!getAgent();
}

function getProxyDispatcher() {
  return getAgent();
}

module.exports = { siteFetch, proxyActive, getProxyDispatcher };
