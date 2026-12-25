/* weekly-close stop: calendar, engine backtest and trade settlement agree; structure() equals the course machine */
const S = require('../smz-engine.js'), E = require('../trade/trade-engine.js'), C = require('../lab-course.js'); let bad = 0; const ok = (n, c) => { if (!c) { bad++; console.log('FAIL', n); } };
for (const W of [S.weekClose, E.weekClose]) { ok('fri', W('2026-12-18')); ok('thu', !W('2026-12-17')); ok('xmas fri', W('2026-12-24')); ok('good friday 2026', W('2026-04-02')); ok('good friday 2025', W('2025-04-17')); ok('easter week not', !W('2026-04-09')); ok('july 3 2026', W('2026-07-02')); ok('next monday', W('2026-12-24', '2026-12-28')); ok('mid', !W('2026-12-22', '2026-12-23')); ok('btc fri', !W('2026-12-18', null, true)); ok('btc sun', W('2026-12-20', null, true)); }
const t = { entry_price: 100, stop: 90, stop_init: 90, qty: 10, qty_open: 10, targets: [120, 130, 140], stage: 0, plan: [50, 25, 25], be_after_t1: true, legs: [], state: 'open', entry_date: '2026-12-11' };
const b = (d, c) => ({ t: d, o: c, h: c, l: c, c });
let r = E.settle(t, [b('2026-12-14', 88), b('2026-12-15', 95), b('2026-12-18', 96)]); ok('midweek dip survives', r.state === 'open' && r.settled === '2026-12-18');
r = E.settle(t, [b('2026-12-14', 95), b('2026-12-18', 88)]); ok('friday close stops', r.state === 'closed' && r.legs[0].price === 88 && r.exit_date === '2026-12-18');
r = E.settle(t, [b('2026-12-14', 88)], 'day'); ok('day mode', r.state === 'closed');
const fx = require('./fixture-2026-11-09.json'); let cmp = 0;
for (const s of Object.keys(fx.bars)) { const x = fx.bars[s], D = x.t.map((q, i) => ({ t: q, o: x.o[i], h: x.h[i], l: x.l[i], c: x.c[i], v: x.v[i] })); const W = S.toWeekly(D); const st = []; C.course(W.map((w, i) => Object.assign({ e: i }, w)), W.map(() => 1), W.map(() => 50), 3, { lv: 0.618, stopPct: 0, bx: 'any', so: false, breaks: 1 }, 0, st);
  for (let i = 60; i < W.length; i += 7) { const m = S.structure(W.slice(0, i + 1), 3); ok('structure ' + s + ' ' + i, (m && m.mode !== 'r' ? 1 : 0) === st[i]); cmp++; }
  const bt = S.backtestTicker(s, {}, D); for (const g of bt.signals.concat(bt.noBx)) if (g.exit === 'stop') { const i = D.findIndex(q => S.day(q.t) === g.xd); ok('stop on a week close ' + s, S.weekClose(g.xd, D[i + 1] && S.day(D[i + 1].t))); } }
console.log(bad ? bad + ' FAILED' : 'stops ok, structure compared ' + cmp); process.exitCode = bad ? 1 : 0;
