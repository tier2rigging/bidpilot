#!/usr/bin/env node
// BidPilot: Producer Price Index (PPI) series for price-to-win.
// The bid calculator turns the last DLA award price into today's dollars with the BLS PPI index that fits
// the item's FSC (metals, textiles, machinery, electrical, ...), instead of a flat +3% a year.
// Writes data/ppi.js (window.PPI) with monthly index values and the FSC/FSG -> series map.
//
// Source: BLS public API v1 (no key, 25 calls a day, 10 years a call), FRED's free CSV as a fallback.
// PPI comes out once a month, so this only refetches when the file is more than --days 7 days old.
//
//   node ingest/ppi.mjs                 # refresh when stale (daily job)
//   node ingest/ppi.mjs --force         # refresh now
//   node ingest/ppi.mjs --fixture f.json  # build from a saved {series:{id:{'YYYY-MM':v}}} file (testing)

import fs from 'node:fs';

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const FORCE = process.argv.includes('--force'), MAX_AGE = +arg('days', 7), FIXTURE = arg('fixture', '');
const OUT = 'data/ppi.js', YEARS = 20;
const UA = 'Mozilla/5.0 (compatible; bidpilot-ppi/1.0; +https://github.com/tier2rigging/bidpilot)';

// Each entry: candidate BLS PPI commodity series, best first. The first one that returns data is used.
const GROUPS = {
  all:   { name: 'Industrial commodities', ids: ['WPU03THRU15'] },
  text:  { name: 'Textile products', ids: ['WPU03'] },
  chem:  { name: 'Chemicals', ids: ['WPU06'] },
  rub:   { name: 'Rubber and plastic products', ids: ['WPU07'] },
  wood:  { name: 'Lumber and wood products', ids: ['WPU08'] },
  paper: { name: 'Pulp and paper products', ids: ['WPU09'] },
  metal: { name: 'Metals and metal products', ids: ['WPU10'] },
  steel: { name: 'Steel mill products', ids: ['WPU1017', 'WPU101', 'WPU10'] },
  hdw:   { name: 'Hardware', ids: ['WPU104', 'WPU10'] },
  misc_m:{ name: 'Miscellaneous metal products', ids: ['WPU108', 'WPU10'] },
  mach:  { name: 'Machinery and equipment', ids: ['WPU11'] },
  gpm:   { name: 'General purpose machinery', ids: ['WPU114', 'WPU11'] },
  elec:  { name: 'Electrical machinery and equipment', ids: ['WPU117', 'WPU11'] },
  furn:  { name: 'Furniture and household durables', ids: ['WPU12'] },
  min:   { name: 'Nonmetallic mineral products', ids: ['WPU13'] },
  trans: { name: 'Transportation equipment', ids: ['WPU14'] },
  misc:  { name: 'Miscellaneous products', ids: ['WPU15'] },
  fuel:  { name: 'Fuels and related products', ids: ['WPU05'] },
  food:  { name: 'Processed foods', ids: ['WPU02'] },
};
// FSG (2 digits) or FSC (4 digits) -> group. FSC wins over FSG; anything missing uses "all".
const MAP = {
  15: 'trans', 16: 'trans', 17: 'trans', 19: 'trans', 20: 'trans', 23: 'trans', 24: 'trans', 25: 'trans', 26: 'rub',
  28: 'mach', 29: 'mach', 30: 'gpm', 31: 'gpm', 32: 'mach', 34: 'mach', 35: 'mach', 36: 'mach', 37: 'mach', 38: 'mach',
  39: 'gpm', 40: 'misc_m', 41: 'mach', 42: 'misc', 43: 'gpm', 44: 'mach', 45: 'hdw', 46: 'mach', 47: 'metal', 48: 'gpm', 49: 'mach',
  51: 'hdw', 52: 'hdw', 53: 'hdw', 54: 'metal', 55: 'wood', 56: 'min',
  58: 'elec', 59: 'elec', 60: 'elec', 61: 'elec', 62: 'elec', 63: 'elec', 66: 'elec', 67: 'misc', 68: 'chem',
  70: 'elec', 71: 'furn', 72: 'furn', 73: 'mach', 74: 'mach', 75: 'paper', 76: 'paper', 77: 'misc', 78: 'misc', 79: 'chem',
  80: 'chem', 81: 'paper', 83: 'text', 84: 'text', 85: 'chem', 89: 'food', 91: 'fuel', 93: 'rub', 94: 'min', 95: 'steel', 96: 'metal', 99: 'misc',
  // Tier's line and a few FSCs that don't follow their group
  1670: 'text',  // parachutes, cargo tie-downs, aerial delivery
  3940: 'gpm',   // blocks, tackle, rigging and slings
  4010: 'misc_m', 4020: 'text', 4030: 'hdw', // chain and wire rope, fiber rope, fittings
  4720: 'rub',   // hose and flexible tubing
  5330: 'rub',   // packing and gaskets
  5340: 'hdw',   // hardware, commercial (incl. webbing straps)
  8305: 'text', 8315: 'text', // textile fabrics, notions
  8115: 'paper', 8140: 'metal',
};

async function get(url, opt = {}) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { ...opt, headers: { 'User-Agent': UA, ...(opt.headers || {}) }, signal: AbortSignal.timeout(60000) });
      if (r.ok) return r;
      console.log(`  ${url.slice(0, 80)}: HTTP ${r.status}`);
      if (r.status < 500 && r.status !== 429) return null;
    } catch (e) { console.log(`  ${url.slice(0, 80)}: ${e.message}`); }
    await new Promise(s => setTimeout(s, 3000 * (i + 1)));
  }
  return null;
}

// BLS v1: up to 25 series and 10 years a call.
async function fromBls(ids) {
  const out = {}, y1 = new Date().getUTCFullYear();
  for (let end = y1; end > y1 - YEARS; end -= 10) {
    const r = await get('https://api.bls.gov/publicAPI/v1/timeseries/data/', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seriesid: ids, startyear: String(end - 9), endyear: String(end) }),
    });
    if (!r) return null;
    const j = await r.json().catch(() => null);
    if (!j || j.status !== 'REQUEST_SUCCEEDED') { console.log('  BLS:', j && j.status, (j && j.message || []).join(' ')); if (!j || !j.Results) return null; }
    for (const s of (j.Results && j.Results.series) || []) {
      const m = out[s.seriesID] || (out[s.seriesID] = {});
      for (const d of s.data || []) if (/^M(0[1-9]|1[0-2])$/.test(d.period) && +d.value > 0) m[`${d.year}-${d.period.slice(1)}`] = +d.value;
    }
  }
  return out;
}
// FRED CSV (no key) for anything BLS didn't return.
async function fromFred(id) {
  const r = await get(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}`);
  if (!r) return null;
  const m = {}, from = String(new Date().getUTCFullYear() - YEARS);
  for (const line of (await r.text()).split('\n').slice(1)) {
    const [d, v] = line.trim().split(',');
    if (/^\d{4}-\d{2}-01$/.test(d || '') && +v > 0 && d >= from) m[d.slice(0, 7)] = +v;
  }
  return Object.keys(m).length ? m : null;
}

if (!FORCE && !FIXTURE && fs.existsSync(OUT)) {
  const age = (Date.now() - fs.statSync(OUT).mtimeMs) / 864e5;
  const old = (fs.readFileSync(OUT, 'utf8').match(/"updated":"([^"]+)"/) || [])[1];
  const ageU = old ? (Date.now() - Date.parse(old)) / 864e5 : age;
  if (ageU < MAX_AGE) { console.log(`PPI: data/ppi.js is ${ageU.toFixed(1)} days old, skipping (use --force)`); process.exit(0); }
}

const ids = [...new Set(Object.values(GROUPS).flatMap(g => g.ids))];
let raw;
if (FIXTURE) raw = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')).series;
else {
  console.log(`PPI: fetching ${ids.length} series from BLS`);
  raw = (await fromBls(ids)) || {};
  for (const id of ids) if (!raw[id] || Object.keys(raw[id]).length < 12) {
    console.log(`  ${id}: not from BLS, trying FRED`);
    const f = await fromFred(id); if (f) raw[id] = f;
  }
}
const series = {}, groups = {};
for (const [g, def] of Object.entries(GROUPS)) {
  const id = def.ids.find(i => raw[i] && Object.keys(raw[i]).length >= 12);
  if (!id) { console.log(`  ${g}: no data for ${def.ids.join('/')}`); continue; }
  groups[g] = id;
  if (!series[id]) {
    const ks = Object.keys(raw[id]).sort();
    // Compact: first month + array of values (null for gaps).
    const vals = [], [y0, m0] = ks[0].split('-').map(Number), [y9, m9] = ks.at(-1).split('-').map(Number);
    for (let y = y0, m = m0; y < y9 || (y === y9 && m <= m9); m === 12 ? (y++, m = 1) : m++) vals.push(raw[id][`${y}-${String(m).padStart(2, '0')}`] ?? null);
    series[id] = { name: Object.values(GROUPS).find(x => x.ids[0] === id)?.name || def.name, from: ks[0], v: vals };
  }
}
if (!groups.all && !Object.keys(groups).length) { console.log('PPI: no series fetched, keeping the old file'); process.exit(0); }
const map = {};
for (const [k, g] of Object.entries(MAP)) if (groups[g]) map[String(k).padStart(k < 100 ? 2 : 4, '0')] = groups[g];
const out = { updated: new Date().toISOString(), def: groups.all || Object.values(groups)[0], map, series };
fs.writeFileSync(OUT, `window.PPI=${JSON.stringify(out)};\n`);
const last = Object.values(series).map(s => { const [y, m] = s.from.split('-').map(Number), n = y * 12 + m - 1 + s.v.length - 1; return `${Math.floor(n / 12)}-${String(n % 12 + 1).padStart(2, '0')}`; }).sort().pop();
console.log(`PPI: wrote ${OUT}: ${Object.keys(series).length} series, latest month ${last}`);
