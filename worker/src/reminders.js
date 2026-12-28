// BidPilot — To-do reminders as browser notifications (Web Push), so they arrive with BidPilot closed.
// Every 5 minutes (cron in wrangler.toml) this looks at each device that turned reminders on and sends:
//   - one notification when an item's own time comes up
//   - one morning list of what is due today and what is overdue, at the time picked on that device
// Nothing to set up: the signing key is made on first use and kept in D1. Contents are encrypted for the one
// browser that receives them (RFC 8291), so the push service (Google, Microsoft, Mozilla, Apple) can't read them.

const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const join = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let i = 0; for (const p of parts) { out.set(p, i); i += p.length; } return out; };
const SITE = 'https://bidpilot.tier2rigging.com';
const GRACE_MIN = 30;   // a reminder is still sent if a run was missed, up to this many minutes late
const MAX_DEVICES = 10;

let schemaReady = false;
export async function ensurePushSchema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS push_key (id INTEGER PRIMARY KEY CHECK (id = 1), pub TEXT NOT NULL, jwk TEXT NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, email TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, tz TEXT NOT NULL, digest TEXT NOT NULL, created TEXT NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS push_log (k TEXT PRIMARY KEY, at TEXT NOT NULL)'),
  ]);
  schemaReady = true;
}

// ---------- signing key (VAPID) ----------
async function vapidKey(db) {
  let row = await db.prepare('SELECT pub, jwk FROM push_key WHERE id = 1').first();
  if (!row) {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const pub = b64u(await crypto.subtle.exportKey('raw', pair.publicKey)), jwk = JSON.stringify(await crypto.subtle.exportKey('jwk', pair.privateKey));
    await db.prepare('INSERT OR IGNORE INTO push_key (id, pub, jwk) VALUES (1, ?, ?)').bind(pub, jwk).run();
    row = await db.prepare('SELECT pub, jwk FROM push_key WHERE id = 1').first();   // whoever was first wins
  }
  return row;
}
async function vapidAuth(key, endpoint) {
  const priv = await crypto.subtle.importKey('jwk', JSON.parse(key.jwk), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const part = (o) => b64u(enc.encode(JSON.stringify(o)));
  const body = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SITE })}`;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, priv, enc.encode(body));
  return `vapid t=${body}.${b64u(sig)}, k=${key.pub}`;
}

// ---------- encryption (aes128gcm, RFC 8188 / 8291) ----------
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}
export async function encrypt(sub, text) {
  const uaPub = unb64u(sub.p256dh), auth = unb64u(sub.auth), salt = crypto.getRandomValues(new Uint8Array(16));
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, pair.privateKey, 256));
  const ikm = await hkdf(auth, shared, join(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, join(enc.encode(text), new Uint8Array([2]))));
  return join(salt, new Uint8Array([0, 0, 16, 0]), new Uint8Array([asPub.length]), asPub, body);   // record size 4096
}

// Returns 'sent', 'gone' (the browser dropped this subscription) or 'failed'.
async function push(db, sub, msg) {
  try {
    const r = await fetch(sub.endpoint, {
      method: 'POST',
      headers: { Authorization: await vapidAuth(await vapidKey(db), sub.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '14400', Urgency: 'high' },
      body: await encrypt(sub, JSON.stringify(msg)),
    });
    if (r.status === 404 || r.status === 410) { await db.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(sub.endpoint).run(); return 'gone'; }
    if (!r.ok) console.log(`Push refused: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    return r.ok ? 'sent' : 'failed';
  } catch (e) { console.log(`Push failed: ${e.message}`); return 'failed'; }
}

// ---------- what is due ----------
export function localNow(tz, at = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, min: +p.hour * 60 + +p.minute };
}
const minutes = (t) => { const m = /^(\d{1,2}):(\d{2})$/.exec(t || ''); return m ? +m[1] * 60 + +m[2] : null; };
const clock = (t) => { const m = minutes(t); return `${Math.floor(m / 60) % 12 || 12}:${String(m % 60).padStart(2, '0')} ${m < 720 ? 'AM' : 'PM'}`; };
// A missed daily item is simply due today, not overdue. Same rule as dueOn() in todo.js.
export function dueOn(t, today) {
  if (t.d >= today || !['daily', 'weekdays'].includes(t.rep)) return t.d;
  const dow = new Date(today + 'T12:00:00Z').getUTCDay();
  if (t.rep === 'daily' || (dow > 0 && dow < 6)) return today;
  return new Date(Date.parse(today + 'T12:00:00Z') + (dow === 6 ? 2 : 1) * 864e5).toISOString().slice(0, 10);
}
export function dueMessages(todos, now, digest) {
  const open = Object.values(todos || {}).filter((t) => t && !t.done && t.t && /^\d{4}-\d\d-\d\d$/.test(t.d || '')).map((t) => ({ ...t, on: dueOn(t, now.date) }));
  const inWindow = (m) => m != null && now.min >= m && now.min - m <= GRACE_MIN, out = [];
  for (const t of open) {
    if (t.on !== now.date || !inWindow(minutes(t.tm))) continue;
    out.push({ k: `t|${t.id}|${t.on}|${t.tm}`, msg: { title: String(t.t).slice(0, 120), body: [clock(t.tm), t.ph, t.note].filter(Boolean).join(' · ').slice(0, 200), tag: 'todo-' + t.id } });
  }
  if (inWindow(minutes(digest))) {
    const over = open.filter((t) => t.on < now.date), day = open.filter((t) => t.on === now.date);
    if (over.length || day.length) {
      const list = [...day, ...over].sort((a, b) => (a.tm || '99').localeCompare(b.tm || '99')), names = list.slice(0, 4).map((t) => '• ' + String(t.t).slice(0, 70));
      if (list.length > 4) names.push(`and ${list.length - 4} more`);
      out.push({ k: `d|${now.date}`, msg: { title: [day.length && `${day.length} to do today`, over.length && `${over.length} overdue`].filter(Boolean).join(', '), body: names.join('\n'), tag: 'todo-day' } });
    }
  }
  return out;
}

export async function sendReminders(env, at = new Date()) {
  const db = env.DB;
  await ensurePushSchema(db);
  // Someone who was turned off, removed or whose workspace is locked gets nothing.
  const { results: subs } = await db.prepare(`SELECT p.*, u.workspace FROM push_subs p JOIN users u ON u.email = p.email JOIN workspaces w ON w.id = u.workspace
    WHERE p.email = ? OR (u.disabled = 0 AND w.locked = 0)`).bind(env.ADMIN_EMAIL.toLowerCase()).all();
  const lists = {}; let sent = 0;
  for (const s of subs) {
    if (!(s.workspace in lists)) {
      // Only the to-do part is read, because the whole CRM can be large.
      const row = await db.prepare(`SELECT json_extract(data, '$.todos') AS t FROM crm WHERE workspace = ?`).bind(s.workspace).first();
      lists[s.workspace] = row && row.t ? JSON.parse(row.t) : {};
    }
    for (const { k, msg } of dueMessages(lists[s.workspace], localNow(s.tz, at), s.digest)) {
      const key = `${s.endpoint}|${k}`;
      const claim = await db.prepare('INSERT OR IGNORE INTO push_log (k, at) VALUES (?, ?)').bind(key, at.toISOString()).run();
      if (!claim.meta.changes) continue;   // already sent
      const res = await push(db, s, msg);
      if (res === 'sent') sent++;
      if (res === 'failed') await db.prepare('DELETE FROM push_log WHERE k = ?').bind(key).run();   // try again on the next run
      if (res === 'gone') break;
    }
  }
  if (sent) await db.prepare('DELETE FROM push_log WHERE at < ?').bind(new Date(at.getTime() - 7 * 864e5).toISOString()).run();
  return sent;
}

// ---------- API: /api/push/* (the caller is already signed in) ----------
const PUSH_HOSTS = /^(fcm\.googleapis\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*notify\.windows\.com|([a-z0-9-]+\.)*push\.apple\.com)$/;
const reply = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const bad = (message) => reply({ error: 'bad_request', message }, 400);
export async function pushApi(request, db, email, path) {
  await ensurePushSchema(db);
  if (path === 'key' && request.method === 'GET') return reply({ key: (await vapidKey(db)).pub });
  if (request.method !== 'POST') return reply({ error: 'not_found', message: 'Unknown push action.' }, 404);
  const body = await request.json().catch(() => ({})), endpoint = String(body.endpoint || '');
  if (path === 'off') {
    await db.prepare('DELETE FROM push_subs WHERE endpoint = ? AND email = ?').bind(endpoint, email).run();
    return reply({ ok: true });
  }
  if (path === 'on') {
    let host = ''; try { const u = new URL(endpoint); if (u.protocol === 'https:') host = u.hostname; } catch {}
    if (!PUSH_HOSTS.test(host) || endpoint.length > 1000) return bad('This browser’s notification service isn’t supported. Use Chrome or Edge.');
    try { if (unb64u(body.p256dh).length !== 65 || unb64u(body.auth).length !== 16) throw 0; } catch { return bad('The browser sent an incomplete subscription.'); }
    try { localNow(String(body.tz)); } catch { return bad('Unknown time zone.'); }
    const digest = body.digest === '' ? '' : minutes(body.digest) != null && minutes(body.digest) < 1440 ? body.digest : '08:00';
    await db.prepare(`INSERT INTO push_subs (endpoint, email, p256dh, auth, tz, digest, created) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(endpoint) DO UPDATE SET email = excluded.email, p256dh = excluded.p256dh, auth = excluded.auth, tz = excluded.tz, digest = excluded.digest`)
      .bind(endpoint, email, body.p256dh, body.auth, body.tz, digest, new Date().toISOString()).run();
    await db.prepare('DELETE FROM push_subs WHERE email = ? AND endpoint NOT IN (SELECT endpoint FROM push_subs WHERE email = ? ORDER BY created DESC LIMIT ?)').bind(email, email, MAX_DEVICES).run();
    return reply({ ok: true, digest });
  }
  if (path === 'test') {
    const sub = await db.prepare('SELECT * FROM push_subs WHERE endpoint = ? AND email = ?').bind(endpoint, email).first();
    if (!sub) return bad('Reminders are not on for this browser.');
    const res = await push(db, sub, { title: 'BidPilot reminders are on', body: 'This is what a reminder looks like.', tag: 'todo-test' });
    return res === 'sent' ? reply({ ok: true }) : reply({ error: 'push_failed', message: 'The browser’s notification service didn’t accept the test.' }, 502);
  }
  return reply({ error: 'not_found', message: 'Unknown push action.' }, 404);
}
