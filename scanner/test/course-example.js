/* The workbook's own illustrative chart (Lesson 7): the coded setup must find its trades 2-5 at 61.8% (trade 1 starts from the first bar of the chart, before any structure exists). */
const { course, htfBx, mKey, wKey } = require('../lab-course.js'); const SMZ = require('../smz-engine.js');
const piv = [100, 118, 106, 132, 111, 141, 133, 142, 134, 160, 150, 166, 155, 163, 140, 147, 131, 143, 136, 158, 141, 172], B = [];
const push = (o, c) => B.push({ t: B.length * 604800, o, c, h: Math.max(o, c), l: Math.min(o, c), e: B.length });
for (let i = 1; i < piv.length; i++) { const n = 5; for (let k = 0; k < n; k++) { const f = x => piv[i - 1] + (piv[i] - piv[i - 1]) * x / n; push(f(k), f(k + 1)); } }
const sig = course(B, B.map(() => 1), B.map(() => 50), 3, { lv: 0.618, stopPct: 0, bx: 'req', so: false, breaks: 1 }, 0);
const got = sig.map(g => `${g.entry.toFixed(1)}/${g.lo}/${g.t1}/${g.exit}`); console.log(got.join('  '));
const want = ['115.9/106/132/target', '136.4/133/142/target', '156.1/150/166/stop', '144.4/136/158/target'];
const bad = want.filter(w => !got.includes(w)); if (bad.length || got.length !== 4) { console.log('MISSING', bad); process.exitCode = 1; } else console.log('course example ok');
// the incremental higher-timeframe BX equals the engine's
const fx = require('./fixture-2026-11-09.json'); let mx = 0, cnt = 0;
for (const s of Object.keys(fx.bars).slice(0, 4)) { const b = fx.bars[s], D = b.t.map((t, i) => ({ t, o: b.o[i], h: b.h[i], l: b.l[i], c: b.c[i] })); const W = htfBx(D, x => wKey(x));
  for (let i = 400; i < D.length; i += 37) { const k = SMZ.bxtrender(SMZ.toWeekly(D.slice(0, i + 1)).map(x => x.c)).short; const v = k[k.length - 1]; if (isFinite(v)) { mx = Math.max(mx, Math.abs(v - W[i])); cnt++; } } }
console.log('BX max difference', mx.toExponential(1), 'over', cnt); if (!(mx < 1e-6 && cnt)) process.exitCode = 1;
