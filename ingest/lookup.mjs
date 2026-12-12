#!/usr/bin/env node
// BidPilot on-demand lookup: one solicitation or NSN, open or closed.
//
//   node ingest/lookup.mjs --q SPE7L125T04H3
//   node ingest/lookup.mjs --q 5340-01-665-9391
//
// Writes data/lookup/<KEY>.json with:
//   status per solicitation (DIBBS NSN search), the RFQ PDF itself (base64, so the site can
//   read requirements with the same reader as "Read RFQ"), procurement history from the PDF,
//   and recent award records for the NSN. Every part is best-effort; failures are listed in errors.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { get } from './fetch.mjs';
import { parseHistory } from './history.mjs';
import { parseAwardPage, parseLines } from './awards.mjs';

const DIBBS = 'https://www.dibbs.bsm.dla.mil';
const FILES = 'https://dibbs2.bsm.dla.mil';
const DIR = path.resolve('data/lookup');
const KEEP = 40;            // newest lookups kept in the repo
const MAX_SOLS = 4;         // PDFs fetched for an NSN lookup
const MAX_PDF = 4e6;        // skip giant PDFs
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const args = process.argv.slice(2);
const rawQ = args[args.indexOf('--q') + 1] || '';
export const normQ = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const SOL_ONLY = /^SP[A-Z0-9]{4}\d{2}[A-Z][A-Z0-9]{4}$/;
const NSN_ONLY = /^\d{13}$/;

function pdfText(buf) {
  const f = path.join(os.tmpdir(), `lk-${process.pid}-${Date.now()}.pdf`);
  try { fs.writeFileSync(f, buf); return execFileSync('pdftotext', ['-q', '-layout', f, '-'], { encoding: 'latin1', maxBuffer: 50e6, stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { return ''; } finally { fs.rmSync(f, { force: true }); }
}

async function fetchPdf(sol) {
  // Newest amendment first, then the base file.
  for (const suf of ['-3', '-2', '-1', '']) {
    const name = `${sol}${suf}.PDF`;
    try {
      const buf = await get(`${FILES}/Downloads/RFQ/${sol.slice(-1)}/${name}`, true);
      if (buf && buf.length > 500 && buf.subarray(0, 4).toString() === '%PDF') return { name, buf };
    } catch {}
  }
  return null;
}

const nsnFromText = (t) => {
  const a = t.match(/\b(\d{4})-(\d{2})-(\d{3})-(\d{4})\b/); if (a) return a.slice(1).join('');
  const b = t.match(/NSN\/FSC:\s*(\d{9})\s*\/\s*(\d{4})/i); if (b) return b[2] + b[1];
  return '';
};

// DIBBS RFQ NSN page (public view): nomenclature, AMSC, approved sources, and the solicitations
// DIBBS still lists for the NSN (PR, qty, issue, return-by). A listed solicitation is still active.
const txt = (h) => h.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
const usIso = (s) => { const m = (s || '').match(/(\d{2})-(\d{2})-(\d{4})/); return m ? `${m[3]}-${m[1]}-${m[2]}` : ''; };
export function parseNsnPage(html) {
  const out = { nom: '', amsc: '', as: [], sols: [] };
  const t = txt(html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' '));
  out.nom = (t.match(/Nomenclature:\s*(.+?)\s+AMSC:/) || [])[1] || '';
  out.amsc = (t.match(/AMSC:\s*([A-Z0-9])\b/) || [])[1] || '';
  let inSol = false;
  for (const chunk of html.split(/<tr[\s>]/i).slice(1)) {
    const tds = [...chunk.split(/<\/tr>/i)[0].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => txt(m[1]));
    if (!tds.length) continue;
    if (/^Solicitation #/.test(tds[0])) { inSol = true; continue; }
    const s = tds[0].replace(/-/g, '');
    if (/^SP[A-Z0-9]{4}\d{2}[A-Z][A-Z0-9]{4}$/.test(s)) {
      const dates = tds.filter((x) => /^\d{2}-\d{2}-\d{4}$/.test(x));
      const pr = tds.find((x) => /^\d{10}$/.test(x)) || '';
      const qty = tds.slice(tds.indexOf(pr) + 1).find((x) => /^\d+$/.test(x));
      if (!out.sols.find((x) => x.sol === s)) out.sols.push({ sol: s, pr, qty: qty ? +qty : null, issue: usIso(dates[0]), ret: usIso(dates[1]) });
    } else if (!inSol && /^[0-9A-Z]{5}$/.test(tds[0]) && tds.length >= 2 && tds[1]) {
      out.as.push([tds[0], tds[1], tds[2] || '']);
    }
  }
  if (!out.sols.length) for (const m of t.matchAll(/\b(SP[A-Z0-9]{4}\d{2}[A-Z][A-Z0-9]{4})\b.*?\b(\d{10})\s+(\d+)\s+(\d{2}-\d{2}-\d{4})\s+(\d{2}-\d{2}-\d{4})/g))
    if (!out.sols.find((x) => x.sol === m[1])) out.sols.push({ sol: m[1], pr: m[2], qty: +m[3], issue: usIso(m[4]), ret: usIso(m[5]) });
  return out;
}

async function nsnPage(nsn) {
  const u = `${DIBBS}/RFQ/RFQNsn.aspx?value=${nsn}&category=issue&Scope=all`;
  let p = parseNsnPage(await get(u));
  if (!p.sols.length) { const q = parseNsnPage(await get(u.replace('Scope=all', 'Scope='))); if (q.sols.length) p = q; }
  return p;
}

// Contract details from USAspending (public): awardee, total, mods (e.g. a cancellation) and the
// solicitation it came from. DIBBS drops old award PDFs; USAspending keeps the record.
const US = 'https://api.usaspending.gov/api/v2';
async function usPost(p, body) { const r = await fetch(US + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); if (!r.ok) throw new Error('USAspending ' + r.status); return r.json(); }
export async function contractInfo(piid) {
  const base = piid.replace(/P\d{5}$/, '');
  const j = await usPost('/search/spending_by_award/', { filters: { award_type_codes: ['A', 'B', 'C', 'D'], keywords: [base], time_period: [{ start_date: '2007-10-01', end_date: '2030-09-30' }] }, fields: ['Award ID', 'Recipient Name', 'Award Amount', 'Start Date', 'End Date', 'generated_internal_id'], limit: 5 });
  const a = (j.results || []).find((x) => x['Award ID'] === base); if (!a) return null;
  const id = a.generated_internal_id;
  const info = { piid: base, recipient: a['Recipient Name'] || '', amount: a['Award Amount'], start: a['Start Date'] || '', end: a['End Date'] || '', url: `https://www.usaspending.gov/award/${id}`, mods: [], sol: '' };
  try {
    const t = await usPost('/transactions/', { award_id: id, limit: 50, sort: 'action_date', order: 'asc' });
    info.mods = (t.results || []).map((x) => ({ mod: x.modification_number || '0', date: x.action_date || '', type: x.action_type_description || (x.modification_number === '0' ? 'Original award' : ''), amount: x.federal_action_obligation, desc: (x.description || '').trim() }));
  } catch {}
  try {
    const r = await fetch(`${US}/awards/${encodeURIComponent(id)}/`); if (r.ok) { const d = await r.json(); info.sol = (d.latest_transaction_contract_data || {}).solicitation_identifier || ''; }
  } catch {}
  return info;
}

async function awardsFor(nsn) {
  const tries = [
    `${DIBBS}/Awards/AwdRecs.aspx?Category=nsn&TypeSrch=cq&Value=${nsn}`,
    `${DIBBS}/Awards/AwdRecs.aspx?Category=nsn&TypeSrch=cq&Value=${nsn.slice(0, 4)}-${nsn.slice(4, 6)}-${nsn.slice(6, 9)}-${nsn.slice(9)}`,
  ];
  for (const u of tries) {
    try {
      const p = parseAwardPage(await get(u)); const r = p.rows.filter((x) => !x.nsn || x.nsn === nsn).slice(0, 25);
      if (!r.length) continue;
      // Quantity and unit price live only in the award PDF: read the newest ones (same parser as the daily awards job).
      for (const a of r.slice(0, 12)) {
        a.contract = String(a.contract || '').replace(/\s*(&raquo;|»).*$/, '').trim();
        if (!a.pdf) continue;
        try {
          const txt0 = pdfText(await get(a.pdf, true)); const lines = parseLines(txt0);
          if (process.env.LK_DEBUG && !lines.length) log('no price line in', a.contract, '\n' + txt0.split(/\n/).filter((l) => /\$|\bEA\b|QUANTITY|UNIT|PRICE|AMOUNT/i.test(l)).slice(0, 40).join('\n'));
          const hit = lines.find((l) => a.total == null || Math.abs(l.total - a.total) < 0.05) || lines[0];
          if (hit) { a.qty = hit.qty; a.ui = hit.ui; a.unit = hit.unit; } else a.unit = null; // null = read, no price line
        } catch (e) { log('award pdf failed', a.contract, e.message); }
      }
      for (const a of r) { a.contract = String(a.contract || '').replace(/\s*(&raquo;|»).*$/, '').trim(); if (a.unit === undefined) a.unit = null; }
      return r;
    } catch {}
  }
  return [];
}

async function main() {
  const q = normQ(rawQ);
  if (!SOL_ONLY.test(q) && !NSN_ONLY.test(q)) throw new Error(`"${rawQ}" isn't a solicitation (SPE7L125T04H3) or 13-digit NSN`);
  const out = { q, kind: SOL_ONLY.test(q) ? 'sol' : 'nsn', at: new Date().toISOString(), nsn: '', nom: '', amsc: '', as: [], sols: [], history: [], awards: [], errors: [] };
  const err = (where, e) => { out.errors.push(`${where}: ${e.message || e}`); log(where, 'failed:', e.message || e); };
  const sol = (s) => { let e = out.sols.find((x) => x.sol === s); if (!e) { e = { sol: s, status: '' }; out.sols.push(e); } return e; };

  // NSN page: what DIBBS still lists for this NSN. Listed = still active on DIBBS.
  const readNsn = async (nsn) => {
    try {
      const p = await nsnPage(nsn);
      out.nom = out.nom || p.nom; out.amsc = out.amsc || p.amsc; if (p.as.length) out.as = p.as;
      for (const x of p.sols) Object.assign(sol(x.sol), x, { status: 'Listed' });
    } catch (e) { err('NSN page', e); }
  };

  if (out.kind === 'nsn') { out.nsn = q; await readNsn(q); }
  else sol(q);

  // RFQ PDFs: the looked-up solicitation, or (NSN lookup) the newest few listed ones.
  const pdfSols = out.kind === 'sol' ? [q] : [...out.sols].sort((x, y) => (y.issue || '').localeCompare(x.issue || '')).slice(0, MAX_SOLS).map((x) => x.sol);
  let histText = '';
  for (const s of pdfSols) {
    const e = sol(s);
    try {
      const pdf = await fetchPdf(s);
      if (!pdf) { e.pdfMissing = true; continue; }
      const text = pdfText(pdf.buf);
      if (!out.nsn) out.nsn = nsnFromText(text);
      if (!histText && /Procurement History/i.test(text)) histText = text;
      e.file = pdf.name;
      if (pdf.buf.length <= MAX_PDF) e.pdf = pdf.buf.toString('base64');
      log(s, 'PDF', pdf.name, pdf.buf.length, 'bytes');
    } catch (x) { err(`${s} PDF`, x); }
  }

  if (out.nsn) {
    if (out.kind === 'sol') { await readNsn(out.nsn); if (!sol(q).status) sol(q).status = 'Not listed'; }
    if (histText) { const h = parseHistory(histText).get(out.nsn); if (h) out.history = h; }
    out.contracts = {};
    for (const h of out.history.slice(0, 12)) {
      const base = h[1].replace(/P\d{5}$/, ''); if (out.contracts[base]) continue;
      try { const c = await contractInfo(h[1]); if (c) out.contracts[base] = c; } catch (e) { err(`contract ${base}`, e); }
    }
    try { out.awards = await awardsFor(out.nsn); } catch (e) { err('awards', e); }
  } else if (out.kind === 'sol') out.errors.push('could not find the NSN (RFQ PDF not available)');
  // Looked-up solicitation first, then listed ones newest first.
  out.sols.sort((x, y) => (y.sol === q) - (x.sol === q) || (y.status === 'Listed') - (x.status === 'Listed') || (y.issue || '').localeCompare(x.issue || ''));

  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(path.join(DIR, `${q}.json`), JSON.stringify(out));
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).map((f) => [f, fs.statSync(path.join(DIR, f)).mtimeMs]).sort((a, b) => b[1] - a[1]);
  for (const [f] of files.slice(KEEP)) fs.rmSync(path.join(DIR, f));
  log(`wrote ${q}.json: nsn ${out.nsn || '?'}, ${out.sols.length} solicitations, ${out.history.length} history rows, ${out.awards.length} awards (${out.awards.filter((a) => a.unit > 0).map((a) => `${a.qty} ${a.ui} @ $${a.unit}`).join(", ") || "no prices read"}), ${out.errors.length} errors`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => {
  // Still write a result so the site can show the reason instead of waiting forever.
  try { const q = normQ(rawQ) || 'BAD'; fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(path.join(DIR, `${q}.json`), JSON.stringify({ q, at: new Date().toISOString(), sols: [], history: [], awards: [], errors: [e.message] })); } catch {}
  console.error(e); process.exit(0);
});
