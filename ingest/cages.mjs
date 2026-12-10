#!/usr/bin/env node
// BidPilot: RFQs by approved-source CAGE. Lets the app answer "what else has DLA asked for from this maker?"
// Every RFQ line BidPilot has seen is kept here (open, past-due, closed), filed under each approved CAGE.
//
//   node ingest/cages.mjs                   # daily: merge today's open + past-due lines, refresh statuses
//   node ingest/cages.mjs --seed-git        # one-time: also read every past version of data/rfqs.js and data/pastdue.js in git
//
// Output: data/cage/<first two characters of CAGE>.js
//   window.CAGE_LOAD&&CAGE_LOAD("75",{"75Q65":[[sol,pr,nsn,fsc,nom,qty,unit,issue,ret,pn,status,openOn],...]})
//   status: O open (return-by today or later), P past due but DIBBS still showed it Open on openOn, C closed (no longer listed)
//   won (14th field): [awards, last date, qty, $/ea] when this CAGE itself won a DLA award for the NSN (data/hist + data/awards), else null
//   dibbs (13th field, closed lines): what DIBBS last showed for it (Awarded, Cancelled, Pending, not listed), null if not checked yet

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const DIR = path.resolve('data/cage');
const KEEP_DAYS = 3 * 365;   // drop lines whose return-by is older than this
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const parse = (t) => JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
const read = (f) => { try { return parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const lk = (sol, pr, nsn) => `${sol}:${pr}:${nsn}`;

// cage -> Map(lineKey -> entry)
const idx = new Map();
const put = (cage, e) => {
  cage = String(cage || '').trim().toUpperCase();
  if (!/^[0-9A-Z]{5}$/.test(cage)) return;
  if (!idx.has(cage)) idx.set(cage, new Map());
  const m = idx.get(cage), k = lk(e[0], e[1], e[2]), old = m.get(k);
  if (old) { if (!old[9] && e[9]) old[9] = e[9]; if (e[11] && (!old[11] || e[11] > old[11])) old[11] = e[11]; return; }
  m.set(k, e);
};
// rfqs.js / pastdue.js row: 0 sol, 1 nsn, 2 pr, 3 fsc, 4 nom, 5 qty, 6 unit, 7 issue, 8 ret, 15 sources [[cage,pn]], 17 open-on date
const addRow = (r) => {
  const seen = new Set();
  for (const [c, pn] of r[15] || []) {
    const id = String(c).toUpperCase() + '|' + (pn || '');
    if (seen.has(id)) continue; seen.add(id);
    put(c, [r[0], r[2], r[1], r[3], r[4], r[5], r[6], r[7], r[8], pn || '', 'C', r[17] || null, null]);
  }
};

// 1. what we already have
fs.mkdirSync(DIR, { recursive: true });
for (const f of fs.readdirSync(DIR)) {
  if (!f.endsWith('.js')) continue;
  const d = read(path.join(DIR, f)); if (!d) continue;
  for (const [c, list] of Object.entries(d)) for (const e of list) put(c, e);
}
log(`existing index: ${idx.size} CAGEs`);

// 2. one-time history seed from git
if (process.argv.includes('--seed-git')) {
  for (const file of ['data/rfqs.js', 'data/pastdue.js', 'data/pastdue-queue.json']) {
    let shas = [];
    try { shas = execFileSync('git', ['log', '--format=%H', '--all', '--', file], { encoding: 'utf8' }).trim().split('\n').filter(Boolean); } catch {}
    for (const h of shas) {
      try { const d = parse(execFileSync('git', ['show', `${h}:${file}`], { encoding: 'utf8', maxBuffer: 1 << 30 })); for (const r of d.rows || []) addRow(r); } catch {}
    }
    log(`seeded from ${shas.length} versions of ${file}: ${idx.size} CAGEs`);
  }
}

// 3. today's data
const R = read('data/rfqs.js') || { rows: [] };
const P = read('data/pastdue.js') || { rows: [] };
let Q = { rows: [] }; try { Q = JSON.parse(fs.readFileSync('data/pastdue-queue.json', 'utf8')); } catch {}
for (const r of R.rows) addRow(r);
for (const r of P.rows) addRow(r);
for (const r of Q.rows) addRow(r);

// 4. past DLA awards per NSN and winning CAGE (RFQ-PDF procurement history + collected DIBBS awards)
const WIN = new Map(); // nsn -> Map(cage -> {n, d, q, u, ids})
const cid = (x) => String(x || '').split(/\s/)[0].replace(/P\d{5}$/, '');
const win = (nsn, cage, id, d, q, u) => {
  cage = String(cage || '').trim().toUpperCase(); if (!nsn || !cage) return;
  if (!WIN.has(nsn)) WIN.set(nsn, new Map());
  const m = WIN.get(nsn); const w = m.get(cage) || { n: 0, d: '', q: null, u: null, ids: new Set() }; m.set(cage, w);
  const k = cid(id); if (k && w.ids.has(k)) return; if (k) w.ids.add(k);
  w.n++; if ((d || '') >= w.d) { w.d = d || ''; w.q = q ?? null; w.u = u > 0 ? u : null; }
};
const loadJs = (dir, fn) => { try { for (const f of fs.readdirSync(dir)) { if (!f.endsWith('.js')) continue; const t = fs.readFileSync(path.join(dir, f), 'utf8'); const i = t.indexOf(','); try { fn(JSON.parse(t.slice(i + 1, t.lastIndexOf(')')))); } catch {} } } catch {} };
loadJs('data/hist', (o) => { for (const [n, L] of Object.entries(o)) for (const h of L || []) win(n, h[0], h[1], h[4], h[2], h[3]); });
loadJs('data/awards', (A) => { for (const a of A || []) if (a[8]) win(a[8], a[4], a[1] || a[0], a[6], a[13], a[15]); });
log(`award history for ${WIN.size} NSNs`);

// 5. statuses
const open = new Set(R.rows.filter((r) => !r[8] || r[8] >= today).map((r) => lk(r[0], r[2], r[1])));
let G = {}; try { G = JSON.parse(fs.readFileSync('data/pastdue-state.json', 'utf8')).gone || {}; } catch {}
const pd = new Map(P.rows.map((r) => [lk(r[0], r[2], r[1]), r[17] || null]));
const cut = new Date(Date.now() - KEEP_DAYS * 864e5).toISOString().slice(0, 10);
const files = new Map();
let lines = 0, nO = 0, nP = 0;
for (const [c, m] of [...idx].sort((a, b) => a[0].localeCompare(b[0]))) {
  const list = [];
  for (const [k, e] of m) {
    if (e[8] && e[8] < cut) continue;
    e.length = 12;
    const w = WIN.get(e[2])?.get(c);
    e[13] = w ? [w.n, w.d || null, w.q, w.u] : null;
    if (open.has(k)) { e[10] = 'O'; nO++; }
    else if (pd.has(k)) { e[10] = 'P'; if (pd.get(k)) e[11] = pd.get(k); nP++; }
    else { e[10] = 'C'; e[12] = G[k] || null; }
    if (e[12] === undefined) e[12] = null;
    list.push(e);
  }
  if (!list.length) continue;
  list.sort((a, b) => (b[8] || '').localeCompare(a[8] || '') || a[2].localeCompare(b[2]));
  lines += list.length;
  const f = c.slice(0, 2);
  if (!files.has(f)) files.set(f, {});
  files.get(f)[c] = list;
}
for (const f of fs.readdirSync(DIR)) if (f.endsWith('.js') && !files.has(f.slice(0, -3))) fs.unlinkSync(path.join(DIR, f));
let bytes = 0;
for (const [f, d] of files) {
  const txt = `window.CAGE_LOAD&&CAGE_LOAD(${JSON.stringify(f)},${JSON.stringify(d)});\n`;
  bytes += txt.length;
  fs.writeFileSync(path.join(DIR, f + '.js'), txt);
}
log(`wrote ${files.size} files, ${idx.size} CAGEs, ${lines} CAGE-line entries (${nO} open, ${nP} past-due open), ${(bytes / 1e6).toFixed(1)} MB`);
