#!/usr/bin/env node
// BidPilot: RFQs past their return-by date that DIBBS still shows as OPEN.
// DLA often leaves an RFQ open (not awarded, not cancelled) for weeks or months after the
// return-by date and keeps taking quotes. This keeps those, and only those.
//
//   node ingest/pastdue.mjs --minutes 25 [--backfill 120]
//
// Candidates: lines fetch.mjs drops when their return-by date passes (data/pastdue-queue.json),
// plus, with --backfill N, older DIBBS daily index files (tried by date, skipped if gone).
// Each candidate's status is read from DIBBS's NSN search (one page per NSN). Only lines DIBBS
// shows as "Open" go into data/pastdue.js. Shown lines are re-checked, oldest check first.

import fs from 'node:fs';
import path from 'node:path';
import { get, raw, parseIndex, unzip, parseAS, parseBatch } from './fetch.mjs';

const DIBBS = 'https://www.dibbs.bsm.dla.mil';
const args = process.argv.slice(2);
const arg = (k, d) => { const i = args.indexOf(k); return i >= 0 ? +args[i + 1] || d : d; };
const MINUTES = arg('--minutes', 25), BACKFILL = arg('--backfill', 0);
const QUEUE = path.resolve('data/pastdue-queue.json');
const OUT = path.resolve('data/pastdue.js');
const STATE = path.resolve('data/pastdue-state.json');
const MAX_TRIES = 4;          // give up on a line DIBBS never lists after this many checks
const RECHECK_DAYS = 2;       // shown lines are re-verified at least this often (time permitting)
const MAX_AGE_DAYS = 183;
const CONCURRENCY = arg('--parallel', 4);   // NSN searches in flight at once (one search took ~1 s, so 25 min only covered ~1,400 of ~35,000 NSNs)     // track past-due lines up to ~6 months after their return-by date
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const t0 = Date.now();
const left = () => MINUTES * 60e3 - (Date.now() - t0);
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const daysAgo = (iso) => Math.round((Date.parse(today) - Date.parse(iso)) / 864e5);
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const key = (r) => `${r[0]}:${r[2]}:${r[1]}`;
// Exactly the 17 RFQ fields (older lines have 16; an earlier version could leave a date in field 16).
const base17 = (r) => { const b = r.slice(0, 17); while (b.length < 17) b.push(''); if (/^\d{4}-\d{2}-\d{2}$/.test(b[16])) b[16] = ''; return b; };
const idiOf = (r) => (r.length >= 19 && /^[A-Z]$/.test(r[18] || '') ? r[18] : '');   // [18] item description indicator (D = drawing/spec item)

// ---------- DIBBS NSN search page -> {SOL: status} ----------
// Each result row has the solicitation (SPE7L1-25-T-04H3) and an RFQ/Quote Status cell
// ("Open", "Closed", "Cancelled", "Awarded"...). Item names are upper case, statuses are not,
// so matching the title-case status words avoids e.g. "WRENCH, OPEN END".
const SOL_RE = /\b(SP[A-Z0-9]{4})-?(\d{2})-?([A-Z])-?([A-Z0-9]{4})\b/;
const STATUS_RE = /\b(Open|Closed|Cancell?ed|Awarded|Expired|Suspended|Pending|Archived)\b/;
const strip = (h) => h.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
export function parseNsnSearch(html) {
  const out = new Map();
  for (const chunk of html.split(/<tr[\s>]/i).slice(1)) {
    const row = chunk.split(/<\/tr>/i)[0];
    // Real results grid: <span id="..._lblSolicitation"> and <span id="..._lblStatus"><span>Open</span>...
    const solCell = row.match(/_lblSolicitation"[^>]*>([\s\S]*?)<\/td>/i), stCell = row.match(/_lblStatus"[^>]*>([\s\S]*?)<\/td>/i);
    const text = strip(solCell ? solCell[1] : row);
    const s = text.match(SOL_RE); if (!s) continue;
    const st = (stCell ? strip(stCell[1]) : strip(row)).match(STATUS_RE);
    const sol = s[1] + s[2] + s[3] + s[4];
    if (!out.has(sol) || st) out.set(sol, st ? st[1].replace('Canceled', 'Cancelled') : '');
  }
  return out;
}

// Every line on an NSN results page, with its own status: [{sol, pr, qty, issue, ret, status}].
// The grid is an ASP.NET GridView whose element ids carry a per-row prefix (..._ctl05_lblSolicitation),
// so the page is cut at each id and the text is grouped by row prefix: this keeps every cell of a row
// together even when a cell holds a nested table. Row text looks like:
//   "6135-01-592-8698 BATTERY, NONRECHARGEABL None SPE7L7-26-T-5007 » Package View Open Quote 7017978310 QTY: 7 08-28-2026 09-08-2026"
const usIso = (s) => { const m = s.match(/^(\d{2})-(\d{2})-(\d{4})$/); return m ? `${m[3]}-${m[1]}-${m[2]}` : ''; };
export function parseNsnLines(html) {
  const groups = new Map();
  const ids = [...html.matchAll(/\sid="([^"]*?_ctl\d+_)[A-Za-z]\w*"/g)];
  for (let i = 0; i < ids.length; i++) {
    const p = ids[i][1], seg = html.slice(ids[i].index, i + 1 < ids.length ? ids[i + 1].index : Math.min(html.length, ids[i].index + 4000));
    groups.set(p, (groups.get(p) || '') + ' ' + strip('<x ' + seg.replace(/<[^>]*$/, '')));
  }
  const rowsOf = (texts) => {
  const out = [];
  for (const t of texts) {
    const s = t.match(SOL_RE); if (!s) continue;
    const after = t.slice(s.index + s[0].length);
    const st = after.match(STATUS_RE);
    const pr = after.match(/\b(\d{10})\b(?:\s*QTY\s*:\s*([\d,]+))?/i);
    const dates = [...after.matchAll(/\b(\d{2}-\d{2}-\d{4})\b/g)].map((m) => usIso(m[1])).filter(Boolean);
    out.push({ sol: s[1] + s[2] + s[3] + s[4], pr: pr ? pr[1] : '', qty: pr && pr[2] ? parseInt(pr[2].replace(/,/g, ''), 10) : null,
      issue: dates[0] || '', ret: dates[1] || '', status: st ? st[1].replace('Canceled', 'Cancelled') : '' });
  }
  return out;
  };
  const viaIds = rowsOf([...groups.values()]);
  // No GridView row ids (layout changed): fall back to table rows.
  return viaIds.length ? viaIds : rowsOf(html.split(/<tr[\s>]/i).slice(1).map((c) => strip('<tr ' + c.split(/<\/tr>/i)[0])));
}

// DIBBS's header quick search ("RFQs - NSN"), the same form a browser submits. It returns
// RfqRecs.aspx: "All RFQs where NSN/Part Numbers: ..." with an RFQ/Quote Status column.
let formPage = null; // { url, html } of the last DIBBS page, reused for the next search's form fields
function formFields(html) {
  const f = new URLSearchParams();
  for (const m of html.matchAll(/<input[^>]*type="hidden"[^>]*>/gi)) {
    const name = m[0].match(/name="([^"]*)"/)?.[1]; if (!name) continue;
    f.set(name, (m[0].match(/value="([^"]*)"/)?.[1] ?? '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'"));
  }
  const nav = html.match(/name="ctl00\$ddlNavigation"[\s\S]*?<\/select>/i)?.[0] || '';
  const navVal = (nav.match(/<option[^>]*selected[^>]*value="([^"]*)"/i) || nav.match(/<option[^>]*value="([^"]*)"[^>]*selected/i) || nav.match(/<option[^>]*value="([^"]*)"/i) || [])[1];
  if (navVal !== undefined) f.set('ctl00$ddlNavigation', navVal);
  return f;
}
export async function searchNsn(nsn) {
  if (!formPage) { const url = `${DIBBS}/RFQ/RFQDates.aspx?category=recent`; formPage = { url, html: await get(url) }; }
  const f = formFields(formPage.html);
  f.set('__EVENTTARGET', 'ctl00$butDbSearch'); f.set('__EVENTARGUMENT', '');
  f.set('ctl00$ddlGotoDB', 'rfqnsn'); f.set('ctl00$txtValue', nsn);
  const action = formPage.html.match(/<form[^>]*action="([^"]*)"/i)?.[1];
  const postUrl = action ? new URL(action.replace(/&amp;/g, '&'), formPage.url).href : formPage.url;
  await new Promise((r) => setTimeout(r, 400));
  const res = await raw(postUrl, { method: 'POST', body: f.toString().replace(/%20/g, '+'), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: formPage.url, Origin: DIBBS } });
  let html, url = postUrl;
  if (res.status >= 300 && res.status < 400 && res.headers.location) { url = new URL(res.headers.location, postUrl).href; html = await get(url); }
  else { html = res.body.toString('latin1'); if (res.status >= 400) { formPage = null; throw new Error(`HTTP ${res.status}`); } }
  if (/name="butAgree"|Request Rejected/i.test(html)) { formPage = null; throw new Error('consent or WAF page instead of results'); }
  if (/__VIEWSTATE/.test(html)) formPage = { url, html }; else formPage = null;
  return html;
}

// One NSN's results page. The plain GET link (the one DIBBS's own result pages use) first; if it shows
// no RFQ rows and doesn't say "no records", the header quick-search form as before.
export async function nsnPage(nsn) {
  const html = await get(`${DIBBS}/rfq/RFQRecs.aspx?scope=all&sort=nsn&sort2=nsn&TypeSrch=cq&category=nsn&value=${encodeURIComponent(nsn)}`);
  if (/name="butAgree"|Request Rejected/i.test(html)) throw new Error('consent or WAF page instead of results');
  if (parseNsnLines(html).length || /No records|no matching/i.test(html)) return html;
  const run = formLock.then(() => searchNsn(nsn)); formLock = run.catch(() => {});   // the form path keeps one page state: one at a time
  return run;
}
let formLock = Promise.resolve();

async function main() {
  const queue = readJson(QUEUE, { rows: [] });
  const shownPrev = (() => { try { const t = fs.readFileSync(OUT, 'utf8'); return JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)).rows || []; } catch { return []; } })();
  const st0 = readJson(STATE, { tries: {}, gone: {}, backfilled: [] });
  // v2: earlier runs used a page without the status column; forget their retry counts.
  const st = st0.v === 2 ? st0 : { ...st0, tries: {}, gone: Object.fromEntries(Object.entries(st0.gone || {}).filter(([, v]) => v !== 'not listed')) };
  const gone = new Map(Object.entries(st.gone || {})); // key -> status seen, never re-added
  const tries = new Map(Object.entries(st.tries || {}));
  const backfilled = new Set(st.backfilled || []);

  // Candidate pool: key -> row (17 fields) ; shown rows carry [17] = last-checked date.
  const cand = new Map();
  const add = (r) => { if (!r[0] || !r[8] || r[8] >= today || daysAgo(r[8]) > MAX_AGE_DAYS) return; const k = key(r); if (gone.has(k) || cand.has(k)) return; cand.set(k, [...base17(r), null, idiOf(r)]); };
  const shown = new Map(shownPrev.map((r) => { const b = base17(r); b.push(r.length >= 18 ? r[17] : (/^\d{4}-\d{2}-\d{2}$/.test(r[16] || '') ? r[16] : today)); b.push(idiOf(r)); return [key(r), b]; }));
  for (const r of queue.rows) add(r);

  // Optional backfill of older daily index files (DIBBS only lists recent days; older files may still exist).
  if (BACKFILL) {
    try {
      const list = await get(`${DIBBS}/RFQ/RFQDates.aspx?category=recent`);
      const ins = [...list.matchAll(/href=["']([^"']*\/in(\d{6})\.txt)["']/gi)].map((m) => ({ url: new URL(m[1].replace(/&amp;/g, '&'), DIBBS).href, d: m[2] })).sort((a, b) => a.d.localeCompare(b.d));
      const bqs = [...list.matchAll(/href=["']([^"']*\/bq(\d{6})\.zip)["']/gi)].map((m) => new URL(m[1].replace(/&amp;/g, '&'), DIBBS).href);
      if (ins.length) {
        const tmplIn = ins[0].url, code = ins[0].d, tmplBq = bqs.find((u) => u.includes(code)) || bqs[0];
        const start = new Date(Date.UTC(2000 + +code.slice(0, 2), +code.slice(2, 4) - 1, +code.slice(4, 6)));
        let found = 0, missing = 0;
        for (let i = 1; i <= BACKFILL && left() > MINUTES * 60e3 * 0.5; i++) {
          const d = new Date(start - i * 864e5); const dow = d.getUTCDay(); if (dow === 0 || dow === 6) continue;
          const c = d.toISOString().slice(2, 10).replace(/-/g, ''); if (backfilled.has(c)) continue;
          const iso = d.toISOString().slice(0, 10);
          try {
            const recs = parseIndex(await get(tmplIn.replace(code, c)), iso);
            if (tmplBq) try {
              const zip = unzip(await get(tmplBq.replace(code, c), true));
              const bn = [...zip.keys()].find((n) => /^bq.*\.txt$/i.test(n)), an = [...zip.keys()].find((n) => /^as.*\.txt$/i.test(n));
              const extra = bn ? parseBatch(zip.get(bn).toString('latin1')) : new Map(), as = an ? parseAS(zip.get(an).toString('latin1')) : new Map();
              for (const r of recs) Object.assign(r, extra.get(`${r.sol}:${r.pr}`) || {}, { as: as.get(r.nsn) || [] });
            } catch {}
            for (const r of recs) add([r.sol, r.nsn, r.pr, r.fsc, r.nom, r.qty, r.unit, r.issue, r.ret, r.sa, r.amsc, r.type || '', r.fob || '', r.days ?? null, r.file || '', r.as || [], r.insp || '']);
            backfilled.add(c); found++;
          } catch { missing++; backfilled.add(c); }
        }
        log(`backfill: ${found} older index files read, ${missing} not available`);
      }
    } catch (e) { log('backfill skipped:', e.message); }
  }

  // Work list by NSN. Two lanes, taken in turn so neither starves the other:
  //   new candidates (never checked), most recently past due first, and
  //   shown lines due for a re-check, oldest check first.
  // Earlier runs did every new candidate first; with ~11k waiting, shown lines went weeks without a
  // re-check and dropped out of Suggested (which wants a check in the last week).
  const lanes = [new Map(), new Map()];
  const want = (lane, r, pri) => { const n = r[1]; if (!n) return; const m = lanes[lane]; const e = m.get(n) || { pri: 9e9, rows: [] }; e.rows.push(r); e.pri = Math.min(e.pri, pri); m.set(n, e); };
  for (const r of cand.values()) if (!shown.has(key(r))) want(0, r, daysAgo(r[8]));
  for (const r of [...shown.values()]) { if (daysAgo(r[8]) > MAX_AGE_DAYS) { shown.delete(key(r)); continue; } const age = r[17] ? daysAgo(r[17]) : 99; if (age >= RECHECK_DAYS) want(1, r, -age); }
  const sorted = lanes.map((m) => [...m.entries()].sort((a, b) => a[1].pri - b[1].pri));
  const work = [], inWork = new Map();
  for (let i = 0; i < Math.max(sorted[0].length, sorted[1].length); i++) for (const l of sorted) {
    const w = l[i]; if (!w) continue;
    if (inWork.has(w[0])) { inWork.get(w[0]).rows.push(...w[1].rows); continue; }
    inWork.set(w[0], w[1]); work.push(w);
  }
  // Any line of the same NSN (open RFQs, queue, shown) is a template for details the NSN search page
  // doesn't show (AMSC, approved sources, item name, unit), used when the page lists an Open line we never had.
  const tmpl = new Map();
  const addT = (r) => { if (r && r[1] && !tmpl.has(r[1])) tmpl.set(r[1], r); };
  for (const r of shown.values()) addT(r); for (const r of cand.values()) addT(r);
  try { const t = fs.readFileSync(path.resolve('data/rfqs.js'), 'utf8'); for (const r of JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)).rows || []) addT(r); } catch {}
  log(`${cand.size} past-due candidates, ${shown.size} shown, ${work.length} NSNs to check (${sorted[0].length} new, ${sorted[1].length} re-checks), ${CONCURRENCY} at a time`);

  let checked = 0, open = 0, closed = 0, unknown = 0, failed = 0, found = 0, sample = null, sampleLine = null, withRows = 0, firstEmpty = null;
  const unlisted = []; // counted as a failed check only if this run's searches returned real results
  const one = async (nsn, e) => {
    let page;
    try { page = await nsnPage(nsn); } catch (err) { failed++; if (failed <= 3) log('NSN search failed', nsn, err.message); return; }
    const lines = parseNsnLines(page);
    const status = new Map(), byLine = new Map();
    for (const l of lines) { if (!status.has(l.sol) || l.status) status.set(l.sol, l.status); if (l.pr) byLine.set(`${l.sol}:${l.pr}`, l.status); }
    if (status.size) withRows++; else if (!firstEmpty) firstEmpty = `${nsn}: page title "${(page.match(/<title>([^<]*)/i) || [])[1]?.trim() || '?'}", ${page.length} bytes, ${/No records|no matching/i.test(page) ? 'says no records' : 'no RFQ rows found'}`;
    if (!sample && status.size) sample = `${nsn}: ${[...status].slice(0, 4).map(([s, v]) => `${s}=${v || '?'}`).join(', ')}`;
    if (!sampleLine && lines.some((l) => l.pr && l.ret)) sampleLine = `${nsn}: ${JSON.stringify(lines.find((l) => l.pr && l.ret))}`;
    checked++;
    const done = new Set();
    for (const r of e.rows) {
      const k = key(r); done.add(k);
      const s = byLine.get(`${r[0]}:${r[2]}`) || status.get(r[0]);
      if (s === 'Open') { shown.set(k, [...base17(r), today, idiOf(r) || idiOf(shown.get(k) || [])]); tries.delete(k); open++; }
      else if (s) { shown.delete(k); gone.set(k, s); tries.delete(k); closed++; }
      else { unknown++; unlisted.push(k); } // not listed or no status: never shown unverified
    }
    // Open past-due lines on the page that BidPilot never had (posted before past-due tracking began,
    // or a day the daily job missed): add them, with details copied from another line of this NSN.
    const t = tmpl.get(nsn) || [];
    for (const l of lines) {
      if (l.status !== 'Open' || !l.pr || !l.ret || l.ret >= today || daysAgo(l.ret) > MAX_AGE_DAYS) continue;
      const k = `${l.sol}:${l.pr}:${nsn}`; if (done.has(k) || shown.has(k)) continue;
      const fsc = /^\d{13}$/.test(nsn) ? nsn.slice(0, 4) : (t[3] || '');
      shown.set(k, [l.sol, nsn, l.pr, fsc, t[4] || '', l.qty, t[6] || 'EA', l.issue, l.ret, '', t[10] || '', '', '', null, `${l.sol}.pdf`, t[15] || [], '', today, idiOf(t)]);
      gone.delete(k); tries.delete(k); found++;
    }
    if (checked % 500 === 0) log(`${checked} NSNs checked`);
  };
  // A few searches at once (each still waits its turn in get()); stop early if DIBBS can't be reached at all.
  let next = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < work.length && left() > 30e3) {
      if (failed > 25 && !checked) { if (failed === 26) { failed++; log('DIBBS NSN search not reachable; stopping'); } return; }
      const [nsn, e] = work[next++];
      await one(nsn, e);
    }
  }));
  if (sample) log('sample status read:', sample);
  if (sampleLine) log('sample line read:', sampleLine);
  if (firstEmpty) log('first search with no RFQ rows:', firstEmpty);
  if (withRows) for (const k of unlisted) { const n = (+tries.get(k) || 0) + 1; if (n >= MAX_TRIES) { shown.delete(k); gone.set(k, 'not listed'); tries.delete(k); } else tries.set(k, n); }
  else if (checked) log('WARNING: no search returned RFQ rows, so nothing was marked as checked this run');
  log(`checked ${checked} of ${work.length} NSNs: ${open} lines still open, ${closed} closed/awarded/cancelled, ${unknown} not listed yet, ${found} open lines found that BidPilot didn't have, ${failed} failed`);

  // Queue keeps candidates not decided yet; gone list trimmed to lines that could still re-appear.
  const pending = [...cand.values()].filter((r) => { const k = key(r); return !shown.has(k) && !gone.has(k); });
  const rows = [...shown.values()].sort((a, b) => (b[8] || '').localeCompare(a[8] || ''));
  fs.writeFileSync(QUEUE, JSON.stringify({ rows: pending }));
  const goneObj = {}; for (const [k, v] of gone) goneObj[k] = v;
  const keepGone = Object.fromEntries(Object.entries(goneObj).slice(-60000));
  fs.writeFileSync(STATE, JSON.stringify({ v: 2, tries: Object.fromEntries(tries), gone: keepGone, backfilled: [...backfilled].sort().slice(-800) }));
  fs.writeFileSync(OUT, 'window.PASTDUE_LOAD&&PASTDUE_LOAD(' + JSON.stringify({ updated: new Date().toISOString(), rows }) + ');\n');
  log(`wrote ${rows.length} past-due open RFQ lines; ${pending.length} still waiting for a check`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e); process.exit(1); });
