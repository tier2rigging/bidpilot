// One-off: read a list of RFQ PDFs with the app's reader and print packed requirement sheets as JSON.
// node ingest/readlist.mjs SOL1,SOL2 > out.json
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
import { createRequire } from 'node:module'; import { get } from './fetch.mjs';
const require = createRequire(import.meta.url);
const RfqReader = require('../rfqreader.js'); const pdfjs = require('../vendor/pdf.min.js');
pdfjs.GlobalWorkerOptions.workerSrc = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../vendor/pdf.worker.min.js');
const sols = String(process.argv[2] || '').toUpperCase().split(',').filter(Boolean);
const out = {}; const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rl'));
for (const sol of sols) {
  try {
    const buf = await get(`https://dibbs2.bsm.dla.mil/Downloads/RFQ/${sol.slice(-1)}/${sol}.PDF`, true);
    const lines = await RfqReader.pdfToLines(pdfjs, new Uint8Array(buf));
    const o = RfqReader.pack(RfqReader.parse(lines)); o.lines = lines.length; out[sol] = o;
    console.error('ok', sol, lines.length);
  } catch (e) { out[sol] = { err: e.message }; console.error('fail', sol, e.message); }
}
fs.writeFileSync('readlist.json', JSON.stringify(out, null, 1));
