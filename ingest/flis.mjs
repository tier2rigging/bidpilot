#!/usr/bin/env node
// BidPilot NSN data builder: turns DLA's monthly PUB LOG (FLIS) CSV zips into small
// gzip files that the app looks up one at a time (about 30-60 KB per lookup).
//
//   node --max-old-space-size=8192 ingest/flis.mjs --in <folder with the zips or CSVs> --out <folder>
//
// Inputs (from https://www.dla.mil/Information-Operations/FLIS-Data-Electronic-Reading-Room/):
//   IDENTIFICATION.zip  P_FLIS_NSN, V_FLIS_IDENTIFICATION, V_FLIS_CANCELLED_NIIN, P_HELP
//   REFERENCE.zip       V_FLIS_PART
//   MANAGEMENT.zip      V_FLIS_MANAGEMENT, V_FLIS_PHRASE
//   CAGE.zip            P_CAGE, V_CAGE_ADDRESS
//
// Output (<out>/):
//   manifest.json       release date, counts, data folder (v) and the first key of every chunk
//   <v>/i/<n>.gz            items by NIIN:      NIIN \t {json}
//   <v>/p/<n>.gz            part numbers:       KEY \t PART_NUMBER \t CAGE \t NIIN   (KEY = letters+digits only)
//   <v>/c/<n>.gz            CAGE companies:     CAGE \t status \t company \t street \t city \t state \t zip \t country
//   <v>/help.json           meanings of the codes the app shows (AAC, CIIC, RNCC, ...)
//
// Needs: node 20+, unzip, GNU sort.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { execFileSync, spawn } from 'node:child_process';

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const IN = path.resolve(arg('in', 'flis-in'));
const OUT = path.resolve(arg('out', 'flis-out'));
const TMP = path.resolve(arg('tmp', path.join(OUT, '..', 'flis-tmp')));
const CHUNK = Number(arg('chunk', 384 * 1024));   // raw bytes per chunk before gzip
const MAX_PARTS = 60, MAX_MGMT = 16, MAX_PHRASES = 24;

const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);

// ---------- find / unzip the CSVs ----------
const NEED = {
  P_FLIS_NSN: 'IDENTIFICATION', V_FLIS_IDENTIFICATION: 'IDENTIFICATION', V_FLIS_CANCELLED_NIIN: 'IDENTIFICATION', P_HELP: 'IDENTIFICATION',
  V_FLIS_PART: 'REFERENCE', V_FLIS_MANAGEMENT: 'MANAGEMENT', V_FLIS_PHRASE: 'MANAGEMENT', P_CAGE: 'CAGE', V_CAGE_ADDRESS: 'CAGE',
};
fs.mkdirSync(TMP, { recursive: true });
const csv = {};
for (const [t, zipName] of Object.entries(NEED)) {
  const direct = [path.join(IN, t + '.CSV'), path.join(IN, t + '.csv')].find(fs.existsSync);
  if (direct) { csv[t] = direct; continue; }
  const zip = fs.readdirSync(IN).find(f => f.toUpperCase() === zipName + '.ZIP');
  if (!zip) throw new Error(`Missing ${zipName}.zip (or ${t}.CSV) in ${IN}`);
  const dest = path.join(TMP, t + '.CSV');
  if (!fs.existsSync(dest)) { log('unzip', zip, t); execFileSync('unzip', ['-oq', path.join(IN, zip), t + '.CSV', '-d', TMP]); }
  csv[t] = dest;
}
// Release date = newest CSV timestamp inside the zips (DLA posts on the 1st business day of the month).
const release = arg('release', new Date(Math.max(...Object.values(csv).map(f => fs.statSync(f).mtimeMs))).toISOString().slice(0, 10));
// Each build gets its own folder, so browsers never mix chunks from two months.
const V = 'd' + release.replace(/-/g, '') + '-' + Date.now().toString(36);
const DATA = path.join(OUT, V);

// ---------- CSV helpers ----------
// DLA's CSVs: every field quoted, "" for a quote inside a field, one record per line.
function split(line) {
  if (line.length < 2) return [];
  const s = line.endsWith('\r') ? line.slice(0, -1) : line;
  return s.slice(1, -1).split('","').map(v => v.includes('""') ? v.replace(/""/g, '"') : v);
}
async function* rows(file) {
  const rl = readline.createInterface({ input: fs.createReadStream(file, { highWaterMark: 1 << 20 }), crlfDelay: Infinity });
  let head = true;
  for await (const line of rl) { if (head) { head = false; continue; } if (line) yield split(line); }
}
// A sorted stream we can "take all rows with key K" from (key = column 0).
function cursor(file) {
  const it = rows(file)[Symbol.asyncIterator]();
  let cur = null, done = false;
  return {
    async init() { const r = await it.next(); done = r.done; cur = r.value; return this; },
    async take(k) {
      const out = [];
      while (!done && cur[0] < k) { const r = await it.next(); done = r.done; cur = r.value; }
      while (!done && cur[0] === k) { out.push(cur); const r = await it.next(); done = r.done; cur = r.value; }
      return out;
    },
  };
}

// ---------- chunk writer ----------
function chunker(dir) {
  fs.mkdirSync(path.join(DATA, dir), { recursive: true });
  const keys = []; let buf = [], size = 0, n = 0, bytes = 0;
  const flush = () => {
    if (!buf.length) return;
    const gz = zlib.gzipSync(buf.join('\n') + '\n', { level: 9 });
    fs.writeFileSync(path.join(DATA, dir, `${keys.length - 1}.gz`), gz);
    bytes += gz.length; buf = []; size = 0;
  };
  return {
    add(key, line) {
      // never split one key across two chunks
      if (size >= CHUNK && key !== this.last) flush();
      if (!buf.length) keys.push(key);
      buf.push(line); size += line.length + 1; n++; this.last = key;
    },
    end() { flush(); return { keys, n, bytes }; },
  };
}
const clean = o => { for (const k in o) if (o[k] === '' || o[k] == null || (Array.isArray(o[k]) && !o[k].length)) delete o[k]; return o; };
const price = s => { const v = parseFloat(s); return Number.isFinite(v) ? Math.round(v * 100) / 100 : ''; };

// ---------- 1. CAGE companies ----------
log('CAGE');
const cageName = new Map();       // CAGE -> company (for part rows)
const cageStatus = new Map();
for await (const r of rows(csv.P_CAGE)) { cageName.set(r[0], r[2]); cageStatus.set(r[0], r[1]); }
const cw = chunker('c');
for await (const r of rows(csv.V_CAGE_ADDRESS)) {
  const [cage, name, a1, a2, a3, city, st, zip, ctry] = r;
  if (!cageName.get(cage) && name) cageName.set(cage, name);
  const street = [a1, a2, a3].filter(x => x && x !== 'UNKNOWN').join(', ');
  cw.add(cage, [cage, cageStatus.get(cage) || '', name || cageName.get(cage) || '', street, city, st, zip, ctry].join('\t'));
}
const C = cw.end();
cageStatus.clear();
log('CAGE chunks', C.keys.length, 'rows', C.n, 'MB', (C.bytes / 1e6).toFixed(1));

// ---------- 2. Cancelled / replaced NIINs ----------
log('cancelled NIINs');
const was = new Map(), replacedBy = new Map();
for await (const r of rows(csv.V_FLIS_CANCELLED_NIIN)) {
  const [niin, fsc, old, stat, eff] = r;
  if (!old || old === niin) continue;
  if (!was.has(niin)) was.set(niin, []);
  was.get(niin).push(old);
  if (!replacedBy.has(old)) replacedBy.set(old, { to: niin, fsc, stat, eff });
}

// ---------- 3. Items: P_FLIS_NSN sorted by NIIN, joined with the other NIIN-sorted tables ----------
const nsnSorted = path.join(TMP, 'P_FLIS_NSN.sorted');
if (!fs.existsSync(nsnSorted)) {
  log('sort P_FLIS_NSN by NIIN');
  // Field 2 is the 9-digit NIIN in quotes; field 1 (FSC) never contains a comma.
  await new Promise((res, rej) => {
    const p = spawn('sh', ['-c', `tail -n +2 "${csv.P_FLIS_NSN}" | LC_ALL=C sort -t, -k2,2 -S 3G -T "${TMP}" > "${nsnSorted}.part" && mv "${nsnSorted}.part" "${nsnSorted}"`], { stdio: 'inherit' });
    p.on('exit', c => c ? rej(new Error('sort failed ' + c)) : res());
  });
}
log('items');
const ident = await cursor(csv.V_FLIS_IDENTIFICATION).init();
const parts = await cursor(csv.V_FLIS_PART).init();
const mgmt = await cursor(csv.V_FLIS_MANAGEMENT).init();
const phr = await cursor(csv.V_FLIS_PHRASE).init();
const iw = chunker('i');
const partsTsv = fs.createWriteStream(path.join(TMP, 'parts.tsv'), { highWaterMark: 1 << 20 });
const writeP = s => partsTsv.write(s) || new Promise(r => partsTsv.once('drain', r));
const stubs = [...replacedBy.keys()].sort(); let si = 0;
let items = 0, named = 0, skipped = 0;

async function emitStub(niin) {
  const r = replacedBy.get(niin);
  iw.add(niin, niin + '\t' + JSON.stringify(clean({ f: r.fsc, x: r.to, xs: r.stat, xd: r.eff })));
}
const nsnRl = readline.createInterface({ input: fs.createReadStream(nsnSorted, { highWaterMark: 1 << 20 }), crlfDelay: Infinity });
let prevNiin = '';
for await (const line of nsnRl) {
  const [fsc, niin, inc, name, sos, endItem] = split(line);
  if (niin === prevNiin) continue; prevNiin = niin;
  while (si < stubs.length && stubs[si] < niin) await emitStub(stubs[si++]);
  if (si < stubs.length && stubs[si] === niin) si++;   // a real record wins over a stub

  const it = { n: name, f: fsc, inc, sos, end: endItem };
  const [id] = await ident.take(niin);
  if (id) Object.assign(it, { cr: id[3], ii: id[4], dm: id[5], dmi: id[6], asg: id[7], pm: id[8], adp: id[9], hm: id[10], esd: id[11], hcc: id[12], sb: id[13], enac: id[14], iuid: id[15], lsos: id[16], fm: id[17] });

  const pr = await parts.take(niin);
  if (pr.length) {
    // Best first: RNVC 2 (exact identification) and active CAGEs, then the rest.
    const rank = p => (p[5] === '2' ? 0 : p[5] === '1' ? 1 : 2) + (p[3] === 'A' ? 0 : 3);
    pr.sort((a, b) => rank(a) - rank(b));
    it.p = pr.slice(0, MAX_PARTS).map(p => [p[1], p[2], p[3], p[4], p[5], p[6], (cageName.get(p[2]) || '').slice(0, 48)]);
    if (pr.length > MAX_PARTS) it.pc = pr.length;
    for (const p of pr) {
      const key = p[1].toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (key) await writeP(`${key}\t${p[1].replace(/\t/g, ' ')}\t${p[2]}\t${niin}\n`);
    }
  }

  const mr = await mgmt.take(niin);
  if (mr.length) {
    const seen = new Set(), m = [];
    for (const r of mr) {
      const row = [r[2], r[3], r[4], r[6], price(r[10]), r[11], r[12], r[13], r[17], r[1], r[14], r[15]];
      const k = row.join('|'); if (seen.has(k)) continue; seen.add(k); m.push(row);
    }
    it.m = m.slice(0, MAX_MGMT);
  }
  const ph = await phr.take(niin);
  if (ph.length) {
    const seen = new Set(), out = [];
    for (const r of ph) { const k = r[1] + r[3] + r[4]; if (seen.has(k)) continue; seen.add(k); out.push([r[1], r[3], r[4]]); }
    it.ph = out.slice(0, MAX_PHRASES);
  }
  if (was.has(niin)) it.was = was.get(niin);
  // About 9M NIINs are bare placeholders (item name UNKNOWN, no part numbers, no management data): leave them out.
  if ((!name || name === 'UNKNOWN') && !it.p && !it.m && !it.ph && !it.was && !replacedBy.has(niin)) { skipped++; continue; }
  if (replacedBy.has(niin)) { const r = replacedBy.get(niin); Object.assign(it, { x: r.to, xs: r.stat, xd: r.eff }); }
  iw.add(niin, niin + '\t' + JSON.stringify(clean(it)));
  items++; if (name && name !== 'UNKNOWN') named++;
  if (items % 2e6 === 0) log('items', items);
}
while (si < stubs.length) await emitStub(stubs[si++]);
const I = iw.end();
await new Promise(r => partsTsv.end(r));
log('item chunks', I.keys.length, 'rows', I.n, 'MB', (I.bytes / 1e6).toFixed(1));

// ---------- 4. Part-number index ----------
log('sort part numbers');
const pSorted = path.join(TMP, 'parts.sorted');
await new Promise((res, rej) => {
  const p = spawn('sh', ['-c', `LC_ALL=C sort -t "$(printf '\\t')" -k1,1 -k3,3 -k4,4 -u -S 3G -T "${TMP}" "${path.join(TMP, 'parts.tsv')}" > "${pSorted}"`], { stdio: 'inherit' });
  p.on('exit', c => c ? rej(new Error('sort failed ' + c)) : res());
});
const pw = chunker('p');
const pRl = readline.createInterface({ input: fs.createReadStream(pSorted, { highWaterMark: 1 << 20 }), crlfDelay: Infinity });
for await (const line of pRl) { if (line) pw.add(line.slice(0, line.indexOf('\t')), line); }
const P = pw.end();
log('part chunks', P.keys.length, 'rows', P.n, 'MB', (P.bytes / 1e6).toFixed(1));

// ---------- 5. Code meanings ----------
const WANT = /^(AAC|CIIC|RNCC|RNVC|DAC|SLC|MOE|DMIL|HMIC|PMIC|ESD|CRIT|ADP|USC|II|ENAC|CAGE_STATUS|CAGE STATUS|SOS|REP_REC|RRC|PHRS|IUID|SOSM|UI|HCC):/;
const help = {};
for await (const r of rows(csv.P_HELP)) if (WANT.test(r[0])) help[r[0]] = r[1];
fs.writeFileSync(path.join(DATA, 'help.json'), JSON.stringify(help));

// ---------- manifest ----------
const manifest = {
  release, v: V, built: new Date().toISOString(),
  counts: { nsn: items, named, placeholders: skipped, cancelled: replacedBy.size, parts: P.n, cages: C.n },
  bytes: I.bytes + P.bytes + C.bytes,
  i: I.keys, p: P.keys, c: C.keys,
};
fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest));
log('done', manifest.counts, 'total MB', (manifest.bytes / 1e6).toFixed(0));
