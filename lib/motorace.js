// language: JavaScript, file: lib/motorace.js, target: AR Lottery MotoRace draw host (public JSON, read-only)
// MotoRace (BDT Game / hgnice) publishes the current issue's finishing order in GetHistoryIssuePage.json
// roughly 15–25s before the round countdown hits zero — this module just merges the public schedule + history.
'use strict';
const { siteFetch } = require('./net');

const DRAWS = ['https://draw.ar-lottery06.com', 'https://draw.ar-lottery01.com'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';
const LOTTERY = 'MotoRace';
const GAME = 'MotoRace_1M';

async function drawJson(path) {
  let lastErr = '';
  for (const base of DRAWS) {
    try {
      const res = await siteFetch(base + path, {
        method: 'GET',
        headers: {
          'accept': 'application/json, text/plain, */*',
          'origin': 'https://hgnice.bet',
          'referer': 'https://hgnice.bet/',
          'user-agent': UA
        }
      });
      if (!res.ok) { lastErr = 'HTTP ' + res.status; continue; }
      return await res.json();
    } catch (e) {
      lastErr = e && e.message ? e.message : String(e);
    }
  }
  throw new Error(lastErr || 'draw host unreachable');
}

function parseRanks(premium) {
  return String(premium || '').split(',').map(n => parseInt(n, 10)).filter(n => Number.isFinite(n));
}

// One read-only snapshot of MotoRace: schedule, early result (usually available before round end) and recent history.
async function board() {
  try {
    const [sched, hist] = await Promise.all([
      drawJson(`/${LOTTERY}/${GAME}.json`),
      drawJson(`/${LOTTERY}/${GAME}/GetHistoryIssuePage.json`)
    ]);
    const rawList = (hist && hist.data && Array.isArray(hist.data.list)) ? hist.data.list : [];
    const history = rawList.map(x => {
      const ranks = parseRanks(x.premium);
      return {
        issueNumber: String(x.issueNumber || ''),
        ranks,
        top3: ranks.slice(0, 3),
        rest: ranks.slice(3, 10)
      };
    }).filter(x => x.issueNumber && x.ranks.length);
    const byIssue = {};
    history.forEach(h => { byIssue[h.issueNumber] = h; });

    const cur = sched.current || {};
    const prev = sched.previous || {};
    const next = sched.next || {};
    const curIssue = String(cur.issueNumber || '');
    const curHit = byIssue[curIssue] || null;
    const now = Date.now();
    const endTime = Number(cur.endTime) || 0;

    return {
      ok: true,
      game: 'MotoRace',
      site: 'BDT Game',
      issue: curIssue,
      intervalMinute: sched.intervalMinute || null,
      state: sched.state,
      now,
      endTime,
      remainSec: endTime ? Math.max(0, Math.ceil((endTime - now) / 1000)) : 0,
      early: !!(curHit && now < endTime),
      current: {
        issueNumber: curIssue,
        startTime: Number(cur.startTime) || 0,
        endTime,
        ranks: curHit ? curHit.ranks : null,
        top3: curHit ? curHit.top3 : null,
        rest: curHit ? curHit.rest : null
      },
      previous: {
        issueNumber: String(prev.issueNumber || ''),
        startTime: Number(prev.startTime) || 0,
        endTime: Number(prev.endTime) || 0,
        ranks: (byIssue[String(prev.issueNumber || '')] || {}).ranks || null
      },
      next: {
        issueNumber: String(next.issueNumber || ''),
        startTime: Number(next.startTime) || 0,
        endTime: Number(next.endTime) || 0
      },
      history: history.slice(0, 30)
    };
  } catch (e) {
    return { ok: false, msg: 'MotoRace data pawa jacche na: ' + (e && e.message ? e.message : e) };
  }
}

module.exports = { board };
