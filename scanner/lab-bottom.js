#!/usr/bin/env node
/* DiCarlo: "Trend and buying pressure are now flipping bullish. 65% of the time this is the bottom" (RDDT, 31.12.2026).
   Event: after a "no trade zone" (last CLOSED weekly BX red for 6+ weeks), first day on which the last closed weekly BX is green AND the daily band is
   bullish (EMA20 higher than 3 days before, close above it). Entry two ways: at that close, or at the first touch of the EMA20 within 15 sessions (his posts).
   Bottom = lowest low of the 60 sessions before. "Held" = no daily close under it in the next 63 / 126 sessions.
   Control: every 5th day of the same tickers with a similar height above the 60-day low and a similar drawdown from the 1-year high, no signal needed.
   node scanner/lab-bottom.js [--fake fixture.json] */
const fs = require('fs'), path = require('path'); const { loadUniverse } = require('./scan.js'); const { htfBx, longBars, day, wKey } = require('./lab-course.js');
const i0 = process.argv.indexOf('--fake'), fake = i0 > 0 ? process.argv[i0 + 1] : null;
(async () => {
  let syms, src; if (fake) { const fx = JSON.parse(fs.readFileSync(fake, 'utf8')); syms = Object.keys(fx.bars); src = async s => { const b = fx.bars[s]; return b.t.map((t, i) => ({ t, o: b.o[i], h: b.h[i], l: b.l[i], c: b.c[i] })); }; }
  else { const { U } = await loadUniverse(); syms = Object.keys(U).filter(s => U[s].idx.some(x => x === 'sp' || x === 'ndx' || x === 'x')); src = longBars; }
  const sIx = {}; try { (await src('SPY')).forEach(b => sIx[day(b.t)] = b.c); } catch (e) {} const V = { signal: [], touch: [], one: [], control: [] }; let ok = 0; const q = syms.slice();
  async function worker() { while (q.length) { const s = q.shift(); let D; try { D = await src(s); } catch (e) { continue; } if (!D || D.length < 760) continue; ok++; const n = D.length - 1;
    const wb = htfBx(D, wKey, 5); const closed = new Array(D.length).fill(NaN), red = new Array(D.length).fill(0); let last = NaN, run = 0;
    for (let i = 0; i <= n; i++) { if (i && wKey(D[i].t) !== wKey(D[i - 1].t)) { last = wb[i - 1]; if (last <= 0) run++; else if (last > 0) { red[i] = run; run = 0; } } closed[i] = last; }
    const e = []; D.forEach((b, i) => e.push(i ? b.c * 2 / 21 + e[i - 1] * 19 / 21 : b.c));
    const start = Math.max(300, D.findIndex(b => day(b.t) >= '2015')); const lowOf = i => { let m = Infinity; for (let k = Math.max(0, i - 59); k <= i; k++) m = Math.min(m, D[k].l); return m; }; const highOf = i => { let m = 0; for (let k = Math.max(0, i - 251); k <= i; k++) m = Math.max(m, D[k].h); return m; };
    const rec = (i, px) => { const lo = lowOf(i), dd = 1 - px / highOf(i), up = px / lo - 1; const held = H => { if (i + H > n) return null; for (let k = i + 1; k <= i + H; k++) if (D[k].c < lo) return 0; return 1; };
      let t20 = null; for (let k = i + 1; k <= Math.min(n, i + 126); k++) { if (D[k].c < lo) { t20 = 0; break; } if (D[k].h >= px * 1.2) { t20 = 1; break; } } if (t20 == null && i + 126 <= n) t20 = 0;
      const f = H => i + H <= n ? (D[i + H].c / px - 1) * 100 : null, sp = H => i + H <= n && sIx[day(D[i].t)] && sIx[day(D[i + H].t)] ? (sIx[day(D[i + H].t)] / sIx[day(D[i].t)] - 1) * 100 : null;
      return { s, d: day(D[i].t), dd, up, h63: held(63), h126: held(126), t20, r63: f(63), a63: f(63) == null || sp(63) == null ? null : f(63) - sp(63) }; };
    let armed = 0;
    for (let i = start; i <= n; i++) { if (red[i] >= 6) armed = 1; if (closed[i] <= 0) armed = 0; const band = D[i].c > e[i] && e[i] > e[i - 3];
      if (armed && band) { armed = 0; V.signal.push(rec(i, D[i].c)); for (let k = i + 1; k <= Math.min(n, i + 15); k++) if (D[k].l <= e[k - 1]) { V.touch.push(rec(k, Math.min(D[k].o, e[k - 1]))); break; } }
      if (i % 5 === 0) V.control.push(rec(i, D[i].c)); }
    if (ok % 100 === 0) console.log(ok); } }
  await Promise.all(Array.from({ length: 3 }, worker));
  const m = (L, k) => { const x = L.map(g => g[k]).filter(v => v != null); return x.length ? x.reduce((p, v) => p + v, 0) / x.length : null; }; const out = { name: 'bottom', generated: new Date().toISOString(), tickers: ok, res: {} };
  const row = (id, L) => { const r = { n: L.length, held63: m(L, 'h63'), held126: m(L, 'h126'), up20first: m(L, 't20'), ret63: m(L, 'r63'), alpha63: m(L, 'a63'), above: m(L, 'up'), dd: m(L, 'dd') }; out.res[id] = r; console.log(id.padEnd(30), L.length, Object.entries(r).slice(1).map(([k, v]) => k + ' ' + (v == null ? '-' : /ret|alpha/.test(k) ? v.toFixed(2) : (v * 100).toFixed(1) + '%')).join('  ')); };
  // control matched cell by cell: height above the low (5 points) x drawdown (10 points)
  const cell = g => Math.min(12, Math.floor(g.up / 0.05)) + '|' + Math.min(7, Math.floor(g.dd / 0.1)); const C = {}; for (const g of V.control) (C[cell(g)] = C[cell(g)] || []).push(g);
  const matched = (id, L) => { const r = {}; for (const k of ['h63', 'h126', 't20', 'r63', 'a63']) { let a = 0, w = 0; for (const g of L) { const c = C[cell(g)]; if (!c) continue; if (c['_' + k] === undefined) c['_' + k] = m(c, k); if (c['_' + k] != null) { a += c['_' + k]; w++; } } r[k] = w ? a / w : null; } out.res[id] = r; console.log(id.padEnd(30), Object.entries(r).map(([k, v]) => k + ' ' + (v == null ? '-' : v.toFixed(3))).join('  ')); };
  for (const id of ['signal', 'touch']) { row(id, V[id]); matched(id + ' · matched control', V[id]); const X = V[id].filter(g => g.dd >= 0.3); row(id + ' · 30%+ off high', X); matched(id + ' · 30%+ matched', X); for (const [a, b] of [['2015', '2019'], ['2019', '2023'], ['2023', '2026'], ['2026', '2027']]) row(id + ' ' + a, V[id].filter(g => g.d >= a && g.d < b)); }
  fs.writeFileSync(path.join(__dirname, 'data', 'lab', fake ? 'smoke.json' : 'bottom.json'), JSON.stringify(out));
})().catch(e => { console.error(e); process.exit(1); });
