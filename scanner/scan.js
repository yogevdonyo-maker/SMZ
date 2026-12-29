#!/usr/bin/env node
/* Daily Smart Money Zones scan: every US-listed stock above a market-cap floor (Nasdaq screener list),
   plus S&P 500, Nasdaq-100 and extra-tickers.txt. Fetches daily bars from Yahoo Finance, runs smz-engine.js and writes
   data/scan.json (one compact row per ticker) and data/series/<letter>.json (the price series behind the charts,
   loaded by the dashboard only when a row is opened).

   node scan.js                      full scan
   node scan.js --only HOOD,NVDA     a few tickers (does not touch scan.json unless --out is given)
   node scan.js --indexes-only       the old universe (S&P 500 + Nasdaq-100 + extras), no market-wide list
   node scan.js --min-cap 1000000000 market-cap floor for the market-wide list (default $1B; env SMZ_MIN_CAP)
   node scan.js --fixture file.json  bars from a local file instead of the network (tests)
   node scan.js --no-track           skip the track record (data/track.json: every past signal of the core universe replayed and settled)
   Needs Node 18+ (built-in fetch). No packages to install. */
'use strict';
const fs = require('fs'), path = require('path');
const SMZ = require('./smz-engine.js');

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf('--' + k); return i < 0 ? d : (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true); };
const DATA = path.join(__dirname, 'data');
const OUT = opt('out', opt('only') ? null : path.join(DATA, 'scan.json'));
const CONC = +opt('concurrency', 6);
const MIN_CAP = +opt('min-cap', process.env.SMZ_MIN_CAP || 1e9);   // market-wide list: stocks at or above this market cap
const US_LIST = !opt('indexes-only') && process.env.SMZ_US !== '0';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function get(url, as, headers) {
  let err;
  for (let a = 0; a < 4; a++) {
    try {
      const r = await fetch(url, { headers: Object.assign({ 'User-Agent': UA, 'Accept': '*/*' }, headers || {}), signal: AbortSignal.timeout(45000) });
      if (r.status === 429 || r.status >= 500) { err = new Error('HTTP ' + r.status); await sleep(1500 * (a + 1) ** 2); continue; }
      if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { fatal: true });
      return as === 'json' ? await r.json() : await r.text();
    } catch (e) { err = e; if (e.fatal) break; await sleep(800 * (a + 1)); }
  }
  throw err;
}

/* ---------- universe ---------- */
function parseSp500(csv) {
  const out = {}; const lines = csv.trim().split(/\r?\n/).slice(1);
  for (const ln of lines) { const m = ln.match(/^([^,]+),("([^"]*)"|[^,]*)/); if (m) out[m[1].trim()] = (m[3] || m[2] || '').trim(); }
  return out;
}
// first cell of every row of the "Ticker" table on Wikipedia's list of Nasdaq-100 companies
function parseNdx(html) {
  const out = []; const i = html.search(/<th[^>]*>\s*Ticker/i); if (i < 0) return out;
  const tbl = html.slice(i, html.indexOf('</table>', i));
  for (const row of tbl.split(/<tr[^>]*>/).slice(1)) {
    const m = row.match(/<td[^>]*>([\s\S]*?)<\/td>/); if (!m) continue;
    const s = m[1].replace(/<[^>]+>/g, '').trim(); if (/^[A-Z][A-Z.]{0,5}$/.test(s)) out.push(s);
  }
  return out;
}
/* Every stock listed on Nasdaq, NYSE and NYSE American from Nasdaq's screener (one JSON document), filtered to common
   shares and ADRs at or above MIN_CAP. Preferreds, warrants, units, rights and notes are dropped by symbol and name. */
const NOT_STOCK = /\bpreferred\b|\bpreference\b|\bwarrants?\b|\bunits?\b|\brights?\b|\bnotes?\s+due\b|\bdebentures?\b|\bsubordinated\b|\d+(\.\d+)?\s?%|\bdepositary (shares?|receipts?)[^,]*(preferred|series)/i;
function parseScreener(j) {
  const rows = j && j.data && j.data.rows; if (!Array.isArray(rows)) throw new Error('unexpected screener response');
  const out = [];
  for (const r of rows) {
    const s = String(r.symbol || '').trim().toUpperCase(), name = String(r.name || '').replace(/\s+/g, ' ').trim();
    const cap = parseFloat(String(r.marketCap || '').replace(/[^0-9.]/g, '')) || 0;
    if (!/^[A-Z]{1,5}$/.test(s) || cap < MIN_CAP || NOT_STOCK.test(name)) continue;
    out.push([s, name.replace(/\s+(Common Stock|Ordinary Shares|Class [A-C] (Common Stock|Ordinary Shares)|American Depositary Shares.*|Common Shares)$/i, '').trim() || s, Math.round(cap / 1e6)]);
  }
  return out;
}
async function loadUniverse() {
  const cacheFile = path.join(DATA, 'universe.json');
  const cache = fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) : { sp: {}, ndx: [] };
  let sp = cache.sp, ndx = cache.ndx, us = cache.us || []; const notes = [];
  if (US_LIST) {
    try {
      const j = await get('https://api.nasdaq.com/api/screener/stocks?tableonly=true&limit=25&offset=0&download=true', 'json',
        { 'Accept': 'application/json, text/plain, */*', 'Accept-Language': 'en-US,en;q=0.9', 'Origin': 'https://www.nasdaq.com', 'Referer': 'https://www.nasdaq.com/market-activity/stocks/screener' });
      const got = parseScreener(j);
      if (got.length >= 1500) us = got; else throw new Error('only ' + got.length + ' rows');
    } catch (e) { notes.push('market-wide list not refreshed (' + e.message + '), using the saved one' + (us.length ? '' : ' – none saved, indexes only')); }
  }
  try {
    const got = parseSp500(await get('https://raw.githubusercontent.com/datasets/s-and-p-500-companies/main/data/constituents.csv'));
    if (Object.keys(got).length >= 450) sp = got; else throw new Error('only ' + Object.keys(got).length + ' rows');
  } catch (e) { notes.push('S&P 500 list not refreshed (' + e.message + '), using the saved one'); }
  try {
    const j = await get('https://en.wikipedia.org/w/api.php?action=parse&page=List_of_NASDAQ-100_companies&prop=text&format=json', 'json');
    const got = parseNdx(j.parse.text['*']);
    if (got.length >= 90) ndx = got; else throw new Error('only ' + got.length + ' rows');
  } catch (e) { notes.push('Nasdaq-100 list not refreshed (' + e.message + '), using the saved one'); }
  us = us.filter(x => x[2] * 1e6 >= MIN_CAP);   // the saved list may come from a lower floor
  const extraFile = path.join(__dirname, 'extra-tickers.txt');
  const extra = fs.existsSync(extraFile) ? fs.readFileSync(extraFile, 'utf8').split(/\r?\n/).map(s => s.replace(/#.*/, '').trim().toUpperCase()).filter(Boolean) : [];
  if (!opt('fixture') && !opt('only')) fs.writeFileSync(cacheFile, JSON.stringify({ sp, ndx, us, usMinCap: MIN_CAP, usAsOf: new Date().toISOString().slice(0, 10) }, null, 0));
  const U = {};
  for (const s of Object.keys(sp)) U[s] = { name: sp[s], idx: ['sp'] };
  for (const s of ndx) (U[s] = U[s] || { name: s, idx: [] }).idx.push('ndx');
  for (const s of extra) if (!U[s]) U[s] = { name: s, idx: ['x'] };
  if (US_LIST) for (const [s, name, cap] of us) { if (!U[s]) U[s] = { name, idx: ['us'] }; U[s].cap = cap; }
  return { U, notes, usCount: US_LIST ? us.length : 0 };
}

/* ---------- prices ---------- */
const LONG_FROM = Date.UTC(2012, 0, 1) / 1000;   // the track record replays entries from 2015; the years before warm up the monthly B-Xtrender
async function yahooBars(sym, long) {
  const y = sym.replace('.', '-'); let err;
  for (const host of ['query1', 'query2']) {
    try {
      const j = await get(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(y)}?${long ? `period1=${LONG_FROM}&period2=${Math.floor(Date.now() / 1000)}` : 'range=5y'}&interval=1d`, 'json');
      const res = j.chart && j.chart.result && j.chart.result[0]; if (!res) throw new Error('empty response');
      return { bars: SMZ.barsFromYahoo(res, Date.now() / 1000), name: res.meta.longName || res.meta.shortName };
    } catch (e) { err = e; }
  }
  throw err;
}
function fixtureSource(file) {
  const fx = JSON.parse(fs.readFileSync(file, 'utf8'));
  return async sym => {
    const b = fx.bars[sym]; if (!b) throw new Error('not in fixture');
    return { bars: b.t.map((t, i) => ({ t, o: b.o[i], h: b.h[i], l: b.l[i], c: b.c[i], v: b.v[i] })), name: fx.meta[sym] && fx.meta[sym].name };
  };
}

const TRACK_FROM = Date.UTC(2015, 0, 1) / 1000;
async function main() {
  const t0 = Date.now();
  const { U, notes, usCount } = await loadUniverse();
  let syms = Object.keys(U);
  const fixture = opt('fixture'); const source = fixture ? fixtureSource(fixture) : yahooBars;
  if (opt('only')) syms = String(opt('only')).toUpperCase().split(',').map(s => { if (!U[s]) U[s] = { name: s, idx: ['x'] }; return s; });
  else if (fixture) syms = syms.filter(s => JSON.parse(fs.readFileSync(fixture, 'utf8')).bars[s]);

  /* Symbols that had a confirmed entry (A) lately may be held in the trade platform. When one leaves the universe (market cap, index change)
     it keeps its price and its closes, so positions stay valued and settled; it gets no grade and is not shown as a signal. */
  const heldFile = path.join(DATA, 'held.json'), HELD_DAYS = 400; const full = !fixture && !opt('only');
  const held = full && fs.existsSync(heldFile) ? JSON.parse(fs.readFileSync(heldFile, 'utf8')) : {};
  const cut = new Date(Date.now() - HELD_DAYS * 864e5).toISOString().slice(0, 10); for (const s of Object.keys(held)) if (held[s].a < cut) delete held[s];
  const heldOnly = new Set(Object.keys(held).filter(s => !U[s])); for (const s of heldOnly) U[s] = { name: held[s].n || s, idx: ['held'] };

  const rows = [], failed = []; const queue = syms.concat([...heldOnly]);
  // track record: the core universe (indexes + watch list) replayed through history; SPY bars kept for the comparison
  const TRACK = !opt('no-track'); const T = { sigs: [], noBx: [], base: { d: [], w: [] }, spy: null, n: 0 };
  const isCore = s => U[s].idx.some(x => x === 'sp' || x === 'ndx' || x === 'x');
  async function worker() {
    while (queue.length) {
      const s = queue.shift();
      try { const core = TRACK && isCore(s); const { bars, name } = await source(s, core); rows.push(SMZ.buildRow(s, { name: name || U[s].name, idx: U[s].idx }, bars));
        if (core && bars.length >= 320) { const first = bars.findIndex(b => b.t >= TRACK_FROM); const bt = SMZ.backtestTicker(s, { name: name || U[s].name }, bars, { start: Math.max(300, first) }); T.sigs.push(...bt.signals); T.noBx.push(...bt.noBx); for (const tf of ['d', 'w']) if (bt.base[tf]) T.base[tf].push(bt.base[tf]); T.n++; if (s === 'SPY') T.spy = bars; } }
      catch (e) { failed.push(s + ' (' + e.message + ')'); }
      if (!fixture) await sleep(100);
    }
  }
  await Promise.all(Array.from({ length: fixture ? 1 : CONC }, worker));

  const okShare = rows.filter(r => !heldOnly.has(r.s)).length / Math.max(1, syms.length);
  if (okShare < 0.8) { console.error(`Only ${rows.length}/${syms.length} tickers loaded – not writing scan.json.\n` + failed.slice(0, 15).join('\n')); process.exit(1); }
  const prev = OUT && fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : null;
  for (const r of rows) if (U[r.s] && U[r.s].cap) r.mc = U[r.s].cap;   // market cap in $M, from the screener list
  const scan = SMZ.buildScan(rows, prev, { universe: { sp: syms.filter(s => U[s].idx.includes('sp')).length, ndx: syms.filter(s => U[s].idx.includes('ndx')).length, x: syms.filter(s => U[s].idx.includes('x')).length, us: usCount, minCap: US_LIST ? MIN_CAP : null, total: syms.length }, failed, notes, source: fixture ? 'fixture' : 'Yahoo Finance' });

  const heldRows = scan.rows.filter(r => heldOnly.has(r.s)); scan.rows = scan.rows.filter(r => !heldOnly.has(r.s)); scan.held = heldRows.map(r => ({ s: r.s, n: r.n, p: r.p, ch: r.ch }));
  if (full) for (const r of scan.rows) if ((r.d && r.d.g === 'A') || (r.w && r.w.g === 'A')) held[r.s] = { n: r.n, a: scan.asOf };
  const cnt = { d: {}, w: {} }; for (const r of scan.rows) for (const tf of ['d', 'w']) if (r[tf]) cnt[tf][r[tf].g] = (cnt[tf][r[tf].g] || 0) + 1;
  console.log(`as of ${scan.asOf} · ${scan.rows.length}/${syms.length} tickers · ${heldRows.length}/${heldOnly.size} held outside the universe · ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  if (!fixture && prev && prev.asOf && scan.asOf <= prev.asOf) console.log(`note: no newer close than the previous scan (${prev.asOf}); Yahoo may not have published today's bar yet`);
  console.log('daily ', JSON.stringify(cnt.d)); console.log('weekly', JSON.stringify(cnt.w));
  if (failed.length) console.log('failed:', failed.join(', '));
  notes.forEach(n => console.log('note:', n));
  if (OUT) {
    // the price series behind the charts go to series/<first letter>.json next to scan.json; scan.json keeps only the rows
    const sdir = path.join(path.dirname(OUT), 'series'); fs.mkdirSync(sdir, { recursive: true });
    const shards = {};
    for (const r of scan.rows.concat(heldRows)) { if (!r.cd) continue; const k = /^[A-Z]/.test(r.s) ? r.s[0] : '_'; (shards[k] = shards[k] || {})[r.s] = { cd: r.cd, cw: r.cw }; delete r.cd; delete r.cw; }
    scan.series = 'series/';
    let total = 0; for (const k of Object.keys(shards)) { const f = path.join(sdir, k + '.json'); fs.writeFileSync(f, JSON.stringify(shards[k])); total += fs.statSync(f).size; }
    for (const f of fs.readdirSync(sdir)) if (/^[A-Z_]\.json$/.test(f) && !shards[f[0]]) fs.unlinkSync(path.join(sdir, f));
    fs.writeFileSync(OUT, JSON.stringify(scan)); if (full) fs.writeFileSync(heldFile, JSON.stringify(held));
    console.log('wrote', path.relative(process.cwd(), OUT), (fs.statSync(OUT).size / 1024).toFixed(0) + ' KB', '+ series', Object.keys(shards).length, 'files', (total / 1024).toFixed(0) + ' KB');
  }
  else for (const r of scan.rows) console.log(JSON.stringify({ s: r.s, p: r.p, d: r.d, w: r.w }));
  if (OUT && TRACK && T.n) {
    const track = buildTrack(T, scan.asOf);
    const tf = path.join(path.dirname(OUT), 'track.json'); fs.writeFileSync(tf, JSON.stringify(track));
    const d = track.summary.all.d, w = track.summary.all.w;
    console.log(`track: ${T.n} tickers · ${track.signals.length} signals · daily n=${d.n} win ${d.win}% avg ${d.avg}% · weekly n=${w.n} win ${w.win}% avg ${w.avg}% · ${(fs.statSync(tf).size / 1024).toFixed(0)} KB`);
  }
}

/* ---------- track.json: every signal settled, with SPY over the same window, plus summaries ---------- */
function buildTrack(T, asOf) {
  const sigs = T.sigs;
  // SPY return over each signal's holding window, and the buy-and-hold baseline over the same horizons
  if (T.spy) { const idx = {}; T.spy.forEach((b, i) => idx[SMZ.day(b.t)] = i);
    for (const g of sigs.concat(T.noBx || [])) { const a = idx[g.date], z = idx[g.xd]; if (a != null && z != null && z > a) g.spy = +((T.spy[z].c / T.spy[a].c - 1) * 100).toFixed(2); } }
  const avg = a => a.length ? a.reduce((p, q) => p + q, 0) / a.length : null;
  // baseline per entry year: {year: avg forward return %} over all tickers
  const base = {}; for (const tf of ['d', 'w']) { const acc = {}; for (const b of T.base[tf]) for (const y of Object.keys(b)) { (acc[y] = acc[y] || { sum: 0, n: 0 }).sum += b[y].sum; acc[y].n += b[y].n; } base[tf] = {}; for (const y of Object.keys(acc).sort()) base[tf][y] = +(acc[y].sum / acc[y].n).toFixed(2); }
  const by = (list, key) => { const m = {}; for (const g of list) { const k = key(g); if (k == null) continue; (m[k] = m[k] || []).push(g); } const o = {}; for (const k of Object.keys(m).sort()) o[k] = SMZ.stats(m[k]); return o; };
  const summary = { all: {}, score: {}, status: {}, conf: {}, year: {}, exit: {} };
  for (const tf of ['d', 'w']) {
    const L = sigs.filter(g => g.tf === tf); summary.all[tf] = SMZ.stats(L);
    const closed = L.filter(g => g.exit !== 'open'); const sp = closed.filter(g => g.spy != null);
    summary.all[tf].spy = sp.length ? +avg(sp.map(g => g.spy)).toFixed(2) : null;
    summary.all[tf].alpha = sp.length ? +avg(sp.map(g => g.ret - g.spy)).toFixed(2) : null;
    summary.all[tf].base = null;
    summary.score[tf] = by(L, g => g.sc >= 80 ? '80+' : g.sc >= 70 ? '70–79' : g.sc >= 60 ? '60–69' : '<60');
    summary.status[tf] = by(L, g => g.st);
    summary.conf[tf] = by(L, g => g.cf.slice().sort().join('+') || 'none');
    summary.year[tf] = by(L, g => g.date.slice(0, 4));
  }
  // equity curve: cumulative R by exit date (closed signals), per timeframe, one point per month
  const curve = {}; for (const tf of ['d', 'w']) { const m = {}; for (const g of sigs) if (g.tf === tf && g.exit !== 'open' && g.R != null) { const k = g.xd.slice(0, 7); m[k] = (m[k] || 0) + g.R; } let c = 0; curve[tf] = Object.keys(m).sort().map(k => [k, +(c += m[k]).toFixed(1), +m[k].toFixed(1)]); }
  for (const g of sigs.concat(T.noBx || [])) delete g.ix;
  if (T.noBx) T.noBx.sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : a.s < b.s ? -1 : 1);
  sigs.sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : a.s < b.s ? -1 : 1);
  return { v: 2, asOf, generated: new Date().toISOString(), tickers: T.n, horizon: SMZ.HORIZON, base, rules: 'entry at the close of the first A day · exit on a weekly close below the structural stop, at target 1 when the high reaches it, or at the horizon · no slippage or costs · current universe only (survivorship bias)', summary, curve, signals: sigs, noBx: T.noBx || [] };
}
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
module.exports = { loadUniverse, yahooBars, buildTrack, get };
