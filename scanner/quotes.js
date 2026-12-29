#!/usr/bin/env node
/* Live prices for the dashboard: the latest Yahoo Finance price of every ticker in data/scan.json.

   node quotes.js --out quotes.json [--force]     one pass, write the file (only while the market is open unless --force)
   node quotes.js --loop --dir out [--force]      stay running through the trading day and publish a fresh quotes.json
                                                  to the repo's `live` branch every minute (what the workflow runs)

   The loop asks Yahoo for prices in batches of 20 and refreshes the day's high/low with a full per-ticker pass every
   15 minutes for the index members and the watch list. With the market-wide universe the tickers are split in tiers:
   the index members, the watch list and every stock in or near a zone (grades A–E) are refreshed every minute; the rest
   (far above their zones, or without a valid range) every COLD_EVERY minutes; the day's range of the broad list is
   widened from the prices seen. The `live` branch always holds a single commit.
   Needs Node 18+. In loop mode: GH_REMOTE (push URL with a token), GITHUB_REPOSITORY, GITHUB_TOKEN. */
'use strict';
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf('--' + k); return i < 0 ? d : (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true); };
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const sleep = ms => new Promise(r => setTimeout(r, Math.max(0, ms)));
const now = () => Date.now() / 1000;
const px = x => x == null || !isFinite(x) ? null : (Math.abs(x) < 5 ? Math.round(x * 10000) / 10000 : Math.round(x * 100) / 100);
const ysym = s => s.replace('.', '-');
const STEP = +process.env.SMZ_STEP || 60;   // seconds between publishes
const FULL_EVERY = 15 * 60;           // seconds between full passes (day high/low) of the hot tier
const COLD_EVERY = +process.env.SMZ_COLD_EVERY || 5;   // rounds between refreshes of the cold tier
const HOT_GRADES = new Set(['A', 'B', 'C', 'D', 'E']);
const isCore = r => (r.i || []).some(i => i === 'sp' || i === 'ndx' || i === 'x');   // index members and the watch list: full pass (day range) every FULL_EVERY
const isHot = r => isCore(r) || (r.d && HOT_GRADES.has(r.d.g)) || (r.w && HOT_GRADES.has(r.w.g));
const MAX_RUN = 5 * 3600 + 40 * 60;   // a GitHub job may run 6 hours; hand over before that
const FRESH = 150;                    // a published file younger than this means another run is feeding the branch

// v7 quote: up to ~100 symbols per request, with pre-market and after-hours prices; needs a cookie + crumb pair
let CRUMB = null;
async function crumb() {
  if (CRUMB) return CRUMB;
  const r = await fetch('https://fc.yahoo.com', { headers: { 'User-Agent': UA }, redirect: 'manual' });
  const cookie = (r.headers.get('set-cookie') || '').split(',').map(c => c.split(';')[0].trim()).filter(c => /^(A1|A3|A1S|B)=/.test(c)).join('; ');
  const c = await fetch('https://query2.finance.yahoo.com/v1/test/getcrumb', { headers: { 'User-Agent': UA, Cookie: cookie } });
  const text = await c.text(); if (!c.ok || !text || text.includes('<')) throw new Error('no crumb');
  return (CRUMB = { cookie, crumb: text });
}
// returns {sym: [price, time, lo, hi, session]} using the newest of regular / pre / post prices
async function quotesV7(syms) {
  const { cookie, crumb: cr } = await crumb(); const out = {};
  const fields = 'regularMarketPrice,regularMarketTime,regularMarketDayLow,regularMarketDayHigh,preMarketPrice,preMarketTime,postMarketPrice,postMarketTime,marketState';
  for (let i = 0; i < syms.length; i += 100) {
    const ch = syms.slice(i, i + 100);
    const url = `https://query2.finance.yahoo.com/v7/finance/quote?symbols=${ch.map(s => encodeURIComponent(ysym(s))).join(',')}&fields=${fields}&crumb=${encodeURIComponent(cr)}`;
    const r = await fetch(url, { headers: { 'User-Agent': UA, Cookie: cookie } });
    if (r.status === 401 || r.status === 403) { CRUMB = null; throw new Error('crumb rejected ' + r.status); }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json(); const back = {}; for (const s of ch) back[ysym(s)] = s;
    for (const q of (j.quoteResponse && j.quoteResponse.result) || []) {
      const s = back[q.symbol]; if (!s) continue;
      let p = q.regularMarketPrice, t = q.regularMarketTime || 0, ses = 'reg';
      if (q.preMarketPrice != null && q.preMarketTime > t) { p = q.preMarketPrice; t = q.preMarketTime; ses = 'pre'; }
      if (q.postMarketPrice != null && q.postMarketTime > t) { p = q.postMarketPrice; t = q.postMarketTime; ses = 'post'; }
      if (p == null || !t) continue;
      out[s] = [px(p), t, px(q.regularMarketDayLow), px(q.regularMarketDayHigh), ses];
    }
  }
  return out;
}

async function yahoo(pathAndQuery) {
  let err;
  for (let a = 0; a < 3; a++) {
    for (const host of ['query1', 'query2']) {
      try {
        const r = await fetch(`https://${host}.finance.yahoo.com${pathAndQuery}`, { headers: { 'User-Agent': UA } });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return await r.json();
      } catch (e) { err = e; }
    }
    await sleep(1000 * (a + 1));
  }
  throw err;
}
async function chartMeta(sym) {
  const j = await yahoo(`/v8/finance/chart/${encodeURIComponent(ysym(sym))}?range=1d&interval=1d`);
  const m = j.chart && j.chart.result && j.chart.result[0] && j.chart.result[0].meta;
  if (!m || m.regularMarketPrice == null) throw new Error('no price');
  return m;
}
async function pool(items, n, fn, gap) { const q = items.slice(); await Promise.all(Array.from({ length: n }, async () => { while (q.length) { await fn(q.shift()); if (gap) await sleep(gap); } })); }

/* Q[sym] = [price, unix time of the price, day low, day high] */
// full pass: one request per ticker, brings the day's range
async function fullPass(syms, Q) {
  let ok = 0;
  await pool(syms, 6, async s => { try { const m = await chartMeta(s); const old = Q[s]; const keep = old && old[1] > (m.regularMarketTime || 0);
    Q[s] = keep ? [old[0], old[1], px(m.regularMarketDayLow), px(m.regularMarketDayHigh)] : [px(m.regularMarketPrice), m.regularMarketTime || null, px(m.regularMarketDayLow), px(m.regularMarketDayHigh)]; ok++; } catch (e) { } }, 60);
  return ok;
}
// quick pass: 20 tickers per request, price and time only; the range is widened by what we see
async function quickPass(syms, Q) {
  // v7 quote first (extended hours, 100 symbols a request); spark is the fallback
  try {
    const got = await quotesV7(syms); let ok = 0;
    for (const s of Object.keys(got)) { const v = got[s], old = Q[s]; if (old && old[1] > v[1]) continue; const sameDay = old && old[1] && Math.abs(v[1] - old[1]) < 20 * 3600;
      Q[s] = [v[0], v[1], v[2] != null ? v[2] : (sameDay && old[2] != null ? Math.min(old[2], v[0]) : v[0]), v[3] != null ? v[3] : (sameDay && old[3] != null ? Math.max(old[3], v[0]) : v[0])]; ok++; }
    if (ok >= syms.length * 0.5) return ok;
  } catch (e) { console.log('v7 quote failed: ' + e.message + ' – using spark'); }
  const chunks = []; for (let i = 0; i < syms.length; i += 20) chunks.push(syms.slice(i, i + 20));
  let ok = 0;
  await pool(chunks, 4, async ch => {
    try {
      const j = await yahoo(`/v8/finance/spark?symbols=${ch.map(s => encodeURIComponent(ysym(s))).join(',')}&range=1d&interval=1d&includePrePost=true`);
      for (const s of ch) {
        const v = j[ysym(s)]; if (!v || !v.close || !v.timestamp) continue;
        let i = v.close.length - 1; while (i >= 0 && v.close[i] == null) i--; if (i < 0) continue;   // the newest bar with a price
        const p = px(v.close[i]), t = v.timestamp[i];
        if (p == null || !t) continue;
        if (Q[s] && Q[s][1] > t) continue;   // never go backwards
        const old = Q[s]; const sameDay = old && old[1] && Math.abs(t - old[1]) < 20 * 3600;
        Q[s] = [p, t, sameDay && old[2] != null ? Math.min(old[2], p) : p, sameDay && old[3] != null ? Math.max(old[3], p) : p]; ok++;
      }
    } catch (e) { }
  }, 40);
  return ok;
}

function git(dir, a) { return execFileSync('git', a, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] }).toString(); }
async function remoteQuotes() {
  const repo = process.env.GITHUB_REPOSITORY; if (!repo) return null;
  try {
    const h = { 'Accept': 'application/vnd.github.raw+json', 'User-Agent': 'smz-quotes' }; if (process.env.GITHUB_TOKEN) h.Authorization = 'Bearer ' + process.env.GITHUB_TOKEN;
    const r = await fetch(`https://api.github.com/repos/${repo}/contents/quotes.json?ref=live`, { headers: h, cache: 'no-store' });
    return r.ok ? await r.json() : null;
  } catch (e) { return null; }
}

async function main() {
  const scan = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'scan.json'), 'utf8'));
  if (opt('probe')) {   // diagnostics: one quick pass on a few symbols, timings printed, nothing published
    const Q = {}; const sample = ['SPY', 'AAPL', 'URBN', 'OKLO', 'NVDA', 'HOOD', 'BTC-USD', 'GASS']; const t0 = now();
    const meta = await chartMeta('SPY'); console.log('SPY meta', JSON.stringify({ price: meta.regularMarketPrice, time: meta.regularMarketTime, ctp: meta.currentTradingPeriod }));
    try { const t2 = now(); const v7 = await quotesV7(sample); console.log('v7', Object.keys(v7).length, 'in', (now() - t2).toFixed(1) + 's', JSON.stringify(v7)); } catch (e) { console.log('v7 ERROR', e.message); }
    for (const qs of ['range=1d&interval=1d&includePrePost=true']) {
      try { const j = await yahoo(`/v8/finance/spark?symbols=SPY,URBN&${qs}`); const v = j.SPY || (j.spark && j.spark.result && j.spark.result[0]); console.log('spark', qs, 'keys', Object.keys(j).join(','), 'SPY last', v && v.timestamp ? v.timestamp.slice(-1)[0] + ' ' + v.close.slice(-1)[0] + ' n=' + v.close.length : JSON.stringify(j).slice(0, 200)); }
      catch (e) { console.log('spark', qs, 'ERROR', e.message); }
    }
    const ok = await quickPass(sample, Q); console.log('quickPass', ok, 'of', sample.length, 'in', (now() - t0).toFixed(1) + 's', JSON.stringify(Q));
    const t1 = now(); const ok2 = await fullPass(sample, Q); console.log('fullPass', ok2, 'in', (now() - t1).toFixed(1) + 's', JSON.stringify(Q)); return;
  }
  const heldSyms = (scan.held || []).map(r => r.s);   // left the universe but may be held in the trade platform: priced every round
  const syms = scan.rows.map(r => r.s).concat(heldSyms); const force = !!opt('force'); const loop = !!opt('loop');
  const hot = scan.rows.filter(isHot).map(r => r.s).concat(heldSyms), cold = scan.rows.filter(r => !isHot(r)).map(r => r.s);
  const core = scan.rows.filter(isCore).map(r => r.s), hotRest = scan.rows.filter(r => isHot(r) && !isCore(r)).map(r => r.s).concat(heldSyms);
  const probe = await chartMeta('SPY'); const ctp = probe.currentTradingPeriod || {}; const reg = ctp.regular, pre = ctp.pre || { start: reg && reg.start - 5.5 * 3600, end: reg && reg.start }, post = ctp.post || { start: reg && reg.end, end: reg && reg.end + 4 * 3600 };
  if (!reg) throw new Error('no trading hours from Yahoo');
  const isOpen = () => now() >= reg.start && now() < reg.end;
  const session = () => now() >= reg.start && now() < reg.end ? 'reg' : now() >= pre.start && now() < reg.start ? 'pre' : now() >= reg.end && now() < post.end ? 'post' : 'closed';
  const Q = {};
  const payload = extra => JSON.stringify(Object.assign({ t: Math.round(now()), open: isOpen(), session: session(), scanAsOf: scan.asOf, q: Q }, extra));

  if (!loop) {
    if (!force && !(now() >= reg.start && now() < reg.end + 20 * 60)) { console.log('market closed – nothing to do'); return; }
    const ok = await fullPass(syms, Q);
    if (ok < syms.length * 0.8) { console.error(`only ${ok}/${syms.length} prices – not writing`); process.exit(1); }
    fs.writeFileSync(opt('out', 'quotes.json'), payload()); console.log(`${ok}/${syms.length} prices · market ${isOpen() ? 'open' : 'closed'}`); return;
  }

  /* ----- loop ----- */
  const T0 = now(); const inWindow = now() >= pre.start - 5 * 60 && now() < post.end;   // pre-market through after-hours
  if (!inWindow && !force) { console.log('market closed – nothing to do'); return; }
  // is another run already feeding the branch?
  let remote = await remoteQuotes();
  if (remote && now() - remote.t < FRESH) {
    if (!(remote.loopStart && now() - remote.loopStart > 5 * 3600)) { console.log('another run is publishing – leaving it to it'); return; }
    console.log('standing by to take over from a run that is about to end');
    const until = now() + 50 * 60;
    while (now() < until) { await sleep(20000); remote = await remoteQuotes(); if (!remote || now() - remote.t >= FRESH) break; }
    if (remote && now() - remote.t < FRESH) { console.log('the other run is still publishing – leaving'); return; }
  }
  if (inWindow && now() < pre.start) { console.log(`waiting ${Math.round(pre.start - now())}s for the pre-market`); await sleep((pre.start - now() + 5) * 1000); }

  const dir = path.resolve(String(opt('dir', 'out'))); fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'live']); git(dir, ['config', 'user.name', 'smz-quotes']); git(dir, ['config', 'user.email', 'actions@users.noreply.github.com']);
  const REMOTE = process.env.GH_REMOTE; if (!REMOTE) throw new Error('GH_REMOTE is not set');
  const loopStart = Math.round(now()); let prevSha = null, lastFull = 0, n = 0, pushed = 0;

  for (;;) {
    const t0 = now();
    // every round: the hot tier (full pass for the day's range every FULL_EVERY, otherwise quick); every COLD_EVERY rounds: the cold tier too (quick)
    const withCold = cold.length && n % COLD_EVERY === 0;
    let ok, asked = hot.length + (withCold ? cold.length : 0);
    if (t0 - lastFull >= FULL_EVERY) { ok = await fullPass(core, Q) + await quickPass(hotRest, Q); lastFull = t0; } else ok = await quickPass(hot, Q);
    if (withCold) ok += await quickPass(cold, Q);
    // in extended hours many tickers have no trades yet; a price we already hold still counts
    ok = (withCold ? hot.concat(cold) : hot).filter(s => Q[s]).length;
    if (ok >= asked * 0.8) {
      fs.writeFileSync(path.join(dir, 'quotes.json'), payload({ loopStart }));
      git(dir, ['add', 'quotes.json']); git(dir, prevSha ? ['commit', '-q', '--amend', '-m', 'quotes'] : ['commit', '-q', '-m', 'quotes']);
      const sha = git(dir, ['rev-parse', 'HEAD']).trim();
      try {
        git(dir, prevSha ? ['push', '-q', '--force-with-lease=live:' + prevSha, REMOTE, 'HEAD:live'] : ['push', '-q', '-f', REMOTE, 'HEAD:live']);
        prevSha = sha; pushed++;
      } catch (e) {
        // the branch is not where we left it: either another run took over, or the push just failed
        const r = await remoteQuotes();
        if (r && r.loopStart && r.loopStart !== loopStart && now() - r.t < FRESH) { console.log('another run took over – stopping'); break; }
        console.log('push failed, retrying on the next round'); prevSha = null;
      }
    } else console.log(`round ${n}: only ${ok}/${asked} prices, skipped`);
    n++;
    if (n === 1 || n % 30 === 0) console.log(`round ${n} · ${ok}/${asked} prices (${hot.length} hot, ${cold.length} cold) · ${pushed} published · session ${session()}`);
    if (!inWindow && n >= 2) break;                                  // forced run outside market hours: a couple of rounds
    if (inWindow && now() >= post.end + 2 * 60) break;               // after-hours over
    if (now() - T0 > MAX_RUN) { console.log('time limit – the next scheduled run takes over'); break; }
    await sleep((t0 + (isOpen() ? STEP : STEP * 3) - now()) * 1000);   // every 3 minutes in pre-market and after-hours
  }
  console.log(`done · ${n} rounds · ${pushed} published`);
}
main().catch(e => { console.error(e && e.message ? e.message : e); process.exit(1); });
