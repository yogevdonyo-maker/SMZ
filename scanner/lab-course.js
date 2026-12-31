#!/usr/bin/env node
/* The "Hand-Drawn Cycle Setup" (Peter DiCarlo, Elite Trader Playbook 2027 – free course workbook) replayed on real prices,
   next to the live engine on the same tickers and the same (long) history.
     node scanner/lab-course.js [--name course] [--only HOOD,ORCL] [--from 2012] [--fake fixture.json]

   Course rules as coded (no look-ahead; decisions on closed bars, orders work from the next bar):
     structure  a working high counts as a swing high once `k` bars passed without exceeding it. A CLOSE above it = higher high;
                the protected low becomes the lowest low since that swing high. Pivots in between change nothing.
     break      one close below the protected low = bearish; no longs until a higher low forms and a bar closes above the last lower high.
     range      protected low -> highest high since. Entry = resting limit at a retracement level (50 / 61.8 / 70.5 / 78.6 / 80.6 %).
     filter     B-Xtrender one timeframe higher above zero at the close before the fill (weekly setup: monthly, daily setup: weekly).
     exit       all of it at the prior swing high (touch, from the bar after the fill), or the close that ends below the protected low.
     R          on the planned risk: limit - stop. One position per ticker and timeframe; after a stop the structure is bearish anyway.
   Engine: SMZ.backtestTicker as live, plus filters on its signals (weekly BX, one weekly close, first touch). */
const fs = require('fs'), path = require('path');
const SMZ = require('./smz-engine.js');
const { loadUniverse, get } = require('./scan.js');
const opt = k => { const i = process.argv.indexOf('--' + k); return i < 0 ? null : (process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true); };
const FROM = +(opt('from') || 2012);
async function longBars(sym) {
  const y = encodeURIComponent(sym.replace('.', '-')), now = Math.floor(Date.now() / 1000), from = Date.UTC(FROM, 0, 1) / 1000; let err;
  for (const h of ['query1', 'query2']) { try {
    const j = await get(`https://${h}.finance.yahoo.com/v8/finance/chart/${y}?period1=${from}&period2=${now}&interval=1d`, 'json');
    const res = j.chart && j.chart.result && j.chart.result[0]; if (!res) throw new Error('empty'); return SMZ.barsFromYahoo(res, now); } catch (e) { err = e; } }
  throw err;
}
const mKey = t => { const d = new Date(t * 1000); return d.getUTCFullYear() * 12 + d.getUTCMonth(); };
const wKey = t => { const d = new Date(t * 1000); return Math.floor(t / 86400) - (d.getUTCDay() + 6) % 7; };
/* higher-timeframe BX as known at every daily close: the forming higher bar is closed at that day's price */
function htfBx(daily, key, N) {   // N = RSI length (default CFG.bxRsi)
  N = N || SMZ.CFG.bxRsi || 15;
  const out = new Array(daily.length).fill(NaN); const done = []; let k0 = null, last = null;
  // incremental: EMAs and Wilder averages are recursive, so keep the state at the last closed higher bar and step once per day
  let st = { n: 0, s5: 0, s20: 0, e5: NaN, e20: NaN, rp: NaN, rc: 0, up: 0, dn: 0 };
  const step = (s, v) => { const o = Object.assign({}, s); o.n++;
    if (o.n <= 5) { o.s5 += v; if (o.n === 5) o.e5 = o.s5 / 5; } else o.e5 = v / 3 + o.e5 * 2 / 3;
    if (o.n <= 20) { o.s20 += v; if (o.n === 20) o.e20 = o.s20 / 20; } else o.e20 = v * 2 / 21 + o.e20 * 19 / 21;
    const d = o.e5 - o.e20; o.val = NaN; if (!isFinite(d)) return o;
    if (!isFinite(o.rp)) { o.rp = d; return o; }
    const ch = d - o.rp; o.rp = d; const u = Math.max(ch, 0), w = Math.max(-ch, 0);
    if (o.rc < N) { o.up += u; o.dn += w; o.rc++; if (o.rc === N) { o.up /= N; o.dn /= N; } else return o; } else { o.up = (o.up * (N - 1) + u) / N; o.dn = (o.dn * (N - 1) + w) / N; }
    o.val = (o.dn === 0 ? 100 : o.up === 0 ? 0 : 100 - 100 / (1 + o.up / o.dn)) - 50; return o; };
  for (let i = 0; i < daily.length; i++) { const k = key(daily[i].t); if (k !== k0) { if (k0 !== null) st = step(st, last); k0 = k; } last = daily[i].c; out[i] = step(st, last).val; }
  return out;
}
function aggregate(daily, tf) {      // bars of the setup timeframe, each with the index of its last daily bar
  if (tf === 'd') return daily.map((b, i) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, e: i }));
  const out = []; let k0 = null, cur; daily.forEach((b, i) => { const k = wKey(b.t); if (k !== k0) { k0 = k; cur = { t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, e: i }; out.push(cur); } else { cur.h = Math.max(cur.h, b.h); cur.l = Math.min(cur.l, b.l); cur.c = b.c; cur.e = i; } }); return out;
}
/* one pass of the course structure; plan = { lv, stopPct, bx:'req'|'red'|'any', so:bool, breaks:1|2 } */
function course(bars, bx, so, k, plan, minLeg, state) {   // state (optional array): 1 = bullish structure after this bar closed, 0 = broken (redistribution)
  const n = bars.length - 1, sig = []; let bull = false, H = -Infinity, hi = 0, PL = null, LH = null, LL = Infinity, run = 0, pos = null;
  let used = false;                                       // one fill per range
  for (let i = 0; i <= n; i++) { const b = bars[i]; if (state && i) state[i - 1] = bull ? 1 : 0;
    // 1. work the position / the resting order on this bar, using what was known at the previous close
    if (pos) {
      if (b.h >= pos.t1) { sig.push(Object.assign(pos, { x: i, exit: 'target', px: Math.max(pos.t1, b.o) })); pos = null; }
      else if (b.c < pos.stop) { if (++pos.run >= plan.breaks) { sig.push(Object.assign(pos, { x: i, exit: 'stop', px: b.c })); pos = null; } } else pos.run = 0;
    } else if (bull && !used && i > 0 && PL != null && H > PL && (H - PL) / PL >= minLeg) {
      const lim = H - (H - PL) * plan.lv, stop = PL * (1 - plan.stopPct), g = bx[bars[i - 1].e];
      const okBx = plan.bx === 'any' ? isFinite(g) : isFinite(g) && (plan.bx === 'req' ? g > 0 : g <= 0);
      if (okBx && (!plan.so || so[bars[i - 1].e] < 20) && b.l <= lim && lim > stop) {
        const entry = Math.min(lim, b.o); used = true;
        if (entry > stop) { pos = { i, entry, stop, t1: H, risk: lim - stop, run: 0, lo: PL };
          if (b.c < stop && plan.breaks === 1) { sig.push(Object.assign(pos, { x: i, exit: 'stop', px: b.c })); pos = null; } } }
    }
    // 2. update the structure with the closed bar
    if (bull) {
      if (b.c < PL) { if (++run >= plan.breaks) { bull = false; LL = b.l; LH = null; H = b.h; hi = i; run = 0; continue; } } else run = 0;
      if (b.c > H && i - hi >= k) { let lo = Infinity; for (let j = hi + 1; j <= i; j++) lo = Math.min(lo, bars[j].l); PL = lo; used = false; H = b.h; hi = i; }
      else if (b.h > H) { H = b.h; hi = i; if (!pos) used = used && true; }
    } else {
      if (b.l < LL) LL = b.l;
      // confirmed lower highs: pivot with k bars on each side
      const j = i - k; if (j >= k) { let p = true; for (let m = j - k; m <= j + k; m++) if (m !== j && bars[m].h > bars[j].h) { p = false; break; } if (p) LH = { i: j, h: bars[j].h }; }
      if (LH && b.c > LH.h) { let lo = Infinity, before = Infinity; for (let m = LH.i + 1; m <= i; m++) lo = Math.min(lo, bars[m].l); for (let m = Math.max(0, LH.i - 60); m <= LH.i; m++) before = Math.min(before, bars[m].l);
        if (lo > before) { bull = true; PL = lo; H = b.h; hi = i; used = false; run = 0; } }
    }
  }
  if (state) state[n] = bull ? 1 : 0;
  if (pos) sig.push(Object.assign(pos, { x: n, exit: 'open', px: bars[n].c }));
  return sig;
}
const day = t => new Date(t * 1000).toISOString().slice(0, 10);
const mean = a => a.length ? a.reduce((p, x) => p + x, 0) / a.length : null, r2 = x => x == null ? null : +x.toFixed(3);
function stat(L) {
  const c = L.filter(g => g.exit !== 'open'); if (!c.length) return { n: 0, open: L.length };
  const R = c.map(g => g.R).sort((a, b) => a - b), cap = R.map(x => Math.min(x, 10)), win = R.filter(x => x > 0), loss = -R.filter(x => x < 0).reduce((p, x) => p + x, 0);
  const m = mean(R), sd = Math.sqrt(mean(R.map(x => (x - m) ** 2)));
  return { n: c.length, open: L.length - c.length, win: r2(win.length / c.length * 100), R: r2(m), se: r2(sd / Math.sqrt(c.length)), Rcap10: r2(mean(cap)), med: r2(R[R.length >> 1]), pf: loss ? r2(win.reduce((p, x) => p + x, 0) / loss) : null,
    ret: r2(mean(c.map(g => g.ret))), alpha: r2(mean(c.filter(g => g.spy != null).map(g => g.ret - g.spy))), days: r2(mean(c.map(g => g.days))), perDay: r2(mean(c.map(g => g.ret)) / mean(c.map(g => g.days)) * 100) };
}
const PER = { all: () => true, 'to2018': g => g.date < '2019', '2019-22': g => g.date >= '2019' && g.date < '2023', '2023-25': g => g.date >= '2023' && g.date < '2026', '2026': g => g.date >= '2026' };
async function main() {
  const name = String(opt('name') || 'course').replace(/[^\w.-]/g, '_'); const fake = opt('fake'); let syms, src;
  if (fake) { const fx = JSON.parse(fs.readFileSync(fake, 'utf8')); syms = Object.keys(fx.bars); src = async s => { const b = fx.bars[s]; return b.t.map((t, i) => ({ t, o: b.o[i], h: b.h[i], l: b.l[i], c: b.c[i], v: b.v[i] })); }; }
  else { const { U } = await loadUniverse(); syms = Object.keys(U).filter(s => U[s].idx.some(x => x === 'sp' || x === 'ndx' || x === 'x')); src = longBars; }
  if (opt('only')) syms = String(opt('only')).toUpperCase().split(',');
  let spy = null; try { spy = await src('SPY'); } catch (e) { console.log('no SPY', e.message); } const sIx = {}; if (spy) spy.forEach((b, i) => sIx[day(b.t)] = b.c);
  const V = {}, add = (k, g) => (V[k] = V[k] || []).push(g); let ok = 0, failed = 0;
  const PL = {}; const mk = (id, p) => PL[id] = Object.assign({ lv: 0.618, stopPct: 0, bx: 'req', so: false, breaks: 1 }, p);
  for (const [nm, lv] of [['50', 0.5], ['61.8', 0.618], ['70.5', 0.705], ['78.6', 0.786], ['80.6', 0.806]]) { mk('L' + nm, { lv }); mk('L' + nm + '-anyBX', { lv, bx: 'any' }); mk('L' + nm + '-redBX', { lv, bx: 'red' }); }
  mk('L61.8-stop2', { stopPct: 0.02 }); mk('L78.6-stop2', { lv: 0.786, stopPct: 0.02 }); mk('L61.8-2closes', { breaks: 2 }); mk('L78.6-2closes', { lv: 0.786, breaks: 2 }); mk('L61.8-so', { so: true }); mk('L78.6-so', { lv: 0.786, so: true }); mk('L78.6-so-anyBX', { lv: 0.786, so: true, bx: 'any' });
  const CFG0 = JSON.parse(JSON.stringify(SMZ.CFG));
  const ENG = { live: {}, w1close: { w: { breakCloses: 1 } }, cyc0: { w: { cycle: 0 } }, 'cyc0-w1close': { w: { cycle: 0, breakCloses: 1 } } };
  const queue = syms.slice();
  async function worker() { while (queue.length) { const s = queue.shift(); let D; try { D = await src(s); } catch (e) { failed++; if (failed < 6) console.log('failed', s, e.message); continue; }
    if (!D || D.length < 320) continue; ok++;
    const mb = htfBx(D, b => mKey(b)), wb = htfBx(D, b => wKey(b));
    // weekly Stoch RSI %K as known at every daily close (recomputed on a trailing window)
    const so = new Array(D.length).fill(NaN); { const W = []; let k0 = null; for (let i = 0; i < D.length; i++) { const k = wKey(D[i].t); if (k !== k0) { W.push(D[i].c); k0 = k; } else W[W.length - 1] = D[i].c; if (W.length > 40) { const K = SMZ.stochRsiK(W.slice(-150)); so[i] = K[K.length - 1]; } } }
    const fin = (g, e, x) => { g.s = s; g.date = day(D[e].t); g.xd = day(D[x].t); g.days = Math.max(1, x - e); g.spy = sIx[g.date] && sIx[g.xd] ? (sIx[g.xd] / sIx[g.date] - 1) * 100 : null; return g; };
    for (const tf of ['w', 'd']) { const B = aggregate(D, tf), bx = tf === 'w' ? mb : wb;
      for (const k of tf === 'w' ? [2, 3, 6] : [3, 5, 10]) for (const [id, p] of Object.entries(PL)) for (const ml of tf === 'w' ? [0, 0.25] : [0, 0.12]) {
        for (const g of course(B, bx, so, k, p, ml)) { g.R = (g.px - g.entry) / g.risk; g.ret = (g.px / g.entry - 1) * 100; fin(g, g.i ? B[g.i - 1].e + 1 : 0, B[g.x].e); if (g.date >= (FROM + 3) + '-01-01') add(`${tf}|k${k}|leg${ml * 100}|${id}`, { s, date: g.date, exit: g.exit, R: g.R, ret: g.ret, spy: g.spy, days: g.days }); } } }
    if (!opt('no-engine')) for (const [en, ov] of Object.entries(ENG)) {
      for (const k of ['d', 'w']) SMZ.CFG[k] = Object.assign({}, CFG0[k], ov[k] || {});
      const bt = SMZ.backtestTicker(s, { name: s }, D, { start: 700 });
      for (const g of bt.signals) { const e = g.ix, xi = D.findIndex((b, i) => i >= e && day(b.t) === g.xd); const xx = xi < 0 ? D.length - 1 : xi; const q = fin({ exit: g.exit, R: g.R == null ? 0 : g.R, ret: g.ret }, e, xx); if (q.date < (FROM + 3) + '-01-01') continue;
        const H = g.tf === 'w' ? mb[e] : wb[e]; add(`${g.tf}|engine|${en}`, q); add(`${g.tf}|engine|${en}|htfBX-${H > 0 ? 'green' : 'red'}`, q);
        if (g.tc <= 1) { add(`${g.tf}|engine|${en}|touch1`, q); if (H > 0) add(`${g.tf}|engine|${en}|touch1-green`, q); } }
    }
    for (const k of ['d', 'w']) SMZ.CFG[k] = Object.assign({}, CFG0[k]);
    if (ok % 50 === 0) console.log(ok, 'tickers'); } }
  await Promise.all(Array.from({ length: 3 }, worker));
  const out = { name, generated: new Date().toISOString(), from: FROM, tickers: ok, failed, res: {} };
  for (const k of Object.keys(V).sort()) { out.res[k] = {}; for (const [p, f] of Object.entries(PER)) out.res[k][p] = stat(V[k].filter(f)); }
  const dir = path.join(__dirname, 'data', 'lab'); fs.writeFileSync(path.join(dir, name + '.json'), JSON.stringify(out)); console.log('tickers', ok, 'failed', failed, 'wrote', name);
  if (fake) for (const k of Object.keys(out.res)) if (/leg0\|L(61.8|78.6)$|engine\|live$/.test(k)) console.log(k, JSON.stringify(out.res[k].all));
}
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
module.exports = { course, htfBx, aggregate, mKey, wKey, longBars, stat, PER, day };
