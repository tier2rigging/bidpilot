#!/usr/bin/env node
// BidPilot — supplier email finder, helper for the daily Claude lookup (see ingest/CONTACTS.md).
// The DLA catalog (FLIS) has CAGE names and addresses but no emails. Each weekday a Claude session
// looks up sales / quote emails for the makers on today's picks and saves them to contacts.json on
// the contacts-data branch. The Picks tab shows each one as "Found: …  ✓ Use", and an email is only
// used after you click Use (it then goes into your supplier list).
//
//   node ingest/contacts.mjs todo  <contacts.json> [max]   # CAGEs to look up today (TSV: cage, company, city, state, best score, item)
//   node ingest/contacts.mjs add   <contacts.json> <cage> <email|-> <source url|-> <phone|-> [note]   # record a result (- = none found)
//
// contacts.json: { updated, c: { CAGE: { e: email, p: sales phone, n: company, u: source URL, d: date checked, note } } }
// A CAGE with no email found is retried after 30 days.

import fs from 'node:fs';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

const FLIS = 'https://raw.githubusercontent.com/tier2rigging/bidpilot/flis-data/';
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const [cmd, file, ...rest] = process.argv.slice(2);
const get = (url) => execFileSync('curl', ['-sSL', '--fail', '--retry', '3', url], { maxBuffer: 1 << 28 });
const load = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { c: {} }; } };
const save = (j) => { j.updated = new Date().toISOString(); fs.writeFileSync(file, JSON.stringify(j, null, 1) + '\n'); };

let MAN = null; const CH = new Map();
async function cageRec(c) {
  MAN = MAN || JSON.parse(get(FLIS + 'manifest.json'));
  const ks = MAN.c; let lo = 0, hi = ks.length - 1, i = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (ks[m] <= c) { i = m; lo = m + 1; } else hi = m - 1; }
  if (i < 0) return null;
  if (!CH.has(i)) CH.set(i, zlib.gunzipSync(get(`${FLIS}${MAN.v}/c/${i}.gz`)).toString('utf8').split('\n'));
  const l = CH.get(i).find((x) => x.startsWith(c + '\t'));
  if (!l) return null;
  const [cage, st, name, street, city, state, zip, ctry] = l.split('\t');
  return { cage, st, name, street, city, state, zip, ctry };
}

if (cmd === 'todo') {
  if (!file) throw new Error('usage: todo <contacts.json> [max]');
  const max = +rest[0] || 40, C = load().c || {};
  const P = JSON.parse(fs.readFileSync('data/picks.json', 'utf8'));
  const best = new Map();
  for (const r of P.rows) for (const c of r[9]) if (!best.has(c)) best.set(c, [r[1], r[3]]);
  const out = [];
  for (const [c, [sc, item]] of best) {
    const x = C[c];
    if (x && (x.e || (x.d && (new Date(today) - new Date(x.d)) / 864e5 < 30))) continue;
    const co = await cageRec(c);
    if (co && co.st && co.st !== 'A') continue;     // inactive CAGE: skip
    out.push([c, co ? co.name : '', co ? co.city : '', co ? co.state : '', sc, item].join('\t'));
    if (out.length >= max) break;
  }
  console.log(out.join('\n'));
} else if (cmd === 'add') {
  const [cage, email, url, phone, ...note] = rest;
  if (!cage || !email) throw new Error('usage: add <contacts.json> <cage> <email|-> <url|-> <phone|-> [note]');
  if (email !== '-' && !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) throw new Error('not an email: ' + email);
  const j = load(); j.c = j.c || {};
  const co = await cageRec(cage.toUpperCase()).catch(() => null);
  j.c[cage.toUpperCase()] = { e: email === '-' ? '' : email, n: co ? co.name : '', u: url && url !== '-' ? url : '', p: phone && phone !== '-' ? phone : '', d: today, note: note.join(' ').slice(0, 200) };
  save(j); console.log('saved', cage, email);
} else {
  console.log('usage: node ingest/contacts.mjs todo|add …');
}
