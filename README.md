# BidPilot

**Government Contracting Intelligence:** Discover · Analyze · Price · Manage

BidPilot prepares and organizes bids for your review. You keep control of final pricing, certifications, and submission. It never submits anything to DIBBS.

Search every open DLA/DIBBS RFQ across all 666 FSCs, see DLA award history per FSC, and track what you're sourcing and bidding.

- **Site:** `index.html` (GitHub Pages, no server)
- **Data:** `data/rfqs.js`, rebuilt weekdays by GitHub Actions from DIBBS's public daily RFQ files
- **NSN award history:** collected daily from DIBBS "Awards by Award Date" and saved permanently in `data/awards/` (DIBBS purges old awards; this doesn't). Quantity and unit price are read from each award PDF.
- **FSC award history:** pulled live from USAspending.gov (free, no key)
- **CRM (Manage tab):** bid pipeline, suppliers, and quotes. Syncs to a private repo (`crm.json`) once you add the repo and a token in ⚙ Settings; until then it's saved in that browser only.

## Setup (about 10 minutes)

1. On GitHub, create a new repo (e.g. `bidpilot`). Public or private both work.
2. Upload everything in this folder, keeping the folder structure (`.github/workflows/daily.yml` must keep its path).
3. Repo **Settings → Actions → General → Workflow permissions** → select **Read and write permissions** → Save.
4. Repo **Settings → Pages** → Source: **Deploy from a branch**, branch `main`, folder `/ (root)` → Save.
5. **Actions** tab → **Daily DIBBS update** → **Run workflow** → set days to `30` → Run. This first backfill takes a few minutes and replaces the sample data.
6. Open your Pages URL. After that it updates itself weekdays around 7:17am and 1:17pm Eastern.

## If the daily job fails

Open the failed run in the Actions tab and read the log.

- `DIBBS WAF rejected` or `consent POST failed`: DIBBS's firewall blocked GitHub's servers. Run it from your own PC instead: install Node 20+, then in this folder run `node ingest/fetch.mjs --days 30`, then upload the new `data/rfqs.js`.
- Award history says "Couldn't load": USAspending is down or blocked by your browser. The link in that panel opens their site directly.

## Using it

- **Add FSC:** type a code (`1670`) or a word (`parachute`, `webbing`, `sling`) and pick from the list. Add as many as you want, then **Save as My FSCs**.
- **Open RFQs by FSC** (left panel): which categories have the most open RFQs right now, given your other filters. This is the fastest way to find new categories.
- **Approved sources:** from the DIBBS batch file, listing every CAGE and part number DLA will accept. Filter to **None listed** for items anyone can supply, or enter CAGE codes to see every open RFQ a specific manufacturer is approved on. That's how you find which suppliers to call.
- **AMSC filter → Open competition:** hides approved-source items you can't quote without the exact manufacturer part.
- **Award history filter:** hide NSNs where the same CAGE won the last 3 awards, or where an approved source won the last one. **Last $/ea** column shows the last awarded unit price.
- **Click any RFQ:** RFQ PDF, solicitation page, NSN history and quote form on DIBBS, a margin calculator, pipeline status, every collected award for that NSN (CAGE, qty, unit price, contract PDF, MOD flag with package link), a **Bid = last award +3%/yr** button, and DLA award history for that FSC.

## Read an RFQ PDF (fulfillment requirements)

Download an RFQ PDF from DIBBS, then click **📄 Read RFQ** in the header (or **Read RFQ PDF** in an RFQ's drawer) and drop the file in. BidPilot pulls out:

- delivery days, required delivery date, RDD, FOB, inspection and acceptance points, quantity variance
- boxing and packaging: the MIL-STD-2073 codes (QUP, preservation method, wrap, cushioning, unit and intermediate containers, pack code, packing level), MIL-STD-129 marking, special marking, palletization
- ship-to, parcel-post, freight and mark-for addresses, TCN, and transport notes (FDT, ship by fastest traceable means)
- approved parts, drawings, quality requirement codes (RQ/RP), sampling, IUID, shelf life
- buyer contact, set-aside, and the clauses that matter (Buy American, Berry, hazmat/SDS, WAWF, first article, IUID)

It also gives a plain-English "what it takes to fulfill this line" checklist. **Save to this RFQ** stores the sheet with that RFQ in your pipeline (synced with the CRM), and **Print / save PDF** gives your supplier or packager a one-page copy. The PDF is read inside your browser and never uploaded. pdf.js (Mozilla, Apache 2.0) is bundled in `vendor/`.

## Procurement history from RFQ PDFs

Every RFQ PDF has a "Procurement History" table that goes back years (CAGE, contract, qty, unit price, award date). The daily job reads it for open RFQs (`ingest/history.mjs`) and keeps it permanently in `data/hist/`. That powers the **Last buy** column, the "Not procured in 2+ years" and "Never procured" filters, and the history table in each RFQ's drawer.

## Past-due RFQs that are still open

DLA often leaves an RFQ open long after its return-by date, and a contracting officer may ask for an updated quote. Set **Return-by** to **Past due, still Open on DIBBS** to see them.

Every line that passes its return-by date is queued, and the daily job (`ingest/pastdue.mjs`) looks up its status on DIBBS's NSN search. A line is shown only when DIBBS lists it as **Open**. Closed, awarded and cancelled lines are dropped, and so is anything DIBBS doesn't list after 4 checks. Lines that are shown are re-checked every couple of days, and each one shows the date it was last seen Open.

To pick up older RFQs that were posted before BidPilot started, run the workflow once by hand with **backfill** set to 180. It tries older DIBBS daily files and skips any that DIBBS no longer has.

## Sign-in, workspaces and admin

BidPilot sits behind Cloudflare Access: everyone signs in with GitHub (password plus authenticator code). The BidPilot API (`worker/`, a Cloudflare Worker with a D1 database, deployed by `.github/workflows/worker.yml`) adds:

- **Workspaces.** Each workspace has its own pipeline, suppliers, quotes and orders. People in the same workspace share them. Tier2 Rigging is the home workspace.
- **Company answers** (CAGE, business type, DIBBS certifications) belong to the workspace, and only owners can change them. Signature, email template and target margin are personal and follow the person to any device.
- **Admin page** (👤 Admin, administrator only): invite people, move them between workspaces, turn someone off, remove them, lock or unlock a whole workspace, export a workspace's data, and see the activity log. The administrator is set in `worker/wrangler.toml` (`ADMIN_EMAIL`) and can't be removed, disabled or demoted from the website.
- Turning someone off or locking a workspace blocks their data immediately. With the Cloudflare token in place, it also removes them from the Access sign-in list and signs them out.
- Your CAGE 175A8 awards only appear in the Tier2 Rigging workspace.

Without the API (opened as a file, or before it's deployed), BidPilot works the old way: this browser plus optional GitHub sync.

## How award history builds

The first run pulls as many past days as DIBBS still has (30 days with the backfill). After that it adds every weekday's awards and re-checks the last 7 days for late postings. History only grows, so the longer it runs, the closer it gets to NSN-Now's depth. Award PDFs are read at up to 600 per run; any backlog is finished on later runs.

## CRM sync setup

1. Create a **private** repo named `bidpilot-data` and check **Add a README**.
2. GitHub → profile picture → **Settings** → **Developer settings** → **Personal access tokens** → **Fine-grained tokens** → **Generate new token**. Set Repository access to **Only select repositories → bidpilot-data**, and under Permissions set **Contents: Read and write**. Copy the token.
3. In BidPilot → **⚙ Settings**, enter `tier2rigging/bidpilot-data`, paste the token, and click **Save & sync**. The badge turns **Synced ✓**.
4. On any other device, open BidPilot and enter the same repo and token once.

When the token expires, the badge shows **Sync error**. Generate a new token and paste it in Settings.

## RFQ emails

In an RFQ's drawer, under **Suppliers & quotes**: add approved-source CAGEs as suppliers (with their email), then click **Draft RFQ email**. It opens a pre-filled draft in your email app (Thunderbird). Choose purchasing@ in the From box before you send. To quote several RFQs at once, tick them in **Manage → Bid pipeline** and click **Draft RFQ emails for selected**. That makes one email per supplier. Log each reply's price, lead time, and origin with **Save quote**, then click **Use** to copy it into the bid calculator.

## Email log on each RFQ

Each RFQ's drawer has a **📧 Emails** list: who, when, sent or received, and when to follow up. Quote requests and follow-ups drafted from BidPilot appear there on their own. "Drafted" means BidPilot opened the draft; it can't see whether you pressed Send.

- **Add anything else** with **+ Add email**: paste the email, choose a saved `.eml` file, or type it in. In Thunderbird, save an email with **File → Save As → File**. You can also drop `.eml` files on the list.
- **Several at once:** **Manage → 📧 Emails** takes many `.eml` files and finds the RFQ for each by solicitation number, NSN, part number, or an address you already emailed. You confirm before anything is saved.
- **Follow-ups:** a sent email gets a follow-up date 3 days out (moved off weekends), which you can change or clear. A newer email to or from the same person closes it. Due ones are counted on the Emails button and flagged in the pipeline, and they go on the To-do list when that is installed. A logged supplier reply also stops the "hasn't answered" reminder for that RFQ.
- Saved files are read in your browser, and only the details plus the first 1,500 characters of text are saved with the RFQ. Attachments are not kept.

### Zoho Mail connection (optional)

With Zoho connected, BidPilot checks the mailbox about every 10 minutes and puts emails, sent and received, on their RFQ. The administrator sets it up from **Manage → 📧 Emails**, where the steps are listed.

- **Access:** three read-only Zoho permissions (messages, folder names, account address), plus one to send if the administrator turns on sending (below). BidPilot can't delete or change mail. The permission covers the whole mailbox, so each new email is read once to look for a match. Spam, Trash and Drafts are skipped.
- **Saved:** emails that name a solicitation or contract number, your PO number (`T2R-YYMMDD-` plus the last 4 of the contract or solicitation), a supplier quote or order number, NSN or part number, with up to 800 characters of text. If only the address is known, or it could be several RFQs, BidPilot keeps the sender, subject and date and asks you under **Choose the RFQ**. Once you choose, the rest of that conversation, and later emails in it, go to the same RFQ. Quote and order numbers are learned from the order's PO fields and from the subjects of emails already filed. For everything else it keeps only Zoho's message number.
- **Who sees it:** everyone in the workspace, like the rest of the pipeline.
- **Follow-ups:** a reply closes the open follow-up with that person, and a new email from you moves it 3 days on. Emails without an open follow-up don't get one by themselves.
- The first run goes back 30 days. The connection uses `ZOHO_CLIENT_ID` and `ZOHO_CLIENT_SECRET`, added as Secrets on the `bidpilot-api` Worker in Cloudflare, never in this repo. Zoho's tokens are stored encrypted. US Zoho accounts only.
- **Finding an email:** in **Manage → 📧 Emails**, type any words or a number, or pick an RFQ by solicitation number. It searches what is saved on RFQs, not the whole mailbox. Click a line to open it.
- **Two copies of one sent email** (some mail apps save their own next to Zoho's) show as one line: same person, subject and text within 5 minutes.
- **Supplier quotes** (`quotes.js`): when a received email has a price, the RFQ shows the price each, lead days, origin and notes for you to check and save. It splits a total over the quantity, and warns about a different quantity, unit or part. Rules only, in the browser: no email text goes to another service. Attached PDFs are read the same way, a few at each check, and only the numbers found are kept. Scanned PDFs have no text to read.
- **Mail between your own addresses** shows on its RFQ as sent and as received. Notes to yourself that name no RFQ are ignored.
- **Sending** (`mailer.js`) is off until the administrator clicks **Allow sending** and approves it at Zoho. Then an RFQ has **Write email**, and logged emails have **Open**, **Reply**, **Reply all** and **Forward**. The supplier "Draft email" and follow-up buttons open in BidPilot, and mark the RFQ as asked only after Zoho accepts the email. Only the person who connected the mailbox can open full messages or send, and only with the **Send** button. Each send is tried once. If Zoho doesn't confirm it, BidPilot says to check the Sent folder. Files go to Zoho when you click Send: up to 10, 20 MB in total. They aren't stored in BidPilot. Received PDFs and pictures open in a new tab; other files only download.
- **Turn it off** with **Disconnect**, or under Connected Apps at accounts.zoho.com. Emails already on RFQs stay.

## Google AI market research

**✨ Google AI** is on every pick, in every RFQ's drawer and on SAM.gov notices (`google-ai.js`). It opens Google's AI Mode in a new tab with the question already filled in: who makes the part, current prices with links, distributors to ask, profit room under the last DLA price, and risks.

- It is free. It is a normal link that uses your own Google sign-in, so there is no key, no limit set by BidPilot and nothing to be billed for.
- Only public RFQ facts are in the question: solicitation, NSN, item, quantity, approved part numbers and past DLA prices. Your costs, bids, supplier quotes and notes are not.
- The answer stays in your Google history, not in BidPilot. To have Google read the whole RFQ, attach the RFQ PDF on that page.
- Google doesn't document this link (`udm=50`) and could change it.

## Ask Claude about an RFQ

**🤖 Ask Claude** is on every pick and in every RFQ's drawer. It opens a window where you can add a question and see exactly what will be sent: the RFQ's details, approved sources, DLA catalog entry, past buys, the requirements read from the PDF, and your own saved quotes, bid numbers and notes for it. Logged emails are not included. Nothing is sent until you click the button in that window.

- **One click:** with the token set up, the RFQ starts its own review thread in the administrator's Claude project, and the RFQ is tagged **Sent to Claude** with a link to it.
- **Without the token:** the same text is copied and the project opens, ready to paste.
- **Token setup:** at claude.ai/code/routines, edit the task **Review an RFQ sent from BidPilot**, add an **API** trigger and generate its token. In Cloudflare, add it to the `bidpilot-api` Worker as a Secret named `CLAUDE_REVIEW_TOKEN`. Never put it in this repo. It can only start that task.
- Only the administrator sees the button, because reviews run on their Claude account and use its plan. Claude allows 30 an hour. This Claude feature is still a preview and may change.

### Find best sources for the pipeline

**Manage → Bid pipeline → 🔎 Find best sources** sends the ticked RFQs to Claude in one message, up to 25 at a time. With nothing ticked, it sends the shown RFQs you're still working on that haven't been sent, soonest return-by first. Claude finds who sells each part number, compares price, stock and lead time, and answers in one thread with links and a spreadsheet. It uses the same token and task as **Ask Claude**, and falls back to copy and paste the same way. The part numbers, past DLA prices and quotes you saved are sent; your notes, bid prices and emails are not.

## DIBBS batch quote export

1. In **⚙ Settings → DIBBS batch quote: company answers**, set each answer once: business type, affirmative action, previous contracts, ADR, packaging, hazmat, material, dealer/manufacturer, and your quality system. These are your certifications. BidPilot never picks them for you.
2. In each RFQ's **Bid calculator**, set your bid, then open **DIBBS batch quote details**: delivery days, the approved part you're offering, the manufacturer CAGE, and country of origin. Clicking **Use** on a supplier quote fills most of these.
3. In **Manage → Bid pipeline**, tick the RFQs and click **Export DIBBS batch file**. Anything missing is listed per RFQ. Download the file and upload it on DIBBS under Batch Quote Upload, then review each quote on DIBBS before submitting.

Not exported (quote these on DIBBS directly): foreign-origin items, hazmat items, and QPL items.

## Orders, wins and losses

- Awards to CAGE **175A8** go to `data/my-awards.js` and appear in **Manage → Orders** automatically, with the delivery due date read from the award PDF. To track more CAGEs, add a repo variable or secret `MY_CAGES` (comma-separated) and pass it to the awards step.
- **New-award alerts:** after each daily run, `ingest/notify.mjs` opens a GitHub issue (label `award`) for every award to your CAGE it hasn't announced yet, and GitHub emails it to you. To get the emails, the repo must be watched with **Watch → All Activity**, and GitHub email notifications must be on. Announced awards are tracked in `data/my-awards-notified.json`. In the app, new awards show a 🏆 badge on **Manage** and a **NEW** tag in Orders until you open them.
- **Purchase orders:** open an order → **Create PO**. It fills in the award details (qty, due date minus 21 days, prime contract) and the supplier and part from your pipeline bid. Add the DPAS rating from Block 5 of the award and the DPAS certification statement is printed on the PO. **Print / Save PDF** makes the PO; **Email draft** opens a supplier email and marks the order *PO sent to supplier*. Your company block can be edited at the bottom of the PO form and syncs like your other settings.
- Pipeline RFQs flip to **Won** when an award to your CAGE matches their purchase request number. RFQs you marked **Bid** flip to **Lost** when the award for that PR goes to someone else. Open the RFQ to see who won and at what price.
- Orders track status, due date, supplier, supplier PO and cost, ship date, tracking, invoice/WAWF, and paid date. Orders due within 10 days and not yet shipped are flagged, with a reminder to file a PAR in time.

## To-do (☑ To-do)

A daily list and month calendar for calls, emails, follow-ups and anything else that needs doing. It syncs like the pipeline, and everyone in the workspace shares it.

- **Check off** an item when it's finished. **Follow up** is for when it isn't: note what happened ("left a voicemail"), pick a day, and the item moves there with its history.
- Items can have a time, a phone number, a solicitation or contract number (tap it to open the RFQ), notes, and a repeat (every day, weekday, week, month or 3 months). Checking off a repeating item moves it to its next date.
- Anything not finished shows under **Overdue** until you check it off or move it. The number on the tab is what's due today plus overdue. Finished items are kept for 120 days.
- **Reminders:** click **Turn on reminders** once on each device (Chrome or Edge). You get a pop-up when a timed item is due, plus a list each morning at the time you pick, even with BidPilot closed, as long as the browser is running. The API checks every 5 minutes (`worker/src/reminders.js`). It needs no keys or accounts.
- **Add to calendar app** (inside an item) downloads it for Outlook, Google or phone calendars, with an alert. Later changes in BidPilot don't update that copy.
- A `#todo-add=` link opens a list of items to add. Nothing is added until you confirm. The value is base64url JSON: `[{t,d,tm,type,rep,ph,sol,note}]`.
- For other parts of BidPilot: `BP_TODO.add({id,t,type,d,sol,note})` adds or updates an item, and `BP_TODO.finish(id)` checks it off.

## Tracker (Manage → 📋 Tracker)

One list with a line per solicitation or contract: every RFQ in your bid pipeline plus every order, in the same columns as the old RFQ/contract tracker sheet (status, next step, delivery due, NSN, item, qty, bid, total, supplier cost, margin, supplier, supplier P/N, supplier order / PO, RFQ close, FOB, buyer, award date, notes). A won RFQ and its order share one line. Tap a line to edit it: RFQs open in their drawer, orders open the order form. Both now have a **Next step** and **Supplier part #** field, RFQs have a **DLA buyer** field, and orders have **FOB**.

- **Import from sheet:** download the old tracker sheet as CSV (or copy its rows with the header row) and give it to BidPilot. Each line is matched to your orders and pipeline by solicitation or contract number. BidPilot shows what it will do first, only fills empty fields, and never overwrites anything. Lines it can't match are added as new pipeline RFQs, or as orders if the sheet says Awarded, Shipped, Invoiced or Paid.
- **Export CSV** gives the same columns, for a spreadsheet or to send someone.
- Paid, cancelled, lost and passed lines are hidden unless you tick **Show finished**.

## Opened RFQs

Opening an RFQ marks it as viewed. In the list, opened RFQs are grayed out and new ones have a blue dot. Tick **Hide RFQs I've opened** to see only new ones. **Mark as not opened** in the drawer resets it. Viewed marks sync with the CRM, and marks for closed RFQs are cleared automatically.

## Search extras

- **Find FSCs for what you sell:** describe your products in plain English (e.g. *cargo slings, webbing, tie-down straps*). BidPilot ranks the FSCs whose names or open-RFQ item names match, shows example items and open-RFQ counts, and adds the ones you tick.

- **Saved views:** set your filters, then click **+ Save view** above the table. Each view becomes a tab, and clicking it restores every filter, the FSC list, and the sort. **Update view** overwrites the open tab, and **×** deletes it. Views sync with the CRM.
- **NSN / part number list:** paste any number of NSNs or part numbers. The list shows open RFQs for those NSNs, or RFQs where one of the numbers is an approved part.
- **Set-aside:** tick several at once.
- **Posted within:** today, 2 days, or 7 days.

## Pipeline workflow

- **Add several RFQs at once:** tick them in Discover (the header box selects the whole page) and click **Add selected to pipeline**. Their approved-source CAGEs become suppliers automatically. Fill in names and emails under **Manage → Suppliers → Missing email**.
- **Statuses:** Watching → Sourcing → Quote requests sent (set automatically when you open an RFQ email draft) → Ready to bid → Bid → Won / Lost / Pass.
- **Pipeline filters:** search, status, close date, and quote state (none, waiting, priced). Save any combination as a pipeline view tab.
- **Related open RFQs:** the drawer lists other open solicitations for the same NSN.
- **Supplier "Include in RFQ emails":** set it to No to leave a supplier out of all RFQ drafts.
- **Email template:** edit the subject and body in ⚙ Settings → RFQ email template, using placeholders like `{items}`, `{contact}` and `{signature}`.
