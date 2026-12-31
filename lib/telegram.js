// language: JavaScript, file: lib/telegram.js, target: Node 18+ (global fetch)
// Telegram trade notifications: every 10tk profit milestone, stop-profit/stop-loss,
// losses, and low-balance / failed-trade alerts. Fire-and-forget, never throws.
'use strict';

const DEFAULT_TOKEN = '9126870869:AAG17xgNMn4e3mUcfFHge8GX6-aezBTrJRE';
const DEFAULT_CHAT = '@adiatx';

function config() {
  return {
    token: String(process.env.TELEGRAM_BOT_TOKEN || DEFAULT_TOKEN).trim(),
    chatId: String(process.env.TELEGRAM_CHAT_ID || DEFAULT_CHAT).trim(),
    disabled: process.env.TELEGRAM_NOTIFY === '0'
  };
}

let chain = Promise.resolve();

async function sendNow(text) {
  const c = config();
  if (c.disabled || !c.token || !c.chatId) return { ok: false, skipped: true };
  const body = JSON.stringify({
    chat_id: c.chatId,
    text: String(text || '').slice(0, 3900),
    disable_web_page_preview: true
  });
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), 10000) : null;
  try {
    const res = await fetch('https://api.telegram.org/bot' + c.token + '/sendMessage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal: ctrl ? ctrl.signal : undefined
    });
    const json = await res.json().catch(() => null);
    return { ok: !!(json && json.ok), status: res.status, json };
  } catch (e) {
    return { ok: false, err: String(e && e.message || e) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Ordered queue so milestone → stop messages arrive in sequence; errors are swallowed.
function send(text) {
  chain = chain.then(() => sendNow(text)).catch(() => ({ ok: false }));
  return chain;
}

module.exports = { send, sendNow, config };
