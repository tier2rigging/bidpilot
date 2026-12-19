#!/usr/bin/env node
// BidPilot — morning picks.
// Scores every open RFQ line (all FSCs) with the same rules as the website's 🎯 Picks tab
// (picks-core.js, settings from data/pick-rules.json) and writes data/picks.json:
//   { updated, day, n, rows: [[key, score, nsn, item, fsc, qty, ui, returnBy, pastDueOpen, [cages], lastUnit, why]] }
// With --notify it opens one GitHub issue per day (label "picks") listing the picks that are new
// since the previous day, so GitHub emails you a morning list. Yesterday's picks issue is closed.
// Nothing is ever sent to suppliers from here: the emails are drafted in the Picks tab for you to send.
//
//   node ingest/picks.mjs              # write data/picks.json
//   node ingest/picks.mjs --notify     # also announce (needs GITHUB_TOKEN; --dry-run prints instead)

import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { PK_DEF, pkCompile, makePickOf, pkUpgrade } = require('../picks-core.js');

const NOTIFY = process.argv.includes('--notify'), DRY = process.argv.includes('--dry-run');
const TOKEN = process.env.GITHUB_TOKEN, REPO = process.env.GITHUB_REPOSITORY || 'tier2rigging/bidpilot';
const SITE = 'https://bidpilot.tier2rigging.com';
const OUT = 'data/picks.json';

const loadWin = (f) => { try { const t = fs.readFileSync(f, 'utf8'); return JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)); } catch { return null; } };
const fmtNsn = (n) => (/^\d{13}$/.test(n) ? `${n.slice(0, 4)}-${n.slice(4, 6)}-${n.slice(6, 9)}-${n.slice(9)}` : n || '');
const usd = (n) => (n == null || !(n > 0) ? '' : '$' + (+n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const daysLeft = (d) => (d ? Math.round((new Date(d + 'T12:00:00') - new Date(today + 'T12:00:00')) / 864e5) : null);
const key = (r) => `${r[0]}:${r[2]}:${r[1]}`;

const D = loadWin('data/rfqs.js') || { rows: [] };
const PD = loadWin('data/pastdue.js') || { rows: [] };
const AS = (loadWin('data/award-summary.js') || {}).n || {};
const HS = (loadWin('data/hist-summary.js') || {}).n || {};
const REQC = (loadWin('data/reqcodes.js') || {}).s || {};
const SEC = new Set(['RD002', 'RD003', 'RD004', 'RQ032']);

// Same helpers as index.html
function lastAw(r) {
  const a = AS[r[1]], h = HS[r[1]]; let b = null;
  if (h && h[0]) b = { date: h[0], unit: h[1], cage: h[2], same: !!h[4], count: h[3] };
  if (a && a[2] && (!b || a[2] > b.date)) b = { date: a[2], unit: a[0] > 0 ? a[0] : (b ? b.unit : null), cage: a[1], same: !!(a[4] || (b && b.same)), count: Math.max(a[3] || 0, b ? b.count : 0) };
  return b;
}
const histRead = (r) => !!(HS[r[1]] || AS[r[1]]);
const openAmsc = (a) => !a || a === 'G' || a === 'Z';
const secOf = (r) => { const v = REQC[r[0]]; return (v ? v.split(',') : []).filter((c) => SEC.has(c)); };
const asWonLast = (r) => { const x = lastAw(r); return !!(x && (r[15] || []).some((a) => a[0] === x.cage)); };
// Makers that sell to DLA themselves: an approved-source CAGE that has won this NSN before
// (RFQ procurement history + collected DIBBS awards). Live bids aren't public, so wins are what we can see.
const HC = new Map(), AC = new Map();
const winFile = (dir, f, tag) => { const C = dir === 'hist' ? HC : AC; if (!C.has(f)) { let v = dir === 'hist' ? {} : []; try { const t = fs.readFileSync(`data/${dir}/${f}.js`, 'utf8'); v = JSON.parse(t.slice(t.indexOf(',', t.indexOf(tag)) + 1, t.lastIndexOf(')'))); } catch {} C.set(f, v); } return C.get(f); };
function directWins(nsn, cages) {
  if (!cages.length || !/^\d{13}$/.test(nsn)) return [];
  const f = nsn.slice(0, 4), w = new Map();
  const add = (c, d, u) => { if (!cages.includes(c)) return; const x = w.get(c) || [c, 0, '', null]; x[1]++; if ((d || '') > x[2]) { x[2] = d || ''; if (u > 0) x[3] = u; } w.set(c, x); };
  for (const h of (winFile('hist', f, 'HIST_LOAD(')[nsn] || [])) add(h[0], h[4], h[3]);
  const seenC = new Set();
  for (const a of winFile('awards', f, 'AW_LOAD(')) if (a[8] === nsn) { const id = a[0] + '|' + a[1]; if (seenC.has(id)) continue; seenC.add(id); add(String(a[4]).toUpperCase(), a[6], a[15]); }
  return [...w.values()];
}
// Checked for every line that could be a pick (open sourcing + approved makers), so the website can hide them too
// even when its saved rules differ from this job's.
const direct = {};
{ const seenD = new Set();
  for (const r of [...D.rows, ...PD.rows]) { const k = key(r); if (seenD.has(k)) continue; seenD.add(k);
    if (!openAmsc(r[10]) || !(r[15] || []).length) continue;
    const d = directWins(r[1], [...new Set(r[15].map((a) => String(a[0]).toUpperCase()))]); if (d.length) direct[k] = d; } }
const directLast = (r) => { const d = direct[key(r)]; return d ? d.reduce((m, x) => ((x[2] || '') > m ? x[2] : m), '') : null; };
const pickOf = makePickOf({ lastAw, histRead, daysLeft, openAmsc, secOf, asWonLast, directLast });

let saved = {};
try { saved = JSON.parse(fs.readFileSync('data/pick-rules.json', 'utf8')); } catch {}
const R = pkCompile({ ...PK_DEF, ...pkUpgrade(saved) });

const seen = new Set(), rows = [], byKey = new Map();
for (const r of [...D.rows, ...PD.rows]) {
  const k = key(r); if (seen.has(k)) continue; seen.add(k); byKey.set(k, r);
  const x = pickOf(r, R); if (!x) continue;
  const la = lastAw(r);
  rows.push([k, x.sc, r[1], r[4], r[3], r[5], r[6], r[8], r[17] || '', [...new Set((r[15] || []).map((a) => a[0]))], la && la.unit > 0 ? la.unit : null, x.why]);
}
rows.sort((a, b) => b[1] - a[1] || String(a[7]).localeCompare(String(b[7])));

let prev = null; try { prev = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch {}
// "New" = not a pick on an earlier day. Keep the earlier days' keys for 30 days so a line that drops out and comes back isn't new again.
const hist = (prev && prev.firstSeen) || {};
for (const r of rows) if (!hist[r[0]]) hist[r[0]] = today;
for (const [k, d] of Object.entries(hist)) if (daysLeft(d) < -30) delete hist[k];
const fresh = rows.filter((r) => hist[r[0]] === today);
// How many would-be picks were left out because an approved maker sells direct (same rules with that one switched off).
let nDirectHidden = 0;
if (R.noDirect) { const R0 = { ...R, noDirect: '' }, inRows = new Set(rows.map((x) => x[0]));
  for (const k of Object.keys(direct)) { if (inRows.has(k)) continue; const r = byKey.get(k); if (r && pickOf(r, R0)) nDirectHidden++; } }
fs.writeFileSync(OUT, JSON.stringify({ updated: new Date().toISOString(), day: today, n: rows.length, newToday: fresh.length, directHidden: nDirectHidden, rows, direct, firstSeen: hist }) + '\n');
console.log(`Picks: ${rows.length} (${fresh.length} new today, ${Object.keys(direct).length} open lines where an approved maker sells direct; ${nDirectHidden} picks hidden for that). Rules: ${saved && Object.keys(saved).length ? 'data/pick-rules.json' : 'defaults'}.`);

async function gh(method, path, body) {
  const res = await fetch(`https://api.github.com/repos/${REPO}${path}`, {
    method, headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'bidpilot' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status >= 400 && !(method === 'POST' && path === '/labels' && res.status === 422)) throw new Error(`${method} ${path}: HTTP ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json().catch(() => null);
}

async function notify() {
  const day = new Date(today + 'T12:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  const title = `🎯 Picks for ${day}: ${fresh.length} new, ${rows.length} total`;
  const top = (fresh.length ? fresh : rows).slice(0, 25);
  // Awards to your CAGE posted in the last 14 days go at the very top, so the morning email can't miss them.
  const MYA = loadWin('data/my-awards.js') || { rows: [] };
  const wins = (MYA.rows || []).filter((a) => { const d = daysLeft(a[7] || a[6]); return d != null && d >= -14; });
  const winLines = wins.length ? [
    `### 🏆 DLA awarded you ${wins.length === 1 ? 'an order' : wins.length + ' orders'} in the last 14 days`, '',
    ...wins.map((a) => `- **${String(a[0]).split(/\s*(?:&raquo;|Â?»)/)[0]}${a[1] ? ' / ' + String(a[1]).split(/\s*(?:&raquo;|Â?»)/)[0] : ''}** · ${a[9] || ''} · NSN ${fmtNsn(a[8])}${a[13] != null ? ` · ${a[13]} ${a[14] || ''}` : ''} · ${usd(a[5])} · awarded ${a[6]}${a[16] ? ` · **deliver by ${a[16]}**` : ''}${a[12] ? ` · [Award PDF](${a[12]})` : ''}`),
    '', `Open [BidPilot → Manage → Orders](${SITE}) to order from your supplier.`, '', '---', '',
  ] : [];
  const body = [
    ...winLines,
    `**${fresh.length} new pick${fresh.length === 1 ? '' : 's'} today** out of ${rows.length} RFQ lines that match your pick rules.${nDirectHidden ? ` ${nDirectHidden} more were left out because an approved maker sells that NSN to DLA itself (switch this off in the Picks tab under ⚙ My rules).` : ''}`, '',
    `Open [BidPilot → 🎯 Picks](${SITE}/#picks) to review each one: the quote-request emails to the approved makers are drafted there, ready for you to check and send.`, '',
    `| Score | Item | NSN | Qty | Return by | Last paid | Makers |`, `|---|---|---|---|---|---|---|`,
    ...top.map((r) => `| ${r[1]} | ${String(r[3]).replace(/\|/g, '/')} | ${fmtNsn(r[2])} | ${r[5] ?? ''} ${r[6] || ''} | ${r[8] ? `past due, Open ${r[8]}` : r[7]} | ${usd(r[10])} | ${r[9].slice(0, 3).join(', ')}${r[9].length > 3 ? ' …' : ''} |`),
    (fresh.length || rows.length) > top.length ? `\n…and ${(fresh.length || rows.length) - top.length} more in the Picks tab.` : '', '',
    'Close this issue when you\'re done. Tomorrow\'s list closes it automatically.',
  ].join('\n');
  if (DRY || !TOKEN) { console.log(`\n--- ${title}\n${body}`); return; }
  await gh('POST', '/labels', { name: 'picks', color: 'c8102e', description: 'Daily BidPilot picks' });
  const open = (await gh('GET', '/issues?labels=picks&state=open&per_page=50')) || [];
  if (open.some((x) => x.title.startsWith(`🎯 Picks for ${day}:`))) { console.log('Today\'s picks issue already posted.'); return; }
  if (!fresh.length) { console.log('No new picks today: no issue.'); return; }
  for (const x of open) await gh('PATCH', `/issues/${x.number}`, { state: 'closed' });
  const r = await gh('POST', '/issues', { title, body, labels: ['picks'] });
  console.log(`Posted #${r.number} ${title}`);
}
if (NOTIFY) await notify().catch((e) => { console.error(e); process.exitCode = 1; });
