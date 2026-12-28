// BidPilot — Zoho Mail connection. Puts emails on the RFQ they are about and, if allowed, sends the ones you write.
// Every few minutes (cron in wrangler.toml) this lists new mail in the connected mailbox, reads each message once, and
//   - keeps it for the RFQ when it names a solicitation, contract or PO number, NSN or part number in the bid pipeline,
//     or carries on a conversation already filed there
//   - keeps only sender, subject and date when just the address is known, or it can't tell which RFQ; a person picks
//   - otherwise keeps nothing but the message's id, so it isn't read again
// The website (emails.js) moves kept emails into the RFQ's record; rows here are deleted once they are there.
//
// Access: OAuth with three READ scopes. Sending adds one more, messages.CREATE, which the administrator approves separately.
// None of them can delete or change mail. An email is sent only by POST zoho/send, from the signed-in person who connected
// the mailbox: nothing on the timer sends. Each send has its own id and is tried once, so a retry can't send it twice.
// Secrets (Cloudflare → Worker → Settings → Variables and Secrets): ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET.
// Zoho's tokens are stored encrypted in D1 with a key derived from ZOHO_CLIENT_SECRET.

const ACCOUNTS = 'https://accounts.zoho.com', MAIL = 'https://mail.zoho.com/api';   // US data center
const SCOPES = 'ZohoMail.messages.READ,ZohoMail.accounts.READ,ZohoMail.folders.READ';
const FILE_MAX = 21 * 1024 * 1024;   // 20 MB of file plus the form around it
const SEND_SCOPE = 'ZohoMail.messages.CREATE';
const DAY = 864e5;
const BACKFILL_DAYS = 30;      // how far back the first run looks
const OVERLAP_DAYS = 3;        // later runs re-list this many days, so a late or moved message isn't missed
const EVERY_MS = 8 * 60e3;     // time between checks once caught up
const PER_RUN = 8;             // messages read per run, and
const MAX_CALLS = 38;          // calls to Zoho per run (Cloudflare allows 50 on the free plan)
const NOTE_MAX = 800;
const CRM_FULL = 1_500_000;    // stop adding emails before the workspace's 1.8 MB limit
const SKIP_FOLDERS = new Set(['drafts', 'templates', 'spam', 'trash', 'outbox', 'snoozed']);
const DONE = ['Lost', 'Pass'];

const now = () => new Date().toISOString();
const low = (s) => String(s || '').toLowerCase().trim();
const squash = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const nyDate = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

let schemaReady = false;
async function ensureZohoSchema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS zoho_conn (workspace TEXT PRIMARY KEY, refresh TEXT NOT NULL, access TEXT, access_exp INTEGER NOT NULL DEFAULT 0, account TEXT NOT NULL, address TEXT NOT NULL, own TEXT NOT NULL, since INTEGER NOT NULL, last_run INTEGER NOT NULL DEFAULT 0, last_ok TEXT, busy INTEGER NOT NULL DEFAULT 1, error TEXT, by_email TEXT NOT NULL, created TEXT NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS zoho_state (state TEXT PRIMARY KEY, email TEXT NOT NULL, exp INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS zoho_seen (workspace TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, tries INTEGER NOT NULL, PRIMARY KEY (workspace, id))'),
    db.prepare('CREATE TABLE IF NOT EXISTS zoho_out (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, at INTEGER NOT NULL, addr TEXT NOT NULL, subject TEXT NOT NULL, keys TEXT NOT NULL, status TEXT NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS zoho_mail (workspace TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, folder TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (workspace, id))'),
  ]);
  if (!(await db.prepare('PRAGMA table_info(zoho_conn)').all()).results.some((c) => c.name === 'can_send')) await db.prepare('ALTER TABLE zoho_conn ADD COLUMN can_send INTEGER NOT NULL DEFAULT 0').run().catch((e) => { if (!/duplicate/i.test(e.message)) throw e; });
  schemaReady = true;
}

// ---------- tokens ----------
const enc = new TextEncoder();
const b64 = (u) => btoa(String.fromCharCode(...u)), unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function sealKey(env) {
  const k = await crypto.subtle.importKey('raw', enc.encode(env.ZOHO_CLIENT_SECRET), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: enc.encode('bidpilot zoho tokens') }, k, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function seal(env, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12)), ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await sealKey(env), enc.encode(text));
  return b64(iv) + '.' + b64(new Uint8Array(ct));
}
async function unseal(env, s) {
  const [iv, ct] = s.split('.').map(unb64);
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await sealKey(env), ct));
}
class ZohoError extends Error { constructor(message, status, reconnect) { super(message); this.status = status; this.reconnect = !!reconnect; } }
async function tokenCall(env, params) {
  const r = await fetch(ACCOUNTS + '/oauth/v2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.ZOHO_CLIENT_ID, client_secret: env.ZOHO_CLIENT_SECRET, ...params }) });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) {
    const bad = ['invalid_code', 'invalid_client', 'invalid_client_secret', 'access_denied'].includes(j.error);
    throw new ZohoError(bad ? 'Zoho no longer accepts this connection. Connect Zoho again.' : `Zoho sign-in is not answering (${j.error || 'HTTP ' + r.status}).`, r.status, bad);
  }
  return j;
}
async function accessToken(env, conn) {
  if (conn.access && conn.access_exp > Date.now() + 60e3) try { return await unseal(env, conn.access); } catch { /* secret was changed: get a new one */ }
  let refresh; try { refresh = await unseal(env, conn.refresh); } catch { throw new ZohoError('The Zoho secret in Cloudflare was changed. Connect Zoho again.', 401, true); }
  const j = await tokenCall(env, { grant_type: 'refresh_token', refresh_token: refresh });
  await env.DB.prepare('UPDATE zoho_conn SET access = ?, access_exp = ? WHERE workspace = ?').bind(await seal(env, j.access_token), Date.now() + (Number(j.expires_in) || 3600) * 1000, conn.workspace).run();
  return j.access_token;
}
// Reads only: every call here is a GET. The one call that sends is in sendMail.
function mailApi(token) {
  const api = async (path) => {
    api.calls++;
    const r = await fetch(MAIL + path, { headers: { Authorization: 'Zoho-oauthtoken ' + token, Accept: 'application/json' } });
    // Ids are longer than a JavaScript number can hold, so keep them as text.
    const text = (await r.text()).replace(/"(messageId|folderId|accountId|threadId)"\s*:\s*(\d+)/g, '"$1":"$2"');
    if (!r.ok) throw new ZohoError(`Zoho Mail answered HTTP ${r.status}.`, r.status);
    return JSON.parse(text).data;
  };
  api.calls = 0;
  return api;
}

// ---------- reading a message ----------
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', bull: '•', hellip: '…', trade: '™', reg: '®' };
const chr = (n) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '');
export const unent = (s) => String(s || '').replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,8}));/gi, (m, h, d, n) => (h ? chr(parseInt(h, 16)) : d ? chr(+d) : ENT[n.toLowerCase()] ?? m));
export function htmlText(s) {
  return unent(String(s || '').slice(0, 150_000).replace(/<(style|script|head|title)\b[\s\S]*?<\/\1\s*>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ').replace(/[\r\n]+/g, ' ')
    .replace(/<br\b[^>]*>|<\/(p|div|tr|li|h\d|blockquote)\s*>/gi, '\n').replace(/<\/t[dh]\s*>/gi, ' ').replace(/<[^>]*>/g, ''))
    .replace(/[ \t\u00a0]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
// What this email says, without the earlier emails quoted under it.
export function newest(s) {
  const m = /\n(?:>|On [^\n]{5,120}(?:\n[^\n]{0,80})?wrote:|-{2,} ?(?:Original|Forwarded) Message|_{10,}|From: ?[^\n]+\n(?:Sent|Date): ?|---- On )/i.exec('\n' + s);
  return (m && s.slice(0, Math.max(0, m.index - 1)).trim()) || s;
}
const addrs = (s) => unent(s).match(/[A-Z0-9._%+'-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [];
const nameOf = (s) => { const t = unent(s), n = t.split('<')[0].replace(/["']/g, '').trim(); return t.includes('<') && !n.includes('@') ? n : ''; };

// Which pipeline RFQs is this about? {kind:'match', keys, why} | {kind:'pick', keys, sols, why} | null (keep nothing)
const bareSubj = (s) => low(s).replace(/^((re|fw|fwd)\s*:\s*)+/, '').replace(/\s+/g, ' ');
const sameTalk = (a, b) => (!!a.th && a.th === b.th) || (!!a.addr && low(a.addr) === low(b.addr) && bareSubj(a.subject).length >= 8 && bareSubj(a.subject) === bareSubj(b.subject));
// Quote, order and tracking numbers: 6 or more digits in a row. Not dates (20261228) or NSNs.
const refsIn = (s) => (String(s || '').toUpperCase().match(/\b[A-Z0-9]*\d{6}[A-Z0-9]*(?:-\d{1,3})*\b/g) || []).filter((x) => !/^(20\d{6}|\d{6}|\d{13})$/.test(x));
const last4 = (s) => squash(s).slice(-4);
export function matchMail(subject, text, addr, crm, th) {
  const raw = ` ${subject}\n${text} `.toUpperCase(), sq = squash(raw), P = Object.entries(crm.pipeline || {}).filter(([, p]) => p && p.row && p.row[0]);
  const num = P.filter(([, p]) => [p.row[0], p.won && p.won.order, p.won && p.won.contract].some((x) => squash(x).length >= 10 && sq.includes(squash(x))));
  const has = (t) => { for (let i = raw.indexOf(t); i >= 0; i = raw.indexOf(t, i + 1)) if (!/[A-Z0-9]/.test(raw[i - 1]) && !/[A-Z0-9]/.test(raw[i + t.length] || ' ')) return true; return false; };
  // Your own PO and quote numbers: T2R-YYMMDD-, then the last 4 of the contract or solicitation. A PO saved on the order counts first.
  const O = Object.entries(crm.orders || {}).filter(([, o]) => o), orderOf = (p) => { const n = p.won && squash(p.won.order || p.won.contract); return n ? O.filter(([id, o]) => id.split('|').some((x) => squash(x) === n) || squash(o.order || o.contract) === n).map((x) => x[1]) : []; };
  const pos = [...new Set(raw.match(/\bT2R-\d{6}-[A-Z0-9]{4}\b/g) || [])], byPo = [], unsure = [];
  for (const po of pos) {
    const saved = P.filter(([, p]) => orderOf(p).some((o) => `${o.po || ''} ${(o.poData && o.poData.poNum) || ''}`.toUpperCase().includes(po)));
    const l = saved.length ? saved : P.filter(([, p]) => last4(p.row[0]) === last4(po) || (p.won && last4(p.won.order || p.won.contract) === last4(po)));
    (l.length === 1 || saved.length ? byPo : unsure).push(...l);
  }
  const sure = [...new Set([...num, ...byPo].map((x) => x[0]))];
  if (sure.length) return { kind: 'match', keys: sure, why: num.length ? 'solicitation number' : 'PO number' };
  if (unsure.length) return { kind: 'pick', keys: [...new Set(unsure.map((x) => x[0]))], why: 'PO number' };
  const open = P.filter(([, p]) => !DONE.includes(p.status)), one = (l, why) => (l.length === 1 ? { kind: 'match', keys: [l[0][0]], why } : l.length ? { kind: 'pick', keys: l.map((x) => x[0]), why } : null);
  const nsns = new Set((raw.match(/\b\d{4}-?\d{2}-?\d{3}-?\d{4}\b/g) || []).map(squash));
  const word = (pn) => { pn = String(pn || '').toUpperCase().trim(); return pn.length >= 5 && /\d/.test(pn) && (pn.length >= 7 || /[A-Z]/.test(pn)) && has(pn); };   // short plain numbers turn up everywhere
  const filed = P.map(([k, p]) => [k, p, Object.values(p.emails || {}).filter((e) => e && !e.del)]), me = { th, addr, subject };
  const thread = th ? filed.filter(([, , E]) => E.some((e) => e.th === th || e.z === th || e.id === 'z' + th)) : [];   // one request can cover several RFQs
  if (thread.length) return { kind: 'match', keys: thread.map((x) => x[0]), why: 'conversation' };
  const strong = one(filed.filter(([, , E]) => E.some((e) => sameTalk(e, me))), 'conversation')
    || one(filed.filter(([, p, E]) => [...orderOf(p).flatMap((o) => refsIn(`${o.po || ''} ${(o.poData && o.poData.quoteRef) || ''}`)), ...E.flatMap((e) => refsIn(e.subject))].some(has)), 'quote or order number')
    || one(open.filter(([, p]) => nsns.has(String(p.row[1]))), 'NSN') || one(open.filter(([, p]) => (p.row[15] || []).some((a) => word(a[1])) || word(p.supPn)), 'part number');
  if (strong) return strong;
  const S = crm.suppliers || {}, a = low(addr), known = a && Object.values(S).some((s) => s && low(s.email) === a);
  const linked = a ? open.filter(([, p]) => Object.values(p.emails || {}).some((e) => e && low(e.addr) === a) || Object.entries(p.quotes || {}).some(([sid, q]) => q && q.requested && S[sid] && low(S[sid].email) === a)) : [];
  if (known || linked.length) return { kind: 'pick', keys: linked.map((x) => x[0]), why: 'address' };
  // An RFQ that isn't in the pipeline yet. Long lists of solicitations are bulk notices.
  const sols = [...new Set((raw.match(/\bSP[A-Z0-9]{4}[- ]?\d{2}[- ]?[A-Z][- ]?[A-Z0-9]{4}\b/g) || []).map(squash))];
  return sols.length && sols.length < 4 ? { kind: 'pick', keys: [], sols, why: 'solicitation number' } : null;
}

// ---------- checking the mailbox ----------
async function readMessage(api, conn, folder, id) {
  const d = await api(`/accounts/${conn.account}/folders/${folder}/messages/${id}/content?includeBlockContent=true`);
  return htmlText(d && d.content);
}
async function loadCrm(db, W) { const row = await db.prepare('SELECT data FROM crm WHERE workspace = ?').bind(W).first(); return row ? JSON.parse(row.data) : {}; }
// A waiting email whose RFQ is now known: read its text and hand it to the website.
async function fileIt(db, W, api, conn, row, keys, extra) {
  let text = '', missing = false;
  try { text = await readMessage(api, conn, row.folder, row.id); } catch (e) { if (e.status !== 404 && e.status !== 400) throw e; missing = true; }   // moved or deleted in Zoho: keep what we have
  const { sols, ...old } = JSON.parse(row.data), data = { ...old, keys, ...extra, note: newest(text).slice(0, NOTE_MAX) };
  await db.prepare(`UPDATE zoho_mail SET kind = 'match', data = ? WHERE workspace = ? AND id = ?`).bind(JSON.stringify(data), W, row.id).run();
  return { missing, item: { id: row.id, kind: 'match', ...data } };
}
async function poll(env, conn) {
  const db = env.DB, W = conn.workspace, api = mailApi(await accessToken(env, conn)), own = new Set(JSON.parse(conn.own));
  const folders = ((await api(`/accounts/${conn.account}/folders`)) || []).filter((f) => !SKIP_FOLDERS.has(low(f.folderType)) && !SKIP_FOLDERS.has(low(f.folderName)))
    .sort((a, b) => (low(b.folderName) === 'inbox') - (low(a.folderName) === 'inbox') || (low(b.folderType) === 'sent') - (low(a.folderType) === 'sent'));
  const seen = new Map((await db.prepare('SELECT id, tries FROM zoho_seen WHERE workspace = ?').bind(W).all()).results.map((r) => [r.id, r.tries]));
  const fresh = new Map(), room = () => api.calls < MAX_CALLS - PER_RUN;
  let missed = false;
  // Mail from one of your addresses to another. Its Sent copy is the sent one, any other copy the received one.
  const sentBox = new Set(folders.filter((f) => low(f.folderType) === 'sent').map((f) => String(f.folderId)));
  const toSelf = (m) => { const to = addrs(m.toAddress); return own.has(low(addrs(m.fromAddress)[0] || '')) && to.length > 0 && to.every((a) => own.has(low(a))); };
  for (const f of folders) for (let start = 1; ; start += 200) {
    if (!room()) { missed = true; break; }
    const L = (await api(`/accounts/${conn.account}/messages/view?folderId=${encodeURIComponent(f.folderId)}&start=${start}&limit=200&includeto=true`)) || [];
    for (const m of L) {
      const n = seen.get(m.messageId) ?? 0, self = toSelf(m);
      if (+m.receivedTime > conn.since && n < 3 && (n >= 0 || (self && n === -1))) fresh.set(m.messageId, { ...m, folderId: f.folderId, self });   // -1: mail to yourself used to be skipped, so it is read once more (done = -2)
    }
    if (L.length < 200 || !L.some((m) => +m.receivedTime > conn.since)) break;
  }
  const todo = [...fresh.values()].sort((a, b) => a.receivedTime - b.receivedTime), batch = todo.slice(0, PER_RUN); let kept = 0, crm = null;
  if (batch.length) {
    crm = await loadCrm(db, W);
    const sent = (await db.prepare("SELECT at, addr, subject, keys FROM zoho_out WHERE workspace = ? AND status != 'failed'").bind(W).all()).results;
    // Counted before reading, so a message that crashes the run is given up after 3 tries instead of blocking the rest.
    const count = (l, n) => l.map((m) => ({ id: m.messageId, at: +m.receivedTime, tries: (seen.get(m.messageId) || 0) + n }));
    await store(db, W, count(batch, 1), []);
    for (const [i, m] of batch.entries()) {
      const id = m.messageId, at = +m.receivedTime, from = addrs(m.fromAddress)[0] || '', done = m.self ? -2 : -1, out = m.self ? sentBox.has(String(m.folderId)) : own.has(low(from));
      const to = addrs(m.toAddress).filter((a) => m.self || !own.has(low(a))), addr = out ? to[0] : from;
      if (!addr) { await store(db, W, [{ id, at, tries: -1 }], []); continue; }
      let text; try { text = await readMessage(api, conn, m.folderId, id); }
      catch (e) { if (!(e instanceof ZohoError) || [401, 403, 429].includes(e.status) || e.status >= 500) { await store(db, W, count(batch.slice(i), 0), []); throw e; } continue; }
      const subject = unent(m.subject).slice(0, 200), th = m.threadId && m.threadId !== '0' ? String(m.threadId) : '', 
        mineOut = (out || m.self) && sent.find((s) => s.addr === low(to[0]) && bareSubj(s.subject) === bareSubj(subject) && Math.abs(s.at - at) < 10 * 60e3),   // written in BidPilot: the RFQ is known
        hit = mineOut ? { kind: 'match', keys: JSON.parse(mineOut.keys), why: 'sent from BidPilot' } : matchMail(subject, text, addr, crm, th);
      if (!hit || (m.self && hit.why === 'address')) { await store(db, W, [{ id, at, tries: done }], []); continue; }
      const sup = Object.values(crm.suppliers || {}).find((s) => s && low(s.email) === low(addr));
      const who = (sup && sup.name) || nameOf(out ? unent(m.toAddress).split(/,(?=[^,]*@)/).find((x) => x.includes(addr)) || '' : m.fromAddress) || (!out && !String(m.sender || '').includes('@') ? unent(m.sender) : '');
      kept++;
      await store(db, W, [{ id, at, tries: done }], [{ id, at, kind: hit.kind, folder: m.folderId, data: { dir: out ? 'out' : 'in', date: nyDate(at), ts: at, who: String(who || '').slice(0, 120), addr, subject, ...(th ? { th } : {}), keys: hit.keys.slice(0, 20), why: hit.why, ...(m.hasAttachment != null ? { att: !['0', 'false', ''].includes(String(m.hasAttachment)) } : {}),
        ...(hit.sols ? { sols: hit.sols } : {}), ...(hit.kind === 'match' ? { note: newest(text).slice(0, NOTE_MAX) } : {}) } }]);
    }
  }
  // Emails still waiting for a choice are looked at again: a PO may have been saved or the conversation filed since.
  const wait = (await db.prepare("SELECT id, folder, data FROM zoho_mail WHERE workspace = ? AND kind = 'pick' ORDER BY at DESC LIMIT 100").bind(W).all()).results;
  if (wait.length) {
    crm = crm || (await loadCrm(db, W)); let n = 0;
    for (const r of wait) { const d = JSON.parse(r.data), hit = matchMail(d.subject, '', d.addr, crm, d.th); if (!hit || hit.kind !== 'match' || n >= 4 || api.calls >= MAX_CALLS) continue; n++; await fileIt(db, W, api, conn, r, hit.keys, { why: hit.why }); }
  }
  // Caught up: from now on only the last few days are listed again.
  const left = todo.length - batch.length, since = left || missed ? conn.since : Math.max(conn.since, Date.now() - OVERLAP_DAYS * DAY);
  await db.batch([
    db.prepare('UPDATE zoho_conn SET since = ?, last_run = ?, last_ok = ?, busy = ?, error = ? WHERE workspace = ?').bind(since, Date.now(), now(), left ? 1 : 0, missed ? 'This mailbox has more folders or mail than one check can list, so some emails may be missing.' : null, W),
    db.prepare('DELETE FROM zoho_seen WHERE workspace = ? AND at < ?').bind(W, since - DAY),
    db.prepare('DELETE FROM zoho_out WHERE workspace = ? AND at < ?').bind(W, Math.min(since, Date.now() - BACKFILL_DAYS * DAY)),
  ]);
  return { read: batch.length, kept, left };
}
// Nothing is stored if the mailbox was disconnected while a check was running.
async function store(db, W, mark, keep) {
  const S = [], still = 'EXISTS (SELECT 1 FROM zoho_conn WHERE workspace = ?1)';
  if (keep.length) S.push(db.prepare(`INSERT OR IGNORE INTO zoho_mail (workspace, id, kind, folder, at, data) SELECT ?1, value->>'id', value->>'kind', value->>'folder', value->>'at', value->>'data' FROM json_each(?2) WHERE ${still}`).bind(W, JSON.stringify(keep.map((k) => ({ ...k, data: JSON.stringify(k.data) })))));
  if (mark.length) S.push(db.prepare(`INSERT OR REPLACE INTO zoho_seen (workspace, id, at, tries) SELECT ?1, value->>'id', value->>'at', value->>'tries' FROM json_each(?2) WHERE ${still}`).bind(W, JSON.stringify(mark)));
  if (S.length) await db.batch(S);
}
async function runOne(env, conn) {
  // Claim the run first, so the timer and "Check now" don't read the same mail at the same time.
  const c = await env.DB.prepare('UPDATE zoho_conn SET last_run = ? WHERE workspace = ? AND last_run = ?').bind(Date.now(), conn.workspace, conn.last_run).run();
  if (!c.meta.changes) return { read: 0, kept: 0, left: 0 };
  try { return await poll(env, conn); }
  catch (e) { await env.DB.prepare('UPDATE zoho_conn SET error = ?, busy = ? WHERE workspace = ?').bind(String(e.message || e).slice(0, 300), e.reconnect ? -1 : conn.busy, conn.workspace).run(); throw e; }
}
export async function zohoCron(env) {
  if (!env.ZOHO_CLIENT_ID || !env.ZOHO_CLIENT_SECRET) return;
  await ensureZohoSchema(env.DB);
  const { results } = await env.DB.prepare('SELECT z.* FROM zoho_conn z JOIN workspaces w ON w.id = z.workspace WHERE w.locked = 0 AND z.busy >= 0 AND (z.busy = 1 OR z.last_run < ?) ORDER BY z.last_run LIMIT 1').bind(Date.now() - EVERY_MS).all();
  for (const conn of results) try { const r = await runOne(env, conn); console.log(`Zoho: read ${r.read}, kept ${r.kept}, ${r.left} to go.`); } catch (e) { console.log('Zoho check failed: ' + e.message); }
}

// ---------- sending ----------
// Addresses Zoho lists for this mailbox. Zoho has the last word: it refuses a From address it doesn't allow.
function sendersOf(acc) {
  const out = new Map(), add = (a, name) => { a = String(a || '').trim(); if (/^[^@\s]+@[^@\s]+$/.test(a) && !out.has(low(a))) out.set(low(a), { address: a, name: String(name || '') }); };
  if (!acc) return [];
  const S = (acc.sendMailDetails || []).filter((x) => x && x.status !== false);
  add(acc.primaryEmailAddress, (S.find((x) => low(x.fromAddress) === low(acc.primaryEmailAddress)) || {}).displayName);
  for (const x of S) add(x.fromAddress, x.displayName);
  for (const x of acc.emailAddress || []) if (x && x.isConfirmed !== false) add(x.mailId);
  return [...out.values()];
}
function addrList(v) {   // "Name <a@b.com>, c@d.com" -> addresses, or null if one of them isn't an address
  const parts = String(v || '').replace(/"[^"]*"/g, '').split(/[,;\n]/).map((x) => x.trim()).filter(Boolean), L = parts.map((x) => (/<([^<>]+)>\s*$/.exec(x) || [, x])[1].trim());
  return L.every((x) => /^[A-Z0-9._%+'-]+@[A-Z0-9-]+(\.[A-Z0-9-]+)*\.[A-Z]{2,}$/i.test(x)) ? [...new Set(L)] : null;
}
// Where Zoho keeps an uploaded file, as its upload call returned it.
const fileRef = (f) => { const s = (v) => (typeof v === 'string' || typeof v === 'number') && String(v).length < 600 && !/[\r\n]/.test(v) ? String(v) : ''; const o = f && { storeName: s(f.storeName), attachmentPath: s(f.attachmentPath), attachmentName: s(f.attachmentName) }; return o && o.storeName && o.attachmentPath && o.attachmentName ? o : null; };
async function sendMail(env, conn, b, { json, err, audit }) {
  const db = env.DB, W = conn.workspace; b = b || {};
  const id = String(b.id || ''), to = addrList(b.to), cc = addrList(b.cc), bcc = addrList(b.bcc), subject = String(b.subject || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 300), text = String(b.text || '');
  const keys = (Array.isArray(b.keys) ? b.keys : []).filter((k) => typeof k === 'string' && k.length < 200).slice(0, 60), reply = String(b.reply || '');
  if (!/^[a-z0-9-]{16,60}$/i.test(id) || (reply && !/^\d{5,25}$/.test(reply))) return err(400, 'bad_request', 'Reload BidPilot and try again.');
  if (!to || !cc || !bcc) return err(400, 'bad_address', 'One of the email addresses isn\'t valid.');
  if (!to.length) return err(400, 'bad_address', 'Enter who the email is to.');
  if (to.length + cc.length + bcc.length > 20) return err(400, 'too_many', 'Send to 20 people or fewer at a time.');
  if (!subject || !text.trim()) return err(400, 'empty', 'Enter a subject and a message.');
  const files = (Array.isArray(b.files) ? b.files : []).map(fileRef);
  if (files.length > 10 || files.includes(null)) return err(400, 'bad_file', files.length > 10 ? 'Attach 10 files or fewer.' : 'Attach the files again.');
  if (text.length > 200_000) return err(400, 'too_long', 'This message is too long.');
  let token, from;
  try {
    token = await accessToken(env, conn);
    const acc = ((await mailApi(token)('/accounts')) || []).find((a) => String(a.accountId) === conn.account); from = sendersOf(acc).find((x) => low(x.address) === low(b.from));
  } catch (e) { return err(502, 'zoho', `Not sent. ${e.message}`); }
  if (!from) return err(400, 'bad_from', 'Not sent. Zoho doesn\'t list that From address for this mailbox.');
  // Written down before Zoho is called. The same id is never sent again, whatever happens next.
  const claim = await db.prepare("INSERT OR IGNORE INTO zoho_out (id, workspace, at, addr, subject, keys, status) VALUES (?,?,?,?,?,?,'sending')").bind(id, W, Date.now(), low(to[0]), subject, JSON.stringify(keys)).run();
  if (!claim.meta.changes) {
    const old = await db.prepare('SELECT status FROM zoho_out WHERE id = ? AND workspace = ?').bind(id, W).first();
    return old && old.status === 'sent' ? json({ ok: true, again: true, date: nyDate(Date.now()) }) : err(409, 'unknown', 'Zoho never confirmed this email. Check your Sent folder before you send it again.');
  }
  const mark = (s) => db.prepare('UPDATE zoho_out SET status = ? WHERE id = ?').bind(s, id).run();
  let r, body = '';
  try {
    r = await fetch(`${MAIL}/accounts/${conn.account}/messages${reply ? '/' + reply : ''}`, { method: 'POST', signal: AbortSignal.timeout(25e3), headers: { Authorization: 'Zoho-oauthtoken ' + token, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ ...(reply ? { action: 'reply' } : {}), fromAddress: from.name ? `"${from.name.replace(/["\\\r\n<>]/g, '')}" <${from.address}>` : from.address, toAddress: to.join(','), ...(cc.length ? { ccAddress: cc.join(',') } : {}), ...(bcc.length ? { bccAddress: bcc.join(',') } : {}), subject, content: text, ...(files.length ? { attachments: files } : {}), mailFormat: 'plaintext', encoding: 'UTF-8' }) });
    body = await r.text();
  } catch { r = null; }
  if (!r || r.status >= 500) { await mark('unknown'); return err(502, 'unknown', 'Zoho didn\'t confirm whether this was sent. Check your Sent folder before you send it again.'); }
  if (!r.ok) {
    await db.prepare('DELETE FROM zoho_out WHERE id = ?').bind(id).run();   // refused, so it may be corrected and sent
    let why = ''; try { const j = JSON.parse(body), d = j.data || {}; why = String(d.moreInfo || d.errorCode || (j.status && j.status.description) || ''); } catch { /* no reason given */ }
    if (/scope/i.test(body)) { await db.prepare('UPDATE zoho_conn SET can_send = 0 WHERE workspace = ?').bind(W).run(); return err(403, 'no_send', 'Not sent. Zoho hasn\'t allowed sending. Go to Manage → Emails and click Allow sending.'); }
    return err(502, 'refused', `Not sent. Zoho refused it${why ? ': ' + why.slice(0, 200) : ` (HTTP ${r.status})`}.`);
  }
  await mark('sent');
  await audit('email_send', { from: from.address, to: [...to, ...cc, ...bcc], ...(files.length ? { files: files.map((f) => f.attachmentName) } : {}) });
  return json({ ok: true, date: nyDate(Date.now()), addr: to[0] });
}

// ---------- API for the website ----------
// Kept emails still to be put on an RFQ. Ones already in the workspace's data (or whose RFQs are gone) are deleted here.
async function waiting(db, W) {
  const { results } = await db.prepare('SELECT id, kind, data FROM zoho_mail WHERE workspace = ? ORDER BY at DESC LIMIT 200').bind(W).all();
  const items = results.map((r) => ({ id: r.id, kind: r.kind, ...JSON.parse(r.data) }));
  if (!items.some((x) => x.kind === 'match')) return { items };
  const row = await db.prepare('SELECT data FROM crm WHERE workspace = ?').bind(W).first(), text = row ? row.data : '{}', P = JSON.parse(text).pipeline || {};
  const on = (k, id) => { const E = (P[k] || {}).emails || {}; return !!E['z' + id] || Object.values(E).some((e) => e && e.z === id); };
  const gone = items.filter((x) => x.kind === 'match' && x.keys.every((k) => on(k, x.id) || (!P[k] && !x.picked))).map((x) => x.id);
  if (gone.length) await db.prepare('DELETE FROM zoho_mail WHERE workspace = ? AND id IN (SELECT value FROM json_each(?))').bind(W, JSON.stringify(gone)).run();
  const full = text.length > CRM_FULL;
  return { items: items.filter((x) => !gone.includes(x.id) && !(full && x.kind === 'match')), full };
}
export async function zohoApi(request, env, me, path, h) {
  const db = env.DB, { json, err, audit } = h, W = me.ws.id, url = new URL(request.url), ready = !!(env.ZOHO_CLIENT_ID && env.ZOHO_CLIENT_SECRET), redirect = url.origin + '/api/zoho/callback';
  await ensureZohoSchema(db);
  const post = request.method === 'POST';
  if (post && request.headers.get('Origin') !== url.origin) return err(403, 'bad_origin', 'Use the BidPilot website for this.');
  const adminOnly = () => err(403, 'admin_only', 'Only the administrator can change the Zoho connection.');
  const conn = await db.prepare('SELECT * FROM zoho_conn WHERE workspace = ?').bind(W).first();

  const owner = () => !!conn && me.isAdmin && conn.by_email === me.email;   // the person who connected the mailbox

  if (path === '' && request.method === 'GET') {
    const st = { ready, admin: me.isAdmin, connected: !!conn, ...(me.isAdmin ? { redirect } : {}) };
    return json(conn ? { ...st, address: conn.address, last: conn.last_ok, busy: conn.busy === 1, error: conn.error, reconnect: conn.busy === -1, owner: owner(), send: owner() && !!conn.can_send, ...(await waiting(db, W)) } : { ...st, items: [] });
  }
  if (path === 'connect' && post) {
    if (!me.isAdmin) return adminOnly();
    if (!ready) return err(400, 'not_ready', 'Add the two Zoho secrets in Cloudflare first.');
    const send = !!((await request.json().catch(() => ({}))) || {}).send;
    const state = (send ? 's.' : 'r.') + b64(crypto.getRandomValues(new Uint8Array(24))).replace(/\+/g, '-').replace(/\//g, '_');
    await db.batch([db.prepare('DELETE FROM zoho_state WHERE exp < ?').bind(Date.now()), db.prepare('INSERT INTO zoho_state (state, email, exp) VALUES (?,?,?)').bind(state, me.email, Date.now() + 10 * 60e3)]);
    return json({ url: `${ACCOUNTS}/oauth/v2/auth?` + new URLSearchParams({ response_type: 'code', client_id: env.ZOHO_CLIENT_ID, scope: SCOPES + (send ? ',' + SEND_SCOPE : ''), redirect_uri: redirect, access_type: 'offline', prompt: 'consent', state }) });
  }
  if (path === 'callback' && request.method === 'GET') {
    const back = (r) => new Response(null, { status: 302, headers: { Location: url.origin + '/#zoho=' + r, 'Cache-Control': 'no-store' } });
    if (!me.isAdmin || !ready) return back('failed');
    const st = await db.prepare('DELETE FROM zoho_state WHERE state = ? AND email = ? AND exp > ? RETURNING state').bind(url.searchParams.get('state') || '', me.email, Date.now()).first();
    if (!st) return back('expired');
    const code = url.searchParams.get('code'); if (!code) return back('denied');
    // Always finish on the US servers named above; a server named in the link is never trusted with the secret.
    if ((url.searchParams.get('location') || 'us') !== 'us') return back('region');
    try {
      const t = await tokenCall(env, { grant_type: 'authorization_code', code, redirect_uri: redirect });
      if (!t.refresh_token) return back('failed');
      const canSend = st.state.startsWith('s.') && (!t.scope || String(t.scope).includes(SEND_SCOPE)) ? 1 : 0;
      const acc = ((await mailApi(t.access_token)('/accounts')) || [])[0]; if (!acc || !acc.accountId) return back('nomail');
      const address = acc.primaryEmailAddress || acc.mailboxAddress || '', own = [...new Set([address, acc.mailboxAddress, ...(acc.emailAddress || []).map((x) => x && x.mailId)].filter(Boolean).map(low))];
      await db.batch([
        ...['zoho_seen', 'zoho_mail'].map((x) => db.prepare(`DELETE FROM ${x} WHERE workspace = ?1 AND NOT EXISTS (SELECT 1 FROM zoho_conn WHERE workspace = ?1 AND account = ?2)`).bind(W, String(acc.accountId))),
        db.prepare('INSERT OR REPLACE INTO zoho_conn (workspace, refresh, access, access_exp, account, address, own, since, by_email, created, can_send) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
          .bind(W, await seal(env, t.refresh_token), await seal(env, t.access_token), Date.now() + (Number(t.expires_in) || 3600) * 1000, String(acc.accountId), address, JSON.stringify(own),
            conn && conn.account === String(acc.accountId) ? conn.since : Date.now() - BACKFILL_DAYS * DAY, me.email, now(), canSend),
      ]);
      await audit('zoho_connect', { address, send: !!canSend });
      return back(canSend ? 'send' : st.state.startsWith('s.') ? 'nosend' : 'ok');
    } catch (e) { console.log('Zoho connect failed: ' + e.message); return back('failed'); }
  }
  if (path === 'disconnect' && post) {
    if (!me.isAdmin) return adminOnly(); if (!conn) return json({ ok: true, revoked: true });
    let revoked = false;
    try { revoked = (await fetch(ACCOUNTS + '/oauth/v2/token/revoke', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: await unseal(env, conn.refresh) }) })).ok; } catch { /* told to the user below */ }
    await db.batch(['zoho_conn', 'zoho_mail', 'zoho_seen', 'zoho_out'].map((t) => db.prepare(`DELETE FROM ${t} WHERE workspace = ?`).bind(W)));
    await audit('zoho_disconnect', { address: conn.address, revoked });
    return json({ ok: true, revoked });
  }
  if (path === 'check' && post) {
    if (!me.isAdmin) return adminOnly(); if (!conn || !ready) return err(400, 'not_connected', 'Zoho is not connected.');
    if (Date.now() - conn.last_run < 20e3) return json({ ok: true, read: 0, kept: 0, left: 0 });
    try { return json({ ok: true, ...(await runOne(env, conn)) }); } catch (e) { return err(502, 'zoho', e.message); }
  }
  // ---- reading and writing: only the person who connected the mailbox
  if (['senders', 'original', 'send', 'attach'].includes(path)) {
    if (!owner() || !ready) return err(403, 'owner_only', 'Only the person who connected the mailbox can do this.');
  }
  if (path === 'senders' && request.method === 'GET') {
    try { const acc = ((await mailApi(await accessToken(env, conn))('/accounts')) || []).find((a) => String(a.accountId) === conn.account); return json({ from: sendersOf(acc) }); } catch (e) { return err(502, 'zoho', e.message); }
  }
  if (path === 'original' && request.method === 'GET') {
    const id = url.searchParams.get('id') || ''; if (!/^\d{5,25}$/.test(id)) return err(400, 'bad_request', 'Unknown email.');
    let r; try { r = await fetch(`${MAIL}/accounts/${conn.account}/messages/${id}/originalmessage`, { headers: { Authorization: 'Zoho-oauthtoken ' + (await accessToken(env, conn)), Accept: 'application/json' } }); } catch (e) { return err(502, 'zoho', e.message); }
    if (!r.ok) return err(r.status === 404 || r.status === 400 ? 404 : 502, 'zoho', r.status === 404 || r.status === 400 ? 'Zoho can\'t find this email. It may have been deleted.' : `Zoho Mail answered HTTP ${r.status}.`);
    return new Response(r.body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });   // passed through; the website reads it
  }
  if (path === 'attach' && post) {   // one file (form field "attach") to Zoho, which answers with where it keeps it until the email is sent
    if (!conn.can_send) return err(403, 'no_send', 'Sending isn\'t turned on. Go to Manage → Emails and click Allow sending.');
    const type = request.headers.get('Content-Type') || '', big = () => err(413, 'too_large', 'Attachments can be up to 20 MB in total.');
    if (!/^multipart\/form-data; ?boundary=/i.test(type)) return err(400, 'bad_request', 'Choose a file to attach.');
    if (+request.headers.get('Content-Length') > FILE_MAX) return big();
    const file = await request.arrayBuffer(); if (file.byteLength > FILE_MAX) return big();
    let r; try { r = await fetch(`${MAIL}/accounts/${conn.account}/messages/attachments?uploadType=multipart`, { method: 'POST', signal: AbortSignal.timeout(60e3), headers: { Authorization: 'Zoho-oauthtoken ' + (await accessToken(env, conn)), 'Content-Type': type, Accept: 'application/json' }, body: file }); } catch (e) { return err(502, 'zoho', `The file wasn't uploaded. ${e instanceof ZohoError ? e.message : 'Zoho didn\'t answer.'}`); }
    const d = r.ok ? ((await r.json().catch(() => null)) || {}).data : null, f = fileRef(Array.isArray(d) ? d[0] : d);
    return f ? json({ file: f }) : err(502, 'zoho', `The file wasn't uploaded. Zoho Mail answered HTTP ${r.status}.`);
  }
  if (path === 'send' && post) {
    if (!conn.can_send) return err(403, 'no_send', 'Sending isn\'t turned on. Go to Manage → Emails and click Allow sending.');
    return sendMail(env, conn, await request.json().catch(() => null), h);
  }
  if ((path === 'pick' || path === 'dismiss') && post) {
    const body = await request.json().catch(() => ({})) || {};
    if (path === 'dismiss') {
      const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).slice(0, 200);
      await db.prepare(`DELETE FROM zoho_mail WHERE workspace = ? AND kind = 'pick' AND id IN (SELECT value FROM json_each(?))`).bind(W, JSON.stringify(ids)).run();
      return json({ ok: true });
    }
    const keys = (Array.isArray(body.keys) ? body.keys : []).filter((k) => typeof k === 'string' && k.length < 200).slice(0, 20), row = await db.prepare('SELECT * FROM zoho_mail WHERE workspace = ? AND id = ?').bind(W, String(body.id || '')).first();
    if (!row || !keys.length) return err(400, 'bad_request', 'That email is no longer waiting. Refresh the list.');
    if (!conn || !ready) return err(400, 'not_connected', 'Zoho is not connected.');
    try {
      const api = mailApi(await accessToken(env, conn)), first = await fileIt(db, W, api, conn, row, keys, { picked: true }), me = JSON.parse(row.data), items = [first.item];
      // The rest of the same conversation goes along.
      const rest = (await db.prepare("SELECT id, folder, data FROM zoho_mail WHERE workspace = ? AND kind = 'pick' ORDER BY at DESC LIMIT 200").bind(W).all()).results.filter((r) => sameTalk(JSON.parse(r.data), me)).slice(0, 15);
      for (const r of rest) try { items.push((await fileIt(db, W, api, conn, r, keys, { picked: true })).item); } catch { break; }   // still waiting; the next check files it
      return json({ ok: true, missing: first.missing, items });
    } catch (e) { return err(502, 'zoho', e.message); }
  }
  return err(404, 'not_found', 'Unknown API path.');
}
