// BidPilot shipping label maker: MIL-STD-129R identification marking for unit packs and exterior containers.
// Opened from Manage → Orders (labels.html?c=...&nsn=...) or on its own. Everything runs in the browser.
'use strict';
const $=s=>document.querySelector(s);
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const OUR_CAGE='175A8';

// 2D symbol: ISO/IEC 15434 Format 06 envelope, ANSI MH10.8.2 data identifiers.
// Kept in one place so a DI can be changed if a contract or DLA asks for a different one.
const DI={nsn:'N',cage:'17V',pn:'1P',qty:'7Q',contract:'K'};
const RS='\x1e',GS='\x1d',EOT='\x04';

// Label sizes in inches. fs = text size (pt), pw = PDF417 width, cols = PDF417 data columns,
// x = Code 39 narrow bar (in), bh = Code 39 bar height, lin = which linear codes fit.
const SIZES={
  '4x6':{w:4,h:6,fs:15,pw:3.2,cols:6,x:.010,bh:.42,stack:true,lin:['nsn','pn','contract']},
  '4x3':{w:4,h:3,fs:9.5,pw:1.45,cols:4,x:.0075,bh:.28,lin:['nsn','contract','pn']},
  '4x2':{w:4,h:2,fs:7.6,pw:1.2,cols:3,x:.0075,bh:.25,lin:['nsn']},
  '3x2':{w:3,h:2,fs:6.6,pw:1.05,cols:3,x:.0075,bh:.25,lin:['nsn']},
};
// Letter label sheets (Avery). Cell = label pitch; the label is centered in its cell.
const SHEETS={
  '4x2':{name:'Avery 5163 / 8163 (10 per sheet)',cols:2,rows:5,cw:4,ch:2,top:.5,left:.15625,gap:.1875},
  '4x3':{name:'Avery 5164 / 8164 (6 per sheet, 4 × 3⅓ in)',cols:2,rows:3,cw:4,ch:3.333,top:.5,left:.15625,gap:.1875},
};

const Q=new URLSearchParams(location.search);
const digits=s=>String(s||'').replace(/[^0-9]/g,'');
const fmtNsn=n=>/^\d{13}$/.test(n)?`${n.slice(0,4)}-${n.slice(4,6)}-${n.slice(6,9)}-${n.slice(9)}`:n;
const clean39=s=>String(s||'').toUpperCase().replace(/[^0-9A-Z\-. $\/+%]/g,'');
const thisMonth=()=>new Date().toLocaleDateString('en-CA',{timeZone:'America/New_York'}).slice(0,7);

function defaults(){
  return{con:(Q.get('c')||'').toUpperCase(),ord:(Q.get('o')||'').toUpperCase(),nsn:fmtNsn(digits(Q.get('nsn'))),cage:(Q.get('cage')||OUR_CAGE).toUpperCase(),
    pn:(Q.get('pn')||'').toUpperCase(),nom:(Q.get('nom')||'').toUpperCase(),qty:Q.get('qty')||'',ui:(Q.get('ui')||'EA').toUpperCase(),per:'1',
    pres:'',date:thisMonth(),shelf:'',boxes:'1',wt:'',cube:'',which:'both',size:'4x3',mode:'roll',lin:true};
}
const KEY='bp-labels:'+((Q.get('c')||'')+'|'+(Q.get('o')||'')).toUpperCase();
const FIELDS={con:'fCon',ord:'fOrd',nsn:'fNsn',cage:'fCage',pn:'fPn',nom:'fNom',qty:'fQty',ui:'fUi',per:'fPer',pres:'fPres',date:'fDate',shelf:'fShelf',boxes:'fBoxes',wt:'fWt',cube:'fCube',which:'fWhich',size:'fSize',mode:'fMode',lin:'fLin'};
function load(){let s={};try{s=JSON.parse(localStorage.getItem(KEY)||'{}')}catch(e){}return{...defaults(),...s}}
function fill(v){for(const[k,id]of Object.entries(FIELDS)){const el=$('#'+id);if(el.type==='checkbox')el.checked=!!v[k];else el.value=v[k]??''}}
function read(){const v={};for(const[k,id]of Object.entries(FIELDS)){const el=$('#'+id);v[k]=el.type==='checkbox'?el.checked:el.value.trim()}return v}
function save(v){try{localStorage.setItem(KEY,JSON.stringify(v))}catch(e){}}

const mmyy=ym=>/^\d{4}-\d{2}$/.test(ym)?ym.slice(5)+'/'+ym.slice(2,4):'';

// One label's data: qty is this package's quantity.
function payload(v,qty){
  const f=[];
  const nsn=digits(v.nsn);if(nsn)f.push(DI.nsn+nsn);
  if(v.cage)f.push(DI.cage+v.cage.toUpperCase());
  if(v.pn)f.push(DI.pn+v.pn.toUpperCase());
  if(qty)f.push(DI.qty+qty+(v.ui||'EA').toUpperCase());
  if(v.con)f.push(DI.contract+v.con.toUpperCase().replace(/[^0-9A-Z]/g,''));
  return '[)>'+RS+'06'+GS+f.join(GS)+RS+EOT;
}

const svgCache=new Map();
function svg(opts){const k=JSON.stringify(opts);if(!svgCache.has(k)){let s;try{s=bwipjs.toSVG(opts)}catch(e){s=`<div style="color:#c00;font-size:9px">Bar code error: ${esc(e.message||e)}</div>`}svgCache.set(k,s)}return svgCache.get(k)}
// Size an SVG so one module is exactly x inches wide.
function sized(s,x,hIn){return s.replace(/<svg ([^>]*?)viewBox="0 0 (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)"/,(m,a,w,h)=>`<svg ${a.replace(/(width|height)="[^"]*"/g,'')}viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" style="width:${(+w*x).toFixed(3)}in;height:${hIn?hIn+'in':((+h*x).toFixed(3)+'in')}"`)}
function code39(text,x,bh){
  // 10-module quiet zones each side (MIL-STD-129 / ISO 16388 minimum).
  const s=svg({bcid:'code39',text,scale:1,height:4,paddingleft:10,paddingright:10});
  return sized(s,x,bh);
}
function pdf417(text,cols,wIn){
  const s=svg({bcid:'pdf417',text,columns:cols,eclevel:3,scale:1,rowmult:3,paddingwidth:2,paddingheight:2});
  const w=+(s.match(/viewBox="0 0 (\d+(?:\.\d+)?)/)||[])[1]||100;
  return sized(s,wIn/w);
}

function labelHtml(v,sz,kind,qty,n,of){
  const ext=kind==='ext',nsn=digits(v.nsn),ui=(v.ui||'EA').toUpperCase();
  const pack=[v.pres,mmyy(v.date)].filter(Boolean).join(' · ');
  const lines=[
    `<div class="big"><span class="k">NSN</span> ${esc(fmtNsn(nsn)||'—')}</div>`,
    `<div><span class="k">CAGE</span> ${esc(v.cage)}${v.pn?` &nbsp;<span class="k">PN</span> ${esc(v.pn)}`:''}</div>`,
    `<div class="nom">${esc(v.nom)}</div>`,
    `<div class="big"><span class="k">QTY</span> ${esc(qty)} ${esc(ui)}</div>`,
    `<div><span class="k">CONTRACT</span> ${esc(v.con)}${v.ord?` &nbsp;<span class="k">ORDER</span> ${esc(v.ord)}`:''}</div>`,
    pack?`<div>${v.pres?'<span class="k">PRES</span> ':'<span class="k">PACK DATE</span> '}${esc(pack)}</div>`:'',
    v.shelf?`<div><span class="k">SHELF LIFE</span> ${esc(v.shelf)}</div>`:'',
    ext&&(v.wt||v.cube)?`<div>${v.wt?`<span class="k">WT</span> ${esc(v.wt)} LB`:''}${v.wt&&v.cube?' &nbsp;':''}${v.cube?`<span class="k">CUBE</span> ${esc(v.cube)} FT³`:''}</div>`:'',
  ].join('');
  let lin='';
  if(v.lin){
    const want={nsn:['NSN',nsn],pn:['PN',clean39(v.pn)],contract:['CONTRACT',clean39(v.con).replace(/[^0-9A-Z]/g,'')]};
    lin=sz.lin.filter(k=>want[k][1]).map(k=>`<div class="bc"><span class="cap">(${want[k][0]}) ${esc(want[k][1])}</span>${code39(want[k][1],sz.x,sz.bh)}</div>`).join('');
  }
  return `<div class="lbl" style="--w:${sz.w}in;--h:${sz.h}in;--fs:${sz.fs}pt;--pw:${sz.pw}in;--bh:${sz.bh}in">
    <div class="kind"><span>${ext?'EXTERIOR CONTAINER':'UNIT PACK'}</span><span>${ext?`BOX ${n} OF ${of}`:`${n} OF ${of}`}</span></div>
    <div class="top${sz.stack?' stack':''}"><div class="txt">${lines}</div><div class="pdf">${pdf417(payload(v,qty),sz.cols,sz.pw)}</div></div>
    ${lin?`<div class="lin">${lin}</div>`:''}
  </div>`;
}

// Split total into packages: full packages of `per`, last one gets the rest.
function split(total,per){const out=[];let left=total;while(left>0){out.push(Math.min(per,left));left-=per}return out}
function splitBoxes(total,boxes){const out=[],b=Math.max(1,Math.min(boxes,total||1));const base=Math.floor(total/b),extra=total%b;for(let i=0;i<b;i++)out.push(base+(i<extra?1:0));return out}

function labels(v){
  const total=Math.max(0,parseInt(v.qty)||0),per=Math.max(1,parseInt(v.per)||1),boxes=Math.max(1,parseInt(v.boxes)||1);
  const list=[];
  if(v.which!=='ext'){const u=split(total,per);u.forEach((q,i)=>list.push(['unit',q,i+1,u.length]))}
  if(v.which!=='unit'){const b=splitBoxes(total,boxes);b.forEach((q,i)=>list.push(['ext',q,i+1,b.length]))}
  return list;
}

let pageStyle=document.createElement('style');document.head.appendChild(pageStyle);
function render(){
  const v=read();save(v);
  const sz=SIZES[v.size]||SIZES['4x3'];
  const sheet=v.mode==='sheet'?SHEETS[v.size]:null;
  $('#sheetHint').textContent=v.mode==='sheet'?(sheet?'Load '+sheet.name+'. Print at 100% / Actual size.':'Letter sheets are set up for 4 × 2 and 4 × 3 labels. Pick one of those, or use the label printer.'):'Set the printer paper size to '+sz.w+' × '+sz.h+' in, and print at 100% / Actual size.';
  const list=labels(v);
  const nU=list.filter(l=>l[0]==='unit').length,nE=list.length-nU;
  $('#count').textContent=list.length?`${nU?nU+' unit pack label'+(nU>1?'s':''):''}${nU&&nE?' + ':''}${nE?nE+' exterior box label'+(nE>1?'s':''):''}`:'Enter a total quantity to make labels.';
  const ext=(parseInt(v.qty)||0);
  $('#raw').textContent=payload(v,v.which==='ext'?splitBoxes(ext,parseInt(v.boxes)||1)[0]:Math.min(ext,parseInt(v.per)||1)).replace(/\x1e/g,'<RS>').replace(/\x1d/g,'<GS>').replace(/\x04/g,'<EOT>');
  $('#diList').textContent=`${DI.nsn} = NSN, ${DI.cage} = CAGE, ${DI.pn} = part number, ${DI.qty} = quantity + unit of issue, ${DI.contract} = contract number`;
  const html=list.map(l=>labelHtml(v,sz,...l));
  let pages=[];
  if(sheet){
    const per=sheet.cols*sheet.rows;
    pageStyle.textContent='@page{size:8.5in 11in;margin:0}';
    for(let i=0;i<html.length;i+=per){
      const cells=html.slice(i,i+per).map((h,j)=>{const c=j%sheet.cols,r=Math.floor(j/sheet.cols);
        return `<div style="position:absolute;left:${sheet.left+c*(sheet.cw+sheet.gap)}in;top:${sheet.top+r*sheet.ch}in;width:${sheet.cw}in;height:${sheet.ch}in;display:flex;align-items:center;justify-content:center">${h}</div>`}).join('');
      pages.push(`<div class="page" style="width:8.5in;height:11in">${cells}</div>`);
    }
  }else{
    pageStyle.textContent=`@page{size:${sz.w}in ${sz.h}in;margin:0}`;
    pages=html.map(h=>`<div class="page" style="width:${sz.w}in;height:${sz.h}in">${h}</div>`);
  }
  const shown=pages.slice(0,40);
  $('#sheets').innerHTML=(pages.length?`<div class="sheetHead">${pages.length} page${pages.length>1?'s':''} to print${pages.length>40?' (preview shows the first 40; all will print)':''}</div>`:'')+shown.join('');
  if(pages.length>40){window.__allPages=pages}else window.__allPages=null;
}
function doPrint(){
  if(window.__allPages){const h=$('#sheets').innerHTML;$('#sheets').innerHTML=window.__allPages.join('');window.print();$('#sheets').innerHTML=h}else window.print();
}

fill(load());
let t=null;
document.querySelector('.side').addEventListener('input',()=>{clearTimeout(t);t=setTimeout(render,200)});
document.querySelector('.side').addEventListener('change',render);
$('#bPrint').onclick=doPrint;
$('#bReset').onclick=()=>{localStorage.removeItem(KEY);fill(defaults());render()};
render();
