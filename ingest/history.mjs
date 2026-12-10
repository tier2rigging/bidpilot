#!/usr/bin/env node
// BidPilot: procurement history from the RFQ PDFs.
// Every DLA RFQ PDF has a "Procurement History for NSN/FSC" table (CAGE, contract, qty,
// unit cost, award date). This reads it for each open RFQ and keeps it permanently, so
// BidPilot knows the last procurement for an NSN even years back.
//
//   node ingest/history.mjs --minutes 40
//
// Fast path: DIBBS's daily "ca" zip (all of the day's RFQ PDFs in one download).
// Fallback: download RFQ PDFs one at a time for open RFQs not read yet, within the time budget.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { get } from './fetch.mjs';

const DIBBS = 'https://www.dibbs.bsm.dla.mil';
const FILES = 'https://dibbs2.bsm.dla.mil';
const args = process.argv.slice(2);
const MINUTES = +(args[args.indexOf('--minutes') + 1] || 0) || 40;
const DAYS = +(args[args.indexOf('--days') + 1] || 0) || 7;
// --only SOL1,SOL2: read just these solicitations (skips the daily zip), e.g. to re-read a few by hand.
const ONLY = args.includes('--only') ? new Set(String(args[args.indexOf('--only') + 1] || '').toUpperCase().split(',').filter(Boolean)) : null;
const DIR = path.resolve('data/hist');
const DONE_FILE = path.resolve('data/hist-done.json');
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const t0 = Date.now();
const left = () => MINUTES * 60e3 - (Date.now() - t0);

// ---------- parser ----------
// Rows look like:  2U435    SPE4A627V0601           1.000     107.00000   20261015   N
export function parseHistory(text) {
  const out = new Map(); // nsn -> rows
  const parts = text.split(/Procurement History for NSN\/FSC:\s*/i).slice(1);
  for (const part of parts) {
    const h = part.match(/^(\d{9})\s*\/\s*(\d{4})/);
    if (!h) continue;
    const nsn = h[2] + h[1];
    const rows = out.get(nsn) || [];
    for (const line of part.split(/\r?\n/).slice(1, 80)) {
      if (/Procurement History/i.test(line)) break;
      const m = line.match(/^\s*([0-9A-Z]{5})\s+([0-9A-Z]{8,25})\s+([\d,]+(?:\.\d+)?)\s+([\d,]+(?:\.\d+)?)\s+(\d{8})\s+([YN])?\s*$/);
      if (!m) continue;
      const d = m[5];
      rows.push([m[1], m[2], +m[3].replace(/,/g, ''), +m[4].replace(/,/g, ''), `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`, m[6] || '']);
    }
    out.set(nsn, rows);
  }
  return out;
}

// Requirement codes printed in the RFQ ("RD003, COVERED DEFENSE INFORMATION..." / "RQ032: EXPORT CONTROL...").
export function parseReqCodes(text) {
  const out = new Set();
  for (const m of text.matchAll(/^\s*([RI][A-Z]\d{3})\s*[:,]/gm)) if (m[1] !== 'RA001') out.add(m[1]);
  return [...out].sort();
}
const REQ_FILE = path.resolve('data/reqcodes.js');
function loadReq() { try { const t = fs.readFileSync(REQ_FILE, 'utf8'); return JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)).s || {}; } catch { return {}; } }

// ---------- full requirements sheets (packaging, shipping, inspection, quality) ----------
// Read with the same pdf.js + rfqreader.js the app's "Read RFQ PDF" button uses, so results match.
// Stored outside main (orphan branch req-data, checked out at REQ_DIR) in shards by the last 2 characters
// of the solicitation; the RFQ drawer fetches one shard from raw.githubusercontent.com.
const REQ_DIR = path.resolve(process.env.REQ_DIR || 'reqdata');
const require = createRequire(import.meta.url);
let RfqReader = null, pdfjs = null;
try {
  RfqReader = require('../rfqreader.js');
  pdfjs = require('../vendor/pdf.min.js');
  pdfjs.GlobalWorkerOptions.workerSrc = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../vendor/pdf.worker.min.js');
} catch (e) { console.log('requirements reader unavailable:', e.message); }
const reqShard = (sol) => sol.slice(-2).toUpperCase().replace(/[^0-9A-Z]/g, '_');
function loadSheets() {
  const m = new Map(), d = path.join(REQ_DIR, 's');
  if (!fs.existsSync(d)) return m;
  for (const f of fs.readdirSync(d)) if (f.endsWith('.json')) { try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(path.join(d, f), 'utf8')))) m.set(k, v); } catch {} }
  return m;
}
function saveSheets(sheets, openSols) {
  const d = path.join(REQ_DIR, 's');
  fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true });
  const by = {};
  for (const [sol, v] of sheets) if (openSols.has(sol)) (by[reqShard(sol)] = by[reqShard(sol)] || {})[sol] = v;
  let n = 0;
  for (const [k, obj] of Object.entries(by)) { fs.writeFileSync(path.join(d, `${k}.json`), JSON.stringify(obj)); n += Object.keys(obj).length; }
  fs.writeFileSync(path.join(REQ_DIR, 'index.json'), JSON.stringify({ updated: new Date().toISOString(), n }));
  return n;
}
async function readSheet(file, name) {
  if (!RfqReader || !pdfjs) return null;
  try {
    const lines = await RfqReader.pdfToLines(pdfjs, new Uint8Array(fs.readFileSync(file)));
    const o = RfqReader.pack(RfqReader.parse(lines));
    o.f = name; o.r = new Date().toISOString().slice(0, 10);
    return o;
  } catch { return { f: name, r: new Date().toISOString().slice(0, 10), i: [], e: 1 }; }   // keep a marker so it isn't retried every run
}

function pdfText(file) {
  try { return execFileSync('pdftotext', ['-q', '-layout', file, '-'], { encoding: 'latin1', maxBuffer: 50e6, stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { return ''; }
}

// ---------- storage ----------
const shard = (nsn) => (/^\d{13}$/.test(nsn) ? nsn.slice(0, 4) : 'other');
function loadAll() {
  const m = new Map();
  if (!fs.existsSync(DIR)) return m;
  for (const f of fs.readdirSync(DIR)) {
    if (!f.endsWith('.js')) continue;
    const t = fs.readFileSync(path.join(DIR, f), 'utf8');
    try { for (const [k, v] of Object.entries(JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)))) m.set(k, v); } catch {}
  }
  return m;
}
function merge(map, nsn, rows) {
  const have = map.get(nsn) || [];
  const seen = new Set(have.map((r) => `${r[1]}|${r[4]}|${r[2]}`));
  for (const r of rows) { const k = `${r[1]}|${r[4]}|${r[2]}`; if (!seen.has(k)) { have.push(r); seen.add(k); } }
  have.sort((a, b) => b[4].localeCompare(a[4]));
  map.set(nsn, have);
}
function saveAll(map, openNsn) {
  fs.mkdirSync(DIR, { recursive: true });
  const by = {};
  for (const [nsn, rows] of map) (by[shard(nsn)] = by[shard(nsn)] || {})[nsn] = rows;
  for (const [s, obj] of Object.entries(by)) fs.writeFileSync(path.join(DIR, `${s}.js`), `window.HIST_LOAD&&HIST_LOAD(${JSON.stringify(s)},${JSON.stringify(obj)});\n`);
  // Summary for open NSNs: [lastDate, lastUnit, lastCage, count, sameWinnerLast3, distinctCages]
  const n = {};
  for (const nsn of openNsn) {
    const rows = map.get(nsn);
    if (!rows) continue;
    if (!rows.length) { n[nsn] = ['', null, '', 0, 0, 0]; continue; }
    const l3 = rows.slice(0, 3).map((r) => r[0]);
    n[nsn] = [rows[0][4], rows[0][3], rows[0][0], rows.length, l3.length === 3 && l3.every((c) => c === l3[0]) ? 1 : 0, new Set(rows.map((r) => r[0])).size];
  }
  fs.writeFileSync('data/hist-summary.js', 'window.HIST_SUMMARY=' + JSON.stringify({ updated: new Date().toISOString(), n }) + ';\n');
  return Object.keys(n).length;
}

// ---------- main ----------
async function main() {
  const t = fs.readFileSync('data/rfqs.js', 'utf8');
  const rfq = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
  const bySol = new Map(); // sol -> {file, nsns:Set}
  for (const r of rfq.rows) {
    const e = bySol.get(r[0]) || { file: r[14], nsns: new Set() };
    e.nsns.add(r[1]); bySol.set(r[0], e);
  }
  // Past-due RFQs that DIBBS still shows Open (data/pastdue.js) get their history read too, after today's open ones.
  const pastDue = new Set();
  try {
    const pt = fs.readFileSync('data/pastdue.js', 'utf8');
    for (const r of JSON.parse(pt.slice(pt.indexOf('{'), pt.lastIndexOf('}') + 1)).rows || []) {
      if (!bySol.has(r[0])) { bySol.set(r[0], { file: r[14], nsns: new Set() }); pastDue.add(r[0]); }
      bySol.get(r[0]).nsns.add(r[1]);
      rfq.rows.push(r);
    }
  } catch {}
  const openNsn = new Set(rfq.rows.map((r) => r[1]));
  const map = loadAll();
  let done = { sols: [], days: [] };
  try { done = JSON.parse(fs.readFileSync(DONE_FILE, 'utf8')); } catch {}
  const doneSols = new Set(done.sols || []), doneDays = new Set(done.days || []);
  let hasPdftotext = true;
  try { execFileSync('pdftotext', ['-v'], { stdio: 'ignore' }); } catch { hasPdftotext = false; }
  if (!hasPdftotext) { log('pdftotext not installed; skipping'); return; }

  const req = loadReq();   // sol -> "RD003,RP001,…" (requirement codes from the PDF)
  const sheets = loadSheets();
  log(`requirements sheets on hand: ${sheets.size}`);
  const absorb = async (sol, file, name) => {
    const text = pdfText(file);
    const sh = await readSheet(file, name || path.basename(file)); if (sh) sheets.set(sol, sh);
    if (text) req[sol] = parseReqCodes(text).join(',');
    for (const [nsn, rows] of parseHistory(text)) merge(map, nsn, rows);
    // An RFQ PDF with no history table still counts as read: record empty history for its NSNs.
    const e = bySol.get(sol);
    if (e) for (const nsn of e.nsns) if (!map.has(nsn)) map.set(nsn, []);
    doneSols.add(sol);
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hist-'));

  // Fast path: the day's "ca" zip of all RFQ PDFs.
  if (!ONLY) try {
    const list = await get(`${DIBBS}/RFQ/RFQDates.aspx?category=recent`);
    const ca = [...list.matchAll(/href=["']([^"']*\/ca(\d{6})\.zip)["']/gi)].map((m) => ({ url: new URL(m[1], DIBBS).href, day: m[2] }))
      .sort((a, b) => b.day.localeCompare(a.day)).slice(0, DAYS);
    for (const { url, day } of ca) {
      if (doneDays.has(day)) continue;
      if (left() < MINUTES * 60e3 * 0.4) break;
      try {
        const zf = path.join(tmp, `ca${day}.zip`), xd = path.join(tmp, `ca${day}`);
        fs.writeFileSync(zf, await get(url, true));
        fs.mkdirSync(xd, { recursive: true });
        execFileSync('unzip', ['-o', '-q', zf, '-d', xd], { stdio: 'ignore' });
        let n = 0;
        const pdfs = [];
        const walk = (d) => { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) walk(p); else if (/\.pdf$/i.test(f)) pdfs.push([f, p]); } };
        walk(xd);
        for (const [f, p] of pdfs) { await absorb(f.replace(/\.pdf$/i, '').toUpperCase(), p, f.toUpperCase()); n++; }
        fs.rmSync(xd, { recursive: true, force: true }); fs.rmSync(zf, { force: true });
        if (n) doneDays.add(day);
        log(`ca${day}.zip: ${n} RFQ PDFs read`);
      } catch (e) { log(`ca${day}.zip skipped: ${e.message}`); }
    }
  } catch (e) { log('ca zip list failed:', e.message); }

  // Fallback: open RFQs not read yet, soonest-closing first, one PDF at a time.
  const todo = [...bySol.entries()].filter(([sol]) => ONLY ? ONLY.has(sol) : !doneSols.has(sol) || !(sol in req) || (RfqReader && !sheets.has(sol)));   // also re-read PDFs read before codes / requirement sheets were collected
  const closing = new Map(rfq.rows.map((r) => [r[0], r[8] || '']));
  // Today's open RFQs first (soonest closing), then past-due ones still open (newest first).
  todo.sort((a, b) => (pastDue.has(a[0]) - pastDue.has(b[0])) || (pastDue.has(a[0]) ? (closing.get(b[0]) || '').localeCompare(closing.get(a[0]) || '') : (closing.get(a[0]) || '').localeCompare(closing.get(b[0]) || '')));
  log(`${todo.length} RFQ PDFs to read (${[...pastDue].filter((s) => !doneSols.has(s)).length} of them past-due but still open)`);
  let n = 0;
  for (const [sol, e] of todo) {
    if (left() < 60e3) break;
    const name = (e.file || `${sol}.pdf`).toUpperCase();
    try {
      const f = path.join(tmp, name);
      fs.writeFileSync(f, await get(`${FILES}/Downloads/RFQ/${sol.slice(-1)}/${name}`, true));
      await absorb(sol, f, name); fs.rmSync(f, { force: true }); n++;
      if (n % 100 === 0) { saveAll(map, openNsn); saveSheets(sheets, new Set(bySol.keys())); { const ro = {}; for (const s2 of bySol.keys()) if (s2 in req) ro[s2] = req[s2]; fs.writeFileSync(REQ_FILE, 'window.REQ_CODES=' + JSON.stringify({ updated: new Date().toISOString(), s: ro }) + ';\n'); } log(`${n} RFQ PDFs read one by one`); }
    } catch (err) { if (n < 5) log('pdf failed', sol, err.message); }
  }
  fs.rmSync(tmp, { recursive: true, force: true });

  const nSum = saveAll(map, openNsn);
  const reqOut = {}; for (const sol of bySol.keys()) if (sol in req) reqOut[sol] = req[sol];
  fs.writeFileSync(REQ_FILE, 'window.REQ_CODES=' + JSON.stringify({ updated: new Date().toISOString(), s: reqOut }) + ';\n');
  log(`requirement codes stored for ${Object.keys(reqOut).length} of ${bySol.size} RFQs`);
  if (RfqReader) log(`requirements sheets stored for ${saveSheets(sheets, new Set(bySol.keys()))} of ${bySol.size} RFQs`);
  // Keep the done list to open solicitations plus recent days.
  const openSols = new Set(bySol.keys());
  fs.writeFileSync(DONE_FILE, JSON.stringify({ sols: [...doneSols].filter((s) => openSols.has(s)), days: [...doneDays].sort().slice(-60) }));
  log(`history: ${map.size} NSNs stored, ${nSum} open NSNs covered, ${todo.length - n} open RFQs still to read`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e); process.exit(1); });
