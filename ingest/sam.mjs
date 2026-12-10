#!/usr/bin/env node
// BidPilot — SAM.gov contract opportunities (second source, mostly non-DLA work).
// Pulls new notices from the official SAM.gov Get Opportunities API (v2) and keeps the ones that fit
// Tier's line: rigging, slings, tie-downs, webbing, rope, parachute gear, plus other product buys that
// the picks rules don't exclude (no FSG 53 hardware except 5340 straps, no medical, no aircraft parts).
// Writes data/sam.js (window.SAM_DATA) for the 🏛 SAM.gov tab, and data/sam-state.json to resume.
//
// Needs a free SAM.gov public API key in the SAM_API_KEY env var (GitHub secret SAM_API_KEY).
// Without a key it prints a note and exits 0, so the daily job keeps working.
//
// SAM.gov allows only a few calls a day for a personal key (10/day without an entity role, 1,000 with one),
// so this fetches each posted day once, 1,000 notices per call, and resumes tomorrow if it runs out.
//
//   node ingest/sam.mjs                 # fetch new days (up to --calls 8 API calls a run, --daily 9 a day)
//   node ingest/sam.mjs --days 30       # first run: how many days back to start (default 14)
//   node ingest/sam.mjs --fixture f.json  # use a saved API response instead of calling SAM.gov (testing)

import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { PK_DEF, codesOf, inCodes } = require('../picks-core.js');

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const KEY = process.env.SAM_API_KEY || '';
// Daily cap on API calls (SAM_DAILY_CALLS env or --daily). 9 fits a no-role key (10/day); raise it if your key has a role (1,000/day).
const DAILY = +(arg('daily', process.env.SAM_DAILY_CALLS || 9));
const CALLS = +arg('calls', 8), START_DAYS = +arg('days', 14), FIXTURE = arg('fixture', '');
const OUT = 'data/sam.js', STATE = 'data/sam-state.json', RULES = 'data/sam-rules.json';
const API = 'https://api.sam.gov/opportunities/v2/search';

// ---------- what counts as Tier's line ----------
const DEF = {
  // "My line": product/service codes (FSC/PSC) that are Tier's core.
  core: '1670, 3940, 3990, 4010, 4020, 5340, 8305, 8315, 2540, 3950',
  // NAICS codes that are Tier's line (rope/cordage, narrow fabric/webbing, misc textile, wire rope slings).
  naics: '314994, 314999, 313220, 332618',
  // Title words that make any notice (even services) a match.
  words: 'SLING, STRAP, TIE DOWN, TIE-DOWN, TIEDOWN, WEBBING, RIGGING, PARACHUTE, CARGO NET, LIFTING, HOIST, WIRE ROPE, SHACKLE, LASHING, RATCHET, LOAD BINDER, CORDAGE, ROPE, CARGO RESTRAINT, TURNBUCKLE',
  // Never keep (same as the Picks defaults, plus all of FSG 53 hardware). "keep" overrides it.
  skip: PK_DEF.skip + ', 53',
  keep: PK_DEF.keep,
  skipWords: PK_DEF.words,
  // Notice types kept: o Solicitation, k Combined synopsis/solicitation, p Presolicitation, r Sources sought.
  types: 'o, k, p, r',
};
let R = DEF;
try { R = { ...DEF, ...JSON.parse(fs.readFileSync(RULES, 'utf8')) }; } catch {}
const list = (s) => String(s || '').split(',').map((w) => w.trim().toUpperCase()).filter(Boolean);
const CORE = codesOf(R.core), NAICS = list(R.naics), WORDS = list(R.words), SKIP = codesOf(R.skip),
  KEEP = codesOf(R.keep), SKIPW = list(R.skipWords), TYPES = new Set(list(R.types).map((t) => t.toLowerCase()));
// Words matched on whole-word boundaries so "ROPE" doesn't hit "EUROPE" and "STRAP" catches "STRAPS".
const wordRe = (w) => new RegExp('(^|[^A-Z])' + w.split(/[- ]+/).join('[- ]?') + '(S|ES|ING)?([^A-Z]|$)');
const HARD = SKIP.filter((c) => !c.startsWith('53'));
const WRE = [...new Map(WORDS.map((w) => [wordRe(w).source, [w, wordRe(w)]])).values()], SKRE = SKIPW.map(wordRe);

// SAM notice type names -> our one-letter codes
const TYPE_OF = { 'solicitation': 'o', 'combined synopsis/solicitation': 'k', 'presolicitation': 'p', 'sources sought': 'r',
  'special notice': 's', 'award notice': 'a', 'justification': 'u', 'sale of surplus property': 'g', 'intent to bundle requirements (dod-funded)': 'i' };
const typeCode = (o) => TYPE_OF[String(o.type || o.baseType || '').toLowerCase()] || String(o.type || '').slice(0, 1).toLowerCase();

// ---------- dates (SAM uses MM/dd/yyyy; posted dates are Eastern) ----------
const ymd = (d) => d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const today = ymd(new Date());
const addDays = (s, n) => { const d = new Date(s + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const mdy = (s) => `${s.slice(5, 7)}/${s.slice(8, 10)}/${s.slice(0, 4)}`;
const yesterday = addDays(today, -1);

// ---------- load previous data and state ----------
const loadWin = (f) => { try { const t = fs.readFileSync(f, 'utf8'); return JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)); } catch { return null; } };
const prev = loadWin(OUT) || { rows: [] };
let st = {}; try { st = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch {}
const rows = new Map(prev.rows.map((r) => [r.k, r]));

// ---------- turn one API notice into a compact row, or null if it doesn't fit ----------
function keepOf(o) {
  const ty = typeCode(o);
  if (!TYPES.has(ty)) return null;
  if (String(o.active || 'Yes').toLowerCase() === 'no') return null;
  const title = String(o.title || '').trim(), T = title.toUpperCase();
  const psc = String(o.classificationCode || '').toUpperCase().trim(), naics = String(o.naicsCode || '').trim();
  const product = /^\d{4}$/.test(psc);
  const why = [];
  let m = 0;
  if (product && inCodes(CORE, psc)) { m = 2; why.push('My FSC ' + psc); }
  if (naics && NAICS.includes(naics)) { m = Math.max(m, 1); why.push('NAICS ' + naics); }
  const hits = WRE.filter(([, re]) => re.test(T)).map(([w]) => w);
  if (hits.length) { m = Math.max(m, product ? 2 : 1); why.push(hits.slice(0, 3).map((w) => w.toLowerCase()).join(', ')); }
  // Medical and aircraft groups are out even when a title word matches (e.g. patient lift slings). Only FSG 53 can be rescued by a word like "tie down".
  if (product && !inCodes(KEEP, psc) && inCodes(HARD, psc)) return null;
  if (!m) {
    // Not Tier's line: still keep other product buys (all FSCs, like Picks) unless excluded.
    if (!product) return null;
    if (!inCodes(KEEP, psc) && inCodes(SKIP, psc)) return null;
    if (SKRE.some((re) => re.test(T))) return null;
  } else if (product && !inCodes(KEEP, psc) && inCodes(SKIP, psc) && !hits.length) return null;
  const path = String(o.fullParentPathName || '').split('.').map((s) => s.trim()).filter(Boolean);
  const poc = (o.pointOfContact || []).find((p) => p && p.type === 'primary') || (o.pointOfContact || [])[0] || {};
  const pop = o.placeOfPerformance || {};
  const dl = String(o.responseDeadLine || '');
  const r = {
    k: o.solicitationNumber ? 's:' + o.solicitationNumber : 'n:' + o.noticeId,
    id: o.noticeId, t: title, sol: o.solicitationNumber || '', ty, pd: String(o.postedDate || '').slice(0, 10),
    dl: dl.slice(0, 10), dlt: dl.length > 10 ? dl.slice(11, 16) : '',
    dep: path[0] || '', sub: path[1] || '', off: path.length > 2 ? path[path.length - 1] : '',
    psc, naics, sa: o.typeOfSetAside || o.setAsideCode || '', sad: o.typeOfSetAsideDescription || o.setAside || '',
    city: (pop.city && pop.city.name) || '', state: (pop.state && pop.state.code) || '',
    poc: poc.fullName || poc.fullname ? { n: poc.fullName || poc.fullname, e: poc.email || '', p: poc.phone || '' } : null,
    url: o.uiLink || `https://sam.gov/opp/${o.noticeId}/view`, m, why,
  };
  if (/DEFENSE LOGISTICS AGENCY/i.test(o.fullParentPathName || '')) r.dla = 1;
  return r;
}

// ---------- fetch ----------
async function getPage(from, to, offset) {
  if (FIXTURE) return JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  const u = new URL(API);
  u.search = new URLSearchParams({ api_key: KEY, postedFrom: mdy(from), postedTo: mdy(to), limit: '1000', offset: String(offset) });
  for (let i = 0; i < 3; i++) {
    const res = await fetch(u, { headers: { accept: 'application/json' } }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }));
    if (res.ok) return res.json();
    const body = (await res.text()).slice(0, 300).replace(KEY, '***');
    if (res.status === 429 || /throttl|exceeded|rate limit/i.test(body)) throw Object.assign(new Error('SAM.gov daily limit reached: ' + body), { limit: true });
    if (res.status === 401 || res.status === 403) throw Object.assign(new Error(`SAM.gov refused the API key (HTTP ${res.status}): ${body}`), { limit: true });
    console.log(`  HTTP ${res.status}, retrying: ${body}`);
    await new Promise((r) => setTimeout(r, 5000 * (i + 1)));
  }
  throw new Error('SAM.gov did not answer');
}

let calls = 0, seen = 0, added = 0, err = '';
if (!KEY && !FIXTURE) {
  console.log('No SAM_API_KEY set: skipping SAM.gov. Add a free key as the GitHub secret SAM_API_KEY to turn this on.');
} else {
  // Resume a half-fetched window, or start the next one: the day after the last finished day, up to yesterday.
  let cur = st.cursor || null;
  if (!cur) {
    const from = st.doneThrough ? addDays(st.doneThrough, 1) : addDays(today, -START_DAYS);
    if (from <= yesterday || FIXTURE) cur = { from: FIXTURE ? yesterday : from, to: yesterday, offset: 0 };
  }
  // Don't ask for more than ~a year (the API's limit) in one window.
  if (cur && cur.from < addDays(cur.to, -360)) cur.from = addDays(cur.to, -360);
  if (st.day !== today) { st.day = today; st.dayCalls = 0; }
  const budget = FIXTURE ? 1 : Math.max(0, Math.min(CALLS, DAILY - (st.dayCalls || 0)));
  if (cur && !budget) console.log(`SAM.gov: today's ${DAILY} calls are used up, resuming tomorrow.`);
  try {
    while (cur && calls < budget) {
      console.log(`SAM.gov: posted ${cur.from} to ${cur.to}, offset ${cur.offset}`);
      calls++; st.dayCalls = (st.dayCalls || 0) + 1;
      const j = await getPage(cur.from, cur.to, cur.offset);
      const data = j.opportunitiesData || [];
      for (const o of data) {
        seen++;
        const r = keepOf(o); if (!r) continue;
        const old = rows.get(r.k);
        if (!old) added++;
        if (!old || (r.pd || '') >= (old.pd || '')) rows.set(r.k, { ...r, fs: (old && old.fs) || today });
      }
      const total = +j.totalRecords || 0;
      if (FIXTURE || !data.length || (cur.offset + 1) * 1000 >= total) { st.doneThrough = cur.to; cur = null; }
      else cur.offset++;
    }
  } catch (e) { err = e.message; console.log('  ' + err); }
  st.cursor = cur;
  st.lastRun = new Date().toISOString(); st.calls = calls; if (err) st.error = err; else delete st.error;
}

// ---------- prune: keep notices still open (or no deadline and posted in the last 45 days) ----------
const cutoff = addDays(today, -45);
for (const [k, r] of rows) {
  if (r.dl ? r.dl < today : (r.pd || '') < cutoff) rows.delete(k);
  else if (/^\d{4}$/.test(r.psc) && !inCodes(KEEP, r.psc) && inCodes(HARD, r.psc)) rows.delete(k);
}
const out = [...rows.values()].sort((a, b) => b.m - a.m || (b.pd || '').localeCompare(a.pd || ''));
// Keep the file small enough for phones: all of "my line", then the newest others.
const MAX = 4000, mine = out.filter((r) => r.m), rest = out.filter((r) => !r.m).slice(0, Math.max(0, MAX - mine.length));
const final = [...mine, ...rest];
fs.writeFileSync(OUT, 'window.SAM_DATA=' + JSON.stringify({ v: 1, updated: new Date().toISOString(), doneThrough: st.doneThrough || '', key: !!(KEY || FIXTURE), error: err || '', rows: final }) + ';\n');
fs.writeFileSync(STATE, JSON.stringify(st, null, 1) + '\n');
console.log(`SAM.gov: ${calls} calls, ${seen} notices read, ${added} new kept, ${final.length} open (${mine.length} in my line). Done through ${st.doneThrough || '-'}.`);
