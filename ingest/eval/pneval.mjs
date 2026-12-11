// One-off evaluation of the instant part check (run by .github/workflows/pneval.yml with BRAVE_API_KEY).
// For each part: several Brave queries, fetch every candidate page, record what is on it. Prints one JSON line per part.
import fs from 'node:fs';
const KEY = process.env.BRAVE_API_KEY; if (!KEY) { console.log('no key'); process.exit(1); }
const parts = JSON.parse(fs.readFileSync(new URL('./parts.json', import.meta.url)));
const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
function pnOnPage(html, pn) {
  const k = norm(pn); if (k.length < 4) return false;
  const text = String(html).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&');
  const re = /[A-Za-z0-9]+(?:[-\/. ][A-Za-z0-9]+)*/g; let m;
  while ((m = re.exec(text))) { const t = norm(m[0]); if (t === k) return true; if (t.length > k.length && t.includes(k)) { const ps = m[0].split(/ /); for (let a = 0; a < ps.length; a++) { let acc = ''; for (let b = a; b < ps.length; b++) { acc += norm(ps[b]); if (acc === k) return true; if (acc.length >= k.length) break; } } } }
  return false;
}
const GENERIC = new Set('INC INCORPORATED LLC CORP CORPORATION CO COMPANY LTD LIMITED THE DBA DIV DIVISION OF USA US LP PLC GMBH GROUP INTERNATIONAL INDUSTRIES INDUSTRIAL MANUFACTURING MFG PRODUCTS SYSTEMS TECHNOLOGIES TECHNOLOGY ENTERPRISES HOLDINGS AMERICA AMERICAN NORTH SOUTH EAST WEST SUPPLY SUPPLIES SERVICES SALES DISTRIBUTION SAFETY SPECIALTY GLOBAL NATIONAL UNITED GENERAL ENGINEERING ENGINEERED A AND'.split(' '));
const brandWords = (m) => { const out = new Set(); for (const p of String(m || '').toUpperCase().split(/\b(?:DBA|DIV|DIVISION)\b/)) for (const x of p.replace(/[^A-Z0-9& ]/g, ' ').split(/\s+/).filter((x) => x.length >= 3 && !GENERIC.has(x)).slice(0, 2)) out.add(x); return [...out]; };
const itemWords = (i) => [...new Set(String(i || '').toUpperCase().replace(/[^A-Z ,]/g, ' ').split(/[\s,]+/).filter((x) => x.length >= 4 && !GENERIC.has(x)).map((x) => x.replace(/IES$/, 'Y').replace(/(ES|S)$/, '')))].filter((x) => x.length >= 3);
const hasWord = (t, ws) => ws.filter((w) => new RegExp(`\\b${w.replace(/[^A-Z0-9]/g, '')}`, 'i').test(t));
const coShort = (n) => String(n || '').replace(/[,.]/g, ' ').replace(/\b(INC|INCORPORATED|LLC|CORP|CORPORATION|CO|COMPANY|LTD|LIMITED|THE|DBA|DIV|DIVISION|OF|USA|US|LP|PLC|GMBH)\b/gi, ' ').replace(/\s+/g, ' ').trim().split(' ').slice(0, 2).join(' ');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function brave(q) { await sleep(1100); const r = await fetch(`https://api.search.brave.com/res/v1/web/search?count=20&q=${encodeURIComponent(q)}`, { headers: { Accept: 'application/json', 'X-Subscription-Token': KEY } }); if (!r.ok) return { err: r.status, res: [] }; const j = await r.json(); return { res: (j.web && j.web.results) || [] }; }
async function page(u) { try { const c = new AbortController(); setTimeout(() => c.abort(), 9000); const r = await fetch(u, { signal: c.signal, redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36', Accept: 'text/html,*/*', 'Accept-Language': 'en-US,en;q=0.9' } }); return { st: r.status, html: r.ok ? (await r.text()).slice(0, 2_000_000) : '' }; } catch (e) { return { st: 'ERR', html: '' }; } }
for (const p of parts) {
  const co = coShort(p.maker), BW = brandWords(p.maker), IW = itemWords(p.item), niin = p.nsn.slice(4);
  const niinRe = new RegExp(`${niin.slice(0, 2)}[-\\s]?${niin.slice(2, 5)}[-\\s]?${niin.slice(5)}`);
  const qs = [`"${p.pn}" "${co}"`, `"${p.pn}"`, `${p.pn} ${co}`, `"${p.pn}" price`];
  const cand = new Map();
  for (const q of qs) { const { res, err } = await brave(q); if (err) console.log('braveerr', err); for (const x of res) { if (!cand.has(x.url)) cand.set(x.url, { u: x.url, t: (x.title || '').slice(0, 90), q: qs.indexOf(q), snipPn: pnOnPage(`${x.title} ${x.description} ${(x.extra_snippets || []).join(' ')}`, p.pn) }); } }
  const list = [...cand.values()].slice(0, 30);
  await Promise.all(list.map(async (c) => { const { st, html } = await page(c.u); const text = html.replace(/<[^>]+>/g, ' '); c.st = st; c.pn = html ? pnOnPage(html, p.pn) : null; c.brand = hasWord(text, BW).length > 0; c.item = hasWord(text, IW).length > 0; c.niin = niinRe.test(text); c.buy = /add to cart|add to order|buy now|request (a )?quote|\bRFQ\b|in stock|\$\s?\d/i.test(text); }));
  console.log('EVAL ' + JSON.stringify({ ...p, co, BW, IW, cands: list }));
}
