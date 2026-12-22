#!/usr/bin/env node
/* SMZ intraday lab: does waiting for a 1-hour or 4-hour trigger improve the entry of a daily (or weekly) A signal?
   node scanner/lab-intraday.js [--only HOOD,ORCL] [--wait 5] [--name intraday]

   For every A signal the daily backtest produced inside the intraday history (Yahoo keeps 60-minute bars ~2 years):
     base      buy at the close of the signal day (what the scanner and the track record do today)
     <tf>-<trig>[-tight]
               from the next session, wait up to --wait sessions (daily; 2× for weekly) for a trigger on that timeframe:
                 flip  the B-Xtrender short histogram turns from red to green on a closed bar
                 bos   a close above the last confirmed swing high of that timeframe (3 bars each side)
                 any   whichever comes first
               buy at the close of the trigger bar. If a daily close breaks the structural stop first, or no trigger
               comes, the signal is not taken (0 R; counted separately).
               Stop: the structural stop (as base) or, with -tight, 2% under the lowest intraday low between the signal
               and the trigger (never under the structural stop).
     Exit for all, like the track record: a daily close under the stop, the daily high reaching target 1, or the
     horizon (63 sessions daily / 250 weekly, counted from the signal day). Only finished trades are compared.
   Reported per variant and per year: R per signal (not taken = 0), R per trade taken, win %, average return %,
   how many were skipped (stop first) or missed (no trigger), and the base on exactly the same signals. */
const fs = require('fs'), path = require('path');
const SMZ = require('./smz-engine.js');
const { loadUniverse, yahooBars, get } = require('./scan.js');
const opt = k => { const i = process.argv.indexOf('--' + k); return i < 0 ? null : (process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true); };
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';
const nyDate = t => new Date(t * 1000).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const nyHM = t => { const s = new Date(t * 1000).toLocaleTimeString('en-GB', { timeZone: 'America/New_York', hour12: false }); return +s.slice(0, 2) * 60 + +s.slice(3, 5); };

async function hourly(sym) {
  const y = sym.replace('.', '-'), now = Math.floor(Date.now() / 1000); let err;
  for (const [host, days] of [['query1', 729], ['query2', 729], ['query1', 700], ['query2', 365]]) { const from = now - days * 86400;
    try {
      const j = await get(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(y)}?period1=${from}&period2=${now}&interval=60m`, 'json'); const res = j.chart && j.chart.result && j.chart.result[0]; if (!res) throw new Error('empty');
      const Q = res.indicators.quote[0], T = res.timestamp || [], out = [];
      for (let i = 0; i < T.length; i++) { const c = Q.close[i]; if (c == null || Q.high[i] == null || Q.low[i] == null) continue;
        const hm = nyHM(T[i]); if (hm < 570 || hm >= 960) continue;                // regular session only
        out.push({ t: T[i], d: nyDate(T[i]), hm, o: Q.open[i] == null ? c : Q.open[i], h: Q.high[i], l: Q.low[i], c }); }
      return out;
    } catch (e) { err = e; }
  }
  throw err;
}
// 4-hour bars the way TradingView draws them for US stocks: 09:30–13:30 and 13:30–16:00
function fourHour(h1) {
  const out = []; let cur = null;
  for (const b of h1) { const k = b.d + (b.hm < 810 ? 'a' : 'b');
    if (!cur || cur.k !== k) { cur && out.push(cur); cur = { k, t: b.t, d: b.d, hm: b.hm, o: b.o, h: b.h, l: b.l, c: b.c }; }
    else { cur.h = Math.max(cur.h, b.h); cur.l = Math.min(cur.l, b.l); cur.c = b.c; } }
  cur && out.push(cur); return out;
}
// per bar: BX flip on this closed bar, and the last swing high confirmed by this bar (strength k)
function prep(bars, k = 3) {
  const bx = SMZ.bxtrender(bars.map(b => b.c)).short;
  let lastHigh = null; const conf = new Array(bars.length).fill(null);
  for (let i = 0; i < bars.length; i++) {
    const j = i - k;                                                              // a pivot at j is known once bar j+k has closed
    if (j >= k) { let ok = true; for (let m = j - k; m <= j + k; m++) if (m !== j && bars[m].h >= bars[j].h) { ok = false; break; } if (ok) lastHigh = bars[j].h; }
    conf[i] = lastHigh;
    bars[i].flip = i > 0 && isFinite(bx[i]) && isFinite(bx[i - 1]) && bx[i] > 0 && bx[i - 1] <= 0;
    bars[i].bos = i > 0 && conf[i - 1] != null && bars[i].c > conf[i - 1] && bars[i - 1].c <= conf[i - 1];
  }
  return bars;
}
// settle a position on daily bars from index `from` (inclusive) to `end` (inclusive)
function settleDaily(daily, from, end, entry, stop, t1) {
  const n = daily.length - 1;
  for (let k = from; k <= Math.min(end, n); k++) { const b = daily[k];
    if (b.c < stop) return { exit: 'stop', px: b.c, k };
    if (b.h >= t1) return { exit: 'target', px: t1, k };
    if (k === end) return { exit: 'horizon', px: b.c, k }; }
  return null;                                                                    // still running
}

async function main() {
  const name = String(opt('name') || 'intraday').replace(/[^\w.-]/g, '_');
  const WAIT = +(opt('wait') || 5);
  const { U } = await loadUniverse();
  const core = Object.keys(U).filter(s => U[s].idx.some(x => x === 'sp' || x === 'ndx' || x === 'x'));
  const syms = opt('only') ? String(opt('only')).toUpperCase().split(',') : core;
  const fakeIntraday = opt('fake');                                               // local smoke test without the network
  const VARS = [{ id: 'now-tight1', tf: 'now', look: 1 }, { id: 'now-tight3', tf: 'now', look: 3 }]; for (const tf of ['1h', '4h']) for (const trig of ['flip', 'bos', 'any']) for (const tight of [false, true]) VARS.push({ id: `${tf}-${trig}${tight ? '-tight' : ''}`, tf, trig, tight });
  const rows = []; let failed = 0, done = 0, minDate = null;
  const queue = syms.slice();
  async function worker() {
    while (queue.length) { const s = queue.shift();
      try {
        let daily, h1;
        if (fakeIntraday) { const fx = JSON.parse(fs.readFileSync(fakeIntraday, 'utf8')); const b = fx.bars[s]; if (!b) continue;
          daily = b.t.map((t, i) => ({ t, o: b.o[i], h: b.h[i], l: b.l[i], c: b.c[i], v: b.v[i] }));
          h1 = []; for (const d of daily.slice(-500)) for (let k = 0; k < 7; k++) { const f0 = k / 7, f1 = (k + 1) / 7, p = f => d.o + (d.c - d.o) * f + Math.sin(f * 9 + d.t) * (d.h - d.l) * 0.3;
            const o = p(f0), c = p(f1); h1.push({ t: d.t + k * 3600, d: SMZ.day(d.t), hm: 570 + k * 60, o, c, h: Math.min(d.h, Math.max(o, c) * 1.002), l: Math.max(d.l, Math.min(o, c) * 0.998) }); } }
        else { daily = (await yahooBars(s)).bars; h1 = await hourly(s); }
        if (daily.length < 320 || h1.length < 200) continue;
        const ints = { '1h': prep(h1), '4h': prep(fourHour(h1)) };
        const first = h1[0].d; if (!minDate || first > minDate) minDate = first;
        const dIx = {}; daily.forEach((b, i) => dIx[SMZ.day(b.t)] = i);
        const bt = SMZ.backtestTicker(s, { name: s }, daily);
        for (const g of bt.signals) {
          if (g.date <= first || g.exit === 'open') continue;                     // the wait starts the session after the signal
          const H = SMZ.HORIZON[g.tf], end = g.ix + H, waitN = g.tf === 'd' ? WAIT : WAIT * 2;
          const row = { s, tf: g.tf, date: g.date, y: g.date.slice(0, 4), base: { R: g.R, ret: g.ret, exit: g.exit }, v: {} };
          for (const V of VARS) {
            if (V.tf === 'now') {   // control: the daily entry as today, with the tight stop under the low of the signal day (or of the last 3 days)
              let low = Infinity; for (let k = g.ix - V.look + 1; k <= g.ix; k++) low = Math.min(low, daily[k].l);
              const stop = Math.max(g.stop, low * 0.98); if (!(g.entry > stop)) { row.v[V.id] = { st: 'missed' }; continue; }
              const out = settleDaily(daily, g.ix + 1, end, g.entry, stop, g.t1); if (!out) { row.v[V.id] = { st: 'open' }; continue; }
              row.v[V.id] = { st: 'taken', R: +((out.px - g.entry) / (g.entry - stop)).toFixed(2), ret: +((out.px / g.entry - 1) * 100).toFixed(2), exit: out.exit, gain: 0, risk: +((1 - stop / g.entry) * 100).toFixed(1) }; continue; }
            const bars = ints[V.tf]; let res = null, low = Infinity;
            const lastDay = daily[Math.min(g.ix + waitN, daily.length - 1)]; const lastD = SMZ.day(lastDay.t);
            let i0 = bars.findIndex(b => b.d > g.date); if (i0 < 0) { row.v[V.id] = { st: 'nodata' }; continue; }
            for (let i = i0; i < bars.length && bars[i].d <= lastD; i++) { const b = bars[i];
              low = Math.min(low, b.l);
              const hit = V.trig === 'flip' ? b.flip : V.trig === 'bos' ? b.bos : (b.flip || b.bos);
              // a daily close under the structural stop before the trigger: skip
              const di = dIx[b.d]; const lastOfDay = i === bars.length - 1 || bars[i + 1].d !== b.d;
              if (hit) { const entry = b.c; let stop = g.stop; if (V.tight) stop = Math.max(g.stop, low * 0.98);
                if (!(entry > stop) || entry >= g.t1) { res = { st: 'missed' }; break; }
                // rest of the trigger day: the daily close of that day can still stop it out
                let out = null; if (di != null && daily[di].c < stop) out = { exit: 'stop', px: daily[di].c };
                else if (di != null) out = settleDaily(daily, di + 1, end, entry, stop, g.t1);
                if (!out) { res = { st: 'open' }; break; }
                res = { st: 'taken', R: +((out.px - entry) / (entry - stop)).toFixed(2), ret: +((out.px / entry - 1) * 100).toFixed(2), exit: out.exit, gain: +((g.entry - entry) / g.entry * 100).toFixed(2), risk: +((1 - stop / entry) * 100).toFixed(1) }; break; }
              if (lastOfDay && di != null && daily[di].c < g.stop) { res = { st: 'skipped' }; break; }
            }
            row.v[V.id] = res || { st: 'missed' };
          }
          rows.push(row);
        }
        done++; if (done % 50 === 0) console.log(`${done} tickers, ${rows.length} signals`);
      } catch (e) { failed++; if (failed <= 5) console.log('failed', s, e && e.message); }
    }
  }
  await Promise.all(Array.from({ length: 3 }, worker));   // Yahoo answers 429 to more
  // summaries on signals that every variant could judge (no 'open'/'nodata')
  const sum = (L, f) => L.reduce((p, x) => p + f(x), 0);
  const summarize = list => {
    const ok = list.filter(r => Object.values(r.v).every(x => x.st !== 'open' && x.st !== 'nodata'));
    const o = { n: ok.length, base: { perSignal: ok.length ? +(sum(ok, r => r.base.R || 0) / ok.length).toFixed(3) : null, win: ok.length ? +(ok.filter(r => r.base.ret > 0).length / ok.length * 100).toFixed(1) : null, ret: ok.length ? +(sum(ok, r => r.base.ret) / ok.length).toFixed(2) : null } };
    for (const V of VARS) { const T = ok.filter(r => r.v[V.id].st === 'taken');
      const skipped = ok.filter(r => r.v[V.id].st === 'skipped'), missed = ok.filter(r => r.v[V.id].st === 'missed');
      o[V.id] = { taken: T.length, skipped: skipped.length, missed: missed.length,
        perSignal: ok.length ? +(sum(T, r => r.v[V.id].R) / ok.length).toFixed(3) : null,           // signals not taken count as 0 R
        perTrade: T.length ? +(sum(T, r => r.v[V.id].R) / T.length).toFixed(3) : null,
        baseSameTrades: T.length ? +(sum(T, r => r.base.R || 0) / T.length).toFixed(3) : null,
        win: T.length ? +(T.filter(r => r.v[V.id].ret > 0).length / T.length * 100).toFixed(1) : null,
        ret: T.length ? +(sum(T, r => r.v[V.id].ret) / T.length).toFixed(2) : null,
        retPerSignal: ok.length ? +(sum(T, r => r.v[V.id].ret) / ok.length).toFixed(2) : null,
        gain: T.length ? +(sum(T, r => r.v[V.id].gain) / T.length).toFixed(2) : null,                // % cheaper than the daily close
        risk: T.length ? +(sum(T, r => r.v[V.id].risk) / T.length).toFixed(1) : null,
        skippedBaseR: skipped.length ? +(sum(skipped, r => r.base.R || 0) / skipped.length).toFixed(3) : null,  // what base made on the ones the variant avoided
        missedBaseR: missed.length ? +(sum(missed, r => r.base.R || 0) / missed.length).toFixed(3) : null };
    }
    return o;
  };
  const out = { name, generated: new Date().toISOString(), wait: WAIT, intradayFrom: minDate, tickers: done, failed, variants: VARS.map(v => v.id), res: {} };
  for (const tf of ['d', 'w']) { const L = rows.filter(r => r.tf === tf); out.res[tf] = { all: summarize(L) };
    for (const y of [...new Set(L.map(r => r.y))].sort()) out.res[tf][y] = summarize(L.filter(r => r.y === y)); }
  for (const tf of ['d', 'w']) { const a = out.res[tf].all; console.log(`\n${tf}: n=${a.n} base R/signal ${a.base.perSignal} win ${a.base.win}%`);
    for (const V of VARS) { const x = a[V.id]; console.log(`  ${V.id.padEnd(14)} R/signal ${x.perSignal} · R/trade ${x.perTrade} (base same ${x.baseSameTrades}) · taken ${x.taken} skipped ${x.skipped} (base ${x.skippedBaseR}) missed ${x.missed} (base ${x.missedBaseR}) · win ${x.win}% · cheaper ${x.gain}% · risk ${x.risk}%`); } }
  const dir = path.join(__dirname, 'data', 'lab'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name + '.json'), JSON.stringify(out)); console.log('wrote', name);
}
main().catch(e => { console.error(e); process.exit(1); });
