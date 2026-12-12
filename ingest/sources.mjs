#!/usr/bin/env node
// BidPilot — verified part sources, helper for the Claude part-source check (see ingest/SOURCES.md).
// For a maker part number (P/N + maker CAGE) it keeps a list of web pages that were opened and seen to
// list that exact P/N: the maker's own site, distributors, catalogs. BidPilot's P/N deep search shows
// them as "✓ Verified sources". Pages that only might have it are never recorded.
//
//   node ingest/sources.mjs todo   <sources.json> [max] [queued]   # parts to check: queued by Tier first, then today's picks ("queued" = queue only)
//   node ingest/sources.mjs verify <url> <pn>                  # fetch the page, say if the exact P/N is printed on it
//   node ingest/sources.mjs add    <sources.json> <pn> <cage> <url> <page|seen> [price|-] [note]
//   node ingest/sources.mjs done   <sources.json> <pn> <cage>  # mark the part checked (also when nothing was found)
//   node ingest/sources.mjs queue  <sources.json> <pn> <cage> [nsn]   # used by the "Check this part" button (pnq.yml)
//   node ingest/sources.mjs merge  <sources.json> <latest.json>  # before publishing: keep parts queued while this run worked
//
// sources.json: { updated, s: { "PNKEY|CAGE": { pn, cage, n: maker, nsn, d: date checked, l: [ { u, site, how, d, price, note } ] } },
//                 q: [ { pn, cage, nsn, at } ] }
// how: "page" = the script fetched the page and found the P/N in it; "seen" = the page blocks scripts, Claude read it in a browser/fetch.
// A part is re-checked after 60 days.

import fs from 'node:fs';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

const FLIS = 'https://raw.githubusercontent.com/tier2rigging/bidpilot/flis-data/';
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const [cmd, file, ...rest] = process.argv.slice(2);
const get = (url) => execFileSync('curl', ['-sSL', '--fail', '--retry', '3', url], { maxBuffer: 1 << 28 });
const load = () => { try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); j.s = j.s || {}; j.q = j.q || []; return j; } catch { return { s: {}, q: [] }; } };
const save = (j) => { j.updated = new Date().toISOString(); fs.writeFileSync(file, JSON.stringify(j, null, 1) + '\n'); };
export const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const keyOf = (pn, cage) => norm(pn) + '|' + String(cage || '').toUpperCase();

let MAN = null; const CH = new Map();
async function chunk(kind, key) {
  MAN = MAN || JSON.parse(get(FLIS + 'manifest.json'));
  const ks = MAN[kind]; let lo = 0, hi = ks.length - 1, i = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (ks[m] <= key) { i = m; lo = m + 1; } else hi = m - 1; }
  if (i < 0) return [];
  const id = kind + i;
  if (!CH.has(id)) CH.set(id, zlib.gunzipSync(get(`${FLIS}${MAN.v}/${kind}/${i}.gz`)).toString('utf8').split('\n'));
  return CH.get(id);
}
async function cageName(c) { const l = (await chunk('c', c)).find((x) => x.startsWith(c + '\t')); return l ? l.split('\t')[2] : ''; }
async function item(nsn) { const niin = String(nsn).slice(-9); const l = (await chunk('i', niin)).find((x) => x.startsWith(niin + '\t')); return l ? JSON.parse(l.slice(10)) : null; }

// Exact P/N on a page: the P/N's letters+digits must appear as one run in the page text, not inside a longer code.
export function pnOnPage(html, pn) {
  const k = norm(pn); if (k.length < 4) return false;
  const text = String(html).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&');
  // Tokens: runs of letters/digits joined by - / . space inside a part number.
  const re = /[A-Za-z0-9]+(?:[-\/. ][A-Za-z0-9]+)*/g; let m;
  while ((m = re.exec(text))) { const t = norm(m[0]); if (t === k) return true; if (t.length > k.length && t.includes(k)) {
    // allow the P/N as a whole sub-token, e.g. "Part # MT-12/24-R" inside a longer run of words
    const parts = m[0].split(/ /); for (let a = 0; a < parts.length; a++) { let acc = ''; for (let b = a; b < parts.length; b++) { acc += norm(parts[b]); if (acc === k) return true; if (acc.length >= k.length) break; } } } }
  return false;
}

if (cmd === 'todo') {
  const max = +rest[0] || 25, j = load(), out = [], seen = new Set();
  const fresh = (k) => { const x = j.s[k]; return x && x.d && (new Date(today) - new Date(x.d)) / 864e5 < 60; };
  for (const q of j.q) { const k = keyOf(q.pn, q.cage); if (seen.has(k)) continue; seen.add(k);
    out.push([q.pn, q.cage, await cageName(q.cage).catch(() => ''), q.nsn || '', '', 'requested'].join('\t')); }
  const P = j.q.length || rest[1] === 'queued' ? { rows: [] } : JSON.parse(fs.readFileSync('data/picks.json', 'utf8'));
  for (const r of [...P.rows].sort((a, b) => b[1] - a[1])) {
    if (out.length >= max) break;
    const it = await item(r[2]).catch(() => null); if (!it) continue;
    for (const p of it.p || []) {
      if (!r[9].includes(p[1]) || out.length >= max) continue;
      const k = keyOf(p[0], p[1]); if (seen.has(k) || fresh(k)) continue; seen.add(k);
      out.push([p[0], p[1], p[6] || '', r[2], r[3], 'pick'].join('\t'));
    }
  }
  console.log(out.join('\n'));
} else if (cmd === 'verify') {
  const [url, pn] = [file, rest[0]];
  if (!url || !pn) throw new Error('usage: verify <url> <pn>');
  let body = '', code = '';
  try { body = execFileSync('curl', ['-sSL', '--max-time', '25', '-A', 'Mozilla/5.0 (BidPilot part check)', '-w', '\n%{http_code}', url], { maxBuffer: 1 << 26 }).toString('utf8'); code = body.slice(body.lastIndexOf('\n') + 1); body = body.slice(0, body.lastIndexOf('\n')); } catch (e) { console.log('blocked fetch-failed'); process.exit(2); }
  if (!/^2/.test(code)) { console.log('blocked ' + code); process.exit(2); }
  if (pnOnPage(body, pn)) { console.log('ok'); process.exit(0); }
  console.log('not-found'); process.exit(1);
} else if (cmd === 'add') {
  const [pn, cage, url, how, price, ...note] = rest;
  if (!pn || !cage || !/^https?:\/\//.test(url || '') || !/^(page|seen)$/.test(how || '')) throw new Error('usage: add <sources.json> <pn> <cage> <url> <page|seen> [price|-] [note]');
  const j = load(), k = keyOf(pn, cage), C = cage.toUpperCase();
  const x = j.s[k] || (j.s[k] = { pn, cage: C, n: await cageName(C).catch(() => ''), l: [] });
  const site = new URL(url).hostname.replace(/^www\./, '');
  x.l = x.l.filter((s) => s.u !== url);
  x.l.push({ u: url, site, how, d: today, price: price && price !== '-' ? price : '', note: note.join(' ').slice(0, 160) });
  x.d = today; save(j); console.log('saved', pn, C, site);
} else if (cmd === 'done') {
  const [pn, cage] = rest; if (!pn || !cage) throw new Error('usage: done <sources.json> <pn> <cage>');
  const j = load(), k = keyOf(pn, cage), C = cage.toUpperCase();
  const x = j.s[k] || (j.s[k] = { pn, cage: C, n: await cageName(C).catch(() => ''), l: [] });
  x.d = today; x.at = new Date().toISOString(); j.q = j.q.filter((q) => keyOf(q.pn, q.cage) !== k); save(j); console.log('done', pn, C, x.l.length, 'sources');
} else if (cmd === 'queue') {
  const [pn, cage, nsn] = rest; if (!pn || !/^[A-Z0-9]{5}$/i.test(cage || '')) throw new Error('usage: queue <sources.json> <pn> <cage> [nsn]');
  const j = load(), k = keyOf(pn, cage);
  if (!j.q.some((q) => keyOf(q.pn, q.cage) === k)) j.q.push({ pn: String(pn).slice(0, 60), cage: cage.toUpperCase(), nsn: /^\d{13}$/.test(nsn || '') ? nsn : '', at: new Date().toISOString() });
  save(j); console.log('queued', pn, cage, j.q.length, 'in queue');
} else if (cmd === 'merge') {
  // A queued part stays queued unless this run finished it after it was queued. Compare full timestamps (x.at);
  // older entries only have an Eastern date (x.d), so compare that with the queue time's Eastern date.
  const j = load(); let a = { q: [] }; try { a = JSON.parse(fs.readFileSync(rest[0], 'utf8')); } catch {}
  const etDay = (iso) => new Date(iso).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const has = new Set(j.q.map((q) => keyOf(q.pn, q.cage))); let n = 0;
  for (const q of a.q || []) { const k = keyOf(q.pn, q.cage), x = j.s[k]; if (has.has(k)) continue;
    const doneAfter = x && (x.at ? x.at >= q.at : x.d && x.d >= etDay(q.at)); if (!doneAfter) { j.q.push(q); has.add(k); n++; } }
  save(j); console.log('merged', n, 'newly queued parts');
} else if (cmd) {
  console.log('usage: node ingest/sources.mjs todo|verify|add|done|queue …');
}
