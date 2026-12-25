/* SMZ trade engine: position sizing, the exit plan, settlement of open trades against daily bars, trade statistics
   and the discipline score. Pure functions, no I/O. Used by the trade page (browser) and by settle.js (GitHub Action). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SMZTrade = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEFAULTS = {
    capital: 100000, riskPct: 1,                 // virtual capital and risk per trade (% of equity)
    plan: [50, 25, 25],                          // % of the original size sold at target 1, 2, 3
    beAfterT1: true,                             // after target 1 the stop moves to the entry; after target 2 to target 1
    maxOpen: 10,                                 // open positions per account
    fee: 7,                                      // commission per order ($): one on the buy, one on every sale
    taxPct: 25,                                  // capital-gains tax on the net result; a loss is credited at the same rate (offset against other gains)
    mode: 'book',                                // 'book': buy only grade A from the scanner, stops locked · 'free': deviations allowed and measured
    allowB: false,
    stopOn: 'week',                              // the stop acts at the week's last close (25.12.2026) · 'day' = every close · 'week1' = weekly until target 1, daily after it
  };

  const px = n => n == null || !isFinite(n) ? null : +(+n).toFixed(n >= 100 ? 2 : n >= 1 ? 3 : 4);

  /* ---------- sizing ---------- */
  // equity = cash + market value of open positions. risk = riskPct% of equity, split by the distance to the stop
  function size(equity, riskPct, entry, stop) {
    const risk = equity * riskPct / 100, dist = entry - stop;
    if (!(dist > 0) || !(entry > 0)) return { qty: 0, risk: 0, cost: 0, reason: 'הסטופ חייב להיות מתחת למחיר הכניסה' };
    let qty = Math.floor(risk / dist);
    if (qty * entry > equity) qty = Math.floor(equity / entry);   // never more than the whole account
    return { qty, risk: qty * dist, cost: qty * entry, reason: qty > 0 ? null : 'המרחק לסטופ גדול מדי ביחס לסיכון המותר' };
  }

  /* ---------- a new trade from a scanner row ----------
     row: scan.json row; tf: 'd'|'w'; price: live or last close; stopKind: 'struct'|'tight'; account: {equity, settings} */
  function fromSignal(row, tf, price, stopKind, account, opts) {
    const a = row[tf]; if (!a) return { error: 'אין טווח תקף במסגרת הזמן הזו' };
    const S = Object.assign({}, DEFAULTS, account.settings || {});
    const R = a.hi - a.lo, lv = x => a.hi - R * x;
    const Z = { inst: lv(0.618), smzTop: lv(0.786), smzBot: lv(0.826), t1: a.t1 != null ? a.t1 : a.hi, high: a.hi, t2: a.lo + R * 1.272, t3: a.lo + R * 1.618 };
    const region = price < a.lo ? 'broken' : price < Z.smzBot ? 'deep' : price <= Z.smzTop ? 'smz' : price <= Z.inst ? 'inst' : 'above';
    const dev = [];
    if (S.mode === 'book') {
      if (a.g !== 'A' && !(S.allowB && a.g === 'B')) return { error: 'במצב "לפי הספר" קונים רק כניסה מאושרת (A)' };
      if (region === 'above') return { error: 'המחיר כבר מעל אזור הקנייה. לא רודפים' };
      if (region === 'broken') return { error: 'המחיר מתחת לשפל הטווח. המבנה בסכנה' };
    } else {
      if (a.g === 'B') dev.push('entry-B'); if (a.g !== 'A' && a.g !== 'B') dev.push('entry-' + a.g);
      if (region === 'above') dev.push('chase'); if (region === 'broken') dev.push('under-low');
    }
    const pos = (a.hi - price) / R; if (pos > 0.9 && region !== 'broken') dev.push('too-deep');
    const stop = stopKind === 'tight' && a.sl != null && price > a.sl ? a.sl : a.ss;
    if (!(stop < price)) return { error: 'הסטופ אינו מתחת למחיר' };
    const sz = size(account.equity, S.riskPct, price, stop); if (!sz.qty) return { error: sz.reason };
    // targets in order; for a deep entry target 1 is the SMZ floor and the range high becomes target 2
    const targets = Z.t1 < Z.high ? [Z.t1, Z.high, Z.t2] : [Z.t1, Z.t2, Z.t3];
    return { trade: {
      symbol: row.s, name: row.n, tf, grade: a.g, score: a.sc, status: a.st, conf: a.cf || [], source: 'scanner',
      entry_date: opts && opts.date || today(), entry_price: px(price), qty: sz.qty, qty_open: sz.qty,
      stop: px(stop), stop_kind: stopKind, stop_init: px(stop), targets: targets.map(px), stage: 0,
      range_lo: a.lo, range_hi: a.hi, risk: px(sz.risk), plan: S.plan.slice(), be_after_t1: S.beAfterT1,
      legs: [], state: 'open', deviations: dev, note: '' } };
  }

  /* ---------- settlement ----------
     Walks the trade through daily bars after its entry (bars: [{t: 'YYYY-MM-DD' or unix, o,h,l,c}]) and applies the plan:
       1. a target touched by the day's high sells the plan's share at the target price (resting limit), then the stop moves up
       2. a WEEKLY close under the current stop sells what is left at that close (stopOn; a daily close under it in mid-week does nothing)
     Returns the updated trade. Bars already settled (date <= trade.settled) are skipped. */
  function settle(trade, bars, stopOn) {
    if (trade.state !== 'open') return trade;
    const t = JSON.parse(JSON.stringify(trade));
    const from = t.settled || t.entry_date; const on = stopOn || DEFAULTS.stopOn, seven = bars.slice(-10).some(b => new Date(dayOf(b.t) + 'T00:00:00Z').getUTCDay() === 0);
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i], d = dayOf(b.t); if (d <= from) continue;
      // targets first (a limit sits in the book), as many as the day's high reaches
      while (t.stage < t.targets.length && b.h >= t.targets[t.stage] && t.qty_open > 0) {
        const share = t.stage === t.targets.length - 1 ? t.qty_open : Math.min(t.qty_open, Math.round(t.qty * (t.plan[t.stage] || 0) / 100));
        if (share > 0) sell(t, d, t.targets[t.stage], share, 't' + (t.stage + 1));
        t.stage++;
        if (t.stage === 1 && t.be_after_t1) t.stop = Math.max(t.stop, t.entry_price);
        if (t.stage === 2) t.stop = Math.max(t.stop, t.targets[0]);
      }
      if (t.qty_open > 0 && b.c < t.stop && (on === 'day' || (on === 'week1' && t.stage > 0) || weekClose(d, bars[i + 1] && dayOf(bars[i + 1].t), seven))) sell(t, d, b.c, t.qty_open, 'stop');
      t.settled = d;
      if (t.qty_open <= 0) break;
    }
    return t;
  }
  /* Is this day's close also the week's close? next = the following bar's date when known; otherwise the calendar decides:
     Friday, or Thursday before an NYSE Friday holiday (Sunday for symbols that trade seven days a week). */
  function weekClose(iso, next, seven) {
    const T = x => Date.parse(x + 'T00:00:00Z') / 864e5, mon = n => n - (new Date(n * 864e5).getUTCDay() + 6) % 7, n = T(iso);
    if (next) return mon(T(next)) !== mon(n);
    const dow = new Date(n * 864e5).getUTCDay(); if (seven) return dow === 0; if (dow === 5) return true; if (dow !== 4) return false;
    const f = new Date((n + 1) * 864e5), y = f.getUTCFullYear(), md = (f.getUTCMonth() + 1) * 100 + f.getUTCDate();
    if ([101, 703, 704, 618, 619, 1224, 1225].includes(md)) return true;                       // on a Friday: the holiday itself, or observed for a Saturday
    const a = y % 19, b = Math.floor(y / 100), c = y % 100, h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30,
      l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - c % 4) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451), e = h + l - 7 * m + 114;   // Easter Sunday
    return n + 1 === Date.UTC(y, Math.floor(e / 31) - 1, e % 31 + 1) / 864e5 - 2;                 // Good Friday
  }
  function sell(t, date, price, qty, reason) {
    qty = Math.min(qty, t.qty_open); if (qty <= 0) return;
    t.legs.push({ date, price: px(price), qty, reason });
    t.qty_open -= qty;
    if (t.qty_open <= 0) { t.state = 'closed'; t.exit_date = date; finish(t); }
  }
  // manual sale at a price (full or partial). before target 1 it is an early exit (a deviation) unless reason says structure broke
  function manualSell(trade, date, price, qty, reason) {
    const t = JSON.parse(JSON.stringify(trade)); if (t.state !== 'open') return t;
    const early = t.stage === 0 && reason !== 'bos';
    sell(t, date, price, qty, reason === 'bos' ? 'bos' : 'manual');
    if (early) (t.deviations = t.deviations || []).push('early-exit');
    return t;
  }
  function raiseStop(trade, newStop) {
    const t = JSON.parse(JSON.stringify(trade)); if (newStop > t.stop) { t.stop = px(newStop); (t.stop_moves = t.stop_moves || []).push({ date: today(), stop: t.stop }); } return t;
  }
  function finish(t) { const r = result(t); t.pnl = r.pnl; t.r_total = r.R; t.ret = r.ret; }

  /* ---------- results ---------- */
  // realised legs plus the open remainder at `mark` (live price); R uses the initial risk (entry - initial stop) per share
  function result(t, mark, settings) {
    const riskPs = t.entry_price - t.stop_init; let pnl = 0, sold = 0;
    for (const l of t.legs) { pnl += (l.price - t.entry_price) * l.qty; sold += l.qty; }
    const open = t.qty - sold; let unreal = 0;
    if (open > 0 && mark != null) unreal = (mark - t.entry_price) * open;
    const total = pnl + unreal; const cost = t.qty * t.entry_price;
    // after costs: the buy commission, one per sale so far, one more for the open remainder, then tax on the result (a loss gets the same rate back)
    const S = Object.assign({}, DEFAULTS, settings || {});
    const fees = S.fee * (1 + t.legs.length + (open > 0 ? 1 : 0)); const afterFees = total - fees; const tax = afterFees * S.taxPct / 100;
    return { pnl: +total.toFixed(2), realised: +pnl.toFixed(2), unrealised: +unreal.toFixed(2), R: riskPs > 0 ? +(total / (riskPs * t.qty)).toFixed(2) : null, ret: cost ? +(total / cost * 100).toFixed(2) : null, open,
      fees: +fees.toFixed(2), tax: +tax.toFixed(2), net: +(afterFees - tax).toFixed(2), netRet: cost ? +((afterFees - tax) / cost * 100).toFixed(2) : null };
  }
  function equity(account, trades, quotes) {
    let v = account.cash;
    for (const t of trades) if (t.state === 'open' && t.qty_open > 0) { const q = quotes && quotes[t.symbol]; v += t.qty_open * (q != null ? q : t.entry_price); }
    return v;
  }

  /* ---------- statistics and discipline ---------- */
  function stats(trades, marks) {
    const closed = trades.filter(t => t.state === 'closed'), open = trades.filter(t => t.state === 'open');
    const rs = closed.map(t => result(t).R).filter(x => x != null), wins = closed.filter(t => result(t).pnl > 0);
    const sum = a => a.reduce((p, q) => p + q, 0), avg = a => a.length ? sum(a) / a.length : 0;
    const gp = sum(closed.map(t => Math.max(0, result(t).pnl))), gl = -sum(closed.map(t => Math.min(0, result(t).pnl)));
    const openR = open.map(t => result(t, marks && marks[t.symbol]).R).filter(x => x != null);
    return { n: closed.length, open: open.length, win: closed.length ? +(wins.length / closed.length * 100).toFixed(1) : null,
      avgR: rs.length ? +avg(rs).toFixed(2) : null, sumR: +sum(rs).toFixed(1), openR: +sum(openR).toFixed(1), pf: gl > 0 ? +(gp / gl).toFixed(2) : null,
      pnl: +sum(closed.map(t => result(t).pnl)).toFixed(2), discipline: discipline(trades) };
  }
  const PENALTY = { 'early-exit': 10, 'entry-B': 5, 'too-deep': 5, 'chase': 15, 'under-low': 15, 'manual': 10, 'entry-C': 10, 'entry-D': 15, 'entry-E': 15, 'entry--': 20 };
  function discipline(trades) {
    if (!trades.length) return 100; let pts = 0;
    for (const t of trades) { for (const d of (t.deviations || [])) pts += PENALTY[d] || 5; if (t.source === 'manual') pts += PENALTY.manual; }
    return Math.max(0, Math.min(100, Math.round(100 - pts / Math.max(1, trades.length) * 2)));
  }
  // equity curve from daily snapshots [{date, equity}]: return over a period and max drawdown
  function curveStats(snaps, startCash) {
    if (!snaps.length) return { ret: 0, dd: 0 };
    let peak = startCash, dd = 0; for (const s of snaps) { peak = Math.max(peak, s.equity); dd = Math.max(dd, (peak - s.equity) / peak * 100); }
    return { ret: +((snaps[snaps.length - 1].equity / startCash - 1) * 100).toFixed(2), dd: +dd.toFixed(2) };
  }

  function dayOf(t) { return typeof t === 'number' ? new Date(t * 1000).toISOString().slice(0, 10) : String(t).slice(0, 10); }
  function today() { return new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }); }

  return { DEFAULTS, PENALTY, size, fromSignal, settle, weekClose, manualSell, raiseStop, result, equity, stats, discipline, curveStats, today, px };
});
