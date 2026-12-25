#!/usr/bin/env node
/* Three questions the free course raises about the live engine, on 2012+ history (signals from 2015):
     1. weekly stop: acted on at a daily close 2% under the low (live), or at a WEEKLY close under the protected low (course rule 8)
     2. "no new longs in redistribution": live signals split by the course's weekly structure at the signal (last completed week)
     3. the monthly B-Xtrender gate, judged over many years instead of the 5-year window
   node scanner/lab-course2.js [--name course-engine] [--only ...] [--fake fixture.json] */
const fs = require('fs'), path = require('path'); const SMZ = require('./smz-engine.js'); const { loadUniverse } = require('./scan.js');
const TE = require('./trade/trade-engine.js');
const { course, aggregate, longBars, stat, PER, day } = require('./lab-course.js');
const opt = k => { const i = process.argv.indexOf('--' + k); return i < 0 ? null : (process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true); };
(async () => {
  const fake = opt('fake'); let syms, src;
  if (fake) { const fx = JSON.parse(fs.readFileSync(fake, 'utf8')); syms = Object.keys(fx.bars); src = async s => { const b = fx.bars[s]; return b.t.map((t, i) => ({ t, o: b.o[i], h: b.h[i], l: b.l[i], c: b.c[i], v: b.v[i] })); }; }
  else { const { U } = await loadUniverse(); syms = Object.keys(U).filter(s => U[s].idx.some(x => x === 'sp' || x === 'ndx' || x === 'x')); src = longBars; }
  if (opt('only')) syms = String(opt('only')).toUpperCase().split(',');
  const sIx = {}; try { (await src('SPY')).forEach(b => sIx[day(b.t)] = b.c); } catch (e) { console.log('no SPY'); }
  const V = {}, add = (k, g) => (V[k] = V[k] || []).push(g); let ok = 0, failed = 0; const monthly0 = SMZ.CFG.monthly; SMZ.CFG.stopOn = 'day';   // signals as generated before the weekly stop; every exit rule is replayed here
  const q = syms.slice();
  async function worker() { while (q.length) { const s = q.shift(); let D; try { D = await src(s); } catch (e) { failed++; continue; } if (!D || D.length < 760) continue; ok++;
    const n = D.length - 1, W = aggregate(D, 'w'), wEnd = new Set(W.map(b => b.e)); wEnd.delete(n); const st = {};
    for (const k of [3, 6]) { const a = []; course(W, D.map(() => 1), D.map(() => 50), k, { lv: 0.618, stopPct: 0, bx: 'any', so: false, breaks: 1 }, 0, a); const by = new Array(D.length).fill(null); let j = -1; for (let i = 0; i <= n; i++) { while (j + 1 < W.length && W[j + 1].e <= i && W[j + 1].e < n) j++; by[i] = j >= 0 ? a[j] : null; } st[k] = by; }
    const exit = (g, stop, weekly, H) => { const e = g.ix; const R0 = g.entry - g.stop; let x = null;   // same signal, same planned risk (live stop), another exit rule
      for (let i = e + 1; i <= n; i++) { const b = D[i]; if (b.h >= g.t1) { x = ['target', Math.max(g.t1, b.o), i]; break; } if (b.c < stop && (!weekly || wEnd.has(i))) { x = ['stop', b.c, i]; break; } if (i - e >= H) { x = ['horizon', b.c, i]; break; } }
      if (!x) x = ['open', D[n].c, n]; const a = sIx[day(D[e].t)], z = sIx[day(D[x[2]].t)];
      return { s, date: g.date, exit: x[0], R: (x[1] - g.entry) / R0, ret: (x[1] / g.entry - 1) * 100, spy: a && z ? (z / a - 1) * 100 : null, days: Math.max(1, x[2] - e) }; };
    for (const mode of ['live', 'nomonthly']) { SMZ.CFG.monthly = mode === 'live' ? monthly0 : null; const bt = SMZ.backtestTicker(s, { name: s }, D, { start: 700 }); SMZ.CFG.monthly = monthly0;
      for (const g of bt.signals) { if (g.date < '2015') continue; if (!(g.entry > g.stop)) continue; const H = SMZ.HORIZON[g.tf]; const base = exit(g, g.stop, false, H), t = g.tf;
        if (mode === 'nomonthly') { if (t === 'w') { add('w|nogate', base); add('w|nogate|monthly-' + g.mbx, base); add('w|nogate|weekclose|monthly-' + g.mbx, exit(g, g.lo, true, H)); } continue; }
        add(t + '|live', base); add(t + '|monthly-' + g.mbx, base);
        add(t + '|stop-weekclose-low', exit(g, g.lo, true, H)); add(t + '|stop-weekclose-2pct', exit(g, g.stop, true, H)); add(t + '|stop-daily-low', exit(g, g.lo, false, H));
        // the staged plan of the trade platform under three stop clocks
        for (const on of ['day', 'week', 'week1']) { const L = g.hi - g.lo, tg = g.t1 < g.hi * 0.999 ? [g.t1, g.hi, g.lo + L * 1.272] : [g.hi, g.lo + L * 1.272, g.lo + L * 1.618]; const seg = D.slice(g.ix + 1, g.ix + 1 + H).map(b => ({ t: day(b.t), h: b.h, l: b.l, c: b.c }));
          if (!seg.length) continue; let r = TE.settle({ entry_price: g.entry, stop: g.stop, stop_init: g.stop, qty: 1000, qty_open: 1000, targets: tg, stage: 0, plan: [50, 25, 25], be_after_t1: true, legs: [], state: 'open', entry_date: g.date }, seg, on);
          if (r.state === 'open') { if (seg.length < H) continue; r = TE.manualSell(r, seg[H - 1].t, seg[H - 1].c, r.qty_open, 'bos'); } const q = TE.result(r); add(`${t}|staged stop-${on}`, { s, date: g.date, exit: 'x', R: q.R, ret: q.ret, spy: null, days: 1 }); }
        for (const k of [3, 6]) if (st[k][g.ix] != null) add(`${t}|weekly structure k${k} ${st[k][g.ix] ? 'bull' : 'redistribution'}`, base); } }
    if (ok % 100 === 0) console.log(ok); } }
  await Promise.all(Array.from({ length: 3 }, worker));
  const out = { name: String(opt('name') || 'course-engine'), generated: new Date().toISOString(), tickers: ok, failed, res: {} };
  for (const k of Object.keys(V).sort()) { out.res[k] = {}; for (const [p, f] of Object.entries(PER)) out.res[k][p] = stat(V[k].filter(f)); const r = out.res[k], a = r.all; console.log(k.padEnd(42), a.n ? `${a.n} w${a.win} R${a.R}±${a.se} ret${a.ret} al${a.alpha} d${a.days}` : '-', '|', Object.keys(PER).slice(1).map(p => r[p].n ? r[p].n + ':' + r[p].R : '-').join('  ')); }
  fs.writeFileSync(path.join(__dirname, 'data', 'lab', out.name.replace(/[^\w.-]/g, '_') + '.json'), JSON.stringify(out));
})().catch(e => { console.error(e); process.exit(1); });
