#!/usr/bin/env node
/* 1. The B-Xtrender with RSI length 5 (fits DiCarlo's own weekly BX on his CRWV chart of 31.12.2026 within a point or two) against 15 (engine so far):
      the live engine replayed from 2015 with each, the monthly gate judged with each.
   2. His "Daily Band" retest, approximated: band centre = EMA20 of daily closes (fits the same chart within ~0.3$), half width 0.4 ATR14.
      bullish = close above the EMA20, the EMA20 rising, (variant) weekly BX green. After at least 3 bullish days the first touch of the EMA20 is bought
      at the previous day's EMA20 (or the open if lower). Exit: a daily close under the band's lower edge, or +2.35 ATR (his drawn target), or 63 days.
      bounce = reached +1 ATR before the band broke. His exact band colour rule is not public, so this is a proxy.
   node scanner/lab-bx.js [--fake fixture.json] */
const fs = require('fs'), path = require('path'); const SMZ = require('./smz-engine.js'); const { loadUniverse } = require('./scan.js');
const { htfBx, longBars, stat, PER, day, wKey, mKey } = require('./lab-course.js');
const i0 = process.argv.indexOf('--fake'), fake = i0 > 0 ? process.argv[i0 + 1] : null;
(async () => {
  let syms, src; if (fake) { const fx = JSON.parse(fs.readFileSync(fake, 'utf8')); syms = Object.keys(fx.bars); src = async s => { const b = fx.bars[s]; return b.t.map((t, i) => ({ t, o: b.o[i], h: b.h[i], l: b.l[i], c: b.c[i], v: b.v[i] })); }; }
  else { const { U } = await loadUniverse(); syms = Object.keys(U).filter(s => U[s].idx.some(x => x === 'sp' || x === 'ndx' || x === 'x')); src = longBars; }
  const sIx = {}; try { (await src('SPY')).forEach(b => sIx[day(b.t)] = b.c); } catch (e) {} const V = {}, add = (k, g) => (V[k] = V[k] || []).push(g); let ok = 0, failed = 0; const q = syms.slice();
  const rel = (a, b) => sIx[a] && sIx[b] ? (sIx[b] / sIx[a] - 1) * 100 : null; const bounce = {};
  async function worker() { while (q.length) { const s = q.shift(); let D; try { D = await src(s); } catch (e) { failed++; continue; } if (!D || D.length < 760) continue; ok++; const n = D.length - 1;
    const wb5 = htfBx(D, wKey, 5), mb5 = htfBx(D, mKey, 5);
    for (const N of [15, 5]) { SMZ.CFG.monthly = "green"; SMZ.CFG.bxRsi = N; const bt = SMZ.backtestTicker(s, { name: s }, D, { start: Math.max(700, D.findIndex(b => day(b.t) >= '2015')) }); SMZ.CFG.bxRsi = 15;
      const conv = g => ({ s, date: g.date, exit: g.exit, R: g.R == null ? 0 : g.R, ret: g.ret, spy: rel(g.date, g.xd), days: Math.max(1, g.bars || 1) });
      for (const g of bt.signals) { const c = conv(g); add(`engine rsi${N}|${g.tf}`, c); if (g.tf === 'd') add(`engine rsi${N}|d|weekly BX5 ${wb5[g.ix] > 0 ? 'green' : 'red'}`, c); }
      for (const g of bt.noBx) add(`engine rsi${N}|w blocked by monthly`, conv(g)); }
    const e20 = []; let e = D[0].c, atr = null; const A = []; D.forEach((b, i) => { e = i ? b.c * 2 / 21 + e * 19 / 21 : b.c; e20.push(e); const tr = i ? Math.max(b.h - b.l, Math.abs(b.h - D[i - 1].c), Math.abs(b.l - D[i - 1].c)) : b.h - b.l; atr = atr == null ? tr : (atr * 13 + tr) / 14; A.push(atr); });
    const start = Math.max(300, D.findIndex(b => day(b.t) >= '2015'));
    for (const vn of ['plain', 'weekly BX green', 'weekly+monthly BX green', 'weekly BX red']) { let run = 0, pos = null, fresh = false;
      for (let i = start; i <= n; i++) { const b = D[i], p = i - 1;
        if (pos) { let x = null; if (b.h >= pos.up1 && !pos.hit) pos.hit = 1; if (b.h >= pos.t) x = ['target', Math.max(pos.t, b.o)]; else if (b.c < e20[i] - 0.4 * A[i]) x = ['stop', b.c]; else if (i - pos.i >= 63) x = ['horizon', b.c];
          if (x || i === n) { const g = pos, ex = x || ['open', b.c]; add('band|' + vn, { s, date: g.d, exit: ex[0], R: (ex[1] - g.e) / g.a, ret: (ex[1] / g.e - 1) * 100, spy: rel(g.d, day(b.t)), days: Math.max(1, i - g.i) }); if (x) { const k = vn; bounce[k] = bounce[k] || [0, 0]; bounce[k][0]++; bounce[k][1] += g.hit ? 1 : 0; } pos = null; run = 0; } }
        else if (run >= 3 && b.l <= e20[p]) { const en = Math.min(b.o, e20[p]); const w = wb5[p], m = mb5[p]; const good = vn === 'plain' || (vn === 'weekly BX red' ? w <= 0 : w > 0 && (vn !== 'weekly+monthly BX green' || m > 0));
          run = 0; if (good) { pos = { i, d: day(b.t), e: en, a: A[p], t: en + 2.35 * A[p], up1: en + A[p], hit: 0 }; if (b.c < e20[i] - 0.4 * A[i]) { add('band|' + vn, { s, date: pos.d, exit: 'stop', R: (b.c - en) / A[p], ret: (b.c / en - 1) * 100, spy: 0, days: 1 }); bounce[vn] = bounce[vn] || [0, 0]; bounce[vn][0]++; pos = null; } } }
        run = b.c > e20[i] && e20[i] > e20[p] && b.l > e20[p] ? run + 1 : b.c > e20[i] ? run : 0; } }
    if (ok % 100 === 0) console.log(ok); } }
  await Promise.all(Array.from({ length: 3 }, worker));
  const out = { name: 'bx', generated: new Date().toISOString(), tickers: ok, failed, bounce, res: {} };
  for (const k of Object.keys(V).sort()) { out.res[k] = {}; for (const [p, f] of Object.entries(PER)) out.res[k][p] = stat(V[k].filter(f)); const a = out.res[k].all; console.log(k.padEnd(44), a.n, 'w' + a.win, 'R' + a.R + '±' + a.se, 'ret' + a.ret, 'al' + a.alpha, 'd' + a.days, '|', Object.keys(PER).slice(1).map(p => out.res[k][p].n + ':' + out.res[k][p].R).join('  ')); }
  console.log(JSON.stringify(bounce)); fs.writeFileSync(path.join(__dirname, 'data', 'lab', fake ? 'smoke.json' : 'bx.json'), JSON.stringify(out));
})().catch(e => { console.error(e); process.exit(1); });
