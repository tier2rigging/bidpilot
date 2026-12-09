# Daily supplier email lookup (run by a scheduled Claude session)

Goal: find a sales or quote-request email for the makers (CAGE codes) on today's BidPilot picks, so the
Picks tab can offer it. Tier confirms every email with **✓ Use** before it is ever used. Never email
anyone from this job.

Steps

1. `git clone --depth 1 https://github.com/tier2rigging/bidpilot.git && cd bidpilot`
2. Get the current list: `git fetch --depth 1 origin contacts-data && git show FETCH_HEAD:contacts.json > /tmp/contacts.json`
   (if the branch doesn't exist yet, start with `echo '{"c":{}}' > /tmp/contacts.json`).
3. `node ingest/contacts.mjs todo /tmp/contacts.json 40` lists CAGEs to look up: CAGE, company, city, state, score, item.
4. For each one, web-search the company (name + city) and find, in this order of preference:
   an RFQ / quotes / sales / orders email on the company's own website; a general info@ or sales@ on
   its own website; if the maker only sells through distributors, a distributor's sales email (say so in the note).
   Also note the sales phone number if the page shows one (useful when there's only a web form).
   Only record an address you actually saw on a web page, and give that page's URL. Never guess an address
   from a pattern. Skip government and military CAGEs (depots, commands, agencies): record `-`.
   Save each result:
   `node ingest/contacts.mjs add /tmp/contacts.json <CAGE> <email or -> <source URL or -> <phone or -> <short note>`
   (Quote the note. Spend at most about 3 searches or page reads per CAGE, then record what you have.)
5. Publish to the `contacts-data` branch only (never main):
   ```
   git checkout --orphan contacts-data-tmp && git rm -rq --cached . && cp /tmp/contacts.json contacts.json
   git add contacts.json && git commit -qm "Supplier emails $(date -u +%F)"
   git push -f origin HEAD:contacts-data
   ```
   (Force-push is fine: the branch only ever holds contacts.json, and step 2 started from its latest copy.)
6. Report in one short line: how many CAGEs checked, how many emails found.
