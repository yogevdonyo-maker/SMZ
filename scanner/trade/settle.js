#!/usr/bin/env node
/* Nightly settlement for the shared trade platform (Supabase). Runs after the daily scan (smz-settle.yml).
   For every open trade: fetch the daily bars since its last settled day, apply the exit plan (targets by the day's high,
   stop by the close), credit the sales to the account, post to the feed, and write today's equity snapshot for every member.
   Needs SUPABASE_URL and SUPABASE_SERVICE_KEY (service role: bypasses row security; keep it in GitHub secrets only). */
const E = require('./trade-engine.js');
const SMZ = require('../smz-engine.js');
const { yahooBars } = require('../scan.js');

const URL = process.env.SUPABASE_URL, KEY = process.env.SUPABASE_SERVICE_KEY;
if (!URL || !KEY) { console.error('SUPABASE_URL / SUPABASE_SERVICE_KEY missing'); process.exit(1); }
const H = { apikey: KEY, Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json', Prefer: 'return=representation' };
async function q(path, init) { const r = await fetch(URL + '/rest/v1/' + path, Object.assign({ headers: H }, init || {})); if (!r.ok) throw new Error(path + ' ' + r.status + ' ' + await r.text()); const t = await r.text(); return t ? JSON.parse(t) : null; }
const fmt = n => n == null ? '–' : (+n).toFixed(n >= 100 ? 2 : 3);
const REASON = { t1: 'יעד 1', t2: 'יעד 2', t3: 'יעד 3', stop: 'סטופ' };

async function main() {
  const open = await q('trades?state=eq.open&select=id,league_id,user_id,symbol,data');
  const members = await q('memberships?select=league_id,user_id,cash');
  const cashOf = {}; for (const m of members) cashOf[m.league_id + '|' + m.user_id] = +m.cash;
  const bars = {}; const syms = [...new Set(open.map(t => t.symbol))];
  for (const s of syms) { try { bars[s] = (await yahooBars(s)).bars.map(b => ({ t: SMZ.day(b.t), o: b.o, h: b.h, l: b.l, c: b.c })); } catch (e) { console.log('no bars for', s, e.message); } }
  let settled = 0;
  for (const row of open) {
    const b = bars[row.symbol]; if (!b) continue;
    const t = E.settle(row.data, b); if (t.legs.length === row.data.legs.length && t.settled === row.data.settled && t.stop === row.data.stop) continue;
    const k = row.league_id + '|' + row.user_id; const sold = t.legs.slice(row.data.legs.length);
    for (const l of sold) { cashOf[k] += l.qty * l.price; await q('feed', { method: 'POST', body: JSON.stringify({ league_id: row.league_id, user_id: row.user_id, kind: l.reason === 'stop' ? 'stop' : 'target', text: `${REASON[l.reason] || l.reason}: ${row.symbol} · ${l.qty} ב-${fmt(l.price)} (${l.date})` }) }); }
    await q('trades?id=eq.' + row.id, { method: 'PATCH', body: JSON.stringify({ data: t, state: t.state, updated_at: new Date().toISOString() }) });
    if (sold.length) await q(`memberships?league_id=eq.${row.league_id}&user_id=eq.${row.user_id}`, { method: 'PATCH', body: JSON.stringify({ cash: +cashOf[k].toFixed(2) }) });
    row.data = t; settled++;
  }
  // equity snapshots at the close
  const all = await q('trades?select=league_id,user_id,symbol,state,data');
  const lastClose = {}; for (const s of Object.keys(bars)) { const b = bars[s]; lastClose[s] = b[b.length - 1].c; }
  const day = Object.values(bars)[0] ? Object.values(bars)[0].slice(-1)[0].t : E.today();
  for (const m of members) {
    const mine = all.filter(t => t.league_id === m.league_id && t.user_id === m.user_id).map(t => t.data);
    for (const t of mine) if (t.state === 'open' && lastClose[t.symbol] == null) { try { lastClose[t.symbol] = (await yahooBars(t.symbol)).bars.slice(-1)[0].c; } catch (e) {} }
    const eq = E.equity({ cash: cashOf[m.league_id + '|' + m.user_id] }, mine, lastClose);
    await q('snapshots', { method: 'POST', headers: Object.assign({}, H, { Prefer: 'resolution=merge-duplicates' }), body: JSON.stringify({ league_id: m.league_id, user_id: m.user_id, day, equity: +eq.toFixed(2) }) });
  }
  console.log(`settled ${settled} of ${open.length} open trades · ${members.length} snapshots for ${day}`);
}
main().catch(e => { console.error(e); process.exit(1); });
