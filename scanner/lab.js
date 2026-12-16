#!/usr/bin/env node
/* SMZ lab: replay the track record under alternative rule settings and compare.
   node scanner/lab.js --name deep-cut --variants '{"base":{},"deep85":{"deepMax":0.85},"rr4":{"minRR":4}}'
   Every variant is a set of CFG overrides (see CFG in smz-engine.js); nested keys merge: {"d":{"strength":8}} changes only d.strength. The result goes to scanner/data/lab/<name>.json:
   per variant, the summary of all signals and of this year's, for both timeframes, plus the signals' count by status.
   Runs on the core universe (S&P 500 + Nasdaq-100 + watch list), the same set the track record uses. */
const fs = require('fs'), path = require('path');
const SMZ = require('./smz-engine.js');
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
  const out = { name, generated: new Date().toISOString(), year, tickers: Object.keys(bars).length, variants: {} };
  for (const [vn, over] of Object.entries(variants)) {
    Object.assign(SMZ.CFG, JSON.parse(JSON.stringify(CFG0)));
    for (const [k, v] of Object.entries(over)) { if (v && typeof v === 'object' && SMZ.CFG[k] && typeof SMZ.CFG[k] === 'object') Object.assign(SMZ.CFG[k], v); else SMZ.CFG[k] = v; }  // {"d":{"strength":8}} changes one key of d
    const t0 = Date.now(); const sigs = [];
    for (const s of Object.keys(bars)) { const bt = SMZ.backtestTicker(s, { name: s }, bars[s]); sigs.push(...bt.signals); }
    for (const g of sigs) { if (!spy) break; const a = spyIdx[g.date], z = spyIdx[g.xd]; if (a != null && z != null && z > a) g.spy = +((spy[z].c / spy[a].c - 1) * 100).toFixed(2); }
    const withSpy = L => { const st = SMZ.stats(L); const c = L.filter(g => g.exit !== 'open' && g.spy != null); st.alpha = c.length ? +(c.reduce((p, g) => p + g.ret - g.spy, 0) / c.length).toFixed(2) : null; return st; };
    const by = (L, key) => { const m = {}; for (const g of L) (m[key(g)] = m[key(g)] || []).push(g); const o = {}; for (const k of Object.keys(m).sort()) o[k] = withSpy(m[k]); return o; };
    const V = { overrides: over, ms: Date.now() - t0, all: {}, ytd: {}, status: {}, score: {} };
    for (const tf of ['d', 'w']) {
      const L = sigs.filter(g => g.tf === tf), Y = L.filter(g => g.date >= year + '-01-01');
      V.all[tf] = withSpy(L); V.ytd[tf] = withSpy(Y);
      V.status[tf] = by(L, g => g.st); V.score[tf] = by(L, g => g.sc >= 80 ? '80+' : g.sc >= 70 ? '70-79' : g.sc >= 60 ? '60-69' : '<60');
    }
    out.variants[vn] = V;
    console.log(`${vn}: d n=${V.all.d.n} win=${V.all.d.win}% R=${V.all.d.avgR} alpha=${V.all.d.alpha} | w n=${V.all.w.n} win=${V.all.w.win}% R=${V.all.w.avgR} alpha=${V.all.w.alpha} | ytd d R=${V.ytd.d.avgR} w R=${V.ytd.w.avgR} (${(V.ms / 1000).toFixed(0)}s)`);
  }
  Object.assign(SMZ.CFG, CFG0);
  const dir = path.join(__dirname, 'data', 'lab'); fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, name + '.json'); fs.writeFileSync(f, JSON.stringify(out)); console.log('wrote', f);
}
main().catch(e => { console.error(e); process.exit(1); });
