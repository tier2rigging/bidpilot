// BidPilot: write, reply to and forward emails through the connected Zoho mailbox (worker/src/zoho.js).
// Shown only to the person who connected the mailbox, after they allowed sending. An email goes out only from the
// Send button here. Until then every email button opens a draft in the mail app, as before.
//   - "Draft RFQ email" and follow-up links open here instead; the RFQ is marked as asked only once Zoho accepted the email.
//   - Opening an email reads the full message from Zoho; it isn't stored.
// Loaded after emails.js, which calls install().
(function(){
'use strict';
const G=window,E=()=>G.BP_EMAIL,Z=()=>E().zoho()||{};
const on=()=>!!Z().send,canRead=()=>!!Z().owner;
const zid=e=>e.z||(/^z\d+$/.test(e.id||'')?e.id.slice(1):'');
const low=s=>String(s||'').toLowerCase().trim();
const ADDR=/[A-Z0-9._%+'-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const re=s=>/^re:/i.test(s||'')?s:'Re: '+(s||''),fw=s=>/^fwd?:/i.test(s||'')?s:'Fwd: '+(s||'');
const uid=()=>crypto.randomUUID?crypto.randomUUID():[...crypto.getRandomValues(new Uint8Array(16))].map(x=>x.toString(16).padStart(2,'0')).join('');
let FROM=null;
async function senders(){if(FROM&&FROM.length)return FROM;const g=await api('GET','zoho/senders');if(!g.ok)throw new Error(g.json.message||'Zoho didn\'t answer.');return FROM=g.json.from||[]}
const CACHE=new Map(),UP=new WeakMap();   // UP: files already with Zoho, waiting for the email
async function original(id){if(CACHE.has(id))return CACHE.get(id);const g=await api('GET','zoho/original?id='+encodeURIComponent(id));if(!g.ok)throw new Error(g.json.message||'Couldn\'t open this email.');
  const raw=g.json.data&&g.json.data.content;if(!raw)throw new Error('Zoho sent this email back empty.');const m=E().parseFull(raw);CACHE.set(id,m);if(CACHE.size>15)CACHE.delete(CACHE.keys().next().value);return m}

// Its own window above the page, so the list or drawer underneath stays as it was.
let CLOSE=null;
function layer(html){shut();const bg=document.createElement('div');bg.id='mlBg';bg.innerHTML=`<div id="mlBox" role="dialog" aria-modal="true">${html}</div>`;document.body.appendChild(bg);return bg.firstChild}
function shut(){const b=document.getElementById('mlBg');if(b)b.remove();CLOSE=null}
const quote=t=>t.split('\n').map(l=>'> '+l).join('\n');
const label=e=>pipe[e]&&pipe[e].row?`${pipe[e].row[0]} · ${pipe[e].row[4]}`:'';

// ---------- reading ----------
async function open(k,e){
  const id=zid(e),b=layer(`<div class="bar"><strong>${esc(e.subject||'(no subject)')}</strong><button class="btn" id="mlX" aria-label="Close">✕</button></div><div id="mlM" class="small">Opening…</div>`);
  b.querySelector('#mlX').onclick=shut;CLOSE=shut;
  let m;try{m=await original(id)}catch(x){const el=b.querySelector('#mlM');if(el)el.innerHTML=`${esc(x.message)}${e.note?`<div class="emNote" style="max-height:none">${esc(e.note)}</div>`:''}`;return}
  if(!b.isConnected)return;const line=(n,v)=>v?`<div>${n}</div><div style="overflow-wrap:anywhere">${esc(v)}</div>`:'',d=new Date(m.date);
  b.querySelector('#mlM').outerHTML=`<div class="kv" style="grid-template-columns:60px 1fr">${line('From',m.from)}${line('To',m.to)}${line('Cc',m.cc)}${line('Date',isNaN(d)?m.date:d.toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'}))}</div>
  ${m.files.length?`<div class="small" style="margin-top:8px">${m.files.map((f,i)=>`<button class="btn mlFile" data-f="${i}">📎 ${esc(f.name)}</button>`).join(' ')}</div>`:''}
  <div class="mlText">${esc(m.text||'(no text)')}</div>
  ${on()?`<div class="mlAct"><button class="btn p" data-a="reply">↩ Reply</button>${others(m,e).length?'<button class="btn" data-a="all">Reply all</button>':''}<button class="btn" data-a="fwd">Forward</button></div>`:''}`;
  b.querySelectorAll('.mlFile').forEach(x=>x.onclick=()=>showFile(m.files[+x.dataset.f]));
  b.querySelectorAll('[data-a]').forEach(x=>x.onclick=()=>answer(k,e,x.dataset.a))}
// PDFs and pictures open in a new tab. Anything else is only downloaded, so a file can't run as part of BidPilot.
const SAFE={pdf:'application/pdf',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',txt:'text/plain;charset=utf-8'};
function showFile(f){
  const t=SAFE[(/\.(\w+)$/.exec(f.name)||[])[1]?.toLowerCase()]||(f.type==='application/pdf'?SAFE.pdf:''),u=URL.createObjectURL(new Blob([f.bytes()],{type:t||'application/octet-stream'})),a=document.createElement('a');
  a.href=u;if(t){a.target='_blank';a.rel='noopener'}else a.download=f.name;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(u),10*60e3)}
const mb=n=>n<1024*1024?Math.max(1,Math.round(n/1024))+' KB':(n/1048576).toFixed(1)+' MB',FILES_MAX=20*1048576;
const mine=()=>new Set([...(FROM||[]).map(x=>low(x.address)),low(Z().address)]);
const back=(m,e)=>e.dir==='out'?[e.addr]:((m.replyTo||m.from).match(ADDR)||[e.addr]).slice(0,1);
const others=(m,e)=>{const me=mine(),to=low(back(m,e)[0]);return [...new Set((m.to+','+m.cc).match(ADDR)||[])].filter(a=>!me.has(low(a))&&low(a)!==to)};
// how: reply | all | fwd
async function answer(k,e,how,text){
  const id=zid(e);let m=null,warn='';try{[m]=await Promise.all([original(id),senders()])}catch(x){warn=x.message}
  const when=E().mon(e.date),full=m?m.text:e.note||'';
  if(how==='fwd'){if(!m)return toast(esc(warn));
    return compose({keys:[k],title:'Forward',subject:fw(m.subject||e.subject),text:'',tail:`---------- Forwarded message ----------\nFrom: ${m.from}\nDate: ${m.date}\nSubject: ${m.subject}\nTo: ${m.to}\n\n${full}`,tailName:'Forwarded email',files:m.files.map(f=>new File([f.bytes()],f.name,{type:f.type}))})}
  // Answer from the address they wrote to.
  const got=m&&e.dir==='in'?(m.to+','+m.cc).match(ADDR)||[]:m?m.from.match(ADDR)||[]:[],from=(FROM||[]).find(f=>got.some(a=>low(a)===low(f.address)));
  compose({keys:[k],title:how==='all'?'Reply all':'Reply',reply:id,from:from&&from.address,to:m?back(m,e).join(', '):e.addr,cc:how==='all'&&m?others(m,e).join(', '):'',who:e.who,subject:re((m&&m.subject)||e.subject),text:text||'',
    tail:full?`On ${when}, ${e.dir==='out'?'I':e.who||e.addr} wrote:\n${quote(full)}`:'',tailName:'Earlier email',fu:E().inDays(3),note:warn?`The full email couldn't be opened (${warn}), so check the address and the quoted text.`:''})}

// ---------- writing ----------
// o: {keys,row,to,cc,who,subject,text,tail,reply,fu,from,href,done}
async function compose(o){
  const keys=(o.keys||[]).filter(Boolean),contacts=new Map(),row=o.row||(keys[0]&&pipe[keys[0]]&&pipe[keys[0]].row);let id=uid(),busy=false,sent=false;
  if(row)for(const s of candSups(row))if(s.email)contacts.set(s.email,s.name||s.cage);for(const s of sups())if(s.email&&!contacts.has(s.email))contacts.set(s.email,s.name||s.cage);
  const start=`${o.text||''}${o.signed?'':`${o.text?'\n\n':'\n\n'}${sig()}`}`,where=keys.map(k=>label(k)||(row&&key(row)===k?`${row[0]} · ${row[4]}`:'')).filter(Boolean);
  const b=layer(`<div class="bar"><strong>✉ ${esc(o.title||'Write email')}</strong><button class="btn" id="mlX" aria-label="Close">✕</button></div>
  ${where.length?`<div class="small">Filed on ${esc(where[0])}${where.length>1?` and ${where.length-1} more RFQ${where.length>2?'s':''}`:''}</div>`:''}
  ${o.note?`<div class="tag t-warn" style="white-space:normal;margin-top:8px;border-radius:8px">${esc(o.note)}</div>`:''}
  <label for="mlFrom">From</label><select id="mlFrom" disabled><option>Loading your addresses…</option></select>
  <label for="mlTo">To</label><input id="mlTo" list="mlTL" autocomplete="off" value="${esc(o.to||'')}"><datalist id="mlTL">${[...contacts].slice(0,200).map(([a,n])=>`<option value="${esc(a)}">${esc(n)}</option>`).join('')}</datalist>
  <details id="mlCD"${o.cc?' open':''}><summary class="small">Cc and Bcc</summary><label for="mlCc">Cc</label><input id="mlCc" value="${esc(o.cc||'')}"><label for="mlBcc">Bcc</label><input id="mlBcc"></details>
  <label for="mlSub">Subject</label><input id="mlSub" value="${esc(o.subject||'')}">
  <label for="mlTxt">Message</label><textarea id="mlTxt" rows="12"></textarea>
  ${o.tail?`<details><summary class="small"><label class="pkChk" style="display:inline-flex"><input type="checkbox" id="mlInc" checked> Include below: ${esc(o.tailName||'Earlier email').toLowerCase()}</label></summary><div class="emNote">${esc(o.tail)}</div></details>`:''}
  ${keys.length&&!o.ask?`<label for="mlFu">Follow up on (optional)</label><input id="mlFu" type="date" value="${esc(o.fu||'')}">`:''}
  <label for="mlPick">Attachments</label><div id="mlFs"></div><input type="file" id="mlPick" multiple>
  <div id="mlErr" role="alert"></div>
  <div class="mlAct"><button class="btn p" id="mlSend" disabled>Send</button>${o.href?'<a class="btn" id="mlApp">Open in my mail app instead</a>':''}<button class="btn" id="mlC">Cancel</button></div>`);
  const $b=s=>b.querySelector(s),v=s=>($b(s)?$b(s).value.trim():''),txt=$b('#mlTxt');txt.value=start;
  let files=[...(o.files||[])];const count0=files.length;
  const showFiles=()=>{$b('#mlFs').innerHTML=files.map((f,i)=>`<span class="tag mlF">📎 ${esc(f.name)} · ${mb(f.size)} <button type="button" data-i="${i}" aria-label="Remove ${esc(f.name)}">✕</button></span>`).join('');$b('#mlFs').querySelectorAll('button').forEach(x=>x.onclick=()=>{if(busy)return;files.splice(+x.dataset.i,1);showFiles()})};
  const addFiles=L=>{if(busy)return;const all=[...files,...L];if(all.length>10)return toast('Attach 10 files or fewer.');if(all.reduce((s,f)=>s+f.size,0)>FILES_MAX)return toast('Attachments can be up to 20 MB in total.');const empty=L.find(f=>!f.size);if(empty)return toast(`${esc(empty.name)} is empty.`);files=all;showFiles()};
  $b('#mlPick').onchange=()=>{addFiles([...$b('#mlPick').files]);$b('#mlPick').value=''};showFiles();
  b.ondragover=e=>{if([...e.dataTransfer.types].includes('Files')){e.preventDefault();e.stopPropagation()}};b.ondrop=e=>{if(e.dataTransfer.files.length){e.preventDefault();e.stopPropagation();addFiles([...e.dataTransfer.files])}};
  const state=()=>[v('#mlTo'),v('#mlCc'),v('#mlBcc'),v('#mlSub'),txt.value,files.length!==count0].join('\0'),first=state();
  const close=()=>{if(busy)return toast('Still sending. Give it a moment.');if(!sent&&state()!==first&&!confirm('Discard this email?'))return;shut()};CLOSE=close;
  $b('#mlX').onclick=close;$b('#mlC').onclick=close;
  if($b('#mlApp')){$b('#mlApp').href=o.href;$b('#mlApp').onclick=()=>setTimeout(()=>{if(o.done)o.done();shut()},300)}
  const say=(t,html)=>{$b('#mlErr').innerHTML=t?`<div class="verdict v-no" style="margin-top:10px">${esc(t)}${html||''}</div>`:''};
  if(o.to){txt.focus();txt.setSelectionRange(o.text?o.text.length:0,o.text?o.text.length:0);txt.scrollTop=0}else $b('#mlTo').focus();
  try{const L=await senders();if(!b.isConnected)return;if(!L.length)throw new Error('Zoho lists no From address for this mailbox.');
    const pref=o.from||store.get('bp_from','')||'',cur=L.find(x=>low(x.address)===low(pref))||L[0];
    $b('#mlFrom').innerHTML=L.map(x=>`<option value="${esc(x.address)}"${x===cur?' selected':''}>${esc(x.name?`${x.name} <${x.address}>`:x.address)}</option>`).join('');$b('#mlFrom').disabled=false;$b('#mlSend').disabled=false}
  catch(x){if(b.isConnected){$b('#mlFrom').innerHTML='<option>Not available</option>';say(x.message)}return}
  $b('#mlSend').onclick=async()=>{
    if(busy||sent)return;say('');const to=v('#mlTo'),subject=v('#mlSub');
    if(!to)return say('Enter who the email is to.');if(!subject)return say('Enter a subject.');if(!txt.value.trim())return say('Write a message first.');
    if(!files.length&&/\b(?:attached|attachment|enclosed)\b/i.test(txt.value.replace(sig(),''))&&!confirm('Your message mentions an attachment, but no file is attached. Send it anyway?'))return;
    busy=true;const btn=$b('#mlSend');btn.disabled=true;btn.textContent=files.some(f=>!UP.has(f))?'Uploading…':'Sending…';
    for(const f of files)if(!UP.has(f)){const d=new FormData();d.append('attach',f,f.name);let j={},good=false;
      try{const r=await fetch('/api/zoho/attach',{method:'POST',credentials:'same-origin',cache:'no-store',body:d});j=await r.json();good=r.ok}catch{/* said below */}
      if(!b.isConnected)return;if(!good||!j.file){busy=false;btn.disabled=false;btn.textContent='Send';return say(`Not sent. ${j.message||'The file couldn\'t be uploaded.'} (${f.name})`)}UP.set(f,j.file)}
    btn.textContent='Sending…';
    const own=txt.value.replace(/\s+$/,''),inc=$b('#mlInc')&&$b('#mlInc').checked,from=$b('#mlFrom').value;
    let g;try{g=await api('POST','zoho/send',{id,from,to,cc:v('#mlCc'),bcc:v('#mlBcc'),subject,text:own+(inc?'\n\n'+o.tail:''),reply:o.reply||'',keys,files:files.map(f=>UP.get(f))})}catch{g={ok:false,json:{error:'unknown',message:'The connection dropped, so BidPilot can\'t tell whether this was sent. Check your Sent folder before you send it again.'}}}
    busy=false;if(!b.isConnected)return;btn.textContent='Send';
    if(!g.ok){btn.disabled=false;
      if(g.json.error==='unknown'){   // may have gone out: a second send has to be a deliberate choice
        btn.disabled=true;say(g.json.message,'<div style="margin-top:8px"><button class="btn" id="mlAgain">It isn\'t in Sent. Let me send again</button></div>');$b('#mlAgain').onclick=()=>{id=uid();btn.disabled=false;say('')}}
      else{for(const f of files)UP.delete(f);say(g.json.message||'Not sent. Try again.')}
      return}
    sent=true;if(!o.reply)store.set('bp_from',from);
    try{if(o.done)o.done();log({...o,keys,row},{date:g.json.date,to:g.json.addr||(to.match(ADDR)||[to])[0],subject,note:own.replace(sig(),'').trim(),fu:v('#mlFu'),id,files:files.map(f=>f.name)})}catch(x){console.error('mail log',x)}
    shut();toast('Email sent.')}}
// The sent email goes on the RFQ right away; Zoho's own copy is joined to it at the next check.
function log(o,m){
  const s=sups().find(x=>low(x.email)===low(m.to));
  for(const k of o.keys){const r=(pipe[k]&&pipe[k].row)||(o.row&&key(o.row)===k?o.row:null)||D.rows.find(x=>key(x)===k);if(!r)continue;
    E().save(r,{id:'b'+m.id,app:true,dir:'out',date:m.date||today,who:(s&&(s.name||s.cage))||(o.to&&low(o.to)===low(m.to)?o.who:'')||'',addr:m.to,subject:m.subject,note:m.note+(m.files.length?`\n\nAttached: ${m.files.join(', ')}`:''),...(m.files.length?{att:1}:{}),fu:m.fu||''})}
  E().refresh(CUR_KEY&&pipe[CUR_KEY]&&pipe[CUR_KEY].row)}

// ---------- buttons on the email list ----------
function rowButtons(e){return zid(e)&&canRead()?`<button class="btn mlOpen">Open</button>${on()?'<button class="btn mlRe">↩ Reply</button>':''}`:''}
function wireRow(row,k,e){const a=row.querySelector('.mlOpen'),b=row.querySelector('.mlRe');if(a)a.onclick=()=>open(k,e);if(b)b.onclick=async()=>{b.disabled=true;await answer(k,e,'reply');b.disabled=false}}
function follow(k,e){const text=`Hello,\n\nFollowing up on my email from ${E().mon(e.date)}. Do you have an update?\n\nThank you,`;
  if(zid(e))return answer(k,e,'reply',text);
  compose({keys:[k],title:'Follow up',to:e.addr,who:e.who,subject:re(e.subject||pipe[k].row[4]),text,fu:E().inDays(3)})}

// ---------- the existing "Draft …" links ----------
const LINKS='a.qMail,a.bm,a.pkMail,a.bbFu,a.bbFuD';
let pass=null;
function catchLink(ev){
  const a=ev.target.closest&&ev.target.closest(LINKS);if(!a||!/^mailto:/i.test(a.getAttribute('href')||''))return;
  if(pass===a)return;   // replayed after sending: runs only the page's own "asked for a quote" note
  if(!on()||ev.ctrlKey||ev.metaKey)return;
  ev.preventDefault();ev.stopImmediatePropagation();
  const href=a.getAttribute('href'),u=/^mailto:([^?]*)\??(.*)$/i.exec(href),q=new Map(u[2].split('&').map(x=>{const i=x.indexOf('=');return[x.slice(0,i),decodeURIComponent(x.slice(i+1))]}));
  const keys=(a.dataset.ks||'').split(' ').filter(Boolean),pk=a.classList.contains('pkMail'),rows=keys.map(k=>(pipe[k]&&pipe[k].row)||D.rows.find(x=>key(x)===k)).filter(Boolean),sid=a.dataset.sid;
  const done=()=>{if(pk&&!a.isConnected)return markRequested(rows,sid);pass=a;a.addEventListener('click',x=>x.preventDefault(),{once:true});try{a.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true}))}finally{pass=null}};
  compose({keys,row:rows[0],title:a.classList.contains('bbFu')||a.classList.contains('bbFuD')?'Follow up':'Ask for a quote',to:decodeURIComponent(u[1]),subject:q.get('subject')||'',text:q.get('body')||'',signed:true,ask:true,href,done})}

function install(){
  const css=document.createElement('style');css.textContent=`
#mlBg{position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:40;display:flex;align-items:flex-start;justify-content:center;padding:32px 16px;overflow:auto}
#mlBox{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;width:min(720px,100%)}
#mlBox .bar strong{overflow-wrap:anywhere;min-width:0}#mlBox #mlX{flex:none}#mlTxt{line-height:1.45;resize:vertical}#mlBox details{margin-top:10px}#mlBox summary{cursor:pointer}
.mlText{white-space:pre-wrap;overflow-wrap:anywhere;margin-top:12px;padding-top:12px;border-top:1px solid var(--line);font-size:14px}
#mlPick{color:transparent;border:0;padding:0;background:none}.mlF{margin:0 6px 6px 0;white-space:normal;overflow-wrap:anywhere}.mlF button{border:0;background:none;cursor:pointer;color:inherit;padding:2px 4px}.mlFile{margin:0 4px 4px 0;overflow-wrap:anywhere}
.mlAct{display:flex;gap:6px;flex-wrap:wrap;margin-top:14px}.mlAct .btn{text-decoration:none}
@media (max-width:760px){#mlBg{padding:8px}.mlAct .btn{flex:1;text-align:center;padding:10px}.emAct{flex-wrap:wrap}}`;document.head.appendChild(css);
  document.addEventListener('click',catchLink,true);
  document.addEventListener('keydown',e=>{if(e.key==='Escape'&&CLOSE){e.stopPropagation();CLOSE()}},true);
  addEventListener('beforeunload',e=>{const t=document.getElementById('mlSend');if(t&&/…/.test(t.textContent))e.preventDefault()})}
G.BP_MAILER={install,original,on,rowButtons,wireRow,compose,follow,open};
})();
