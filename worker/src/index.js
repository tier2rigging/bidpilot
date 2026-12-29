// BidPilot API (Cloudflare Worker) — workspaces, per-workspace CRM, admin controls.
// Runs at bidpilot.tier2rigging.com/api/*, behind Cloudflare Access. Every request is checked:
//   1. the Cloudflare Access login token (signature, audience, expiry) -> who is signed in
//   2. that person is invited, not disabled, and their workspace is not locked
// Only ADMIN_EMAIL (set in wrangler.toml, not editable from the website) can use /api/admin/*.
//
// Storage: Cloudflare D1 (SQLite). Tables are created on first use.

import { sendReminders, pushApi } from './reminders.js';
import { zohoCron, zohoApi } from './zoho.js';
import { reviewApi } from './review.js';

const JSONH = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: JSONH });
const err = (status, code, message) => json({ error: code, message }, status);
const now = () => new Date().toISOString();
const MAX_CRM_BYTES = 1_800_000; // D1 row limit is 2 MB

// ---------- schema ----------
let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, locked INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS users (email TEXT PRIMARY KEY, workspace TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', disabled INTEGER NOT NULL DEFAULT 0, name TEXT, created TEXT NOT NULL, last_seen TEXT)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS crm (workspace TEXT PRIMARY KEY, data TEXT NOT NULL, version INTEGER NOT NULL, updated TEXT NOT NULL, updated_by TEXT)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS settings (email TEXT PRIMARY KEY, data TEXT NOT NULL, updated TEXT NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS ws_settings (workspace TEXT PRIMARY KEY, data TEXT NOT NULL, updated TEXT NOT NULL, updated_by TEXT)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS usage (k TEXT PRIMARY KEY, n INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS pn_src (k TEXT PRIMARY KEY, d TEXT NOT NULL, data TEXT NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT)`),
  ]);
  schemaReady = true;
}
const audit = (db, actor, action, detail) => db.prepare('INSERT INTO audit (at, actor, action, detail) VALUES (?,?,?,?)').bind(now(), actor, action, detail ? JSON.stringify(detail) : null).run();

// ---------- Cloudflare Access token check ----------
let certCache = { at: 0, keys: [] };
const b64urlBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), (c) => c.charCodeAt(0));
async function accessIdentity(request, env) {
  if (env.DEV_EMAIL) return (env.DEV_EMAIL === '*' ? request.headers.get('X-Dev-Email') || '' : env.DEV_EMAIL).toLowerCase() || null; // local testing only (never set in production)
  const token = request.headers.get('Cf-Access-Jwt-Assertion') || (request.headers.get('Cookie') || '').match(/CF_Authorization=([^;]+)/)?.[1];
  if (!token) return null;
  const [h, p, s] = token.split('.');
  if (!h || !p || !s) return null;
  const header = JSON.parse(new TextDecoder().decode(b64urlBytes(h)));
  const payload = JSON.parse(new TextDecoder().decode(b64urlBytes(p)));
  if (Date.now() - certCache.at > 3600e3 || !certCache.keys.some((k) => k.kid === header.kid)) {
    const r = await fetch(`https://${env.TEAM_DOMAIN}/cdn-cgi/access/certs`);
    certCache = { at: Date.now(), keys: (await r.json()).keys || [] };
  }
  const jwk = certCache.keys.find((k) => k.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(s), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) return null;
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (env.POLICY_AUD && !aud.includes(env.POLICY_AUD)) return null;
  if (payload.iss && payload.iss !== `https://${env.TEAM_DOMAIN}`) return null;
  if (payload.exp && payload.exp * 1000 < Date.now()) return null;
  return (payload.email || '').toLowerCase() || null;
}

// ---------- optional: keep the Cloudflare Access allow-list in step with invites ----------
async function cfApi(env, method, path, body) {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}${path}`, {
    method, headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.success === false) throw new Error((j.errors || []).map((e) => e.message).join('; ') || `Cloudflare API ${r.status}`);
  return j.result;
}
const accessSyncOn = (env) => !!(env.CF_API_TOKEN && env.CF_ACCOUNT_ID && env.ACCESS_POLICY_ID);
async function syncAccessPolicy(env, db) {
  if (!accessSyncOn(env)) return { synced: false, note: 'Automatic Cloudflare Access sync is off: also add/remove this email in Cloudflare Access → Policies → Allowed.' };
  const { results } = await db.prepare('SELECT u.email FROM users u JOIN workspaces w ON w.id = u.workspace WHERE u.disabled = 0 AND w.locked = 0').all();
  const emails = new Set(results.map((r) => r.email));
  emails.add(env.ADMIN_EMAIL.toLowerCase()); // the administrator can never be locked out
  const pol = await cfApi(env, 'GET', `/access/policies/${env.ACCESS_POLICY_ID}`);
  await cfApi(env, 'PUT', `/access/policies/${env.ACCESS_POLICY_ID}`, {
    name: pol.name, decision: pol.decision || 'allow', include: [...emails].sort().map((email) => ({ email: { email } })),
    exclude: pol.exclude || [], require: pol.require || [], session_duration: pol.session_duration,
  });
  return { synced: true, count: emails.size };
}
async function revokeSessions(env, email) {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID) return false;
  try { await cfApi(env, 'POST', '/access/organizations/revoke_user', { email }); return true; } catch { return false; }
}

// ---------- who is this ----------
async function loadMe(db, env, email) {
  let u = await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
  if (!u && email === env.ADMIN_EMAIL.toLowerCase()) {
    // First sign-in by the administrator: create the home workspace.
    const ws = env.HOME_WORKSPACE_ID || 'tier2', wsName = env.HOME_WORKSPACE_NAME || 'Tier2 Rigging';
    await db.batch([
      db.prepare('INSERT OR IGNORE INTO workspaces (id, name, locked, created) VALUES (?,?,0,?)').bind(ws, wsName, now()),
      db.prepare(`INSERT INTO users (email, workspace, role, disabled, created) VALUES (?,?, 'owner', 0, ?)`).bind(email, ws, now()),
    ]);
    u = await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
  }
  if (!u) return { status: 403, error: 'not_invited' };
  const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').bind(u.workspace).first();
  const isAdmin = email === env.ADMIN_EMAIL.toLowerCase();
  if (!isAdmin && u.disabled) return { status: 403, error: 'disabled' };
  if (!isAdmin && (!ws || ws.locked)) return { status: 403, error: 'workspace_locked' };
  if (!u.last_seen || Date.now() - Date.parse(u.last_seen) > 10 * 60e3) await db.prepare('UPDATE users SET last_seen = ? WHERE email = ?').bind(now(), email).run();
  return { user: u, ws, isAdmin };
}

// ---------- admin ----------
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
const validEmail = (e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);
async function admin(request, env, db, me, path) {
  const url = new URL(request.url);
  const body = request.method === 'GET' ? {} : await request.json().catch(() => ({}));
  const adminEmail = env.ADMIN_EMAIL.toLowerCase();

  if (path === 'state' && request.method === 'GET') {
    const [ws, users, crm, log] = await Promise.all([
      db.prepare('SELECT * FROM workspaces ORDER BY created').all(),
      db.prepare('SELECT email, workspace, role, disabled, name, created, last_seen FROM users ORDER BY workspace, email').all(),
      db.prepare('SELECT workspace, length(data) AS bytes, version, updated, updated_by FROM crm').all(),
      db.prepare('SELECT at, actor, action, detail FROM audit ORDER BY id DESC LIMIT 40').all(),
    ]);
    return json({ admin: adminEmail, accessSync: accessSyncOn(env), workspaces: ws.results, users: users.results, crm: crm.results, audit: log.results });
  }

  if (path === 'workspace' && request.method === 'POST') {
    const name = String(body.name || '').trim().slice(0, 60);
    const id = body.id || slug(name);
    if (!id || !name) return err(400, 'bad_request', 'Workspace name is required.');
    const exists = await db.prepare('SELECT id FROM workspaces WHERE id = ?').bind(id).first();
    if (exists) {
      await db.prepare('UPDATE workspaces SET name = ?, locked = ? WHERE id = ?').bind(name, body.locked ? 1 : 0, id).run();
    } else {
      await db.prepare('INSERT INTO workspaces (id, name, locked, created) VALUES (?,?,?,?)').bind(id, name, body.locked ? 1 : 0, now()).run();
    }
    await audit(db, me, exists ? (body.locked ? 'lock_workspace' : 'update_workspace') : 'create_workspace', { id, name, locked: !!body.locked });
    let access = null;
    if (exists) {
      try { access = await syncAccessPolicy(env, db); } catch (e) { access = { synced: false, note: e.message }; }
      if (body.locked) {
        const { results } = await db.prepare('SELECT email FROM users WHERE workspace = ? AND email != ?').bind(id, adminEmail).all();
        for (const r of results) await revokeSessions(env, r.email);
      }
    }
    return json({ ok: true, id, access });
  }

  if (path === 'workspace' && request.method === 'DELETE') {
    const id = url.searchParams.get('id');
    const n = await db.prepare('SELECT count(*) AS n FROM users WHERE workspace = ?').bind(id).first();
    if (n.n) return err(409, 'not_empty', 'Move or remove its users first.');
    await db.batch([db.prepare('DELETE FROM crm WHERE workspace = ?').bind(id), db.prepare('DELETE FROM workspaces WHERE id = ?').bind(id)]);
    await audit(db, me, 'delete_workspace', { id });
    return json({ ok: true });
  }

  if (path === 'user' && request.method === 'POST') {
    const email = String(body.email || '').trim().toLowerCase();
    if (!validEmail(email)) return err(400, 'bad_request', 'Enter a valid email.');
    const ws = await db.prepare('SELECT id FROM workspaces WHERE id = ?').bind(body.workspace).first();
    if (!ws) return err(400, 'bad_request', 'Pick a workspace.');
    const role = email === adminEmail ? 'owner' : ['owner', 'member'].includes(body.role) ? body.role : 'member';
    const disabled = email === adminEmail ? 0 : body.disabled ? 1 : 0; // the administrator can't disable themself
    const existed = await db.prepare('SELECT email FROM users WHERE email = ?').bind(email).first();
    await db.prepare(`INSERT INTO users (email, workspace, role, disabled, name, created) VALUES (?,?,?,?,?,?)
      ON CONFLICT(email) DO UPDATE SET workspace = excluded.workspace, role = excluded.role, disabled = excluded.disabled, name = excluded.name`)
      .bind(email, body.workspace, role, disabled, String(body.name || '').slice(0, 60) || null, now()).run();
    await audit(db, me, existed ? (disabled ? 'disable_user' : 'update_user') : 'invite_user', { email, workspace: body.workspace, role, disabled: !!disabled });
    let access; try { access = await syncAccessPolicy(env, db); } catch (e) { access = { synced: false, note: e.message }; }
    if (disabled) access.revoked = await revokeSessions(env, email);
    return json({ ok: true, access });
  }

  if (path === 'user' && request.method === 'DELETE') {
    const email = String(url.searchParams.get('email') || '').toLowerCase();
    if (email === adminEmail) return err(400, 'bad_request', 'The administrator can’t be removed.');
    await db.batch([db.prepare('DELETE FROM users WHERE email = ?').bind(email), db.prepare('DELETE FROM settings WHERE email = ?').bind(email)]);
    await audit(db, me, 'remove_user', { email });
    let access; try { access = await syncAccessPolicy(env, db); } catch (e) { access = { synced: false, note: e.message }; }
    access.revoked = await revokeSessions(env, email);
    return json({ ok: true, access });
  }

  if (path === 'export' && request.method === 'GET') {
    const id = url.searchParams.get('workspace');
    const row = await db.prepare('SELECT data FROM crm WHERE workspace = ?').bind(id).first();
    await audit(db, me, 'export_workspace', { id });
    return new Response(row ? row.data : '{}', { headers: { 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="bidpilot-${id}.json"` } });
  }

  if (path === 'access-sync' && request.method === 'POST') {
    try { return json({ ok: true, access: await syncAccessPolicy(env, db) }); } catch (e) { return err(502, 'access_sync_failed', e.message); }
  }

  return err(404, 'not_found', 'Unknown admin action.');
}


// ---------- instant part check (P/N deep search) ----------
// Finds web pages that print an exact maker part number, in seconds, while you wait:
//   Brave Search API (BRAVE_API_KEY) for candidate pages, then each page is fetched and checked for the exact P/N;
//   Mouser API (MOUSER_API_KEY) for an exact manufacturer-P/N match with price and stock.
// Results are cached in D1 for 30 days. The hourly Claude check (ingest/SOURCES.md) is the deeper fallback.
const pnNorm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
function pnOnPage(html, pn) {
  const k = pnNorm(pn); if (k.length < 4) return false;
  const text = String(html).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&');
  const re = /[A-Za-z0-9]+(?:[-\/. ][A-Za-z0-9]+)*/g; let m;
  while ((m = re.exec(text))) {
    const t = pnNorm(m[0]); if (t === k) return true;
    if (t.length > k.length && t.includes(k)) { const parts = m[0].split(/ /); for (let a = 0; a < parts.length; a++) { let acc = ''; for (let b = a; b < parts.length; b++) { acc += pnNorm(parts[b]); if (acc === k) return true; if (acc.length >= k.length) break; } } }
  }
  return false;
}
const NSN_SITES = /(nsn|govly|legacypart|skynetra|lqlite|ubuy|desertcart|fipart|airacm|iso-parts|wikidata|wikipedia|github|findchips|oemstrade|ytjchip|blikai|findcomponents|hk-atla|datasheet|traceparts|manuals|doczz|vdocuments|docslide|geniegroup|aerobase|asapsemi|asap-|aviation|aerospace|govparts|milspec|partsbase|ilsmart|govtparts|nsncenter|nsnlookup|iso-group|wbparts|nsn-now|govtenders|nationalstocknumber|govplanet|parttarget|nsndepot|aviationpartsinc|nsnsearch|dibbs|sam\.gov|govtribe|highergov|cage\.report|cagecode)/i;
const siteOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const coShort = (n) => String(n || '').replace(/[,.]/g, ' ').replace(/\b(INC|INCORPORATED|LLC|CORP|CORPORATION|CO|COMPANY|LTD|LIMITED|THE|DBA|DIV|DIVISION|OF|USA|US|LP|PLC|GMBH)\b/gi, ' ').replace(/\s+/g, ' ').trim().split(' ').slice(0, 2).join(' ');
// Hard monthly cap on Brave searches so the free $5 monthly credit (about 1,000 searches) is never exceeded.
// Each search is counted in D1 before it is sent; at the cap, or if Brave answers 402/429, instant checks stop
// for the rest of the month and parts go to the hourly Claude check instead. Change BRAVE_MONTHLY_CAP in wrangler.toml.
const braveKey = () => 'brave:' + now().slice(0, 7);
async function braveTake(env) {
  const cap = Number(env.BRAVE_MONTHLY_CAP || 900), k = braveKey();
  await env.DB.prepare('INSERT OR IGNORE INTO usage (k, n) VALUES (?, 0)').bind(k).run();
  const r = await env.DB.prepare('UPDATE usage SET n = n + 1 WHERE k = ? AND n < ?').bind(k, cap).run();
  return r.meta.changes > 0;
}
const braveStop = (env) => env.DB.prepare('INSERT INTO usage (k, n) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET n = excluded.n').bind(braveKey(), Number(env.BRAVE_MONTHLY_CAP || 900)).run();
async function timed(p, ms) { return Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error('timeout')), ms))]); }
// A match must be about the same product from the same maker: the exact P/N, plus a maker brand word, plus a word
// from the catalog item name, on the same page. Pages that print the item's NSN are NSN resellers and are skipped.
const GENERIC = new Set('INC INCORPORATED LLC CORP CORPORATION CO COMPANY LTD LIMITED THE DBA DIV DIVISION OF USA US LP PLC GMBH GROUP INTERNATIONAL INDUSTRIES INDUSTRIAL MANUFACTURING MFG PRODUCTS SYSTEMS TECHNOLOGIES TECHNOLOGY ENTERPRISES HOLDINGS AMERICA AMERICAN NORTH SOUTH EAST WEST SUPPLY SUPPLIES SERVICES SALES DISTRIBUTION SAFETY SPECIALTY GLOBAL NATIONAL UNITED GENERAL ENGINEERING ENGINEERED A AND TRADING POWER MOTORS MOTOR DEFENSE ELECTRIC ELECTRICAL ELECTRONICS PLASTICS COMPONENTS AUTOMOTIVE SERVICE CHAIN JET MARINE THERMAL'.split(' '));
function brandWords(maker) {
  const parts = String(maker || '').toUpperCase().split(/\b(?:DBA|DIV|DIVISION|D\/B\/A)\b/), out = new Set();
  for (const p of parts) { const w = p.replace(/[^A-Z0-9& ]/g, ' ').split(/\s+/).filter((x) => x.length >= 3 && !GENERIC.has(x)); for (const x of w.slice(0, 2)) out.add(x); }
  if (!out.size) { const w = String(maker || '').toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).find((x) => x.length >= 3 && !/^(INC|LLC|CORP|CO|THE|DBA)$/.test(x)); if (w) out.add(w); }
  return [...out];
}
function itemWords(item) {
  return [...new Set(String(item || '').toUpperCase().replace(/[^A-Z ,]/g, ' ').split(/[\s,]+/).filter((x) => x.length >= 4 && !GENERIC.has(x)).map((x) => x.replace(/(IES)$/, 'Y').replace(/(ES|S)$/, '')))].filter((x) => x.length >= 3);
}
const hasWord = (text, words) => words.filter((w) => new RegExp(`\\b${w.replace(/[^A-Z0-9]/g, '')}`, 'i').test(text));
const isSpec = (pn, cage) => /^(MIL|MS|AN|NAS|A-A|AA|FED|SAE|ASTM|ANSI|DOD|QQ|JAN|NSN)[-\s]?\d/i.test(String(pn).trim()) || /^(81349|81348|80204|81343|81346|96906|88044)$/.test(cage);
async function pnCheck(env, pn, cage, maker, item, nsn, others) {
  if (isSpec(pn, cage)) return { d: now().slice(0, 10), l: [], spec: true, engines: { search: !!env.BRAVE_API_KEY, mouser: !!env.MOUSER_API_KEY }, looked: 0 };
  const IW = itemWords(item), BW = [...new Set([maker, ...String(others || '').split('|')].flatMap(brandWords))].filter((w) => !IW.some((i) => w.startsWith(i) || i.startsWith(w))), niin = /^\d{13}$/.test(nsn || '') ? nsn.slice(4) : '';
  const niinRe = niin ? new RegExp(`${niin.slice(0, 2)}[-\\s]?${niin.slice(2, 5)}[-\\s]?${niin.slice(5)}`) : null;
  // Tested on 20 real parts (Dec 2026): requiring the maker brand in the page title or the site's domain beat
  // "brand anywhere + item word": cross-reference and wrong-product pages mention the maker only in passing.
  const brandHead = (title, site) => !BW.length || hasWord(title || '', BW).length > 0 || BW.some((w) => site.toUpperCase().replace(/[^A-Z0-9]/g, '').includes(w.replace(/[^A-Z0-9]/g, '')));
  const out = { d: now().slice(0, 10), l: [], engines: { search: !!env.BRAVE_API_KEY, mouser: !!env.MOUSER_API_KEY }, looked: 0 };
  const co = coShort(maker), k = pnNorm(pn), jobs = [];
  if (env.MOUSER_API_KEY) jobs.push((async () => {
    const r = await timed(fetch(`https://api.mouser.com/api/v1/search/partnumber?apiKey=${encodeURIComponent(env.MOUSER_API_KEY)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ SearchByPartRequest: { mouserPartNumber: pn, partSearchOptions: 'Exact' } }) }), 8000);
    const j = await r.json(); for (const p of (j.SearchResults && j.SearchResults.Parts) || []) {
      if (pnNorm(p.ManufacturerPartNumber) !== k) continue;
      const pb = (p.PriceBreaks || [])[0];
      out.l.push({ u: p.ProductDetailUrl, site: 'mouser.com', how: 'api', price: pb ? `${pb.Price} (qty ${pb.Quantity})` : '', note: `Mouser lists ${p.Manufacturer || ''} ${p.ManufacturerPartNumber}${p.Availability ? ' · ' + p.Availability : ''}`.trim() });
    }
  })().catch(() => {}));
  if (env.BRAVE_API_KEY) jobs.push((async () => {
    const qpn = String(pn).trim().replace(/\s*([-\/])\s*/g, '$1');   // "FTH-5A-RT -C" is printed "FTH-5A-RT-C"
    // Sellers often print the P/N with a different separator (NG318B-10 vs NG318B/10): search that spelling too.
    const alt = /[-\/]/.test(qpn) ? qpn.replace(/[-\/](?=[^-\/]*$)/, (m) => (m === '-' ? '/' : '-')) : '';
    const qs = [`"${qpn}"${co ? ` "${co}"` : ''}`, `"${qpn}"`, ...(alt ? [`"${alt}"`] : [])], seen = new Set(), cands = [];
    for (const q of qs) {
      if (cands.length >= 12) break;
      if (!(await braveTake(env))) { out.limited = true; break; }
      const r = await timed(fetch(`https://api.search.brave.com/res/v1/web/search?count=15&q=${encodeURIComponent(q)}`, { headers: { Accept: 'application/json', 'X-Subscription-Token': env.BRAVE_API_KEY } }), 8000);
      if (r.status === 402 || r.status === 429) { await braveStop(env); out.limited = true; break; }
      const j = await r.json();
      for (const x of (j.web && j.web.results) || []) { const s = siteOf(x.url); if (!s || NSN_SITES.test(s) || seen.has(x.url)) continue; seen.add(x.url); cands.push(x); if (cands.length >= 12) break; }
    }
    await Promise.all(cands.map(async (x) => {
      const snip = pnOnPage(`${x.title || ''} ${x.description || ''} ${(x.extra_snippets || []).join(' ')}`, pn);
      let how = '', note = '';
      try {
        const r = await timed(fetch(x.url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36', Accept: 'text/html,*/*' }, redirect: 'follow' }), 7000);
        out.looked++;
        if (r.ok) { const html = (await r.text()).slice(0, 1_500_000); const text = html.replace(/<[^>]+>/g, ' ');
          if (pnOnPage(html, pn) && brandHead(x.title, siteOf(x.url)) && !(niinRe && niinRe.test(text))) { how = 'page'; note = (x.title || '').slice(0, 90); } }
      } catch {}
      if (!how && snip && brandHead(x.title, siteOf(x.url))) { how = 'listing'; note = `${(x.title || '').slice(0, 80)} (site blocks automatic checks; P/N shown in its search listing)`; }
      if (how) out.l.push({ u: x.url, site: siteOf(x.url), how, price: '', note: note || (x.title || '').slice(0, 90) });
    }));
  })().catch((e) => { out.error = String(e.message || e); }));
  await Promise.all(jobs);
  const rank = { api: 0, page: 1, listing: 2 };
  // The maker's own website first (its domain contains a maker brand word), then catalog API, page, listing.
  const own = (x) => (BW.some((w) => x.site.toUpperCase().replace(/[^A-Z0-9]/g, '').includes(w.replace(/[^A-Z0-9]/g, ''))) ? 0 : 1);
  out.l.sort((a, b) => own(a) - own(b) || rank[a.how] - rank[b.how]); out.l = out.l.slice(0, 10);
  return out;
}

// ---------- main ----------
// On-time start of the daily DIBBS update (cron in wrangler.toml). GitHub's own scheduler often starts it hours late.
// Needs the DAILY_START_TOKEN secret: a fine-grained GitHub token for this repo with Actions read/write.
async function startDailyUpdate(env) {
  if (!env.DAILY_START_TOKEN) { console.log('No DAILY_START_TOKEN: leaving the daily update to the GitHub schedule.'); return 'no_token'; }
  const gh = (path, init = {}) => fetch(`https://api.github.com/repos/${env.GH_REPO}/actions/workflows/daily.yml/${path}`, {
    ...init, headers: { Authorization: 'Bearer ' + env.DAILY_START_TOKEN, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'bidpilot-api' } });
  const r = await gh('runs?per_page=10');
  if (r.ok && ((await r.json()).workflow_runs || []).some(x => x.status !== 'completed')) { console.log('An update is already running or waiting.'); return 'already_running'; }
  const d = await gh('dispatches', { method: 'POST', body: JSON.stringify({ ref: 'main' }) });
  if (!d.ok) throw new Error(`Daily update not started: GitHub HTTP ${d.status} ${(await d.text()).slice(0, 200)}`);
  console.log('Daily update started.'); return 'started';
}

export default {
  async scheduled(event, env) {
    if (event.cron === '*/5 * * * *') { await ensureSchema(env.DB); try { await sendReminders(env); } finally { await zohoCron(env); } return; }
    await startDailyUpdate(env);
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return fetch(request); // static site passes through
    const path = url.pathname.slice(5).replace(/\/$/, '');
    try {
      const db = env.DB;
      await ensureSchema(db);
      const email = await accessIdentity(request, env);
      if (!email) return err(401, 'not_signed_in', 'Sign in through Cloudflare Access.');
      const me = await loadMe(db, env, email);
      if (me.error) return err(me.status, me.error, { not_invited: 'Your account is not set up yet. Ask the administrator to invite you.', disabled: 'Your access has been turned off by the administrator.', workspace_locked: 'Your workspace is locked by the administrator.' }[me.error]);
      const { user, ws, isAdmin } = me;

      if (path === 'me') return json({ email, name: user.name, role: user.role, admin: isAdmin, workspace: { id: ws.id, name: ws.name, locked: !!ws.locked } });

      if (path === 'pncheck' && request.method === 'GET') {
        const pn = (url.searchParams.get('pn') || '').slice(0, 60), cage = (url.searchParams.get('cage') || '').toUpperCase().slice(0, 5), maker = (url.searchParams.get('maker') || '').slice(0, 120);
        if (pnNorm(pn).length < 3) return err(400, 'bad_request', 'Part number too short.');
        const k = 'v4:' + pnNorm(pn) + '|' + cage;   // v2: stricter matching (old v1 cache entries are ignored)
        const item = (url.searchParams.get('item') || '').slice(0, 80), nsn = (url.searchParams.get('nsn') || '').replace(/\D/g, '').slice(0, 13);
        if (!url.searchParams.get('refresh')) { const row = await db.prepare('SELECT d, data FROM pn_src WHERE k = ?').bind(k).first(); if (row && (Date.now() - new Date(row.d)) / 864e5 < 30) return json({ ...JSON.parse(row.data), cached: true }); }
        const others = (url.searchParams.get('others') || '').slice(0, 400);   // other makers cataloged with the same P/N
        const res = await pnCheck(env, pn, cage, maker, item, nsn, others);
        const u = await db.prepare('SELECT n FROM usage WHERE k = ?').bind(braveKey()).first();
        res.used = u ? u.n : 0; res.cap = Number(env.BRAVE_MONTHLY_CAP || 900);
        await db.prepare("DELETE FROM pn_src WHERE k NOT LIKE 'v4:%'").run();
        if ((res.engines.search || res.engines.mouser) && !res.limited) await db.prepare('INSERT INTO pn_src (k, d, data) VALUES (?,?,?) ON CONFLICT(k) DO UPDATE SET d = excluded.d, data = excluded.data').bind(k, res.d, JSON.stringify(res)).run();
        return json(res);
      }

      if (path === 'crm' && request.method === 'GET') {
        const row = await db.prepare('SELECT data, version, updated, updated_by FROM crm WHERE workspace = ?').bind(ws.id).first();
        return json(row ? { version: row.version, updated: row.updated, updated_by: row.updated_by, data: JSON.parse(row.data) } : { version: 0, data: null });
      }
      if (path === 'crm' && request.method === 'PUT') {
        const body = await request.json().catch(() => null);
        if (!body || typeof body.data !== 'object' || typeof body.version !== 'number') return err(400, 'bad_request', 'Expected {version, data}.');
        if (!('todos' in body.data)) {   // a browser tab still running the version from before the To-do list: keep the list
          const kept = await db.prepare(`SELECT json_extract(data, '$.todos') AS t FROM crm WHERE workspace = ?`).bind(ws.id).first();
          if (kept && kept.t) body.data.todos = JSON.parse(kept.t);
        }
        const text = JSON.stringify(body.data);
        if (text.length > MAX_CRM_BYTES) return err(413, 'too_large', 'This workspace’s data is over the 1.8 MB limit.');
        let res;
        if (body.version === 0) res = await db.prepare('INSERT OR IGNORE INTO crm (workspace, data, version, updated, updated_by) VALUES (?,?,1,?,?)').bind(ws.id, text, now(), email).run();
        else res = await db.prepare('UPDATE crm SET data = ?, version = version + 1, updated = ?, updated_by = ? WHERE workspace = ? AND version = ?').bind(text, now(), email, ws.id, body.version).run();
        if (!res.meta.changes) return err(409, 'conflict', 'Someone else saved first. Reload and merge.');
        return json({ ok: true, version: body.version + 1 });
      }

      if (path === 'settings' && request.method === 'GET') {
        const row = await db.prepare('SELECT data FROM settings WHERE email = ?').bind(email).first();
        const co = await db.prepare('SELECT data FROM ws_settings WHERE workspace = ?').bind(ws.id).first();
        return json({ data: row ? JSON.parse(row.data) : null, company: co ? JSON.parse(co.data) : null, canEditCompany: isAdmin || user.role === 'owner' });
      }
      if (path === 'settings' && request.method === 'PUT') {
        const body = await request.json().catch(() => null);
        if (!body || typeof body.data !== 'object') return err(400, 'bad_request', 'Expected {data}.');
        const clean = { ...body.data }; delete clean.token; delete clean.repo; // never store GitHub credentials
        await db.prepare('INSERT INTO settings (email, data, updated) VALUES (?,?,?) ON CONFLICT(email) DO UPDATE SET data = excluded.data, updated = excluded.updated').bind(email, JSON.stringify(clean).slice(0, 200000), now()).run();
        // Company answers (CAGE, business type, DIBBS certifications) belong to the workspace; owners set them.
        if (body.company && typeof body.company === 'object') {
          if (!(isAdmin || user.role === 'owner')) return json({ ok: true, companySaved: false, message: 'Only a workspace owner can change the company answers.' });
          await db.prepare('INSERT INTO ws_settings (workspace, data, updated, updated_by) VALUES (?,?,?,?) ON CONFLICT(workspace) DO UPDATE SET data = excluded.data, updated = excluded.updated, updated_by = excluded.updated_by').bind(ws.id, JSON.stringify(body.company).slice(0, 50000), now(), email).run();
        }
        return json({ ok: true, companySaved: !!body.company });
      }

      if (path === 'zoho' || path.startsWith('zoho/')) return zohoApi(request, env, { email, ws, isAdmin }, path.slice(5), { json, err, audit: (action, detail) => audit(db, email, action, detail) });
      if (path === 'review') return reviewApi(request, env, { isAdmin }, { json, err, audit: (action, detail) => audit(db, email, action, detail) });
      if (path.startsWith('push/')) return pushApi(request, db, email, path.slice(5));

      if (path.startsWith('admin/')) {
        if (!isAdmin) return err(403, 'admin_only', 'Administrator only.');
        return admin(request, env, db, email, path.slice(6));
      }
      return err(404, 'not_found', 'Unknown API path.');
    } catch (e) {
      return err(500, 'server_error', String(e.message || e));
    }
  },
};
