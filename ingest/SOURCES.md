# Weekday part-source check (run by a scheduled Claude session)

Goal: for maker part numbers on today's BidPilot picks, and any part Tier queued with **Check this part**,
find web pages that actually list that exact part number, so the P/N deep search can show
"✓ Verified sources" instead of blind search links. Never buy, sign up, email or submit forms.

Steps

1. `git clone --depth 1 https://github.com/tier2rigging/bidpilot.git && cd bidpilot`
2. `git fetch --depth 1 origin sources-data && git show FETCH_HEAD:sources.json > /tmp/sources.json`
   (if the branch doesn't exist yet: `echo '{"s":{},"q":[]}' > /tmp/sources.json`).
3. `node ingest/sources.mjs todo /tmp/sources.json 25` lists parts. If this run was started on demand (the run
   includes a "Check requested" note from BidPilot), use `node ingest/sources.mjs todo /tmp/sources.json 25 queued`
   instead, check only those, and publish as soon as they are done (Tier is waiting in the app). It lists: P/N, maker CAGE, maker, NSN, item, why.
   Queued ("requested") parts come first; always finish those.
4. For each part, web-search the exact P/N in quotes with the maker name (also try without dashes/slashes).
   Look for, in this order: the maker's own product page or catalog PDF; authorized distributors; other
   distributors and catalogs that print the maker's P/N. Skip NSN-only resale sites (pages that list the NSN
   but not a seller's own product listing), marketplaces with no seller identity, and search-result pages.
5. For every candidate page, run `node ingest/sources.mjs verify <url> "<P/N>"`:
   - `ok` → record it with how = `page`.
   - `blocked …` (the site refuses scripts) → open the page yourself; record it with how = `seen` only if the
     exact P/N is printed on the page as this product's part number.
   - `not-found` → do not record it.
   Record: `node ingest/sources.mjs add /tmp/sources.json "<P/N>" <CAGE> <url> <page|seen> <price or -> "<short note>"`
   Note: who sells it (maker / authorized distributor / distributor), stock or lead time if shown, and whether
   the listing names the maker. Keep at most 6 pages per part; spend about 4 searches or page reads per part.
6. After each part (found or not): `node ingest/sources.mjs done /tmp/sources.json "<P/N>" <CAGE>`.
7. Publish to the `sources-data` branch only (never main):
   ```
   git fetch --depth 1 origin sources-data && git show FETCH_HEAD:sources.json > /tmp/latest.json || true
   node -e 'const fs=require("fs");let a,b;try{a=JSON.parse(fs.readFileSync("/tmp/latest.json"))}catch{a={q:[]}};b=JSON.parse(fs.readFileSync("/tmp/sources.json"));const k=q=>q.pn.toUpperCase().replace(/[^A-Z0-9]/g,"")+"|"+q.cage;const has=new Set(b.q.map(k));for(const q of a.q||[]){const x=b.s[k(q)];if(!has.has(k(q))&&!(x&&x.d&&x.d>=q.at.slice(0,10)))b.q.push(q)}fs.writeFileSync("/tmp/sources.json",JSON.stringify(b,null,1)+"\n")'
   git checkout --orphan sources-data-tmp && git rm -rq --cached . && cp /tmp/sources.json sources.json
   git add sources.json && git commit -qm "Part sources $(date -u +%F)"
   git push -f origin HEAD:sources-data
   ```
   (The node line keeps any parts Tier queued while you were working.)
8. Report in one short line: parts checked, parts with at least one verified source.
