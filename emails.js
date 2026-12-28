// BidPilot: email log on each RFQ.
//   - Every RFQ's drawer lists the emails about it: who, when, which way, and when to follow up.
//   - Quote requests and follow-ups drafted from BidPilot show up on their own (read from the quote records).
//   - Anything else is added from a saved .eml file, by pasting the email, or by typing it in.
//   - With Zoho connected (worker/src/zoho.js), emails that match an RFQ are added on their own; unclear ones wait for a pick.
// Nothing is sent from here. Files are parsed inside the browser.
// Stored on the RFQ's pipeline record as emails: {id: {id, dir:'out'|'in', date, who, addr, subject, note, fu, fuDone, del, saved}}.
// Emails from Zoho have the id 'z'+message id and ts (time sent); z is the Zoho id of an entry that was logged by hand first.
// Follow-up dates are also added to the To-do list (todo.js) when it is loaded.
// Loaded before the main script; BP_EMAIL.install() runs at the end of it.
(function(){
'use strict';
const G=window;
const CLOSED=['Won','Lost','Pass'];
const NOTE_MAX=1500;                                // keeps the synced workspace small
const plain=s=>String(s||'').toLowerCase().trim();
const squash=s=>String(s||'').toUpperCase().replace(/[^A-Z0-9]/g,'');
const mon=d=>d?new Date(d.slice(0,10)+'T12:00').toLocaleDateString(undefined,{month:'short',day:'numeric'}):'';
const nyDate=d=>d.toLocaleDateString('en-CA',{timeZone:'America/New_York'});
// n days after today; a weekend moves to Monday.
function inDays(n,from=today){const d=new Date(from+'T12:00');d.setDate(d.getDate()+n);while(d.getDay()%6===0)d.setDate(d.getDate()+1);return d.toLocaleDateString('en-CA')}
const gap=(a,b)=>Math.round((new Date(b+'T12:00')-new Date(a+'T12:00'))/864e5);
const newId=()=>Date.now().toString(36)+Math.random().toString(36).slice(2,7);
function hash(s){let a=5381,b=52711;for(let i=0;i<s.length;i++){const c=s.charCodeAt(i);a=(a*33^c)>>>0;b=(b*31^c)>>>0}return 'm'+a.toString(36)+b.toString(36)}

// ---------- the log ----------
const live=k=>Object.values((pipe[k]||{}).emails||{}).filter(e=>e&&!e.del);
const supByAddr=a=>a?sups().find(s=>plain(s.email)===plain(a)):null;
// Logged emails plus the quote requests and follow-ups BidPilot already recorded, newest first.
function timeline(k){
  const L=live(k),out=L.map(e=>({...e}));
  // The email itself replaces its "Drafted" line once Zoho shows it was sent.
  const wasSent=(s,d)=>L.some(e=>e.dir==='out'&&(e.ts||e.z||e.app)&&plain(e.addr)===plain(s.email)&&gap(d,e.date)>=0&&gap(d,e.date)<=3);
  for(const[sid,q]of Object.entries((pipe[k]||{}).quotes||{})){const s=CRM.suppliers[sid];if(!q||!s)continue;
    const add=(date,subject)=>wasSent(s,date)||out.push({auto:true,dir:'out',date,subject,who:s.name||s.cage,addr:s.email||''});
    if(q.requested)add(q.requested,'Quote request');for(const d of q.fu||[])add(d,'Follow-up on the quote request')}
  return out.sort((a,b)=>(b.date||'').localeCompare(a.date||'')||(b.saved||'').localeCompare(a.saved||''))}
// Last date this supplier emailed back about this RFQ ('' if never). bids.js uses it to stop "hasn't answered" reminders.
function repliedAt(k,s){return live(k).filter(e=>e.dir==='in'&&((e.addr&&plain(e.addr)===plain(s.email))||(e.who&&plain(e.who)===plain(s.name)))).map(e=>e.date).sort().pop()||''}

const todoOf=e=>(CRM.todos||{})['em-'+e.id];
const fuDue=e=>{const t=todoOf(e);return(t&&t.d)||e.fu||''};
const fuOpen=e=>{const t=todoOf(e);return!!e.fu&&!e.fuDone&&!e.del&&!(t&&t.done)};
function todoAdd(k,e){if(!G.BP_TODO||!pipe[k])return;e.td=1;
  try{G.BP_TODO.add({id:'em-'+e.id,t:`Follow up with ${e.who||e.addr||'contact'}: ${e.subject||pipe[k].row[4]}`,type:'follow',d:e.fu,sol:pipe[k].row[0],note:e.addr||''})}catch(x){console.error('email to-do',x)}}
function todoFinish(e){if(G.BP_TODO&&e.td)try{G.BP_TODO.finish('em-'+e.id)}catch(x){console.error('email to-do',x)}}
function closeFu(e){if(!e.fu||e.fuDone)return;e.fuDone=today;e.saved=nowIso();todoFinish(e)}
const sameParty=(a,b)=>(a.addr&&b.addr)?plain(a.addr)===plain(b.addr):!!a.who&&plain(a.who)===plain(b.who);

function save(r,e){
  const k=key(r),p=pipe[k]||{status:'Sourcing',row:r};p.row=p.row||r;p.emails=p.emails||{};
  const old=p.emails[e.id];e={...(old||{}),...e,note:String(e.note||'').slice(0,NOTE_MAX),saved:nowIso()};delete e.del;
  if(old&&old.fu&&old.fu!==e.fu){if(e.fu)delete e.fuDone;else todoFinish(old)}
  // A newer email to or from the same person settles the earlier follow-ups with them.
  for(const x of Object.values(p.emails))if(x.id!==e.id&&!x.del&&sameParty(x,e)&&(x.date||'')<=(e.date||''))closeFu(x);
  p.emails[e.id]=e;p.saved=nowIso();pipe[k]=p;
  if(e.fu&&!e.fuDone&&(!old||old.fu!==e.fu))todoAdd(k,e);
  crmSave();pipeCount();return e}
function remove(k,id){const e=((pipe[k]||{}).emails||{})[id];if(!e)return;closeFu(e);pipe[k].emails[id]={id,del:true,saved:nowIso(),...(e.z?{z:e.z}:{})};pipe[k].saved=nowIso();crmSave()}
function doneFu(k,id){const e=((pipe[k]||{}).emails||{})[id];if(!e)return;closeFu(e);pipe[k].saved=nowIso();crmSave()}
// Every open follow-up on RFQs still in play, soonest first.
function followUps(){const out=[];
  for(const[k,p]of Object.entries(pipe)){if(!p||!p.row||CLOSED.includes(p.status))continue;
    for(const e of live(k))if(fuOpen(e))out.push({k,p,e,due:fuDue(e)})}
  return out.sort((a,b)=>a.due.localeCompare(b.due))}
// Follow-ups saved before the To-do list existed are handed over once.
function backfill(){if(!G.BP_TODO)return;let n=0;for(const x of followUps())if(!x.e.td){todoAdd(x.k,x.e);x.e.saved=x.p.saved=nowIso();n++}if(n)crmSave()}

// Used when two devices saved the same RFQ: keep the newest copy of each email.
function merge(a,b){const o={...(a||{})};for(const[id,e]of Object.entries(b||{}))if(!o[id]||(e.saved||'')>(o[id].saved||''))o[id]=e;return o}

// ---------- Zoho ----------
// One matched email onto one RFQ. The RFQ's own "saved" time is left alone, so this can't win over edits made on another device.
const subj=s=>plain(s).replace(/^((re|fw|fwd)\s*:\s*)+/,'');
function addZoho(k,m){
  const p=pipe[k];if(!p)return false;const id='z'+m.id,E=p.emails=p.emails||{};
  if(E[id]||Object.values(E).some(x=>x.z===m.id))return false;
  const e={id,dir:m.dir,date:m.date,ts:m.ts,...(m.th?{th:m.th}:{}),...(m.att!=null?{att:m.att?1:0}:{}),who:m.who,addr:m.addr,subject:m.subject,note:m.note||'',fu:'',saved:nowIso()};
  // Already logged by hand, or as a draft that has now been sent: keep that entry.
  const dup=live(k).find(x=>!x.ts&&!x.z&&x.dir===e.dir&&sameParty(x,e)&&subj(x.subject)===subj(e.subject)&&(x.app?Math.abs(gap(x.date,e.date))<=1:x.draft?gap(x.date,e.date)>=0&&gap(x.date,e.date)<=3:x.date===e.date));
  if(dup){dup.z=m.id;if(m.th)dup.th=m.th;dup.ts=m.ts;if(m.att!=null)dup.att=m.att?1:0;dup.date=e.date;dup.note=dup.note||e.note;delete dup.draft;dup.saved=nowIso();return true}
  const before=x=>x.date<e.date||(x.date===e.date&&(x.ts||Date.parse(x.saved))<e.ts);
  const old=live(k).filter(x=>x.fu&&fuOpen(x)&&sameParty(x,e)&&before(x));
  if(e.dir==='out'&&old.length)e.fu=[inDays(3,e.date),...old.map(fuDue)].sort().pop();   // you wrote again: the follow-up moves along
  E[id]=e;old.forEach(closeFu);if(e.fu)todoAdd(k,e);return true}
// A mail app can save its own copy in Sent next to Zoho's, so one email arrives as two messages. Keep one line:
// same person, subject and text, within 5 minutes. The one with an open follow-up stays, else the first.
function fold(k){
  const L=live(k).filter(e=>e.ts&&(e.z||/^z\d/.test(e.id))).sort((a,b)=>a.ts-b.ts),same=(a,b)=>a.dir===b.dir&&b.ts-a.ts<5*60e3&&sameParty(a,b)&&subj(a.subject)===subj(b.subject)&&(plain(a.note)===plain(b.note)||a.app||b.app),drop=new Set();
  for(let i=0;i<L.length;i++)for(let j=i+1;j<L.length&&!drop.has(L[i]);j++)if(!drop.has(L[j])&&same(L[i],L[j]))drop.add(fuOpen(L[j])&&!fuOpen(L[i])?L[i]:L[j]);
  for(const e of drop){todoFinish(e);pipe[k].emails[e.id]={id:e.id,del:true,saved:nowIso(),...(e.z?{z:e.z}:{})}}
  return drop.size>0}
let ZO=null,zoT=0;
async function pullZoho(force){
  if(!SERVER||(!force&&Date.now()-zoT<60e3))return;zoT=Date.now();
  let g;try{g=await api('GET','zoho')}catch{return}
  if(!g.ok)return;const was=ZO&&ZO.send;ZO=g.json;if(CUR_KEY&&pipe[CUR_KEY]&&was!==ZO.send&&(ZO.send||was!=null))drawer(pipe[CUR_KEY].row);const hit=new Set();
  for(const m of ZO.items||[])if(m.kind==='match')for(const k of m.keys)if(addZoho(k,m))hit.add(k);
  for(const k of Object.keys(pipe))if(pipe[k]&&pipe[k].emails&&fold(k))hit.add(k);
  if(hit.size){crmSave();if(CUR_KEY&&hit.has(CUR_KEY)){const r=pipe[CUR_KEY].row,b=document.getElementById('fqBox');drawer(r);if(G.BP_QUOTES&&!(b&&b.contains(document.activeElement)))BP_QUOTES.drawer(r)}if(!$('#pipeView').classList.contains('hidden')&&!$('#pipePane').classList.contains('hidden'))G.renderPipe()}
  if(G.BP_QUOTES)BP_QUOTES.readFiles();
  badge()}
const picks=()=>((ZO&&ZO.items)||[]).filter(m=>m.kind==='pick');
function zohoHtml(){
  if(!ZO||(!ZO.connected&&!ZO.admin))return '';
  const box=h=>`<div class="emZo">${h}</div>`;
  if(!ZO.connected)return ZO.ready?box(`<div><b>Zoho Mail isn't connected.</b> <span class="small">Connect it (read only) and emails land on their RFQ by themselves.</span></div><button class="btn p" id="zoC">Connect Zoho</button>`)
    :box(`<details><summary><b>Set up Zoho Mail (read only)</b></summary><ol><li>In the Zoho API Console (api-console.zoho.com), signed in as the mailbox you want to connect, add a client and choose <b>Server-based Applications</b>.</li><li>Client name: <b>BidPilot</b>. Homepage URL: <b>${esc(location.origin)}</b>. Authorized redirect URI: <b class="emSel1">${esc(ZO.redirect||'')}</b></li><li>In Cloudflare, open <b>Workers &amp; Pages → bidpilot-api → Settings → Variables and Secrets</b>. Add two entries of type <b>Secret</b>: <b>ZOHO_CLIENT_ID</b> and <b>ZOHO_CLIENT_SECRET</b>, with the two codes Zoho shows. Deploy.</li><li>Reload BidPilot and click <b>Connect Zoho</b> here.</li></ol></details>`);
  const t=ZO.last?new Date(ZO.last).toLocaleString(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}):'';
  return box(`<div><b>Zoho connected:</b> ${esc(ZO.address)} <span class="small">${ZO.send?'reading and sending':'read only'} · ${t?'checked '+t:'first check within 5 minutes'}${ZO.busy&&t?' · still reading the last 30 days':''}</span>${ZO.error?`<div class="tag t-warn" style="white-space:normal">${esc(ZO.error)}</div>`:''}${ZO.full?'<div class="tag t-warn" style="white-space:normal">Your workspace is almost full, so new emails are on hold. Remove old RFQs from the pipeline to make room.</div>':''}</div>${ZO.admin?`<div class="emAct">${ZO.reconnect?'<button class="btn p" id="zoC">Connect again</button>':'<button class="btn" id="zoK">Check now</button>'}${ZO.owner&&!ZO.send&&!ZO.reconnect?'<button class="btn p" id="zoS" title="Zoho asks you to approve one more permission">Allow sending</button>':''}<button class="btn" id="zoX">Disconnect</button></div>`:''}`)}
function pickHtml(){const L=picks();if(!L.length)return '';
  return `<div class="bar" style="margin-top:14px"><h3 class="bbH" style="margin:0">Choose the RFQ (${L.length})</h3><button class="btn" id="zoDA">Dismiss all</button></div><div class="small">BidPilot knows the sender or an RFQ number, but can't tell which RFQ these belong to. The text is only saved once you choose. The rest of the same conversation goes to the RFQ you pick.</div>
  ${L.slice(0,40).map(m=>`<div class="emRow" data-z="${esc(m.id)}"><div class="emTop"><div class="emWho">${arrow(m)} <b>${esc(m.who||m.addr)}</b> <span class="small">${mon(m.date)}${m.who?' · '+esc(m.addr):''}</span></div></div><div class="emSub">${esc(m.subject||'(no subject)')}</div>
    <div class="emPk"><select aria-label="RFQ for this email">${pickOpts(m)}</select><button class="btn p zoP">Add</button><button class="btn zoD">Dismiss</button></div></div>`).join('')}`}
function pickOpts(m){const o=r=>`<option value="${esc(key(r))}">${esc(r[4])} · ${esc(r[0])}</option>`,near=m.keys.filter(k=>pipe[k]).map(k=>pipe[k].row),found=(m.sols||[]).flatMap(s=>D.rows.filter(r=>r[0]===s&&!pipe[key(r)])).slice(0,20);
  const rest=Object.entries(pipe).filter(([k,p])=>p&&p.row&&!m.keys.includes(k)).map(([,p])=>p.row).sort((a,b)=>(a[4]||'').localeCompare(b[4]||''));
  return `<option value="">Choose…</option>${near.length?`<optgroup label="Likely">${near.map(o).join('')}</optgroup>`:''}${found.length?`<optgroup label="Named in the email, not in your pipeline yet">${found.map(o).join('')}</optgroup>`:''}<optgroup label="Your pipeline">${rest.map(o).join('')}</optgroup>`}
function wireZoho(box){
  const on=(s,f)=>{const b=box.querySelector(s);if(b)b.onclick=async()=>{b.disabled=true;try{await f(b)}finally{b.disabled=false}}},shown=()=>!$('#modalBg').classList.contains('hidden')&&!!document.querySelector('#modalBox .emDrop');
  const redo=async()=>{await pullZoho(true);if(shown())overview()},fail=g=>toast(esc((g.json&&g.json.message)||'That didn\'t work. Try again.'));
  const link=async send=>{const g=await api('POST','zoho/connect',{send});if(g.ok&&/^https:\/\/accounts\.zoho\.com\//.test(g.json.url))location.href=g.json.url;else fail(g)};
  on('#zoC',()=>link(!!ZO.connected&&ZO.send));on('#zoS',()=>link(true));
  on('#zoK',async b=>{b.textContent='Checking…';const g=await api('POST','zoho/check',{});if(!g.ok)fail(g);else toast(g.json.read?`Read ${g.json.read} new email${g.json.read===1?'':'s'}, ${g.json.kept} matched.${g.json.left?` ${g.json.left} more to read.`:''}`:'No new emails.');await redo()});
  on('#zoX',async()=>{if(!confirm('Disconnect Zoho? BidPilot stops reading your mailbox. Emails already on your RFQs stay.'))return;const g=await api('POST','zoho/disconnect',{});if(!g.ok)return fail(g);toast(g.json.revoked?'Zoho disconnected.':'Disconnected here, but Zoho didn\'t confirm. Also remove BidPilot under Connected Apps at accounts.zoho.com.');await redo()});
  const drop=async ids=>{const g=await api('POST','zoho/dismiss',{ids});if(!g.ok)return fail(g);await redo()};
  on('#zoDA',()=>drop(picks().map(m=>m.id)));
  box.querySelectorAll('[data-z]').forEach(el=>{const id=el.dataset.z;el.querySelector('.zoD').onclick=()=>drop([id]);
    el.querySelector('.zoP').onclick=async ev=>{const k=el.querySelector('select').value;if(!k)return toast('Choose the RFQ first.');const b=ev.currentTarget;b.disabled=true;
      const g=await api('POST','zoho/pick',{id,keys:[k]});if(!g.ok){b.disabled=false;return fail(g)}
      if(!pipe[k]){const r=D.rows.find(x=>key(x)===k);if(r)addToPipe(r,'Watching')}
      const n=g.json.items.length;for(const m of g.json.items)addZoho(k,m);crmSave();pipeCount();toast(g.json.missing?'Added. The text couldn\'t be read because the email was moved or deleted in Zoho.':n>1?`${n} emails from this conversation added.`:'Email added.');refresh(CUR_KEY&&pipe[CUR_KEY]&&pipe[CUR_KEY].row);await redo()}})}
const ZO_MSG={send:'Sending is on. Open an RFQ and use Write email or Reply.',nosend:'Zoho is connected, but it didn\'t allow sending. Click Allow sending to try again.',ok:'Zoho connected. Emails start showing on your RFQs within a few minutes.',denied:'Zoho wasn\'t connected because the request was declined.',expired:'That sign-in took too long. Click Connect Zoho again.',region:'This Zoho account isn\'t on Zoho\'s US servers, which this connection needs.',nomail:'That Zoho login has no mailbox. Sign in to Zoho as the mailbox you want, then connect again.',failed:'Zoho didn\'t connect. Check the two secrets in Cloudflare, then try again.'};

// ---------- reading an email ----------
const bytes=s=>Uint8Array.from(s,c=>c.charCodeAt(0)&255);
// Zoho may hand over text that is already decoded: leave that as it is.
function decodeText(s,cs){if(/[^\x00-\xff]/.test(s))return s;try{return new TextDecoder(cs||'utf-8',{fatal:true}).decode(bytes(s))}catch{return /^utf-?8$/i.test(cs||'utf-8')?s:decode(bytes(s))}}
function decode(b,cs){try{return new TextDecoder(cs||'utf-8').decode(b)}catch{return new TextDecoder().decode(b)}}
const unQP=s=>s.replace(/=\r?\n/g,'').replace(/=([0-9A-F]{2})/gi,(_,h)=>String.fromCharCode(parseInt(h,16)));
const un64=s=>{try{return atob(s.replace(/[^A-Za-z0-9+/=]/g,''))}catch{return ''}};
const words=s=>String(s||'').replace(/(=\?[^?]+\?[bq]\?[^?]*\?=)\s+(?==\?)/gi,'$1')
  .replace(/=\?([^?*]+)(?:\*[^?]*)?\?([bq])\?([^?]*)\?=/gi,(_,cs,t,x)=>decode(bytes(/b/i.test(t)?un64(x):unQP(x.replace(/_/g,' '))),cs));
function split(raw){const m=/\r?\n\r?\n/.exec(raw),head=m?raw.slice(0,m.index):raw,h={};
  for(const l of head.replace(/\r?\n[ \t]+/g,' ').split(/\r?\n/)){const i=l.indexOf(':');if(i>0){const n=l.slice(0,i).toLowerCase();if(!(n in h))h[n]=l.slice(i+1).trim()}}
  return{h,body:m?raw.slice(m.index+m[0].length):''}}
const htmlText=s=>{const d=new DOMParser().parseFromString(s.replace(/<(br|\/p|\/div|\/tr|\/li)\b[^>]*>/gi,'\n$&'),'text/html');d.querySelectorAll('style,script,head').forEach(x=>x.remove());return d.body?d.body.textContent:''};
function bodyText(part,depth=0){
  const ct=part.h['content-type']||'text/plain',type=ct.split(';')[0].trim().toLowerCase(),pr=n=>(new RegExp(n+'\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))','i').exec(ct)||[]).slice(1).find(Boolean)||'';
  if(type.startsWith('multipart/')&&depth<8){const b=pr('boundary');if(!b)return{};
    const got={};for(const x of ('\n'+part.body).split('\n--'+b).slice(1)){if(x.startsWith('--'))break;
      const c=split(x.replace(/^[^\n]*\n/,''));if(/attachment/i.test(c.h['content-disposition']||''))continue;
      const t=bodyText(c,depth+1);got.text=got.text||t.text;got.html=got.html||t.html}
    return got}
  if(type!=='text/plain'&&type!=='text/html')return{};
  const enc=plain(part.h['content-transfer-encoding']),s=decodeText(enc==='base64'?un64(part.body):enc==='quoted-printable'?unQP(part.body):part.body,pr('charset'));
  return type==='text/html'?{html:htmlText(s)}:{text:s}}
function person(s){s=words(s);const a=(/[A-Z0-9._%+'-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.exec(s)||[''])[0];
  let n=(s.split('<')[0]||'').replace(/["']/g,'').trim();if(n.includes('@'))n='';return{who:n,addr:a}}
function whenOf(s){const d=new Date(String(s||'').replace(/\bat\b/g,' ').replace(/\([^)]*\)\s*$/,''));return isNaN(d)?'':nyDate(d)}
const tidy=s=>String(s||'').replace(/\r/g,'').replace(/[ \t\u00a0]+/g,' ').replace(/ ?\n ?/g,'\n').replace(/\n{3,}/g,'\n\n').trim();
// Drop the quoted earlier emails, so the note holds what this email says.
function newest(s){const m=/\n(?:>|On [^\n]{5,120}(?:\n[^\n]{0,80})?wrote:|-{2,} ?Original Message|_{10,}|From: [^\n]+\n(?:Sent|Date): )/i.exec('\n'+s);const t=m?s.slice(0,Math.max(0,m.index-1)).trim():s;return t||s}
// Is this one of my own addresses? Domains in the signature and the sign-in address count.
function mine(a){a=plain(a);if(!a)return false;const me=SERVER&&plain(SERVER.email);if(me&&a===me)return true;
  const sg=plain(sig()),dom=a.split('@')[1];return sg.includes(a)||(!/^(gmail|outlook|hotmail|yahoo|aol|icloud|live)\.com$/.test(dom)&&new RegExp('(^|[^a-z0-9.-])(www\\.)?'+dom.replace(/\./g,'\\.')+'($|[^a-z0-9-])').test(sg))}
function finish(from,to,subject,date,text,id){
  const f=person(from),t=person(String(to||'').split(/[,;](?=[^,;]*@)/)[0]);
  const out=mine(f.addr)||(!supByAddr(f.addr)&&!!supByAddr(t.addr)),o=out?t:f,s=supByAddr(o.addr);
  text=tidy(text);
  return{id:id||'',dir:out?'out':'in',date:date||today,who:(s&&s.name)||o.who||'',addr:o.addr,subject:words(subject).slice(0,200),note:newest(text).slice(0,NOTE_MAX),text}}
// .eml source (byte string) -> email
function parseEml(raw){raw=raw.replace(/^From [^\n]*\n/,'');const p=split(raw),h=p.h;if(!h.from&&!h.subject&&!h.date)return null;
  const b=bodyText(p);return finish(h.from,h.to,h.subject,whenOf(h.date),b.text&&b.text.trim()?b.text:b.html||'',hash(h['message-id']||[h.from,h.date,h.subject].join('|')))}
// An attachment's name, also when it's in the long "filename*=" form. No folders.
function fileName(cd,n){const m=/filename\*\s*=\s*([\w-]*)'[^']*'([^;\s]+)/i.exec(cd);let s=n||'';if(m)try{s=/utf-?8/i.test(m[1]||'utf-8')?decodeURIComponent(m[2]):s||unescape(m[2])}catch{/* keep the plain name */}
  return words(s).replace(/[\\/:*?"<>|\x00-\x1f]/g,'_').slice(0,120)}
// The whole message, for reading and replying.
function parseFull(raw){const p=split(raw.replace(/^From [^\n]*\n/,'')),h=p.h,b=bodyText(p),files=[];
  (function walk(x,d){const ct=x.h['content-type']||'',bd=(/boundary\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(ct)||[]).slice(1).find(Boolean);
    if(/^multipart\//i.test(ct)&&bd&&d<8){for(const y of ('\n'+x.body).split('\n--'+bd).slice(1)){if(y.startsWith('--'))break;walk(split(y.replace(/^[^\n]*\n/,'')),d+1)}return}
    const cd=x.h['content-disposition']||'',n=(/filename\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(cd)||/name\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(ct)||[]).slice(1).find(Boolean);
    if(/attachment/i.test(cd)||(n&&!/^text\//i.test(ct)&&!/inline/i.test(cd))||/^application\/pdf/i.test(ct))files.push({name:fileName(cd,n)||'attachment',type:ct.split(';')[0].trim().toLowerCase(),
      bytes(){const enc=plain(x.h['content-transfer-encoding']);return bytes(enc==='base64'?un64(x.body):enc==='quoted-printable'?unQP(x.body):x.body)}})})(p,0);
  const f=x=>words(h[x]||'');return{from:f('from'),to:f('to'),cc:f('cc'),replyTo:f('reply-to'),subject:f('subject'),date:h.date||'',text:tidy(b.text&&b.text.trim()?b.text:b.html||''),files}}
// Text copied out of a mail app: "From: / Sent: / To: / Subject:" lines when they were copied too.
function parsePaste(s){s=String(s||'').trim();if(!s)return null;
  const L=s.split(/\r?\n/),h={};let last=-1;
  for(let i=0;i<Math.min(L.length,14);i++){const m=/^\s*\*?(From|Sent|Date|To|Cc|Subject)\*?:\*?\s*(.*)$/i.exec(L[i]);if(!m){if(last>=0&&i-last>2)break;continue}const n=m[1].toLowerCase();if(n in h)break;h[n]=m[2];last=i}
  if(!h.from&&!h.subject)return{id:'',dir:'in',date:today,who:'',addr:'',subject:'',note:s.slice(0,NOTE_MAX),text:s,bare:true};
  return finish(h.from,h.to,h.subject,whenOf(h.sent||h.date),L.slice(last+1).join('\n'),'')}
async function readFile(f){
  if(/\.msg$/i.test(f.name))return{err:'Outlook .msg files can\'t be read. Save it as .eml, or paste the email instead.'};
  if(f.size>40e6)return{err:'This file is over 40 MB.'};
  const b=new Uint8Array(await f.arrayBuffer());let s='';for(let i=0;i<b.length;i+=32768)s+=String.fromCharCode.apply(null,b.subarray(i,i+32768));
  const e=parseEml(s);return e?{e}:{err:'This doesn\'t look like a saved email (.eml).'}}

// Which RFQs is this email about? Solicitation number, then NSN, then part number, then an open request to that address.
function match(e){
  const t=squash(e.subject+' '+e.text),raw=' '+String(e.subject+' '+e.text).toUpperCase()+' ',hit=new Map();
  const put=(r,why,rank)=>{const k=key(r),o=hit.get(k);if(!o||rank<o.rank)hit.set(k,{r,why,rank})};
  const word=x=>{const i=raw.indexOf(x);return i>=0&&!/[A-Z0-9]/.test(raw[i-1])&&!/[A-Z0-9]/.test(raw[i+x.length]||' ')};
  const inPipe=new Set(),pos=raw.match(/\bT2R-\d{6}-[A-Z0-9]{4}\b/g)||[];
  if(pos.length){const L=trkLines().filter(x=>x.p),end=s=>squash(s).slice(-4);for(const n of new Set(pos)){const own=L.filter(x=>x.po.toUpperCase().includes(n)),l=own.length?own:L.filter(x=>[x.id,x.sol].some(s=>end(s)===end(n)));for(const x of l)put(x.p.row,'your PO number',l.length===1||own.length?1:4)}}
  for(const p of Object.values(pipe)){if(!p||!p.row)continue;const r=p.row;inPipe.add(r[0]);
    if(t.includes(squash(r[0])))put(r,'solicitation number',1);
    else if(/^\d{13}$/.test(r[1])&&t.includes(r[1]))put(r,'NSN',2);
    else if((r[15]||[]).some(a=>a[1]&&String(a[1]).length>=5&&word(String(a[1]).toUpperCase())))put(r,'part number',3);
    else if(!CLOSED.includes(p.status)&&e.addr&&(live(key(r)).some(x=>plain(x.addr)===plain(e.addr))||Object.entries(p.quotes||{}).some(([sid,q])=>q&&q.requested&&CRM.suppliers[sid]&&plain(CRM.suppliers[sid].email)===plain(e.addr))))put(r,'emails with this address',4)}
  const sols=new Set((raw.match(/\bSP[A-Z0-9]{4}-?\d{2}-?[A-Z]-?[A-Z0-9]{4}\b/g)||[]).map(squash).filter(s=>!inPipe.has(s)));
  if(sols.size)for(const r of D.rows)if(sols.has(r[0]))put(r,'solicitation number',1);
  const all=[...hit.values()].sort((a,b)=>a.rank-b.rank),best=all.length?all[0].rank:0;
  return all.map(x=>({...x,on:x.rank===best&&(best<3||all.filter(y=>y.rank===best).length===1)}))}

// ---------- screens ----------
const arrow=e=>e.dir==='in'?'<span class="tag t-ok">↙ Received</span>':`<span class="tag t-acc">↗ ${e.auto||e.draft?'Drafted':'Sent'}</span>`;
function fuTag(e){if(!e.fu)return '';if(!fuOpen(e))return '<span class="small">follow-up done ✓</span>';const d=fuDue(e),n=daysLeft(d);return `<span class="tag ${n<=0?'t-warn':''}">${n<0?'Follow-up overdue since':n===0?'Follow up today,':'Follow up'} ${mon(d)}</span>`}
const reMail=(e,r)=>`mailto:${encodeURIComponent(e.addr)}?subject=${encodeURIComponent(/^re:/i.test(e.subject||'')?e.subject:'Re: '+(e.subject||r[4]))}&body=${encodeURIComponent(`Hello,\n\nFollowing up on my email from ${mon(e.date)}. Do you have an update?\n\nThank you,\n${sig()}`)}`;
const clip=e=>e.att?' <span title="Has an attachment. Click Open to see it.">📎</span>':'';
function rowHtml(k,e){const r=pipe[k].row,o=fuOpen(e);
  return `<div class="emRow" data-k="${esc(k)}" data-id="${esc(e.id||'')}"><div class="emTop"><div class="emWho">${arrow(e)} <b>${esc(e.who||e.addr||'Unknown')}</b> <span class="small">${mon(e.date)}${e.who&&e.addr?' · '+esc(e.addr):''}${clip(e)}</span></div><div class="emAct">${e.auto?'':`${G.BP_MAILER?BP_MAILER.rowButtons(e):''}${o&&e.addr?`<a class="btn emFu" href="${esc(reMail(e,r))}">✉ Follow up</a>`:''}${o?'<button class="btn emDone">Done</button>':''}<button class="btn emEd">Edit</button>`}</div></div>
  <div class="emSub">${esc(e.subject||'(no subject)')} ${fuTag(e)}</div>${e.note?`<details><summary class="small">${esc(e.note.replace(/\s+/g,' ').slice(0,110))}${e.note.length>110?'…':''}</summary><div class="emNote">${esc(e.note)}</div></details>`:''}</div>`}
// The same email as one short line; a click opens the rest. `head` is the RFQ or the subject.
function shortHtml(k,e,head,sub){
  const full=rowHtml(k,e).replace(/<details>.*<\/details>/s,e.note?`<div class="emNote">${esc(e.note)}</div>`:''),t=e.ts?new Date(e.ts).toLocaleTimeString(undefined,{hour:'numeric',minute:'2-digit'}):'';
  if(e.auto)return `<div class="emShort emAuto">${head}<div>${full.match(/<div class="emWho">(.*?)<\/div>/s)[1]}</div></div>`;
  return `<details class="emShort"><summary>${head}<div>${arrow(e)} <b>${esc(e.who||e.addr||'Unknown')}</b> <span class="small">${mon(e.date)}${e.who&&e.addr?' · '+esc(e.addr):''}${clip(e)}</span> ${fuTag(e)}</div></summary>
  ${full.replace(/<div class="emWho">.*?<\/div>/s,`<div class="emWho small">${esc([mon(e.date),t].filter(Boolean).join(', '))}</div>`).replace(/<div class="emSub">.*?<\/div>/s,sub?`<div class="emSub">${esc(e.subject||'(no subject)')}</div>`:'')}</details>`}
function wireRows(el,again){
  el.querySelectorAll('.emRow').forEach(row=>{const k=row.dataset.k,id=row.dataset.id,e=id&&((pipe[k]||{}).emails||{})[id];if(!e)return;
    const f=row.querySelector('.emFu'),d=row.querySelector('.emDone'),x=row.querySelector('.emEd');
    if(G.BP_MAILER)BP_MAILER.wireRow(row,k,e,again);
    if(f)f.addEventListener('click',ev=>{if(G.BP_MAILER&&BP_MAILER.on()){ev.preventDefault();BP_MAILER.follow(k,e,again);return}setTimeout(()=>{save(pipe[k].row,{id:newId(),dir:'out',draft:true,date:today,who:e.who,addr:e.addr,subject:/^re:/i.test(e.subject||'')?e.subject:'Re: '+(e.subject||''),note:'',fu:inDays(3)});toast('Follow-up logged. Next reminder '+mon(inDays(3))+'.');again()},300)});
    if(d)d.onclick=()=>{doneFu(k,id);again()};
    if(x)x.onclick=()=>form(pipe[k].row,e,again)})}

function drawer(r){
  const el=document.getElementById('emBox');if(!el)return;const k=key(r),T=timeline(k);
  el.innerHTML=`<div class="bar" style="margin:16px 0 4px"><h3 style="font-size:15px;margin:0">📧 Emails${T.length?` (${T.length})`:''}</h3><span style="display:flex;gap:6px">${G.BP_MAILER&&BP_MAILER.on()?'<button class="btn p" id="emWr">✉ Write email</button>':''}<button class="btn ${G.BP_MAILER&&BP_MAILER.on()?'':'p'}" id="emAdd">+ Add email</button></span></div>
  ${T.length?T.map(e=>rowHtml(k,e)).join(''):'<div class="small">No emails yet. Quote requests you draft above show here on their own.</div>'}
  <div class="small emHint">Drop a saved email (.eml) here to add it.</div>`;
  if(el.querySelector('#emWr'))el.querySelector('#emWr').onclick=()=>BP_MAILER.compose({keys:[k],row:r,fu:inDays(3)});
  el.querySelector('#emAdd').onclick=()=>form(r,null,()=>drawer(r));
  wireRows(el,()=>refresh(r))}
function refresh(r){badge();if(r&&CUR_KEY===key(r)){drawer(r);try{G.renderQuotes(r)}catch{}}
  if(!$('#pipeView').classList.contains('hidden')&&!$('#pipePane').classList.contains('hidden'))G.renderPipe()}

// Add or edit one email on one RFQ.
function form(r,e0,after){
  const e=e0||{dir:'out',date:today,fu:inDays(3)},edit=!!(e0&&e0.id&&((pipe[key(r)]||{}).emails||{})[e0.id]);let id=e.id||'',fuTouched=!!e0;
  const opts=new Map();for(const s of candSups(r))if(s.email)opts.set(s.name||s.cage,s.email);
  modal(`<div class="bar"><strong>📧 ${edit?'Edit email':'Add email'}</strong><button class="btn" id="mX">✕</button></div>
  <div class="small">${esc(r[0])} · ${esc(r[4])}</div>
  ${edit?'':`<label>Paste the email, or choose a saved .eml file</label><textarea id="emP" rows="3" placeholder="Copy the email with its From, Date, To and Subject lines, and paste it here"></textarea><input type="file" id="emF" accept=".eml,message/rfc822" style="margin-top:6px" aria-label="Choose a saved .eml file"><div class="small" id="emM"></div>`}
  <div class="row2"><div><label>Direction</label><select id="emD"><option value="out">I sent it</option><option value="in">They sent it</option></select></div><div><label>Date</label><input id="emT" type="date"></div></div>
  <div class="row2"><div><label>Who</label><input id="emW" list="emWL" placeholder="Supplier or DLA buyer"><datalist id="emWL"></datalist></div><div><label>Their email</label><input id="emA" type="email"></div></div>
  <label>Subject</label><input id="emS"><label>What it says</label><textarea id="emN" rows="4" maxlength="${NOTE_MAX}"></textarea>
  <label>Follow up on</label><div style="display:flex;gap:6px;flex-wrap:wrap"><input id="emU" type="date" style="flex:1;min-width:150px">${[[1,'1 day'],[3,'3 days'],[7,'1 week']].map(([n,t])=>`<button class="btn emQ" data-n="${n}">${t}</button>`).join('')}<button class="btn emQ" data-n="">None</button></div>
  <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:12px"><button class="btn p" id="emOk">Save</button>${edit?'<button class="btn" id="emX">Delete</button>':'<button class="btn" id="emW2" title="Opens the draft in your mail app and logs it here">Save and open as a draft</button>'}</div>`);
  const v=i=>$(i).value.trim(),list=()=>{$('#emWL').innerHTML=[...opts.keys()].map(n=>`<option value="${esc(n)}">`).join('')};
  const fill=x=>{$('#emD').value=x.dir;$('#emT').value=x.date||today;$('#emW').value=x.who||'';$('#emA').value=x.addr||'';$('#emS').value=x.subject||'';$('#emN').value=x.note||''};
  const back=()=>{closeModal();if(after)after()};
  const defFu=()=>{if(!fuTouched)$('#emU').value=$('#emD').value==='out'?inDays(3):''};
  fill(e);$('#emU').value=e.fu?(edit?fuDue(e):e.fu):'';list();
  // The buyer printed in the RFQ PDF is offered as a contact too.
  (async()=>{try{let h=((pipe[key(r)]||{}).req||{}).header;if(!h){const o=(await reqShard(r[0]))[r[0]];h=o&&!o.e?RfqReader.unpack(o).header:null}
    if(h&&h.buyerEmail&&$('#emWL')){opts.set((h.buyer||'Buyer')+' (DLA buyer)',h.buyerEmail);list()}}catch{}})();
  $('#mX').onclick=back;
  $('#emD').onchange=defFu;$('#emU').onchange=()=>{fuTouched=true};
  $('#emW').onchange=()=>{const a=opts.get(v('#emW'));if(a)$('#emA').value=a};
  document.querySelectorAll('#modalBox .emQ').forEach(b=>b.onclick=()=>{fuTouched=true;$('#emU').value=b.dataset.n?inDays(+b.dataset.n):''});
  const use=x=>{id=x.id;fill(x);defFu();const m=match(x),here=m.find(y=>key(y.r)===key(r)),other=m.find(y=>y.on&&y.rank<4);
    $('#emM').innerHTML=!here&&other?`<span class="tag t-warn">Check</span> This email mentions ${esc(other.r[0])} (${esc(other.why)}), not this RFQ.`:'Filled in below. Check it, then save.'};
  if($('#emP'))$('#emP').oninput=()=>{const x=parsePaste($('#emP').value);if(!x)return;if(x.bare){$('#emN').value=x.note;$('#emM').textContent='No From or Subject line found, so only the text was filled in.'}else use(x)};
  if($('#emF'))$('#emF').onchange=async()=>{const f=$('#emF').files[0];if(!f)return;const g=await readFile(f);if(!$('#emM'))return;if(g.err)$('#emM').textContent=g.err;else use(g.e)};
  const store=draft=>{if(!v('#emW')&&!v('#emA')){toast('Enter who the email was with.');return null}
    return save(r,{id:id||newId(),dir:$('#emD').value,date:v('#emT')||today,who:v('#emW').replace(/ \(DLA buyer\)$/,''),addr:v('#emA'),subject:v('#emS'),note:$('#emN').value.trim(),fu:v('#emU'),...(draft?{draft:true}:{})})};
  $('#emOk').onclick=()=>{if(store()){toast('Email saved.');refresh(r);back()}};
  if($('#emW2'))$('#emW2').onclick=()=>{if(!v('#emA'))return toast('Enter their email address first.');$('#emD').value='out';const x=store(true);if(!x)return;
    location.href=`mailto:${encodeURIComponent(x.addr)}?subject=${encodeURIComponent(x.subject)}&body=${encodeURIComponent(x.note+'\n\n'+sig())}`;toast('Draft opened and logged.');refresh(r);back()};
  if($('#emX'))$('#emX').onclick=()=>{remove(key(r),e.id);toast('Email removed from the log.');refresh(r);back()}}

// All RFQs: follow-ups, recent emails, and adding several saved emails at once.
let PICK='',QRY='',MORE=false;   // the Emails window: chosen RFQ, search text, whole list
function openAll(){PICK=QRY='';MORE=false;overview()}
function overview(){
  if(PICK&&!(pipe[PICK]&&pipe[PICK].row))PICK='';
  const ks=Object.keys(pipe).filter(k=>pipe[k]&&pipe[k].row),name=k=>`${pipe[k].row[0]} · ${pipe[k].row[4]}`,n=new Map();
  const all=ks.flatMap(k=>timeline(k).map(e=>({k,e}))).sort((a,b)=>(b.e.date||'').localeCompare(a.e.date||'')||(b.e.ts||0)-(a.e.ts||0));for(const x of all)n.set(x.k,(n.get(x.k)||0)+1);
  ks.sort((a,b)=>name(a).localeCompare(name(b)));const rest=ks.filter(k=>!n.get(k)),opt=k=>`<option value="${esc(k)}"${k===PICK?' selected':''}>${esc(name(k))}${n.get(k)?` (${n.get(k)})`:''}</option>`;
  // Every word has to be in the email or its RFQ. Numbers also match without their dashes.
  const flat=t=>t.replace(/[-\s]/g,''),hay=new Map(),text=x=>{let h=hay.get(x);if(!h){const p=pipe[x.k],w=p.won||{},t=[x.e.who,x.e.addr,x.e.subject,x.e.note,mon(x.e.date),x.e.date,p.row[0],p.row[1],p.row[4],w.contract,w.order].filter(Boolean).join('\n').toLowerCase();hay.set(x,h=t+'\n'+t.split('\n').map(flat).join('\n'))}return h};
  const found=x=>QRY.toLowerCase().split(/\s+/).filter(Boolean).every(w=>text(x).includes(w)||(/\d/.test(w)&&flat(w).length>4&&text(x).includes(flat(w))));
  const line=x=>`<div class="emGrp"><a href="#" class="emOpen" data-k="${esc(x.k)}">${esc(name(x.k))}</a>${rowHtml(x.k,x.e)}</div>`;
  const short=x=>shortHtml(x.k,x.e,`<div class="emHead">${PICK?esc(x.e.subject||'(no subject)'):`<a href="#" class="emOpen" data-k="${esc(x.k)}">${esc(name(x.k))}</a>${QRY?`<div class="emFound">${esc(x.e.subject||'(no subject)')}</div>`:''}`}</div>`,!PICK&&!QRY);
  modal(`<div class="bar"><strong>📧 Emails</strong><button class="btn" id="mX">✕</button></div>
  <div class="emFind"><input id="emQ" type="search" placeholder="Search name, subject, text or number" aria-label="Search emails" value="${esc(QRY)}"><select id="emRfq" aria-label="Show emails for one RFQ"><option value="">All RFQs (${all.length})</option><optgroup label="With emails">${ks.filter(k=>n.get(k)).map(opt).join('')}</optgroup>${rest.length?`<optgroup label="No emails yet">${rest.map(opt).join('')}</optgroup>`:''}</select></div>
  <div id="emRest"><label class="emDrop" for="emFiles"><b>Add saved emails (.eml)</b><span>Drop them here or click to choose. BidPilot finds the RFQ for each one.</span><input type="file" id="emFiles" accept=".eml,message/rfc822" multiple></label>
  ${zohoHtml()}${G.BP_QUOTES?BP_QUOTES.section():''}${pickHtml()}</div><div id="emList"></div>`);
  const box=$('#modalBox'),list=$('#emList'),again=()=>{refresh(CUR_KEY&&pipe[CUR_KEY]&&pipe[CUR_KEY].row);overview()};box.classList.add('wide');$('#mX').onclick=closeModal;
  function draw(){
    QRY=$('#emQ').value.trim();PICK=$('#emRfq').value;const on=!!(QRY||PICK),A=all.filter(x=>(!PICK||x.k===PICK)&&found(x)),F=QRY?[]:followUps().filter(x=>!PICK||x.k===PICK),max=MORE?A.length:40;
    $('#emRest').classList.toggle('hidden',on);   // while looking for an email, only the results
    list.innerHTML=`${PICK?`<div style="margin-top:8px"><button class="btn emOpen" data-k="${esc(PICK)}">Open this RFQ</button></div>`:''}
    ${QRY||(PICK&&!F.length)?'':`<h3 class="bbH">Follow-ups (${F.length})</h3>${F.map(line).join('')||'<div class="small">No follow-ups set.</div>'}`}
    <h3 class="bbH">${QRY?'Found':PICK?'Emails':'Recent emails'} (${A.length})</h3>${A.slice(0,max).map(short).join('')||`<div class="small">${QRY?'No emails found. This searches the emails saved on your RFQs, up to the first 800 characters of each.':'No emails logged yet.'}</div>`}${A.length>max?`<button class="btn" id="emMore" style="margin-top:8px">Show all ${A.length}</button>`:''}`;
    if($('#emMore'))$('#emMore').onclick=()=>{MORE=true;draw()};
    list.querySelectorAll('.emOpen').forEach(a=>a.onclick=ev=>{ev.preventDefault();closeModal();openDrawer(pipe[a.dataset.k].row)});
    wireRows(list,again)}
  $('#emQ').oninput=()=>{MORE=false;draw()};$('#emRfq').onchange=()=>{MORE=false;draw()};draw();
  if(G.BP_QUOTES)BP_QUOTES.wireSection(box);
  wireZoho(box);
  $('#emFiles').onchange=ev=>importFiles([...ev.target.files])}
async function importFiles(files,r0){
  const L=[];for(const f of files.slice(0,50)){let g;try{g=await readFile(f)}catch{g={err:'Couldn\'t read this file.'}}
    if(g.e){g.m=match(g.e);if(r0&&!g.m.some(x=>key(x.r)===key(r0)))g.m.unshift({r:r0,why:'the RFQ you have open',rank:0,on:!g.m.some(x=>x.on&&x.rank<3)});
      else if(r0)g.m.forEach(x=>{if(key(x.r)===key(r0))x.on=true})}
    L.push({f,...g})}
  const P=Object.values(pipe).filter(p=>p&&p.row).sort((a,b)=>(a.row[4]||'').localeCompare(b.row[4]||''));
  modal(`<div class="bar"><strong>📧 Add ${L.length} email${L.length===1?'':'s'}</strong><button class="btn" id="mX">✕</button></div><div class="small">Check which RFQ each email goes on, then save.</div>
  ${L.map((x,i)=>x.err?`<div class="emRow"><b>${esc(x.f.name)}</b><div class="small">${esc(x.err)}</div></div>`:`<div class="emRow" data-i="${i}"><div class="emTop"><div class="emWho">${arrow(x.e)} <b>${esc(x.e.who||x.e.addr)}</b> <span class="small">${mon(x.e.date)}</span></div></div><div class="emSub">${esc(x.e.subject||'(no subject)')}</div>
    ${x.m.slice(0,8).map((y,j)=>`<label class="emPick"><input type="checkbox" data-j="${j}"${y.on?' checked':''}> <span>${esc(y.r[0])} · ${esc(y.r[4])} <span class="small">matched by ${esc(y.why)}</span></span></label>`).join('')||'<div class="small">No RFQ found in this email.</div>'}
    <select class="emSel" aria-label="Another RFQ"><option value="">${x.m.length?'Add to another RFQ…':'Choose the RFQ…'}</option>${P.map(p=>`<option value="${esc(key(p.row))}">${esc(p.row[4])} · ${esc(p.row[0])}</option>`).join('')}</select></div>`).join('')}
  <div style="margin-top:12px"><button class="btn p" id="emAll">Save</button></div>`);
  $('#modalBox').classList.add('wide');$('#mX').onclick=closeModal;
  $('#emAll').onclick=()=>{let n=0,skip=0;
    document.querySelectorAll('#modalBox .emRow[data-i]').forEach(el=>{const x=L[+el.dataset.i],R=new Map();
      el.querySelectorAll('[data-j]:checked').forEach(c=>{const r=x.m[+c.dataset.j].r;R.set(key(r),r)});const o=el.querySelector('.emSel').value;if(o&&pipe[o])R.set(o,pipe[o].row);
      if(!R.size){skip++;return}n++;
      for(const[k,r]of R){const old=((pipe[k]||{}).emails||{})[x.e.id],{text,...e}=x.e;   // the same file twice updates the entry it made the first time
        save(r,{...e,fu:old&&!old.del?old.fu||'':e.dir==='out'&&daysLeft(e.date)>-14?inDays(3):''})}});
    if(!n)return toast('Choose an RFQ first.');
    toast(`${n} email${n===1?'':'s'} saved.${skip?` ${skip} had no RFQ chosen and ${skip===1?'was':'were'} not saved.`:''}`);closeModal();refresh(r0||(CUR_KEY&&pipe[CUR_KEY]&&pipe[CUR_KEY].row))}}

function badge(){const b=document.getElementById('emBadge');if(!b)return;const n=followUps().filter(x=>x.due<=today).length;const c=picks().length;b.innerHTML=(n?`<span class="tag t-warn" title="Follow-ups due">${n}</span>`:'')+(c?` <span class="tag t-acc" title="Emails waiting for you to choose the RFQ">${c} to sort</span>`:'')}
function pipeFlags(){badge();
  document.querySelectorAll('#pb tr[data-k]').forEach(tr=>{const k=tr.dataset.k,T=live(k),td=tr.children[7];if(!T.length||!td||td.querySelector('.emFlag'))return;
    const l=T.sort((a,b)=>(b.date||'').localeCompare(a.date||''))[0],due=!CLOSED.includes(pipe[k].status)&&T.some(e=>fuOpen(e)&&fuDue(e)<=today);
    td.insertAdjacentHTML('beforeend',` <span class="tag emFlag ${due?'t-warn':''}" title="${T.length} logged, last ${l.dir==='in'?'from':'to'} ${esc(l.who||l.addr)} on ${mon(l.date)}${due?'. Follow-up due':''}">📧 ${T.length}${due?' follow up':''}</span>${G.BP_QUOTES&&BP_QUOTES.found(k).length?' <span class="tag t-ok" title="A price came by email. Open the RFQ to check and save it.">💲 check quote</span>':''}`)})}

function install(){
  const css=document.createElement('style');css.textContent=`
.emRow{border-top:1px solid var(--line);padding:8px 0;font-size:13px}.emTop{display:flex;justify-content:space-between;gap:8px;align-items:center;flex-wrap:wrap}.emWho{min-width:0;overflow-wrap:anywhere}
.emAct{display:flex;gap:4px}.emAct .btn{font-size:12px;padding:3px 8px;text-decoration:none}.emSub{margin-top:3px;overflow-wrap:anywhere}.emRow summary{cursor:pointer;margin-top:3px;overflow-wrap:anywhere}
.emNote{white-space:pre-wrap;overflow-wrap:anywhere;margin-top:4px;padding:8px;border:1px solid var(--line);border-radius:8px;max-height:260px;overflow:auto}
.emZo{display:flex;justify-content:space-between;gap:8px;align-items:center;flex-wrap:wrap;border:1px solid var(--line);border-radius:10px;padding:10px;margin-top:10px;font-size:13px}.emZo summary{cursor:pointer}.emZo ol{margin:8px 0 0;padding-left:20px}.emZo li{margin:6px 0;overflow-wrap:anywhere}.emSel1{user-select:all}
.emPk{display:flex;gap:6px;margin-top:6px}.emPk select{flex:1;min-width:0}
.emHint{border-top:1px solid var(--line);padding-top:6px}.emGrp{border-top:1px solid var(--line);padding-top:8px}.emGrp .emRow{border-top:0;padding-top:3px}.emGrp .emOpen{font-weight:700;font-size:13px}
label.emDrop,label.emPick{letter-spacing:normal}#emBox .bar h3{border:0;padding:0}label.emDrop{display:block;border:1px dashed var(--mute);border-radius:10px;padding:14px;text-align:center;text-transform:none;font-size:13px;font-weight:400;cursor:pointer}.emDrop b,.emDrop span{display:block}.emDrop input{width:auto;margin-top:8px;max-width:100%}
.emShort{border-top:1px solid var(--line);padding:8px 0;font-size:13px}.emShort>summary{cursor:pointer;list-style:none;overflow-wrap:anywhere}.emShort>summary::-webkit-details-marker{display:none}.emShort>summary:hover{background:rgba(29,53,87,.04)}.emHead{font-weight:700;margin-bottom:4px}.emFound{font-weight:400;margin-top:2px}.emFind{display:flex;gap:8px;margin-top:10px;flex-wrap:wrap}.emFind #emQ{flex:1 1 280px;min-width:0}.emFind select{flex:1 1 220px;min-width:0;width:auto}#emRest .emDrop{margin-top:10px}.emShort .emRow{border-top:0;padding:6px 0 0}
.emOver{outline:2px dashed var(--acc);outline-offset:4px;border-radius:8px}
label.emPick{display:flex;gap:8px;align-items:flex-start;text-transform:none;font-size:13px;font-weight:400;color:var(--ink);margin:6px 0}.emPick input{width:auto;margin-top:2px}
@media (max-width:760px){.emAct{width:100%}.emAct .btn{flex:1;text-align:center;padding:7px}}`;document.head.appendChild(css);
  const wrap=(name,after)=>{const o=G[name];if(typeof o!=='function')return;G[name]=function(...a){const v=o.apply(this,a);try{after(...a)}catch(e){console.error('emails',name,e)}return v}};
  wrap('openDrawer',r=>{const q=document.getElementById('qNew');if(q&&!document.getElementById('emBox'))q.parentElement.insertAdjacentHTML('afterend','<div id="emBox"></div>');drawer(r)});
  wrap('renderQuotes',r=>{if(CUR_KEY===key(r))drawer(r)});
  wrap('renderPipe',pipeFlags);
  wrap('refreshViews',()=>{badge();backfill()});
  const tabs=document.querySelector('#pipeView .subtabs');if(tabs&&!document.getElementById('emTab')){tabs.insertAdjacentHTML('beforeend',' <button class="btn" id="emTab">📧 Emails <span id="emBadge"></span></button>');$('#emTab').onclick=openAll}
  // Dropping saved emails on the drawer's list or the Emails window.
  const zone=t=>t.closest&&(t.closest('#emBox')||t.closest('.emDrop')),clear=()=>document.querySelectorAll('.emOver').forEach(x=>x.classList.remove('emOver'));
  document.addEventListener('dragover',e=>{const z=zone(e.target);clear();if(z){e.preventDefault();z.classList.add('emOver')}});
  document.addEventListener('dragleave',e=>{if(!e.relatedTarget)clear()});
  document.addEventListener('drop',e=>{const z=zone(e.target);clear();if(!z)return;e.preventDefault();const f=[...e.dataTransfer.files];
    if(!f.length)return toast('That didn\'t come through as a file. Save the email as .eml first, then drop the file.');
    importFiles(f,z.id==='emBox'&&CUR_KEY?((pipe[CUR_KEY]||{}).row||D.rows.find(x=>key(x)===CUR_KEY)):null)});
  addEventListener('load',()=>setTimeout(backfill,0));badge();
  if(G.BP_MAILER)BP_MAILER.install();
  // Zoho: look after the first sync, then every few minutes while the page is in view.
  const z=/^#zoho=(\w+)$/.exec(location.hash);if(z)history.replaceState(null,'',location.pathname+location.search);
  addEventListener('load',()=>Promise.resolve(G.BP_READY).then(()=>pullZoho(true)).then(()=>{if(z&&SERVER){$('#tabPipe').click();overview();toast(ZO_MSG[z[1]]||ZO_MSG.failed)}}).catch(e=>console.error('zoho',e)));
  setInterval(()=>{if(!document.hidden)pullZoho()},3*60e3)}
G.BP_EMAIL={save,refresh,overview,inDays,parseFull,newest,mon,zoho:()=>ZO,install,pull:pullZoho,merge,repliedAt,timeline,followUps,parseEml,parsePaste,match};
})();
