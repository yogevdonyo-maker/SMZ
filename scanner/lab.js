#!/usr/bin/env node
/* SMZ lab: replay the track record under alternative rule settings and compare.
   node scanner/lab.js --name deep-cut --variants '{"base":{},"deep85":{"deepMax":0.85},"rr4":{"minRR":4}}'
   Every variant is a set of CFG overrides (see CFG in smz-engine.js); nested keys merge: {"d":{"strength":8}} changes only d.strength. The result goes to scanner/data/lab/<name>.json:
   per variant, the summary of all signals and of this year's, for both timeframes, plus the signals' count by status.
   Runs on the core universe (S&P 500 + Nasdaq-100 + watch list), the same set the track record uses.
   Special keys in a variant (not CFG):
     "_filter": "<expression>"  keep only the signals for which it is true, without moving any entry (filter mode). The expression
                                sees g: {tf, sc, st, cf, so, rr, risk (% to the structural stop), chg (entry-day %), both (other timeframe A
                                the same day), mbx (monthly BX green/hl/red), tc (touches), date}. A variant with only _filter reuses the
                                signals of the identical CFG, so it costs nothing.
   Every variant also reports exit plans next to the default (all out at target 1): each signal replayed with the trade platform's
   staged plan (trade/trade-engine.js) – "p502525be" 50/25/25 with the stop to the entry after target 1, "p502525" without it,
   "p5050be" 50/50 at targets 1/2, "p333334be" thirds. Same entry, stop and horizon. */
const fs = require('fs'), path = require('path');
const SMZ = require('./smz-engine.js');
const TE = require('./trade/trade-engine.js');
const PLANS = { p100: [[100, 0, 0], false], p502525be: [[50, 25, 25], true], p502525: [[50, 25, 25], false], p5050be: [[50, 50, 0], true], p333334be: [[33, 33, 34], true] };
// replay one signal with a staged exit plan; returns R on the initial risk
function planR(g, daily, plan, be) {
  if (g.ix == null || !(g.entry > g.stop)) return null;
  const R = g.hi - g.lo, ext1 = g.lo + R * 1.272, ext2 = g.lo + R * 1.618;
  const targets = g.t1 < g.hi * 0.999 ? [g.t1, g.hi, ext1] : [g.hi, ext1, ext2];
  const t = { entry_price: g.entry, stop: g.stop, stop_init: g.stop, qty: 1000, qty_open: 1000, targets, stage: 0, plan, be_after_t1: be, legs: [], state: 'open', entry_date: g.date };
  const H = SMZ.HORIZON[g.tf]; const seg = daily.slice(g.ix + 1, g.ix + 1 + H).map(b => ({ t: SMZ.day(b.t), h: b.h, l: b.l, c: b.c }));
  if (!seg.length) return null;
  let r = TE.settle(t, seg);
  if (r.state === 'open') { const last = seg[seg.length - 1]; if (seg.length < H) return null; r = TE.manualSell(r, last.t, last.c, r.qty_open, 'bos'); }
  return TE.result(r).R;
}
const { loadUniverse, yahooBars } = require('./scan.js');
const opt = k => { const i = process.argv.indexOf('--' + k); return i < 0 ? null : (process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true); };

async function main() {
  const name = String(opt('name') || 'lab').replace(/[^\w.-]/g, '_');
  const variants = JSON.parse(opt('variants') || '{"base":{}}');
  const year = String(opt('year') || new Date().getUTCFullYear());
  const { U } = await loadUniverse();
  const core = Object.keys(U).filter(s => U[s].idx.some(x => x === 'sp' || x === 'ndx' || x === 'x'));
  const only = opt('only') ? String(opt('only')).toUpperCase().split(',') : null;
  const syms = only || core;
  const bars = {}; const queue = syms.slice(); let failed = 0;
  if (opt('fixture')) { const fx = JSON.parse(fs.readFileSync(opt('fixture'), 'utf8')); for (const s of Object.keys(fx.bars)) { const b = fx.bars[s]; const arr = b.t.map((t, i) => ({ t, o: b.o[i], h: b.h[i], l: b.l[i], c: b.c[i], v: b.v[i] })); if (arr.length >= 320) bars[s] = arr; } }
  else { async function worker() { while (queue.length) { const s = queue.shift(); try { const r = await yahooBars(s); if (r.bars.length >= 320) bars[s] = r.bars; } catch (e) { failed++; } } }
    await Promise.all(Array.from({ length: 6 }, worker)); }
  const spy = bars.SPY; const spyIdx = {}; if (spy) spy.forEach((b, i) => spyIdx[SMZ.day(b.t)] = i);
  console.log(`bars for ${Object.keys(bars).length} tickers (${failed} failed)`);
  const CFG0 = JSON.parse(JSON.stringify(SMZ.CFG));
  const out = { name, generated: new Date().toISOString(), year, tickers: Object.keys(bars).length, cfg: CFG0, variants: {} };
  const cache = {};
  for (const [vn, over0] of Object.entries(variants)) {
    const over = Object.assign({}, over0); const filt = over._filter; delete over._filter;
    const key = JSON.stringify(over);
    Object.assign(SMZ.CFG, JSON.parse(JSON.stringify(CFG0)));
    for (const k of ['d', 'w']) SMZ.CFG[k] = Object.assign({}, CFG0[k]);
    for (const [k, v] of Object.entries(over)) { if (v && typeof v === 'object' && SMZ.CFG[k] && typeof SMZ.CFG[k] === 'object') Object.assign(SMZ.CFG[k], v); else SMZ.CFG[k] = v; }  // {"d":{"strength":8}} changes one key of d
    const t0 = Date.now(); let sigs;
    if (cache[key]) sigs = cache[key];
    else {
      sigs = [];
      for (const s of Object.keys(bars)) { const bt = SMZ.backtestTicker(s, { name: s }, bars[s]); for (const g of bt.signals) { g._sym = s; sigs.push(g); } }
      for (const g of sigs) { if (!spy) break; const a = spyIdx[g.date], z = spyIdx[g.xd]; if (a != null && z != null && z > a) g.spy = +((spy[z].c / spy[a].c - 1) * 100).toFixed(2); }
      for (const g of sigs) { g.plans = {}; for (const [pn, [pl, be]] of Object.entries(PLANS)) g.plans[pn] = planR(g, bars[g._sym], pl, be); }
      cache[key] = sigs;
    }
    if (filt) { const f = new Function('g', 'return (' + filt + ');'); sigs = sigs.filter(g => { try { return !!f(g); } catch (e) { return false; } }); }
    const withSpy = L => { const st = SMZ.stats(L); const c = L.filter(g => g.exit !== 'open' && g.spy != null); st.alpha = c.length ? +(c.reduce((p, g) => p + g.ret - g.spy, 0) / c.length).toFixed(2) : null; return st; };
    const by = (L, key) => { const m = {}; for (const g of L) (m[key(g)] = m[key(g)] || []).push(g); const o = {}; for (const k of Object.keys(m).sort()) o[k] = withSpy(m[k]); return o; };
    const V = { overrides: over0, ms: Date.now() - t0, all: {}, ytd: {}, status: {}, score: {}, plans: {} };
    // compared on the same signals: closed under "hold" AND finished under every plan (a still-running remainder would bias the plans down)
    const planStats = L => { const c = L.filter(g => g.exit !== 'open' && g.R != null && g.plans && Object.keys(PLANS).every(pn => g.plans[pn] != null));
      const m = a => a.length ? { n: a.length, avgR: +(a.reduce((p, x) => p + x, 0) / a.length).toFixed(3), win: +(a.filter(x => x > 0).length / a.length * 100).toFixed(1) } : null;
      const o = { hold: m(c.map(g => g.R)) }; for (const pn of Object.keys(PLANS)) o[pn] = m(c.map(g => g.plans[pn])); return o; };
    for (const tf of ['d', 'w']) {
      const L = sigs.filter(g => g.tf === tf), Y = L.filter(g => g.date >= year + '-01-01');
      V.all[tf] = withSpy(L); V.ytd[tf] = withSpy(Y);
      V.plans[tf] = { all: planStats(L), ytd: planStats(Y) };
      V.status[tf] = by(L, g => g.st); V.score[tf] = by(L, g => g.sc >= 80 ? '80+' : g.sc >= 70 ? '70-79' : g.sc >= 60 ? '60-69' : '<60');
    }
    out.variants[vn] = V;
    console.log(`${vn}: d n=${V.all.d.n} win=${V.all.d.win}% R=${V.all.d.avgR} alpha=${V.all.d.alpha} | w n=${V.all.w.n} win=${V.all.w.win}% R=${V.all.w.avgR} alpha=${V.all.w.alpha} | ytd d R=${V.ytd.d.avgR} w R=${V.ytd.w.avgR} (${(V.ms / 1000).toFixed(0)}s)`);
    for (const tf of ['d', 'w']) console.log(`   plans ${tf}: ` + Object.entries(V.plans[tf].all).map(([k, v]) => `${k} ${v ? v.avgR : '–'}`).join(' · ') + ' | ytd ' + Object.entries(V.plans[tf].ytd).map(([k, v]) => `${k} ${v ? v.avgR : '–'}`).join(' · '));
  }
  Object.assign(SMZ.CFG, CFG0);
  const dir = path.join(__dirname, 'data', 'lab'); fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, name + '.json'); fs.writeFileSync(f, JSON.stringify(out)); console.log('wrote', f);
}
main().catch(e => { console.error(e); process.exit(1); });
