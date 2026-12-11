// Runs the Worker's real pnCheck (worker/src/index.js) on the same 20 parts, with a stub database.
import fs from 'node:fs';
const src = fs.readFileSync(new URL('../../worker/src/index.js', import.meta.url), 'utf8');
const a = src.indexOf('// ---------- instant part check'), b = src.indexOf('// ---------- main ----------');
const now = () => new Date().toISOString();
const { pnCheck } = new Function('now', src.slice(a, b) + ';return { pnCheck };')(now);
const DB = { prepare: () => ({ bind: () => ({ run: async () => ({ meta: { changes: 1 } }), first: async () => null }) }) };
const env = { BRAVE_API_KEY: process.env.BRAVE_API_KEY, DB, BRAVE_MONTHLY_CAP: '5000' };
const parts = JSON.parse(fs.readFileSync(new URL('./parts.json', import.meta.url)));
for (const p of parts) { const r = await pnCheck(env, p.pn, p.cage, p.maker, p.item, p.nsn, p.others || ''); console.log('AFTER ' + JSON.stringify({ pn: p.pn, fsc: p.fsc, l: r.l.map((x) => [x.how, x.site, x.u, x.note]) })); await new Promise((z) => setTimeout(z, 1500)); }
