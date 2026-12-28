// BidPilot — ☑ To-do tab: a daily list and calendar for calls, emails, follow-ups and other work.
// Kept in its own file like sam-view.js. Uses index.html's helpers ($, esc, store, CRM, crmSave, nowIso, toast, modal, api).
// Tasks are saved in CRM.todos, so they sync like the pipeline does:
//   {id, t: title, type: task|call|email|follow, d: due 'YYYY-MM-DD', tm: 'HH:MM' or '', rep, dom, sol, ph, note, log: [{at, x}], done: ISO or '', saved}
// Reminders with BidPilot closed are sent by the API (worker/src/reminders.js) and shown by sw.js.
// Other parts of BidPilot add tasks with BP_TODO.add({...}) and check them off with BP_TODO.finish(id).
(function(){
const TYPES={task:['📌','Task'],call:['📞','Call'],email:['✉️','Email'],follow:['↻','Follow-up']};
const REPS={'':'Does not repeat',daily:'Every day',weekdays:'Every weekday',weekly:'Every week',monthly:'Every month',quarterly:'Every 3 months'};
const pad=n=>String(n).padStart(2,'0');
const iso=d=>`${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
const at=s=>new Date(s+'T12:00:00');
const now=()=>iso(new Date());                       // this device's own date, re-read each time because the tab stays open overnight
const plus=(s,n)=>{const d=at(s);d.setDate(d.getDate()+n);return iso(d)};
const isDay=s=>/^\d{4}-\d\d-\d\d$/.test(s||'')&&!isNaN(at(s))&&iso(at(s))===s;
const isTm=s=>/^([01]\d|2[0-3]):[0-5]\d$/.test(s||'');
const clock=t=>{const[h,m]=t.split(':');return `${h%12||12}:${m} ${h<12?'AM':'PM'}`};
const nice=(s,long)=>at(s).toLocaleDateString('en-US',{weekday:long?'long':'short',month:'short',day:'numeric',...(s.slice(0,4)!==now().slice(0,4)?{year:'numeric'}:{})});
const all=()=>Object.values(CRM.todos||{});
const newId=()=>'t'+Date.now().toString(36)+Math.random().toString(36).slice(2,6);

// A missed daily item is simply due today, not overdue. Same rule as dueOn() in worker/src/reminders.js.
function dueOn(t){const n=now();if(t.d>=n||!['daily','weekdays'].includes(t.rep))return t.d;const w=at(n).getDay();return t.rep==='daily'||(w>0&&w<6)?n:plus(n,w===6?2:1)}
// Next date of a repeating item: the first one after today, or after its own date if it was done early.
function nextDate(t){const from=t.d>now()?t.d:now();let d=t.d;
  if(t.rep==='monthly'||t.rep==='quarterly'){const step=t.rep==='monthly'?1:3,dom=t.dom||+t.d.slice(8),b=at(t.d);let i=0;
    while(d<=from){i+=step;const y=b.getFullYear(),m=b.getMonth()+i,last=new Date(y,m+1,0).getDate();d=iso(new Date(y,m,Math.min(dom,last),12))}return d}
  if(t.rep==='weekly'){while(d<=from)d=plus(d,7);return d}
  d=plus(from,1);if(t.rep==='weekdays')while([0,6].includes(at(d).getDay()))d=plus(d,1);return d}

// ---- changes ----
function clean(o){const s=(v,n)=>String(v??'').trim().slice(0,n);
  return{t:s(o.t,200),type:TYPES[o.type]?o.type:'task',d:isDay(o.d)?o.d:now(),tm:isTm(o.tm)?o.tm:'',rep:REPS[o.rep]?o.rep:'',sol:s(o.sol,40),ph:s(o.ph,40),note:s(o.note,1000)}}
function put(t){t.saved=nowIso();CRM.todos[t.id]=t;delete CRM.deleted['t:'+t.id];return t}
function drop(id){delete CRM.todos[id];CRM.deleted['t:'+id]=nowIso()}
function commit(){crmSave();refresh()}
function add(o){const id=o.id||newId(),old=CRM.todos[id];const t={...(old||{log:[]}),...clean({...(old||{}),...o}),id,done:''};t.dom=t.rep?+t.d.slice(8):undefined;put(t);commit();return t}
// Checking off a repeating item leaves a finished copy on that day and moves the item to its next date.
function complete(id){const t=CRM.todos[id];if(!t||t.done)return;const before=JSON.parse(JSON.stringify(t));let copy='';
  if(t.rep){copy=t.id+'@'+dueOn(t);put({...before,id:copy,rep:'',done:nowIso()});put({...t,d:nextDate(t),log:[]})}
  else put({...t,done:nowIso()});
  commit();
  toast(`Done: ${esc(t.t)}${t.rep?`. Next: ${esc(nice(CRM.todos[id].d))}`:''} · <a href="#" id="tdUndo" style="color:#fff;text-decoration:underline">Undo</a>`);
  const u=$('#tdUndo');if(u)u.onclick=e=>{e.preventDefault();if(copy)drop(copy);put(before);commit();toast('Put back.')}}
function reopen(id){const t=CRM.todos[id];if(!t)return;put({...t,done:'',d:t.d<now()?now():t.d});commit()}
function followUp(id,what,d,tm){const t=CRM.todos[id];if(!t)return;const line={at:nowIso(),x:what||'Follow-up set'};
  if(t.rep){complete(id);const c=clean({...t,type:'follow',d,tm,rep:''});put({...c,id:newId(),done:'',log:[...(t.log||[]),line].slice(-30)})}
  else put({...t,type:'follow',d,tm,dom:undefined,log:[...(t.log||[]),line].slice(-30)});
  commit();toast(`Follow-up set for ${esc(nice(d))}${tm?' at '+clock(tm):''}.`)}

// ---- tab + view ----
const nav=document.querySelector('header nav');
nav.insertAdjacentHTML('afterbegin','<button id="tabTodo" title="Today\'s calls, follow-ups and other work, with reminders">☑ To-do <span id="tdCount"></span></button>');
document.getElementById('drawer').insertAdjacentHTML('beforebegin',`<main id="todoView" class="hidden">
  <aside><div class="card" id="tdCal"></div><div class="card" id="tdRem"></div></aside>
  <section class="card">
    <div class="bar"><div><strong id="tdHead"></strong><div class="small" id="tdSub"></div></div><button class="btn hidden" id="tdAll">Show all days</button></div>
    <form id="tdNew"><input id="tdT" maxlength="200" placeholder="Add something to do, e.g. Call supplier for a price" aria-label="What needs doing">
      <select id="tdTy" aria-label="Type">${Object.entries(TYPES).map(([k,[i,n]])=>`<option value="${k}">${i} ${n}</option>`).join('')}</select>
      <input id="tdD" type="date" aria-label="Date"><input id="tdTm" type="time" aria-label="Time (optional)" title="Optional. Set a time to get a reminder at that time.">
      <select id="tdRp" aria-label="Repeat">${Object.entries(REPS).map(([k,n])=>`<option value="${k}">${n}</option>`).join('')}</select>
      <button class="btn p">Add</button></form>
    <div id="tdList"></div>
  </section></main>`);
document.head.insertAdjacentHTML('beforeend',`<style>
#todoView{grid-template-columns:290px minmax(0,1fr);align-items:start}#todoView aside{display:grid;gap:12px}
#tdHead{font-size:18px}#tdCount:not(:empty){background:var(--acc);color:#fff;border-radius:999px;font-size:11px;padding:1px 7px;margin-left:2px}nav button.on #tdCount:not(:empty){background:#fff;color:var(--acc)}
#tdNew{display:grid;grid-template-columns:minmax(180px,1fr) 128px 142px 118px 152px auto;gap:6px;margin:4px 0 14px}
.tdG{font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--mute);margin:16px 0 6px}.tdG.over{color:var(--acc)}
.td{display:grid;grid-template-columns:30px minmax(0,1fr) auto;gap:10px;align-items:center;padding:9px 10px;border:1px solid var(--line);border-radius:10px;margin-bottom:6px;background:var(--card)}
.td.now{border-color:var(--acc);background:var(--acc2)}.td.done{opacity:.65}.td.done .tdN{text-decoration:line-through}
.tdBox{width:26px;height:26px;border:2px solid var(--mute);border-radius:7px;background:var(--card);cursor:pointer;font-size:15px;font-weight:800;line-height:1;color:transparent;padding:0}
.tdBox:hover,.tdBox:focus-visible{border-color:var(--ok);color:var(--ok);outline:none;box-shadow:var(--focus)}.td.done .tdBox{background:var(--ok);border-color:var(--ok);color:#fff}
.tdN{border:0;background:none;padding:0;font:inherit;font-weight:600;color:var(--ink);text-align:left;cursor:pointer;overflow-wrap:anywhere}.tdN:hover{text-decoration:underline}
.tdM{display:flex;flex-wrap:wrap;gap:2px 10px;font-size:12px;color:var(--mute);margin-top:2px}.tdM a{color:var(--info)}.tdM b{color:var(--ink2)}.tdM .late{color:var(--acc);font-weight:700}
.tdM .nt{flex-basis:100%;overflow-wrap:anywhere;white-space:pre-line}
.tdNone{padding:22px 10px;text-align:center;color:var(--mute)}
.calH{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px}.calH .btn{padding:3px 10px}
.calG{display:grid;grid-template-columns:repeat(7,1fr);gap:2px;text-align:center}.calG i{font-style:normal;font-size:10.5px;font-weight:700;color:var(--mute)}
.calG button{border:1px solid transparent;border-radius:8px;background:none;color:var(--ink);font:inherit;font-size:13px;cursor:pointer;padding:4px 0 2px;min-height:38px;line-height:1.15}
.calG button:hover{background:var(--hov)}.calG button.off{color:var(--mute);opacity:.55}.calG button.tod{border-color:var(--acc);font-weight:800}.calG button.sel{background:var(--navy);color:var(--card)}
.calG small{display:block;font-size:10px;font-weight:700;color:var(--info);height:12px}.calG small.over{color:var(--acc)}.calG button.sel small{color:inherit}
#tdRem p{margin:6px 0 8px;font-size:13px}.tdQ{display:flex;gap:6px;flex-wrap:wrap;margin-top:6px}.tdImp{display:flex!important;gap:8px;align-items:flex-start;text-transform:none!important;letter-spacing:0!important;font-size:13.5px!important;font-weight:400!important;color:var(--ink)!important;margin:0!important;padding:7px 0;border-bottom:1px solid var(--line)}.tdImp input{width:auto;margin-top:3px}
@media (max-width:1150px){#tdNew{grid-template-columns:repeat(4,minmax(0,1fr)) auto}#tdNew #tdT{grid-column:1/-1}}
@media (max-width:760px){#todoView{grid-template-columns:minmax(0,1fr)!important;padding:10px;gap:10px}#todoView section{order:-1;padding:10px}
  #tdNew{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}#tdNew .btn{grid-column:1/-1;padding:9px}.td{gap:8px;padding:8px}.tdA .btn{font-size:12px;padding:8px}.tdBox{width:30px;height:30px}
  header nav{overflow-x:auto}header nav button{white-space:nowrap;padding:6px 9px}}
</style>`);
const tab=$('#tabTodo'),view=$('#todoView');
let SEL='',MON=now().slice(0,7);
const shown=()=>!view.classList.contains('hidden');
function open(){document.querySelectorAll('body>main').forEach(m=>m.classList.toggle('hidden',m!==view));nav.querySelectorAll('button').forEach(b=>b.classList.toggle('on',b===tab));
  if(location.hash!=='#todo')history.replaceState(null,'','#todo');render();remCard();window.scrollTo(0,0)}
tab.onclick=open;
// Any other tab hides this view (their own handlers don't know about it).
nav.addEventListener('click',e=>{const b=e.target.closest('button');if(!b||b===tab)return;view.classList.add('hidden');tab.classList.remove('on');if(location.hash==='#todo')history.replaceState(null,'',location.pathname+location.search)});

// ---- list ----
const byTime=(a,b)=>dueOn(a).localeCompare(dueOn(b))||(a.tm||'99').localeCompare(b.tm||'99')||(a.t||'').localeCompare(b.t||'');
const nowTm=()=>{const d=new Date();return pad(d.getHours())+':'+pad(d.getMinutes())};
const rfqOf=s=>s&&((D.rows||[]).find(r=>r[0]===s)||(Object.values(pipe).find(p=>p&&p.row&&p.row[0]===s)||{}).row);
function row(t,showDay){
  const on=dueOn(t),n=now(),late=!t.done&&on<n,due=!t.done&&on===n&&t.tm&&t.tm<=nowTm(),last=(t.log||[]).slice(-1)[0],[ic,nm]=TYPES[t.type]||TYPES.task;
  const m=[];
  if(t.done)m.push(`<span>Done ${esc(new Date(t.done).toLocaleString('en-US',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}))}</span>`);
  else if(late||showDay)m.push(`<span class="${late?'late':''}">${late?'Was due ':''}${esc(nice(on))}</span>`);
  if(t.tm&&!t.done)m.push(`<b>${due?'⏰ ':''}${clock(t.tm)}</b>`);
  if(t.ph)m.push(`<a href="tel:${esc(t.ph.replace(/[^\d+]/g,''))}">${esc(t.ph)}</a>`);
  if(t.sol)m.push(rfqOf(t.sol)?`<a href="#" class="tdSol">${esc(t.sol)}</a>`:`<span>${esc(t.sol)}</span>`);
  if(t.rep)m.push(`<span>🔁 ${REPS[t.rep]}</span>`);
  if(last&&!t.done)m.push(`<span class="nt">${esc(new Date(last.at).toLocaleDateString('en-US',{month:'short',day:'numeric'}))}: ${esc(last.x)}</span>`);
  if(t.note)m.push(`<span class="nt">${esc(t.note)}</span>`);
  return `<div class="td${t.done?' done':''}${late||due?' now':''}" data-id="${esc(t.id)}"><button class="tdBox" role="checkbox" aria-checked="${!!t.done}" aria-label="${t.done?'Put back':'Mark done'}: ${esc(t.t)}" title="${t.done?'Put back on the list':'Mark done'}">✓</button>
    <div><button class="tdN" title="${nm}. Click to edit">${ic} ${esc(t.t)}</button><div class="tdM">${m.join('')}</div></div>
    <div class="tdA">${t.done?'':'<button class="btn tdFu" title="Not finished? Note what happened and pick a day to follow up">↻ Follow up</button>'}</div></div>`}
const group=(h,L,c,day)=>L.length?`<div class="tdG ${c||''}">${esc(h)} (${L.length})</div>${L.map(t=>row(t,day)).join('')}`:'';
function render(){
  const n=now(),open=all().filter(t=>!t.done).sort(byTime),done=all().filter(t=>t.done).sort((a,b)=>b.done.localeCompare(a.done));
  const doneOn=d=>done.filter(t=>iso(new Date(t.done))===d),over=open.filter(t=>dueOn(t)<n),day=open.filter(t=>dueOn(t)===n);
  $('#tdAll').classList.toggle('hidden',!SEL);
  if(SEL){
    const L=open.filter(t=>dueOn(t)===SEL),F=doneOn(SEL);
    $('#tdHead').textContent=nice(SEL,true);$('#tdSub').textContent=`${L.length} to do${F.length?`, ${F.length} done`:''}`;
    $('#tdList').innerHTML=(L.map(t=>row(t)).join('')+group('Done',F))||'<div class="tdNone">Nothing on this day.</div>';
  }else{
    const tm=plus(n,1),wk=plus(n,7);
    $('#tdHead').textContent='Today, '+nice(n,true);
    $('#tdSub').textContent=[`${day.length} to do today`,over.length&&`${over.length} overdue`,doneOn(n).length&&`${doneOn(n).length} done today`].filter(Boolean).join(' · ');
    $('#tdList').innerHTML=group('Overdue',over,'over')+(day.length?group('Today',day):`<div class="tdG">Today</div><div class="tdNone">${over.length?'Nothing else due today.':open.length?'Nothing left for today.':'Your list is empty. Add your first item above.'}</div>`)
      +group('Tomorrow',open.filter(t=>dueOn(t)===tm))+group('Next 7 days',open.filter(t=>dueOn(t)>tm&&dueOn(t)<=wk),'',true)+group('Later',open.filter(t=>dueOn(t)>wk),'',true)+group('Done today',doneOn(n));
  }
  calendar(open,n);count()}
function count(){const n=now(),c=all().filter(t=>!t.done&&dueOn(t)<=n).length;$('#tdCount').textContent=c||''}
function calendar(open,n){
  const c={};for(const t of open){const d=dueOn(t);c[d]=(c[d]||0)+1}
  const[y,m]=MON.split('-').map(Number),first=new Date(y,m-1,1,12),start=plus(iso(first),-first.getDay()),weeks=Math.ceil((first.getDay()+new Date(y,m,0).getDate())/7);
  let h='';for(let i=0;i<weeks*7;i++){const d=plus(start,i);h+=`<button data-d="${d}" class="${d.slice(0,7)!==MON?'off ':''}${d===n?'tod ':''}${d===SEL?'sel':''}" aria-label="${esc(nice(d,true))}${c[d]?`, ${c[d]} to do`:''}">${+d.slice(8)}<small class="${d<n?'over':''}">${c[d]||''}</small></button>`}
  $('#tdCal').innerHTML=`<div class="calH"><button class="btn" data-m="-1" aria-label="Previous month">‹</button><strong>${first.toLocaleDateString('en-US',{month:'long',year:'numeric'})}</strong><button class="btn" data-m="1" aria-label="Next month">›</button></div><div class="calG">${['S','M','T','W','T','F','S'].map(x=>`<i>${x}</i>`).join('')}${h}</div>`}
$('#tdCal').onclick=e=>{const b=e.target.closest('button');if(!b)return;
  if(b.dataset.m){const[y,m]=MON.split('-').map(Number);MON=iso(new Date(y,m-1+ +b.dataset.m,1,12)).slice(0,7)}
  else{SEL=SEL===b.dataset.d?'':b.dataset.d;if(SEL){MON=SEL.slice(0,7);$('#tdD').value=SEL}}
  render()};
$('#tdAll').onclick=()=>{SEL='';$('#tdD').value=now();MON=now().slice(0,7);render()};
$('#tdD').value=now();
$('#tdNew').onsubmit=e=>{e.preventDefault();const t=$('#tdT').value.trim();if(!t)return $('#tdT').focus();
  const x=add({t,type:$('#tdTy').value,d:$('#tdD').value,tm:$('#tdTm').value,rep:$('#tdRp').value});
  $('#tdT').value='';$('#tdTm').value='';$('#tdRp').value='';$('#tdT').focus();toast(`Added for ${esc(nice(x.d))}${x.tm?' at '+clock(x.tm):''}.`)};
$('#tdList').onclick=e=>{const r=e.target.closest('.td');if(!r)return;const t=CRM.todos[r.dataset.id];if(!t)return;
  if(e.target.closest('.tdBox'))return t.done?reopen(t.id):complete(t.id);
  if(e.target.closest('.tdFu'))return fuModal(t);
  if(e.target.closest('.tdSol')){e.preventDefault();const q=rfqOf(t.sol);if(q)openDrawer(q);return}
  if(e.target.closest('.tdN'))editModal(t)};

// ---- follow-up and edit windows ----
function fuModal(t){
  const n=now();let nb=plus(n,1);while([0,6].includes(at(nb).getDay()))nb=plus(nb,1);
  const opts=[...new Set([nb,plus(nb,at(nb).getDay()===5?3:1),plus(n,7)])];
  modal(`<div class="bar"><strong>Follow up: ${esc(t.t)}</strong><button class="btn" id="mX" aria-label="Close">✕</button></div>
  <label for="fuW">What happened?</label><input id="fuW" maxlength="300" placeholder="e.g. Left a voicemail, waiting on price">
  <label for="fuD">Follow up on</label><div class="tdQ">${opts.map(d=>`<button class="btn fuQ" data-d="${d}">${esc(nice(d))}</button>`).join('')}</div>
  <div class="row2" style="margin-top:8px"><input id="fuD" type="date" min="${n}" value="${nb}"><input id="fuT" type="time" aria-label="Time (optional)" title="Optional"></div>
  <div style="margin-top:14px"><button class="btn p" id="fuS">Set follow-up</button></div>`);
  const mark=()=>document.querySelectorAll('.fuQ').forEach(b=>b.classList.toggle('p',b.dataset.d===$('#fuD').value));mark();
  document.querySelectorAll('.fuQ').forEach(b=>b.onclick=()=>{$('#fuD').value=b.dataset.d;mark()});$('#fuD').onchange=mark;
  $('#mX').onclick=closeModal;$('#fuW').focus();
  $('#fuS').onclick=()=>{const d=$('#fuD').value;if(!isDay(d))return $('#fuD').focus();closeModal();followUp(t.id,$('#fuW').value.trim(),d,$('#fuT').value)}}
function editModal(t){
  const o=(L,v)=>Object.entries(L).map(([k,n])=>`<option value="${k}"${k===v?' selected':''}>${Array.isArray(n)?n.join(' '):n}</option>`).join('');
  modal(`<div class="bar"><strong>Edit to-do</strong><button class="btn" id="mX" aria-label="Close">✕</button></div>
  <label for="eT">What needs doing</label><input id="eT" maxlength="200" value="${esc(t.t)}">
  <div class="row2"><div><label for="eD">Date</label><input id="eD" type="date" value="${esc(dueOn(t))}"></div><div><label for="eTm">Time (optional)</label><input id="eTm" type="time" value="${esc(t.tm)}"></div></div>
  <div class="row2"><div><label for="eTy">Type</label><select id="eTy">${o(TYPES,t.type)}</select></div><div><label for="eR">Repeat</label><select id="eR">${o(REPS,t.rep)}</select></div></div>
  <div class="row2"><div><label for="eS">Solicitation or contract</label><input id="eS" maxlength="40" value="${esc(t.sol)}"></div><div><label for="eP">Phone</label><input id="eP" type="tel" maxlength="40" value="${esc(t.ph)}"></div></div>
  <label for="eN">Notes</label><textarea id="eN" rows="3" maxlength="1000">${esc(t.note)}</textarea>
  ${(t.log||[]).length?`<label>History</label><div class="small">${t.log.map(l=>`${esc(new Date(l.at).toLocaleString('en-US',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}))}: ${esc(l.x)}`).join('<br>')}</div>`:''}
  <div style="display:flex;justify-content:space-between;gap:6px;flex-wrap:wrap;margin-top:14px"><span><button class="btn p" id="eOk">Save</button> <button class="btn" id="eCal" title="Download it for Outlook, Google or phone calendars, with an alert">📅 Add to calendar app</button></span><button class="btn" id="eDel">Delete</button></div>`);
  const read=()=>({...t,t:$('#eT').value.trim()||t.t,d:$('#eD').value,tm:$('#eTm').value,type:$('#eTy').value,rep:$('#eR').value,sol:$('#eS').value.trim(),ph:$('#eP').value.trim(),note:$('#eN').value.trim()});
  const save=()=>{const v=read(),n={...t,...clean(v)};n.dom=n.rep?(n.rep===t.rep&&n.d===t.d&&t.dom||+n.d.slice(8)):undefined;put(n);commit();return n};
  $('#mX').onclick=closeModal;$('#eOk').onclick=()=>{save();closeModal()};
  $('#eCal').onclick=()=>ics(save());
  $('#eDel').onclick=()=>{const old=JSON.parse(JSON.stringify(t));drop(t.id);commit();closeModal();toast(`Deleted: ${esc(t.t)} · <a href="#" id="tdUndo" style="color:#fff;text-decoration:underline">Undo</a>`);const u=$('#tdUndo');if(u)u.onclick=e=>{e.preventDefault();put(old);commit();toast('Put back.')}}}
function ics(t){
  const x=s=>String(s||'').replace(/\\/g,'\\\\').replace(/\r?\n/g,'\\n').replace(/([,;])/g,'\\$1'),d=t.d.replace(/-/g,''),end=t.tm&&new Date(at(t.d).setHours(+t.tm.slice(0,2),+t.tm.slice(3)+15,0,0));
  const rule={daily:'FREQ=DAILY',weekdays:'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',weekly:'FREQ=WEEKLY',monthly:'FREQ=MONTHLY',quarterly:'FREQ=MONTHLY;INTERVAL=3'}[t.rep];
  // Folded to 75 bytes a line, as the calendar format requires.
  const fold=l=>{const b=[...l];let out='',n=0;for(const c of b){const w=new TextEncoder().encode(c).length;if(n+w>73){out+='\r\n ';n=1}out+=c;n+=w}return out};
  const L=['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//BidPilot//To-do//EN','BEGIN:VEVENT',`UID:${t.id}@bidpilot`,`DTSTAMP:${nowIso().replace(/[-:]|\.\d+/g,'')}`,
    ...(t.tm?[`DTSTART:${d}T${t.tm.replace(':','')}00`,`DTEND:${iso(end).replace(/-/g,'')}T${pad(end.getHours())}${pad(end.getMinutes())}00`]:[`DTSTART;VALUE=DATE:${d}`,`DTEND;VALUE=DATE:${plus(t.d,1).replace(/-/g,'')}`]),
    ...(rule?['RRULE:'+rule]:[]),`SUMMARY:${x(t.t)}`,`DESCRIPTION:${x([t.ph,t.sol,t.note].filter(Boolean).join('\n'))}`,
    'BEGIN:VALARM','ACTION:DISPLAY',`DESCRIPTION:${x(t.t)}`,t.tm?'TRIGGER:PT0M':'TRIGGER:PT8H','END:VALARM','END:VEVENT','END:VCALENDAR'];
  const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([L.map(fold).join('\r\n')+'\r\n'],{type:'text/calendar'}));a.download='bidpilot-to-do.ics';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000)}

// ---- reminders (browser notifications) ----
const canPush='serviceWorker'in navigator&&'PushManager'in window&&'Notification'in window;
const REM=()=>store.get('bp_rem',{digest:'08:00'});
const unkey=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
async function curSub(){const r=canPush&&await navigator.serviceWorker.getRegistration('/');return r?r.pushManager.getSubscription():null}
async function saveSub(s){const j=s.toJSON(),r=await api('POST','push/on',{endpoint:s.endpoint,p256dh:j.keys.p256dh,auth:j.keys.auth,tz:Intl.DateTimeFormat().resolvedOptions().timeZone,digest:REM().digest});if(!r.ok)throw new Error(r.json.message||'BidPilot could not save it.')}
async function remOn(){
  if(await Notification.requestPermission()!=='granted')throw new Error('Your browser is blocking notifications for BidPilot. Click the icon left of the web address, allow Notifications, then try again.');
  const k=await api('GET','push/key');if(!k.ok||!k.json.key)throw new Error(k.json.message||'BidPilot could not be reached.');
  await navigator.serviceWorker.register('/sw.js');const reg=await navigator.serviceWorker.ready;
  let s=await reg.pushManager.getSubscription();
  if(!s)s=await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:unkey(k.json.key)});
  await saveSub(s);const t=await api('POST','push/test',{endpoint:s.endpoint});if(!t.ok)throw new Error(t.json.message||'The test reminder did not go out.')}
async function remOff(){const s=await curSub();if(!s)return;await api('POST','push/off',{endpoint:s.endpoint});await s.unsubscribe()}
async function remCard(msg){
  const el=$('#tdRem');let s=null;try{s=await curSub()}catch{}
  const alt='You can still open any item and use <b>📅 Add to calendar app</b> to get an alert from your calendar.';
  if(!canPush||!SERVER){el.innerHTML=`<strong>🔔 Reminders</strong><p>${canPush?'Pop-up reminders need you to be signed in to BidPilot.':'This browser can’t show pop-up reminders. Use Chrome or Edge on your computer.'} ${alt}</p>`;return}
  const on=s&&Notification.permission==='granted';
  el.innerHTML=`<strong>🔔 Reminders ${on?'are on':'are off'}</strong>
   <p>${on?'This device gets a pop-up when a timed item is due, plus a morning list. They arrive with BidPilot closed, as long as your browser is running.':'Get a pop-up when a timed item is due, plus a list each morning, even with BidPilot closed.'}</p>
   <label for="rmT" style="margin-top:0">Morning list at</label><input id="rmT" type="time" value="${esc(REM().digest)}" title="Clear the time to skip the morning list">
   <div class="tdQ" style="margin-top:10px">${on?'<button class="btn" id="rmTest">Send a test</button><button class="btn" id="rmOff">Turn off</button>':'<button class="btn p" id="rmOn">Turn on reminders</button>'}</div>
   ${msg?`<p role="status">${esc(msg)}</p>`:''}`;
  const run=(b,f,ok)=>{if(b)b.onclick=async()=>{b.disabled=true;try{await f();remCard(ok)}catch(e){remCard(e.message)}}};
  run($('#rmOn'),remOn,'A test reminder is on its way.');run($('#rmOff'),remOff,'Reminders are off on this device.');
  run($('#rmTest'),async()=>{const r=await api('POST','push/test',{endpoint:s.endpoint});if(!r.ok)throw new Error(r.json.message)},'Test sent.');
  $('#rmT').onchange=async e=>{store.set('bp_rem',{digest:e.target.value});if(on)try{await saveSub(s);remCard(e.target.value?`Morning list set for ${clock(e.target.value)}.`:'Morning list turned off.')}catch(x){remCard(x.message)}}}
if(canPush)navigator.serviceWorker.addEventListener('message',e=>{if(e.data==='open-todo'){SEL='';open()}});

// ---- add a list from a link (#todo-add=...): shows what is in it and adds only what you leave ticked ----
function readLink(){const m=/^#todo-add=([\w-]+)$/.exec(location.hash);if(!m)return null;
  try{const L=JSON.parse(new TextDecoder().decode(unkey(m[1])));return Array.isArray(L)?L.slice(0,60).filter(o=>o&&typeof o==='object'&&o.t).map(o=>({...clean(o),id:'l'+[...(o.t+'|'+o.d+'|'+(o.sol||''))].reduce((h,c)=>Math.imul(h^c.codePointAt(0),16777619)>>>0,2166136261).toString(36)})):null}catch{return null}}
function linkModal(L){
  const have=o=>!!CRM.todos[o.id];
  modal(`<div class="bar"><strong>Add ${L.length} item${L.length===1?'':'s'} to your to-do list?</strong><button class="btn" id="mX" aria-label="Close">✕</button></div>
  <div>${L.map((o,i)=>`<label class="tdImp"><input type="checkbox" data-i="${i}"${have(o)?' disabled':' checked'}><span>${TYPES[o.type][0]} ${esc(o.t)}<br><span class="small">${esc([nice(o.d),o.tm&&clock(o.tm),o.rep&&REPS[o.rep],o.sol,have(o)&&'already added'].filter(Boolean).join(' · '))}</span></span></label>`).join('')}</div>
  <div style="margin-top:14px"><button class="btn p" id="liOk">Add to my list</button></div>`);
  $('#mX').onclick=closeModal;
  $('#liOk').onclick=()=>{const pick=[...document.querySelectorAll('.tdImp input:checked')].map(c=>L[+c.dataset.i]).filter(o=>!have(o));
    for(const o of pick)put({...o,dom:o.rep?+o.d.slice(8):undefined,log:[],done:''});commit();closeModal();toast(`${pick.length} item${pick.length===1?'':'s'} added.`)}}

function refresh(){count();if(shown())render()}
window.BP_TODO={add,finish:id=>{const t=CRM.todos[id];if(t&&!t.done){put({...t,done:nowIso()});commit()}},refresh,open};
count();
const LINK=location.hash.startsWith('#todo-add='),linkList=readLink();
if(LINK||location.hash==='#todo')setTimeout(open,0);
// Wait for sign-in and the first sync, so the items land in the right workspace.
(window.BP_READY||Promise.resolve()).then(()=>{if(shown())remCard();
  if(LINK)linkList&&linkList.length?linkModal(linkList):toast('That link didn’t contain a to-do list.')}).catch(()=>{});
// Coming back to the tab: pick up changes made on another device, and the new day.
let lastPull=Date.now(),day=now();
document.addEventListener('visibilitychange',()=>{if(document.hidden||!shown())return;refresh();if(Date.now()-lastPull>60e3){lastPull=Date.now();sync()}});
setInterval(()=>{if(day!==now()){if($('#tdD').value===day)$('#tdD').value=now();day=now()}refresh()},60e3);
})();
