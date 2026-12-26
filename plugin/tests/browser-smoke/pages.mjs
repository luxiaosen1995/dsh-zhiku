/*
 * Page definitions for the browser smoke. Each page renders the real paper
 * proof-desk shell (plugin/client.js) through the fake-React runtime: the same
 * component tree the host mounts, driven by a fixture transport. Overlays and
 * views are opened the way a user opens them (clicking the trigger), and drag
 * steps fire the real pointer handlers + window pointer events.
 */
import path from 'node:path'
import { createRuntime } from './runtime.mjs'
import { createApi, createFixtures, createProjectStore, createRuntimeStore } from './fixtures.mjs'

// Neutral host inputs copied from the installed DSH Desktop app.asar CSS:
// body aliases (light) and body[data-ds-dark-theme] aliases (dark), resolved
// from dsw-static-neutral-bluish-*. Warm paper belongs to production's wash,
// never to this fixture; otherwise pre-render approval hides real color drift.
const TOKENS = {
  light: [
    '--dsw-alias-bg-base:#ffffff',
    '--dsw-alias-bg-layer-1:#ffffff',
    '--dsw-alias-bg-layer-2:#ffffff',
    '--dsw-alias-label-primary:#0f1115',
    '--dsw-alias-label-secondary:#61666b',
    '--dsw-alias-label-tertiary:#81858c',
    '--dsw-alias-border-l1:#0000000a',
    '--dsw-alias-border-l2:#0000001a',
    '--dsw-alias-brand-primary:#0f1115',
    '--dsw-alias-state-success-primary:#22c55e',
    '--dsw-alias-state-error-primary:#ec1313'
  ].join(';'),
  dark: [
    '--dsw-alias-bg-base:#151517',
    '--dsw-alias-bg-layer-1:#232324',
    '--dsw-alias-bg-layer-2:#2c2c2e',
    '--dsw-alias-label-primary:#f9fafb',
    '--dsw-alias-label-secondary:#cfd3d6',
    '--dsw-alias-label-tertiary:#adb2b8',
    '--dsw-alias-border-l1:#ffffff0f',
    '--dsw-alias-border-l2:#ffffff1f',
    '--dsw-alias-brand-primary:#f9fafb',
    '--dsw-alias-state-success-primary:#22c55e',
    '--dsw-alias-state-error-primary:#f25a5a'
  ].join(';'),
  // Deliberately non-default cool host aliases: production must still respond
  // to host inputs rather than returning one fixed beige for every theme.
  hostCool: [
    '--dsw-alias-bg-base:#eaf3ff',
    '--dsw-alias-bg-layer-1:#ffffff',
    '--dsw-alias-bg-layer-2:#f5f8ff',
    '--dsw-alias-label-primary:#122033',
    '--dsw-alias-label-secondary:#4c5d73',
    '--dsw-alias-label-tertiary:#708096',
    '--dsw-alias-border-l1:#00000014',
    '--dsw-alias-border-l2:#00000024',
    '--dsw-alias-brand-primary:#1f4d8a',
    '--dsw-alias-state-success-primary:#1f7a4d',
    '--dsw-alias-state-error-primary:#b3261e'
  ].join(';')
}

const CLIP_SELECTORS = [
  '.bn-rd-title',
  '.bn-rd-step-t',
  '.bn-rd-proof-quote',
  '.bn-pg-head h1',
  '.bn-read-title',
  '.bn-read-deck',
  '.bn-claim-text',
  '.bn-read-meta',
  '.bn-kb-name-text',
  '.bn-kb-provider',
  '.bn-setting-name',
  '.bn-setting-desc',
  '.bn-sheet-title',
  '.bn-bind-title',
  '.bn-crumb strong',
  '.bn-state-title',
  '.bn-state-text',
  '.bn-lib h2',
  '.bn-account-step-head b'
]

const WORKSPACE_PROJECT = {
  activeProject: { id: 'all', kind: 'all', name: 'B站笔记' },
  projects: [
    { id: 'control', kind: 'control', name: '知识库', hidden: false },
    { id: 'all', kind: 'all', name: 'B站笔记', hidden: false },
    { id: 'fav_1', kind: 'collection', collectionId: 'fav_1', name: '餐饮', count: 447, noteCount: 1, hidden: false },
    { id: 'fav_2', kind: 'collection', collectionId: 'fav_2', name: '笔记软件', count: 50, noteCount: 1, hidden: false },
    { id: 'fav_3', kind: 'collection', collectionId: 'fav_3', name: 'NAS 相关', count: 1, noteCount: 0, hidden: false }
  ]
}

const PRELUDE = 'var $$=function(s){return document.querySelector(s)};' +
  'var $$all=function(s){return Array.prototype.slice.call(document.querySelectorAll(s))};' +
  'var ok=function(c,d){return {ok:!!c,detail:d}};' +
  'var px=function(el,p){return el?Math.round(parseFloat(getComputedStyle(el)[p])):0};' +
  'var w=function(el){return el?Math.round(el.getBoundingClientRect().width):0};' +
  'var h=function(el){return el?Math.round(el.getBoundingClientRect().height):0};' +
  'var inView=function(el){if(!el)return false;var r=el.getBoundingClientRect();return r.left>=-1&&r.right<=window.innerWidth+1&&r.width>0};'

function P(body) {
  return '(function(){' + PRELUDE + body + '})()'
}

const PROBE_SHELL = 'var side=$$(".bn-side");var sw=w(side);var narrow=window.innerWidth<1180;' +
  'out.push(ok(narrow?Math.abs(sw-64)<=1:Math.abs(sw-204)<=1,"side width "+sw+" at "+window.innerWidth+" (narrow="+narrow+")"));' +
  'var app=$$(".bn-app");out.push(ok(!!app&&app.scrollWidth<=app.clientWidth+1,"app overflow "+ (app?app.scrollWidth+"/"+app.clientWidth:"missing")));' +
  'var top=$$(".bn-top");out.push(ok(!!top&&top.scrollWidth<=top.clientWidth+1,"topbar overflow "+(top?top.scrollWidth+"/"+top.clientWidth:"missing")));' +
  'var heading=$$(".bn-pages h1")||$$(".bn-pages h2")||$$(".bn-pages h3")||$$(".bn-rd-title")||$$(".bn-top-crumb-title");out.push(ok(!!heading&&inView(heading),"page heading visible inside viewport"));'

const SIDEBAR_ROWS_CHECK =
  'var sb=$$(".bn-s-bar");var sbBtns=sb?$$all(".bn-s-bar>.bn-s-bar-btn"):[];var sbCollapsed=!!sb&&!!sb.closest(".bn-side.is-collapsed");' +
  'out.push(ok(!!sb&&sbBtns.length===2&&sbBtns[0].getAttribute("data-bar-action")==="search"&&sbBtns[1].getAttribute("data-bar-action")==="fold","sidebar keeps search then fold as exactly two independent buttons"));' +
  'if(sb&&sbBtns.length===2){var sbR=sb.getBoundingClientRect(),sbA=sbBtns[0].getBoundingClientRect(),sbB=sbBtns[1].getBoundingClientRect(),sbS=getComputedStyle(sb),sbAS=getComputedStyle(sbBtns[0]),sbBS=getComputedStyle(sbBtns[1]);' +
  'var sbClear=sbS.backgroundColor==="rgba(0, 0, 0, 0)"||sbS.backgroundColor==="transparent";' +
  'out.push(ok(sbS.flexDirection==="column"&&sbS.borderTopWidth==="0px"&&sbClear,"toolbar drops the shared pill: dir="+sbS.flexDirection+" border="+sbS.borderTopWidth+" bg="+sbS.backgroundColor));' +
  'out.push(ok(sbAS.borderTopWidth!=="0px"&&sbAS.borderTopStyle!=="none"&&sbBS.borderTopWidth!=="0px"&&sbBS.borderTopStyle!=="none","each sidebar row owns its independent border"));' +
  'out.push(ok(sbA.bottom+2<=sbB.top,"search row sits above fold row with a visible gap: "+Math.round(sbA.bottom)+" then "+Math.round(sbB.top)));' +
  'if(sbCollapsed){' +
  'out.push(ok(Math.abs(sbA.width-40)<=0.51&&Math.abs(sbA.height-40)<=0.51&&Math.abs(sbB.width-40)<=0.51&&Math.abs(sbB.height-40)<=0.51&&Math.abs((sbA.left+sbA.width/2)-(sbB.left+sbB.width/2))<=0.51,"collapsed search/fold stay separate 40x40 icon buttons on one axis: "+Math.round(sbA.width)+"x"+Math.round(sbA.height)+" / "+Math.round(sbB.width)+"x"+Math.round(sbB.height)));' +
  '}else{' +
  'out.push(ok(sbA.width>=sbR.width-1&&sbB.width>=sbR.width-1&&Math.abs(sbA.left-sbR.left)<=0.51&&Math.abs(sbB.left-sbR.left)<=0.51&&Math.abs(sbA.right-sbR.right)<=0.51,"expanded search and fold each fill the toolbar width: "+sbA.width+"/"+sbB.width+" of "+sbR.width));' +
  'out.push(ok(sbA.height>=32&&sbB.height>=32&&sbB.bottom<=sbR.bottom+0.51,"expanded rows are two full-height stacked controls: "+sbA.height+" / "+sbB.height));' +
  'if(sb.getAttribute("data-bar-wide")==="true"){var sbKey=sbBtns[0].querySelector("kbd");var sbKR=sbKey?sbKey.getBoundingClientRect():null;out.push(ok(!!sbKey&&sbKey.offsetParent!==null&&!!sbKR&&sbKR.width>0&&sbKR.height>0&&sbKR.left>sbA.left+30&&sbKR.right<=sbA.right-5&&sbKR.right>=sbA.right-20,"wide sidebar keeps the shortcut hint inside the search row at its right edge"));}' +
  '}}' +
  ''

const PROBE_TOP_STATS = [
'var statsRoot=$$(".bn-root");',
'if(statsRoot&&statsRoot.getAttribute("data-page")==="read"){',
'  var statsEl=$$(".bn-top-stats"),statsTop=$$(".bn-top"),statsMain=$$(".bn-main");',
'  out.push(ok(!!statsEl&&!!statsTop,"reading top proof stats are in the DOM"));',
'  if(statsEl&&statsTop){',
'    var statsStyle=getComputedStyle(statsEl),statsRect=statsEl.getBoundingClientRect(),statsTopRect=statsTop.getBoundingClientRect(),statsMainRect=statsMain?statsMain.getBoundingClientRect():null;',
'    out.push(ok(statsStyle.display==="flex"&&statsStyle.visibility==="visible"&&Number(statsStyle.opacity)===1,"top proof stats visible: display="+statsStyle.display+" visibility="+statsStyle.visibility+" opacity="+statsStyle.opacity));',
'    var statsReq=[["is-ok","✓"],["is-wait","?"],["is-conf","≠"]],statsItems=[],statsMissing=[];',
'    statsReq.forEach(function(pair){var item=statsEl.querySelector("."+pair[0]);if(!item||item.textContent.indexOf(pair[1])<0||!/[0-9]+/.test(item.textContent))statsMissing.push(pair[0]+"="+(item?item.textContent:"missing"));else statsItems.push(item)});',
'    var statsSingle=statsEl.querySelector(".is-single");if(statsSingle)statsItems.push(statsSingle);',
'    out.push(ok(statsMissing.length===0&&statsItems.length>=3,"top proof stats include ✓ verified, ? pending and ≠ conflict counts with numeric values"+(statsMissing.length?"; bad: "+statsMissing.join(", "):"")));',
'    var statsBad=[];',
'    statsItems.forEach(function(item){var r=item.getBoundingClientRect(),cs=getComputedStyle(item),name=item.className||item.textContent.trim();if(!(r.width>0&&r.height>0&&cs.display!=="none"&&cs.visibility==="visible"&&Number(cs.opacity)===1))statsBad.push(name+":not-rendered");if(item.scrollWidth>item.clientWidth+1)statsBad.push(name+":clipped "+item.scrollWidth+"/"+item.clientWidth);if(r.left<statsRect.left-0.51||r.right>statsRect.right+0.51||r.top<statsRect.top-0.51||r.bottom>statsRect.bottom+0.51)statsBad.push(name+":outside-group");if(r.left<statsTopRect.left-0.51||r.right>statsTopRect.right+0.51||r.top<statsTopRect.top-0.51||r.bottom>statsTopRect.bottom+0.51||r.bottom>window.innerHeight+0.51)statsBad.push(name+":outside-topbar");var hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);if(!hit||!(hit===item||item.contains(hit)||hit.contains(item)))statsBad.push(name+":not-topmost "+(hit?hit.className||hit.tagName:"none"))});',
'    out.push(ok(statsBad.length===0,"every top proof stats item is visible, full, inside the topbar and topmost at its pointer hit"+(statsBad.length?"; "+statsBad.join(", "):"")));',
'    out.push(ok(statsRect.left>=statsTopRect.left-0.51&&statsRect.right<=statsTopRect.right+0.51&&statsRect.top>=statsTopRect.top-0.51&&statsRect.bottom<=statsTopRect.bottom+0.51&&inView(statsEl),"top proof stats group is fully inside the topbar and viewport, x="+Math.round(statsRect.left)+".."+Math.round(statsRect.right)+" top="+Math.round(statsRect.top)+".."+Math.round(statsRect.bottom)));',
'    var statsSeg=$$(".bn-top-seg"),statsTitle=$$(".bn-top-crumb-title");',
'    var statsButtons=$$all(".bn-top-actbar button").filter(function(b){var br=b.getBoundingClientRect();return br.width>0&&br.height>0});',
'    var statsPeers=statsButtons.slice();if(statsSeg)statsPeers.push(statsSeg);if(statsTitle)statsPeers.push(statsTitle);',
'    var statsOverlaps=[];statsItems.forEach(function(item){var a=item.getBoundingClientRect();statsPeers.forEach(function(peer){var b=peer.getBoundingClientRect();if(a.left<b.right-0.51&&a.right>b.left+0.51&&a.top<b.bottom-0.51&&a.bottom>b.top+0.51)statsOverlaps.push((item.className||item.textContent.trim())+" vs "+(peer.className||peer.textContent.trim()).split(" ")[0])})});',
'    out.push(ok(statsOverlaps.length===0,"top proof stats do not overlap the title, view tabs or visible action buttons"+(statsOverlaps.length?": "+statsOverlaps.join(", "):"")));',
'    var statsFoot=$$(".bn-foot-fr"),statsAria=statsEl.getAttribute("aria-label")||"";',
'    out.push(ok(!!statsFoot&&statsAria.length>0&&/[0-9]/.test(statsAria)&&statsAria===statsFoot.textContent.trim(),"top proof stats summary agrees with footer counts: "+statsAria+" / "+(statsFoot?statsFoot.textContent.trim():"missing")));',
'    var statsButtonsOk=statsButtons.length>0&&statsButtons.every(function(b){var br=b.getBoundingClientRect();return br.left>=statsTopRect.left-0.51&&br.right<=statsTopRect.right+0.51&&br.top>=statsTopRect.top-0.51&&br.bottom<=statsTopRect.bottom+0.51&&inView(b)});',
'    out.push(ok(statsButtonsOk&&!!statsSeg&&inView(statsSeg),"top proof stats coexist with view tabs and every visible action inside the topbar, buttons="+statsButtons.length));',
'    out.push(ok(statsTop.scrollWidth<=statsTop.clientWidth+1,"topbar has no horizontal overflow with proof stats visible, "+statsTop.scrollWidth+"/"+statsTop.clientWidth));',
'    var statsPanel=statsSeg?statsSeg.closest(".bn-top-actbar"):null;var statsBelow=$$(".bn-rd-scroll")||$$(".bn-rd-paper")||$$(".bn-pages");if(statsBelow){var belowRect=statsBelow.getBoundingClientRect();out.push(ok(belowRect.top>=statsTopRect.bottom-0.51,"reading content begins below the real topbar height, content="+Math.round(belowRect.top)+" topbar-bottom="+Math.round(statsTopRect.bottom)));}',
'  }',
'}',
''
].join('\n')
const PROBE_PAPER = [
'var paletteRoot=$$(".bn-root");',
'if(paletteRoot&&paletteRoot.getAttribute("data-page")==="read"){',
'  var paletteFrame=$$(".frame"),paletteTheme=paletteFrame?paletteFrame.getAttribute("data-smoke-theme"):"light";',
'  var paletteRgb=function(str){var m=(str||"").match(/[0-9.]+/g);if(!m||m.length<3)return null;var c=[Number(m[0]),Number(m[1]),Number(m[2])];return /^color\\(/.test(str)&&c.every(function(v){return v<=1})?c.map(function(v){return v*255}):c};',
'  var paletteHex=function(c){return c?"#"+c.map(function(v){return Math.round(v).toString(16).padStart(2,"0")}).join(""):"missing"};',
'  var palettePaper=paletteRgb(getComputedStyle(paletteRoot).backgroundColor);',
'  var paletteExpect=paletteTheme==="dark"?[34,29,27]:(paletteTheme==="host-cool"?[216,220,225]:[234,231,225]);',
'  var paletteDelta=palettePaper?Math.max.apply(null,palettePaper.map(function(v,i){return Math.abs(v-paletteExpect[i])})):999;',
'  out.push(ok(!!palettePaper&&paletteDelta<=1.5,"paper derives from host base and warm wash: "+paletteHex(palettePaper)+" expected ~"+paletteHex(paletteExpect)+" theme="+paletteTheme+" max-delta="+paletteDelta));',
'  out.push(ok(!!palettePaper&&(paletteTheme==="host-cool"?palettePaper[0]!==paletteExpect[0]:palettePaper[0]>palettePaper[1]&&palettePaper[1]>palettePaper[2]),"paper follows host input and is warm on the default neutral host: "+paletteHex(palettePaper)));',
'  var paletteSwatch=document.createElement("span");paletteSwatch.style.cssText="position:absolute;visibility:hidden;pointer-events:none;color:var(--bn-sheet)";paletteRoot.appendChild(paletteSwatch);var paletteSheet=paletteRgb(getComputedStyle(paletteSwatch).color);paletteSwatch.remove();',
'  var paletteInk=paletteRgb(getComputedStyle(paletteRoot).color);',
'  var paletteFoot=$$(".bn-foot-fr"),paletteMuted=paletteFoot?paletteRgb(getComputedStyle(paletteFoot).color):null;',
'  var paletteTitle=$$(".bn-rd-title"),paletteTitleColor=paletteTitle?paletteRgb(getComputedStyle(paletteTitle).color):null;',
'  var paletteLum=function(c){var a=c.map(function(v){v/=255;return v<=0.04045?v/12.92:Math.pow((v+0.055)/1.055,2.4)});return a[0]*.2126+a[1]*.7152+a[2]*.0722};',
'  var paletteRatio=function(f,b){if(!f||!b)return 0;var A=paletteLum(f),B=paletteLum(b);return (Math.max(A,B)+.05)/(Math.min(A,B)+.05)};',
'  var palettePairs=[["primary ink on paper",paletteInk,palettePaper,4.5],["muted footer on paper",paletteMuted,palettePaper,4.5],["primary ink on host sheet",paletteInk,paletteSheet,4.5]];',
'  [["is-ok","verified"],["is-wait","pending"],["is-conf","conflict"]].forEach(function(pair){var item=$$(".bn-top-stats ."+pair[0]);palettePairs.push([pair[1]+" state on paper",item?paletteRgb(getComputedStyle(item).color):null,palettePaper,4.5])});',
'  if(paletteTitleColor)palettePairs.push(["large reading title on paper",paletteTitleColor,palettePaper,3]);',
'  var paletteSide=$$(".bn-side"),paletteSideBg=paletteSide?paletteRgb(getComputedStyle(paletteSide).backgroundColor):null,paletteSideText=$$(".bn-s-item");if(paletteSideBg&&paletteSideText)palettePairs.push(["sidebar label on sidebar paper",paletteRgb(getComputedStyle(paletteSideText).color),paletteSideBg,4.5]);',
'  var paletteBad=[];palettePairs.forEach(function(pair){var ratio=paletteRatio(pair[1],pair[2]);if(!(ratio>=pair[3]))paletteBad.push(pair[0]+" "+ratio.toFixed(2)+":1");});',
'  out.push(ok(paletteBad.length===0,"paper/sidebar text and state contrast meets WCAG AA"+(paletteBad.length?": "+paletteBad.join(", "):"")));',
'  var paletteSummary=palettePairs.map(function(pair){return pair[0]+"="+paletteRatio(pair[1],pair[2]).toFixed(2)}).join("; ");out.push(ok(palettePairs.length>=7,"contrast measured on actual computed colors: paper "+paletteHex(palettePaper)+" side "+paletteHex(paletteSideBg)+" — "+paletteSummary));',
'}',
''
].join('\n')
const PROBE_READ_HEADER =
  'var top=$$(".bn-top");var title=$$(".bn-top-crumb-title");var crumb=title?title.closest(".bn-top-crumb"):null;var tcs=title?getComputedStyle(title):null;' +
  'out.push(ok(!!top&&!!crumb&&!!title&&!!tcs&&tcs.display!=="none"&&tcs.visibility==="visible"&&tcs.overflow==="hidden"&&tcs.textOverflow==="ellipsis"&&tcs.whiteSpace==="nowrap","reading title is laid out as one visible ellipsis line, display="+(tcs?tcs.display:"missing")));' +
  'var tr=title?title.getBoundingClientRect():null;var rr=crumb?crumb.getBoundingClientRect():null;var tp=top?top.getBoundingClientRect():null;' +
  'out.push(ok(!!tr&&tr.width>0&&tr.height>0&&inView(title),"reading title has a real visible box inside the viewport"));' +
  'out.push(ok(!!tr&&!!rr&&tr.left>=rr.left-0.5&&tr.right<=rr.right+0.5&&tr.top>=rr.top-0.5&&tr.bottom<=rr.bottom+0.5,"reading title box lies fully inside its breadcrumb, title="+(tr?Math.round(tr.left)+".."+Math.round(tr.right):"missing")+" crumb="+(rr?Math.round(rr.left)+".."+Math.round(rr.right):"missing")));' +
  'out.push(ok(!!tr&&!!tp&&tr.left>=tp.left-0.5&&tr.right<=tp.right+0.5&&tr.bottom<=tp.bottom+0.5&&inView(top),"reading title and topbar remain inside the main column and viewport"));' +
  'var tbuttons=$$all(".bn-top-actbar button").filter(function(b){var br=b.getBoundingClientRect();return br.width>0&&br.height>0});' +
  'out.push(ok(tbuttons.length>0&&tbuttons.every(function(b){var br=b.getBoundingClientRect();return br.left>=tp.left-0.5&&br.right<=tp.right+0.5&&br.top>=tp.top-0.5&&br.bottom<=tp.bottom+0.5&&inView(b)}),"every visible reading action stays inside the topbar and viewport at "+Math.round(tp.width)+"px, count="+tbuttons.length));' +
  'var hitButtons=tr?tbuttons.filter(function(b){var br=b.getBoundingClientRect();return tr.left<br.right-0.5&&tr.right>br.left+0.5&&tr.top<br.bottom-0.5&&tr.bottom>br.top+0.5}):[];out.push(ok(!!tr&&hitButtons.length===0,"reading title has no geometric overlap with topbar controls"+(hitButtons.length?": "+hitButtons.map(function(b){return b.textContent}).join(" / "):"")));' +
  'var covered=[];if(tr&&tcs&&tcs.display!=="none"){for(var i=0;i<5;i++){var x=tr.left+Math.max(1,Math.min(tr.width-1,tr.width*(0.08+i*0.21)));var y=tr.top+tr.height/2;var hit=document.elementFromPoint(x,y);if(!hit||!(hit===title||title.contains(hit)||hit.contains(title)))covered.push(hit?hit.tagName+"."+hit.className:"none")}}' +
  'out.push(ok(!!tr&&covered.length===0,"reading title is the topmost hit target across its visible width"+(covered.length?", covered by "+covered.join(" / "):"")));' +
  'if(tr)out.push(ok(title.scrollWidth<=title.clientWidth+1||tcs.textOverflow==="ellipsis","a long reading title only shortens with an ellipsis, scroll="+title.scrollWidth+" client="+title.clientWidth));' +
  PROBE_TOP_STATS +
  PROBE_PAPER +
  ''

const PROBE_READ = P('var out=[];' + PROBE_SHELL +
  'var proof=$$(".bn-rd-proof");var quote=$$(".bn-rd-proof-quote");' +
  'out.push(ok(!!proof&&inView(proof),"receipt card visible"));' +
  'out.push(ok(!!quote&&quote.textContent.indexOf("辣椒先剪段")>=0,"receipt quotes the real anchor excerpt"));' +
  'out.push(ok(!!$$(".bn-rd-row.is-on"),"selected row highlighted"));' +
  'var tools=$$all(".bn-tool-btn").filter(function(b){return b.closest(".bn-rd-tools")});' +
  'out.push(ok(tools.length===5,"five tool-row buttons/summaries, got "+tools.length));' +
  'out.push(ok(tools.length===5&&tools.every(function(b){return b.className===tools[0].className}),"tool buttons share one class"));' +
  'var seg=$$(".bn-top-seg");out.push(ok(!!seg&&inView(seg),"view seg inside viewport"));' +
  'var proofW=w(proof);out.push(ok(proofW>=170&&proofW<=230,"receipt sits in a 170-230px margin, got "+proofW));' +
  'var links=$$all(".bn-top-crumb-link");out.push(ok(links.length===3&&links[0].getAttribute("data-crumb")==="kb"&&links[1].getAttribute("data-crumb-source")==="bilibili"&&links[2].getAttribute("data-crumb-scope")==="all","reading breadcrumb is 知库 / B站笔记 / 笔记库, got "+links.length+" links"));' +
  'var ctitle=$$(".bn-top-crumb-title");out.push(ok(!!ctitle&&ctitle.textContent.indexOf("辣子鸡")>=0,"reading breadcrumb ends with the note title"));' +
  'var rail=$$(".bn-side");if(rail&&rail.className.indexOf("is-collapsed")<0){var railSvgs=$$all(".bn-side .bn-s-item svg,.bn-side .bn-s-bar-btn svg");out.push(ok(railSvgs.length===7&&railSvgs.every(function(s){var r=s.getBoundingClientRect();return Math.abs(r.width-16)<=0.51&&Math.abs(r.height-16)<=0.51}),"expanded navigation (including recycle bin), search and fold icons share the 16px vector grid, got "+railSvgs.length));}' +
  PROBE_READ_HEADER +
  SIDEBAR_ROWS_CHECK +
  'return out;')

const PROBE_MARGIN_CLOSED = P('var out=[];' +
  'var paper=$$(".bn-rd-paper");out.push(ok(!!paper&&/is-margin-off/.test(paper.className),"paper carries is-margin-off"));' +
  'out.push(ok($$all(".bn-rd-cell").length===0,"no margin cells rendered while collapsed"));' +
  'var step=$$(".bn-rd-row .bn-rd-step");var sw=w(step);var pw=w(paper);' +
  'out.push(ok(!!step&&sw>=pw-2,"step fills the whole paper: step "+sw+" vs paper "+pw));' +
  'out.push(ok(sw>=1050,"body widened past 1050px at 1440, got "+sw));' +
  'var btn=$$(\'[data-tool="margin"]\');out.push(ok(!!btn&&btn.getAttribute("aria-expanded")==="false"&&btn.textContent.indexOf("展开证据栏")>=0,"toggle now offers 展开证据栏"));' +
  PROBE_READ_HEADER +
  'return out;')

const PROBE_SIDE_COLLAPSED = P('var out=[];' +
  'out.push(ok(Math.abs(w($$(".bn-side"))-64)<=1,"rail collapsed to 64px, got "+w($$(".bn-side"))));' +
  'out.push(ok(w($$(".bn-main"))>=window.innerWidth-66,"main area took the freed width: "+w($$(".bn-main"))));' +
  'var app=$$(".bn-app");out.push(ok(!!app&&app.scrollWidth<=app.clientWidth+1,"no horizontal overflow after collapse"));' +
  'out.push(ok($$all(".bn-side.is-collapsed .bn-s-item").length===5,"rail keeps five destination icons including recycle bin"));' +
  'out.push(ok($$all(".bn-s-tree").length===0&&$$all(".bn-s-chev").length===0,"collapsed rail drops the tree children and chevrons"));' +
  'var railEls=$$all(".bn-side.is-collapsed .bn-s-item,.bn-side.is-collapsed .bn-s-bar-btn,.bn-side.is-collapsed .bn-s-account");' +
  'out.push(ok(railEls.length===8,"collapsed rail keeps five destination icons, search, expand and account controls, got "+railEls.length));' +
  'var centers=railEls.map(function(el){var r=el.getBoundingClientRect();return r.left+r.width/2});var axis=centers[0];' +
  'out.push(ok(railEls.every(function(el){var r=el.getBoundingClientRect();return Math.abs(r.width-40)<=0.51&&Math.abs(r.height-40)<=0.51}),"collapsed navigation/search/expand/account targets are all 40x40, got "+railEls.map(function(el){var r=el.getBoundingClientRect();return Math.round(r.width)+"x"+Math.round(r.height)}).join(",")));' +
  'out.push(ok(centers.every(function(c){return Math.abs(c-axis)<=0.51}),"all collapsed controls share one optical axis at "+axis.toFixed(2)+", got "+centers.map(function(c){return c.toFixed(2)}).join(",")));' +
  'var railSvgs=$$all(".bn-side.is-collapsed .bn-s-item svg,.bn-side.is-collapsed .bn-s-bar-btn svg");' +
  'out.push(ok(railSvgs.length===7&&railSvgs.every(function(s){var r=s.getBoundingClientRect();return Math.abs(r.width-16)<=0.51&&Math.abs(r.height-16)<=0.51&&Math.abs((r.left+r.width/2)-axis)<=0.51}),"all seven collapsed vector icons are 16x16 on that same axis, got "+railSvgs.length));' +
  'var ava=$$(".bn-side.is-collapsed .bn-s-ava");var ar=ava?ava.getBoundingClientRect():null;out.push(ok(!!ava&&Math.abs(w(ava)-28)<=0.51&&Math.abs((ar.left+ar.width/2)-axis)<=0.51,"collapsed account keeps its 28px avatar centered on the shared axis"));' +
  'var mark=$$(".bn-side.is-collapsed .bn-s-mark");var mr=mark?mark.getBoundingClientRect():null;out.push(ok(!!mark&&mark.textContent.trim().length>0&&!!mr&&mr.width>0&&mr.height>0&&Math.abs((mr.left+mr.width/2)-axis)<=0.51,"collapsed rail preserves the visible brand mark on the same axis"));' +
  'var names=$$all(".bn-side.is-collapsed .bn-s-bar-btn,.bn-side.is-collapsed .bn-s-account");out.push(ok(names.length===3&&names.every(function(b){return (b.getAttribute("aria-label")||"").length>0}),"search, expand and account keep their accessible names"));' +
  SIDEBAR_ROWS_CHECK +
  'return out;')

const PROBE_SIDE_DRAGGED = P('var out=[];' +
  'var side=$$(".bn-side");var sw=w(side);' +
  'out.push(ok(sw>=265&&sw<=282,"dragged sidebar widened to ~274px, got "+sw));' +
  'var app=$$(".bn-app");out.push(ok(app&&app.style.getPropertyValue("--bn-side-w")===Math.round(sw)+"px","--bn-side-w matches the rendered width ("+app.style.getPropertyValue("--bn-side-w")+")"));' +
  'var rz=$$(\'[data-rz="side"]\');out.push(ok(!!rz&&Number(rz.getAttribute("aria-valuenow"))===Math.round(sw),"resize handle reports aria-valuenow "+sw));' +
  'out.push(ok(!!app&&app.scrollWidth<=app.clientWidth+1,"no horizontal overflow after drag"));' +
  SIDEBAR_ROWS_CHECK +
  'return out;')

const PROBE_CHAT_DRAGGED = P('var out=[];' +
  'var app=$$(".bn-app");var v=app?app.style.getPropertyValue("--bn-chat-w"):"";' +
  'out.push(ok(v==="410px","--bn-chat-w follows the drag to 410px, got "+v));' +
  'var rz=$$(\'[data-rz="chat"]\');out.push(ok(!!rz&&Number(rz.getAttribute("aria-valuenow"))===410,"chat divider reports 410, got "+(rz?rz.getAttribute("aria-valuenow"):"missing")));' +
  'var ov=$$(".bn-overlay");out.push(ok(!!ov&&Math.abs(w(ov)-(window.innerWidth-410))<=2,"overlay gives the conversation 410px: overlay "+w(ov)));' +
  'return out;')

const PROBE_VIDEO = P('var out=[];var out2=out;' + PROBE_SHELL +
  'var screen=$$(".bn-vd-screen");out.push(ok(!!screen&&h(screen)>=320&&inView(screen),"video screen present, height "+h(screen)));' +
  'out.push(ok(!!screen&&screen.textContent.indexOf("还没有内嵌播放器")>=0,"video view states the player is a placeholder"));' +
  'out.push(ok(!!screen&&screen.textContent.indexOf("P5")<0,"video view does not expose internal milestone codes"));' +
  'out.push(ok($$all(".bn-vd-nav button").length===2,"prev/next anchor buttons present"));' +
  'out.push(ok($$all(".bn-vd-evi .bn-vd-row").length>=3,"same-second rows listed"));' +
  'out.push(ok($$all(".bn-rd-proof").length===0,"the note receipt is not drawn over the video view"));' +
  PROBE_READ_HEADER +
  'return out;')

const PROBE_EVIDENCE = P('var out=[];' + PROBE_SHELL +
  'out.push(ok(!!$$(".bn-ev-paper"),"evidence ledger rendered"));' +
  'out.push(ok($$all(".bn-ev-group").length>=3,"evidence groups listed, got "+$$all(".bn-ev-group").length));' +
  'out.push(ok($$all(".bn-ev-group .bn-ev-gr").length>=2,"evidence rows listed"));' +
  'var seg=$$(".bn-top-seg");out.push(ok(!!seg&&inView(seg),"view seg inside viewport"));' +
  PROBE_READ_HEADER +
  'return out;')

const PROBE_WEB_EMPTY = P('var out=[];' + PROBE_SHELL +
  'var empty=$$(".bn-web-empty");out.push(ok(!!empty&&inView(empty),"web empty state visible"));' +
  'var wpaper=$$(".bn-web-paper");out.push(ok(!!wpaper&&wpaper.textContent.indexOf("暂无快照")>=0,"empty state says no snapshot yet instead of blaming the backend"));' +
  'out.push(ok($$all(".bn-web-tab").length===0,"no fake snapshot tabs are drawn without data"));' +
  'out.push(ok(!$$(".bn-web-paper")||!$$(".bn-web-title"),"no fake snapshot page title"));' +
  'var toast=$$(".bn-toast");out.push(ok(!!toast&&toast.textContent.indexOf("抓取失败")>=0,"capture failure is reported honestly"));' +
  'out.push(ok(!!toast&&toast.textContent.indexOf("refresh_snapshot")<0,"the toast does not leak an internal API name"));' +
  PROBE_READ_HEADER +
  'return out;')

const PROBE_WEB_READY = P('var out=[];' + PROBE_SHELL +
  'out.push(ok($$all(".bn-web-tab").length===3,"three snapshot tabs (热评/弹幕/字幕)"));' +
  'var title=$$(".bn-web-title");out.push(ok(!!title&&title.textContent.indexOf("油炸的科学")>=0,"snapshot title comes from get_snapshot"));' +
  'out.push(ok($$all(".bn-web-item").length>=1,"snapshot rows rendered"));' +
  'out.push(ok($$all(".bn-web-quote").length>=1,"snapshot rows carry quote buttons"));' +
  'var rz=$$(\'[data-rz="web"]\');out.push(ok(!!rz,"web column resize handle sits in the snapshot layout"));' +
  PROBE_READ_HEADER +
  'return out;')

const PROBE_KB = P('var out=[];' + PROBE_SHELL +
  'out.push(ok(!!$$(".bn-pg-kb"),"kb page rendered"));' +
  'var parent=$$(".bn-kb-parent");out.push(ok(!!parent&&parent.textContent.indexOf("B站笔记")>=0,"kb parent row"));' +
  'out.push(ok($$all(".bn-kb-child").length>=3,"favourite rows listed"));' +
  'out.push(ok(inView($$(".bn-kb-two")),"pending/recent panels inside viewport"));' +
  'var ghost=$$(".bn-kb-ghost-btn .bn-kb-kind");out.push(ok(!!ghost&&ghost.scrollWidth<=ghost.clientWidth+1&&ghost.textContent.indexOf("自动注册")>=0,"add-source explanation wraps without clipping"));' +
  'return out;')

const PROBE_LIBRARY = P('var out=[];' + PROBE_SHELL +
  'out.push(ok($$all(".bn-lib-row").length===2,"both fixture notes listed, got "+$$all(".bn-lib-row").length));' +
  'out.push(ok(inView($$(".bn-lib-row")),"library row inside viewport"));' +
  'var links=$$all(".bn-top-crumb-link");out.push(ok(links.length===2&&links[0].getAttribute("data-crumb")==="kb"&&links[1].getAttribute("data-crumb-node")==="source","library breadcrumb is 知库 / B站笔记 / 笔记库"));' +
  'var ctitle=$$(".bn-top-crumb-title");out.push(ok(!!ctitle&&ctitle.textContent==="笔记库","library title segment is 笔记库"));' +
  'if($$(".bn-s-tree-all"))out.push(ok($$(".bn-s-tree-all").className.indexOf("is-on")>=0,"rail marks the library row current"));' +
  'return out;')

const PROBE_LIBRARY_COLLECTION = P('var out=[];' + PROBE_SHELL +
  'var note=$$(".bn-lib-folder-note");out.push(ok(!!note&&note.textContent.indexOf("餐饮")>=0,"collection scope names 餐饮"));' +
  'out.push(ok($$all(".bn-lib-row").length===1,"collection filter keeps its own note, got "+$$all(".bn-lib-row").length));' +
  'var links=$$all(".bn-top-crumb-link");out.push(ok(links.length===3&&links[0].getAttribute("data-crumb")==="kb"&&links[1].getAttribute("data-crumb-source")==="bilibili","collection breadcrumb keeps its root and source links"));' +
  'out.push(ok(links.length===3&&links[2].getAttribute("data-crumb")==="library"&&links[2].getAttribute("data-crumb-collection")==="fav_1"&&links[2].textContent==="餐饮"&&inView(links[2]),"visible collection breadcrumb ends with 餐饮"));' +
  'var ctitle=$$(".bn-top-crumb-title");out.push(ok(!!ctitle&&ctitle.textContent==="餐饮","collection title segment is 餐饮, got "+(ctitle?ctitle.textContent:"missing")));' +
  'var libHead=$$(".bn-pg-lib h1");var hg=libHead?libHead.cloneNode(true):null;if(hg){var hsmall=hg.querySelector("small");if(hsmall)hg.removeChild(hsmall)}var htown=hg?hg.textContent.trim():"";out.push(ok(!!libHead&&htown==="餐饮"&&!!ctitle&&ctitle.textContent===htown,"collection page heading matches top crumb: heading="+htown+" crumb="+(ctitle?ctitle.textContent:"missing")));' +
  'out.push(ok(!!libHead&&libHead.textContent.indexOf("1 篇笔记")>=0,"collection heading carries its own one-note count: "+libHead.textContent));' +
  'var libBar=$$(".bn-lib-bar");out.push(ok(!!libBar&&libBar.textContent.indexOf("回收站")<0,"recycle bin is absent from the library filter bar"));' +
  'if($$(".bn-s-tree-item[data-collection=\\"fav_1\\"]"))out.push(ok($$(".bn-s-tree-item[data-collection=\\"fav_1\\"]").className.indexOf("is-on")>=0,"rail highlights the current favourite"));' +
  'return out;')

const PROBE_TEMPLATES = P('var out=[];' + PROBE_SHELL +
  'out.push(ok($$all(".bn-tpl-card[data-template]").length===7,"seven template cards, got "+$$all(".bn-tpl-card[data-template]").length));' +
  'out.push(ok($$all(".bn-tpl-card[data-template]").every(inView),"template cards inside viewport"));' +
  'out.push(ok($$all(".bn-tpl-edit").length===7,"every template card has 编辑"));' +
  'out.push(ok(!!$$(".bn-tpl-ghost"),"新建模板 card present"));' +
  'return out;')

const PROBE_TEMPLATE_APPLY = P('var out=[];' + PROBE_SHELL +
  'var applies=$$all(".bn-tpl-apply");out.push(ok(applies.length===7&&applies.every(inView),"every template card offers 套用到当前笔记"));' +
  'var recipe=$$(\'[data-tpl-apply="recipe"]\');out.push(ok(!!recipe&&recipe.textContent.indexOf("套用到当前笔记")>=0,"recipe apply button keeps its label"));' +
  'var toast=$$(".bn-toast");out.push(ok(!!toast&&toast.textContent.indexOf("已套用「做法型」")>=0,"apply toast names the template"));' +
  'return out;')

const PROBE_CLEANUP_PREVIEW = P('var out=[];' +
  'var modal=$$(".bn-prune-modal");out.push(ok(!!modal&&inView(modal),"prune dialog inside viewport"));' +
  'out.push(ok(!!modal&&modal.getAttribute("role")==="dialog"&&modal.getAttribute("aria-modal")==="true","prune dialog is modal"));' +
  'out.push(ok(!!modal&&modal.textContent.indexOf("共 1 个候选快照")>=0&&modal.textContent.indexOf("BV1cZWu6ZENJ")>=0,"candidate summary listed"));' +
  'var confirm=$$(\'[data-action="prune-confirm"]\');out.push(ok(!!confirm&&!confirm.disabled&&confirm.textContent.indexOf("确认删除")>=0,"confirm button ready"));' +
  'var close=$$(".bn-prune-modal .bn-pg-close");out.push(ok(!!close&&close.getAttribute("aria-label"),"close button has an accessible name"));' +
  'return out;')

const PROBE_CLEANUP_CONFIRM = P('var out=[];' +
  'out.push(ok(!$$(".bn-prune-modal"),"prune dialog closes after confirming"));' +
  'var toast=$$(".bn-toast");out.push(ok(!!toast&&toast.textContent.indexOf("已删除 1 个快照")>=0&&toast.textContent.indexOf("16 MB")>=0,"toast reports deleted count and freed size"));' +
  'return out;')

const PROBE_VIDEO_BACKUP_FAILED = P('var out=[];' + PROBE_SHELL +
  'var row=$$(".bn-vd-video");out.push(ok(!!row&&row.getAttribute("data-video-backup")==="failed","video backup failure row present"));' +
  'out.push(ok(!!row&&row.textContent.indexOf("原片备份失败")>=0,"row states the backup failed"));' +
  'var retry=$$(\'[data-video-retry="true"]\');out.push(ok(!!retry&&!retry.disabled&&inView(retry)&&retry.textContent.indexOf("重试下载原片")>=0,"retry button ready and visible"));' +
  PROBE_READ_HEADER +
  'return out;')

const PROBE_VIDEO_BACKUP_OK = P('var out=[];' + PROBE_SHELL +
  'var row=$$(".bn-vd-video");out.push(ok(!!row&&row.getAttribute("data-video-backup")==="ok","video backup row reports ok after retry"));' +
  'out.push(ok(!!row&&row.textContent.indexOf("已备份原片")>=0,"ok row says the video backup is present"));' +
  'out.push(ok(!$$(\'[data-video-retry="true"]\'),"ok state offers no retry button"));' +
  'var toast=$$(".bn-toast");out.push(ok(!!toast&&toast.textContent.indexOf("原片已补齐备份")>=0,"retry success toast shown"));' +
  PROBE_READ_HEADER +
  'return out;')

const PROBE_WEB_VIDEO_BACKUP = P('var out=[];' + PROBE_SHELL +
  'var row=$$(".bn-web-video");out.push(ok(!!row&&row.getAttribute("data-video-backup")==="failed","web view shows the backup failure row"));' +
  'out.push(ok(!!row&&row.textContent.indexOf("原片备份失败")>=0,"web backup row states the failure"));' +
  'var retry=$$(\'[data-web-action="retry-video"]\');out.push(ok(!!retry&&!retry.disabled&&inView(retry)&&retry.textContent.indexOf("重试下载原片")>=0,"web retry button ready and visible"));' +
  PROBE_READ_HEADER +
  'return out;')

const PROBE_KB_SOURCES = P('var out=[];' + PROBE_SHELL +
  'var heads=$$all(".bn-kb-source");out.push(ok(heads.length===1&&heads[0].getAttribute("data-source")==="bilibili","only the live source group renders, got "+heads.length));' +
  'var home=$$(".bn-pg-kb");var txt=home?home.textContent:"";out.push(ok(txt.indexOf("小红书笔记")<0&&txt.indexOf("未接入")<0,"no placeholder row or title on the homepage"));' +
  'out.push(ok(txt.indexOf("1 个来源")>=0,"the source count matches the one rendered source"));' +
  'var arch=$$(\'[data-kb-archived="bilibili"]\');out.push(ok(!!arch&&arch.getAttribute("aria-expanded")==="false"&&arch.textContent.indexOf("已归档 1")>=0,"archived favourites show a collapsed subtotal"));' +
  'out.push(ok($$all(\'.bn-kb-table [data-collection="fav_old"]\').length===0,"archived favourites stay out of the common list"));' +
  'out.push(ok(!!$$(\'.bn-kb-table [data-collection="fav_1"]\'),"active favourites still render"));' +
  'var row=heads[0];out.push(ok(row.tagName==="BUTTON"&&row.type==="button"&&!row.disabled&&row.tabIndex===0,"live source row is an enabled native button in the tab order"));' +
  'out.push(ok(row.getAttribute("data-open-source")==="bilibili"&&row.getAttribute("aria-label")==="打开「B站笔记」的笔记库"&&row.getAttribute("title")==="打开「B站笔记」的笔记库","source row names the note library it opens"));' +
  'var rowBox=row.getBoundingClientRect(),tableBox=$$(".bn-kb-table").getBoundingClientRect();out.push(ok(rowBox.width>=tableBox.width-2&&rowBox.height>=44,"the whole source row is the hit target: "+rowBox.width+"x"+rowBox.height+" vs table "+tableBox.width));' +
  'out.push(ok(getComputedStyle(row).cursor==="pointer"&&getComputedStyle(row).textAlign==="left","source row shows a pointer cursor and keeps its left-aligned label"));' +
  'return out;')

const PROBE_KB_SOURCE_LINK = P('var out=[];' + PROBE_SHELL +
  'out.push(ok(!!$$(".bn-pg-lib")&&!$$(".bn-pg-kb"),"clicking the source row leaves the overview for the library"));' +
  'out.push(ok($$all(".bn-lib-row").length===2,"unfiltered library lists both fixture notes, got "+$$all(".bn-lib-row").length));' +
  'out.push(ok(!$$(\'[data-lib-clear="true"]\')&&!$$(".bn-lib-folder-note"),"source navigation carries no favourite scope or clear button"));' +
  'var links=$$all(".bn-top-crumb-link");out.push(ok(links.length===2&&links[0].getAttribute("data-crumb")==="kb"&&links[1].getAttribute("data-crumb-node")==="source","source lands on the same unfiltered library as the sidebar entry"));' +
  'out.push(ok(!$$("[data-open-source]")&&!$$(".bn-kb-table"),"source overview rows are replaced by the library rows"));' +
  'return out;')

const KB_SOURCES_COLLECTIONS = [
  { id: 'fav_1', title: '餐饮', sourceId: 1001, count: 447, counts: { entries: 447, notes: 1 }, noteCount: 1, updatedAt: '2026-12-10T13:05:00.000Z' },
  { id: 'fav_2', title: '笔记软件', sourceId: 1002, count: 50, counts: { entries: 50, notes: 1 }, noteCount: 1, updatedAt: '2026-12-08T09:00:00.000Z' },
  { id: 'fav_old', title: '旧收藏夹', source: 'bilibili', archived: true, count: 9, counts: { entries: 9, notes: 0 }, noteCount: 0, updatedAt: '2026-01-01T00:00:00.000Z' }
]
const KB_SOURCES = [
  {
    id: 'bilibili', title: 'B站笔记', available: true, root: 'C:/demo', workspaceId: 'ws_1',
    collections: [
      { id: 'fav_1', title: '餐饮', source: 'bilibili', archived: false, dir: '餐饮' },
      { id: 'fav_2', title: '笔记软件', source: 'bilibili', archived: false, dir: '笔记软件' },
      { id: 'fav_old', title: '旧收藏夹', source: 'bilibili', archived: true, dir: '旧收藏夹' }
    ]
  },
  { id: 'xhs', title: '小红书笔记', available: false, root: null, workspaceId: null, collections: [] }
]
const VIDEO_BACKUP_NOTE = { snapshot: { bvid: 'BV1cZWu6ZENJ', p: 1, capturedAt: '2026-10-01T08:00:00.000Z', videoBackup: 'failed' } }
const WEB_VIDEO_SNAPSHOT = function (payload) {
  if (payload && payload.section === 'meta') {
    return {
      ok: true, section: 'meta', bvid: 'BV1cZWu6ZENJ', p: 1, relativeDir: 'snapshots/BV1cZWu6ZENJ/p1',
      meta: { title: '油炸的科学：复炸到底发生了什么', owner: '厨房实验室' },
      manifest: {
        capturedAt: '2026-12-15T23:10:00+08:00',
        counts: { hotComments: 1, danmaku: 0, subtitles: 0 },
        videoBackup: { status: 'failed', code: 'VIDEO_BACKUP_FAILED' }
      }
    }
  }
  return { items: [], total: 0 }
}

const PROBE_JOURNAL = P('var out=[];' +
  'var modal=$$(".bn-j-modal");out.push(ok(!!modal&&inView(modal),"journal modal inside viewport"));' +
  'out.push(ok($$all(".bn-j-table tbody tr").length===4,"journal shows all four fixture entries"));' +
  'out.push(ok(!!$$("[data-j-unknown=true]"),"unknown-result entry is tagged"));' +
  'var jt=modal?modal.textContent:"";out.push(ok(jt.indexOf("收藏到收藏夹")>=0&&jt.indexOf("创建收藏夹")>=0&&jt.indexOf("移动收藏")>=0,"journal actions are shown in Chinese"));' +
  'out.push(ok(jt.indexOf("成功")>=0&&jt.indexOf("失败")>=0&&jt.indexOf("结果未知")>=0&&jt.indexOf("单条")>=0&&jt.indexOf("已发送")>=0&&jt.indexOf("未发送")>=0,"outcomes, send state and batch kind are shown in Chinese"));' +
  'var raw=["favorite-add","folder-create","favorite-move","OK","FAILED","UNKNOWN","single","done","intent"];out.push(ok(raw.every(function(x){return jt.indexOf(x)<0}),"raw journal enums are not visible as copy"));' +
  'out.push(ok(!!$$(\'[data-j-action="favorite-add"]\')&&!!$$(\'[data-j-action="favorite-move"]\')&&!!$$(\'[data-j-outcome="UNKNOWN"]\')&&!!$$(\'[data-j-kind="single"][data-j-status="done"]\'),"raw values remain attached as data for diagnostics"));' +
  'var lead=modal?modal.querySelector(".bn-pg-modal-note"):null;out.push(ok(!!lead&&String(lead.textContent).indexOf("intent")<0&&String(lead.textContent).indexOf("done")<0,"journal lead explains outcomes without raw protocol terms"));' +
  'var rb=$$("[data-action=rollback-batch]");out.push(ok(!!rb&&rb.disabled===false,"rollback button is reachable and enabled"));' +
  'return out;')

const PROBE_TEMPLATE_EDITOR = P('var out=[];' +
  'var modal=$$(".bn-pg-modal");out.push(ok(!!modal&&inView(modal),"template editor modal inside viewport"));' +
  'out.push(ok(!!modal&&modal.getAttribute("role")==="dialog"&&modal.getAttribute("aria-modal")==="true","template editor is a modal dialog"));' +
  'out.push(ok(!!modal&&modal.textContent.indexOf("编辑后保存会写入")>=0,"editor explains that saving writes template files"));' +
  'var ta=$$(".bn-tpl-editor");out.push(ok(!!ta&&ta.readOnly===false,"template textarea is editable"));' +
  'out.push(ok(!!ta&&(ta.value||"").indexOf(\'"recipe"\')>=0,"template textarea visibly carries the real template JSON"));' +
  'var pr=$$(".bn-tpl-prompt-edit");out.push(ok(!!pr&&pr.readOnly===false&&(pr.value||"").indexOf("时间码")>=0,"prompt textarea is editable and visibly loaded"));' +
  'var save=$$(\'[data-action="save-template"]\');out.push(ok(!!save&&save.disabled===false&&save.textContent.indexOf("保存模板")>=0,"save button is present and enabled"));' +
  'return out;')

const PROBE_SETTINGS = P('var out=[];' + PROBE_SHELL +
  'out.push(ok(!!$$(".bn-pg-settings")&&!!$$(".bn-set-wrap"),"settings page rendered"));' +
  "var secs=$$all(\".bn-set-sec\");out.push(ok(secs.length===10&&$$all(\"[data-settings-toggle]\").length===10,\"two top groups plus eight nested sub-groups are mounted\"));" +
  "var order=$$all(\"[data-settings-section]\").map(function(s){return s.getAttribute(\"data-settings-section\")}).join(\",\");out.push(ok(order===\"account,account.write,account.watch,notes,editorial,reading,transcript,evidence,snapshot,notes.workspace\",\"account write precedes account watch; two top blocks and their nested groups in expected order: \"+order));" +
  'var acc=$$(\'[data-settings-section="account"]\'),rd=$$(\'[data-settings-toggle="reading"]\'),sn=$$(\'[data-settings-toggle="snapshot"]\');out.push(ok(!!acc&&acc.classList.contains("is-featured")&&!acc.classList.contains("is-nested")&&acc.getAttribute("data-open")==="true","account sign-in is a featured standalone open section"));' +
  "var nt=$$(\"[data-settings-toggle=\\\"notes\\\"]\");out.push(ok(!!nt&&nt.getAttribute(\"aria-expanded\")===\"true\"&&!!rd&&rd.getAttribute(\"aria-expanded\")===\"false\"&&!!sn&&sn.getAttribute(\"aria-expanded\")===\"false\",\"notes outer block starts open while nested reading and snapshot start folded\"));" +
  'var awT=$$(\'[data-settings-toggle="account.write"]\'),awW=$$(\'[data-settings-toggle="account.watch"]\');out.push(ok(!!awT&&awT.getAttribute("aria-expanded")==="false"&&!!awW&&awW.getAttribute("aria-expanded")==="false","account watch and write sub-groups start folded"));' +
  "var tools=$$('[data-account-tools=\"true\"]'),s1=tools?tools.querySelector('[data-step=\"01\"]'):null,s2=tools?tools.querySelector('[data-step=\"02\"]'):null;out.push(ok(!!tools&&tools.tagName===\"DIV\"&&!!s1&&inView(s1)&&!!s2,\"sync and duplicate-check steps are directly visible without a disclosure\"));" +
  'var ident=acc?acc.querySelector(".bn-account > .bn-account-ident"):null;var who=ident?ident.querySelector(".bn-account-state"):null;out.push(ok(!!ident&&inView(ident)&&h(ident)>=44&&!!who&&inView(who),"the sign-in status card is directly visible at the top of the page"));' +
  "out.push(ok(!!ident&&ident.classList.contains(\"is-compact\")&&getComputedStyle(ident).boxShadow===\"none\"&&getComputedStyle(acc).boxShadow.indexOf(\"inset\")<0&&who.getAttribute(\"data-on\")===\"true\",\"steady sign-in identity is compact on a neutral surface with green status pill and no red rail\"));" +
  'var meta=ident?ident.querySelector(".bn-account-meta"):null;var acts=ident?ident.querySelector(".bn-account-actions"):null;' +
  'if(meta&&acts&&ident){var ir=ident.getBoundingClientRect(),ar=acts.getBoundingClientRect();out.push(ok(meta.getBoundingClientRect().width>=70&&ar.right<=ir.right+1&&ar.bottom<=ir.bottom+1,"identity meta and actions stay readable inside their surface: meta="+Math.round(meta.getBoundingClientRect().width)+" actionsRight="+Math.round(ar.right)+" identRight="+Math.round(ir.right)));}' +
  'var sb=$$("#bn-set-body-snapshot");out.push(ok(!!sb&&sb.hasAttribute("hidden")&&!!sb.querySelector(\'[data-setting="videoBackup"]\'),"a folded body is hidden yet keeps its controls mounted"));' +
  'out.push(ok(!!$$(".bn-settings-watch")&&!!$$(\'.bn-settings-embedded[data-part="accountWrites"]\')&&!!$$(".bn-setting-row"),"existing watch and write-permission components stay mounted"));' +
  'var wi=$$(\'[data-watch-field="intervalMinutes"]\'),wm=$$(\'[data-watch-field="maxPerRun"]\'),wscope=$$("[data-watch-scope-hint]"),wih=$$("[data-watch-interval-hint]"),wmh=$$("[data-watch-manual-hint]");out.push(ok(!!wi&&wi.type==="number"&&wi.value==="90"&&!!wm&&wm.value==="2"&&!!wscope&&wscope.textContent.indexOf("立即运行")>=0&&!!wih&&wih.textContent.indexOf("0 为关")>=0&&!!wih&&wih.textContent.indexOf("1–4320")>=0&&!!wmh&&wmh.textContent.indexOf("自动间隔只决定后台何时自己跑")>=0,"watch rules expose interval minutes, per-run cap, manual bypass and schedule hints"));' +
  'out.push(ok(!$$(\'[data-watch-field="schedule"]\')&&!$$(\'[data-watch-field="time"]\'),"obsolete daily time picker is gone"));' +
  'var autoSync=$$(".bn-account-autosync"),autoInput=$$(\'[data-auto-sync-input="minutes"]\'),autoSave=$$(\'[data-auto-sync-action="save"]\'),step1=$$(\'[data-step="01"]\');out.push(ok(!!autoSync&&autoSync.getAttribute("data-enabled")==="false"&&!!autoInput&&autoInput.value==="0"&&!!autoSave&&autoSave.textContent.indexOf("保存自动同步设置")>=0&&!!step1&&step1.contains(autoSync)&&autoSync.textContent.indexOf("互不替代")>=0,"independent auto-sync control starts off at 0 minutes and explains it is separate from manual sync"));' +
  'var grantInactive=$$(\'.bn-grant[data-write-grant="inactive"]\');out.push(ok(!!grantInactive&&grantInactive.textContent.indexOf("账号写入授权未开启")>=0&&grantInactive.textContent.indexOf("确认一次")>=0&&grantInactive.textContent.indexOf("不会逐笔询问")>=0,"default account-write grant explains two-step authorization and no per-write prompts"));' +
  'var sw=$$(\'[data-setting="receiptDefaultOpen"]\');out.push(ok(!!sw&&sw.getAttribute("aria-checked")==="true","default-expand switch starts on"));' +
  'var en=$$(\'[data-setting="enabled"]\'),vb=$$(\'[data-setting="videoBackup"]\');out.push(ok(!!en&&!!vb&&en.getAttribute("role")==="switch"&&vb.getAttribute("role")==="switch","both snapshot switches are live switches"));' +
  'out.push(ok(!!en&&en.getAttribute("aria-checked")==="true"&&en.getAttribute("aria-disabled")!=="true","snapshot switch is enabled and reflects the backend default"));' +
  "out.push(ok(!!$$(\"[data-action=\\\"open-write-journal\\\"]\"),\"write journal entry is present inside account write group\"));" +
  'var hot=$$(\'[data-setting="hotCommentsLimit"]\');out.push(ok(!!hot&&hot.tagName==="INPUT"&&hot.type==="number"&&hot.value==="100","hot-comment limit is a number input, not a button-like label"));' +
  'var vq=$$(\'[data-setting="videoQuality"]\');out.push(ok(!!vq&&vq.tagName==="SELECT"&&vq.options.length===4&&vq.options[0].value==="space","video quality is a four-profile select"));' +
  'out.push(ok(document.body.textContent.indexOf("打开笔记时的默认视图")<0,"obsolete default-view row is removed"));' +
  'var wrap=$$(".bn-set-wrap");out.push(ok(!!wrap&&wrap.scrollWidth<=wrap.clientWidth+1,"settings wrap does not overflow"));' +
  "var tb=$$(\".bn-set-toolbar\");var bts=tb?tb.querySelectorAll(\".bn-set-tool\"):[];out.push(ok(bts.length===2&&bts[0].getBoundingClientRect().left<0?false:(bts[1].getBoundingClientRect().left-bts[0].getBoundingClientRect().right)>=8&&px(bts[0],\"paddingLeft\")>=8,\"expand/collapse all buttons are separated with clear hit padding\"));" +
  'var tops=$$all(".bn-set-sec:not(.is-nested)");var topOk=tops.length===2&&tops.every(function(s){var cs=getComputedStyle(s);return cs.borderTopStyle==="solid"&&parseFloat(cs.borderTopWidth)>=1&&parseFloat(cs.borderRadius)>=12&&cs.boxShadow!=="none";});out.push(ok(topOk,"both top-level groups are paper cards with border, rounded corners and a soft shadow"));' +
  'var nests=$$all(".bn-set-sec.is-nested");var nestOk=nests.length===8&&nests.every(function(s){var cs=getComputedStyle(s);return cs.borderTopStyle==="solid"&&parseFloat(cs.borderTopWidth)>=1&&parseFloat(cs.borderRadius)>=11&&cs.backgroundColor!=="rgba(0, 0, 0, 0)";});out.push(ok(nestOk,"all eight nested groups are inset cards with border, radius and a tinted surface"));' +
  'var openBody=$$("#bn-set-body-account");out.push(ok(!!openBody&&parseFloat(getComputedStyle(openBody).borderTopWidth)>=1,"the open top card separates its header with a real divider"));' +
  'var stepCards=tools?tools.querySelectorAll(":scope > .bn-account-step"):[];var stepOk=stepCards.length>=2&&Array.prototype.every.call(stepCards,function(c){var cs=getComputedStyle(c);var dis=c.getAttribute("data-disabled")==="true";return cs.borderTopStyle===(dis?"dashed":"solid")&&parseFloat(cs.borderTopWidth)>=1&&parseFloat(cs.borderRadius)>=8&&cs.backgroundColor!=="rgba(0, 0, 0, 0)";});out.push(ok(stepOk,"steps 01-04 are bordered cards, dashed only when unavailable"));' +
  'var no1=s1?s1.querySelector(".bn-account-step-no"):null;var noCs=no1?getComputedStyle(no1):null;out.push(ok(!!noCs&&noCs.display.indexOf("flex")>=0&&no1.getBoundingClientRect().height>=20&&parseFloat(noCs.borderRadius)>=10,"step number is a compact rounded pill beside its title"));' +
  'if(tools&&s1&&s2){var gridCs=getComputedStyle(tools);var cols=gridCs.gridTemplateColumns.split(" ").filter(Boolean);if(tools.clientWidth<=620){out.push(ok(gridCs.display==="grid"&&cols.length===1&&s2.getBoundingClientRect().top>=s1.getBoundingClientRect().bottom,"narrow settings stack numbered steps in one column (width="+Math.round(tools.clientWidth)+")"));}else{out.push(ok(gridCs.display==="grid"&&cols.length>=2,"wide settings keep numbered steps in a responsive grid (width="+Math.round(tools.clientWidth)+", columns="+cols.length+")"));}}' +
  'return out;')

const PROBE_SETTINGS_OFF = P('var out=[];' +
  'var sw=$$(\'[data-setting="receiptDefaultOpen"]\');out.push(ok(!!sw&&sw.getAttribute("aria-checked")==="false","switch turned off"));' +
  'out.push(ok(!!sw&&sw.className.indexOf("is-on")<0,"switch knob reflects the off state"));' +
  'var toast=$$(".bn-toast");out.push(ok(!toast||(toast.textContent.indexOf("失败")<0&&toast.textContent.indexOf("错误")<0),"no false error toast on local toggle"));' +
  'return out;')

const PROBE_ACCOUNT_SIGNED_OUT = P('var out=[];' + PROBE_SHELL +
  'var acc=$$(\'[data-settings-section="account"]\');var ident=acc?acc.querySelector(".bn-account > .bn-account-ident"):null;var card=ident?ident.querySelector(".bn-account-connect"):null;' +
  "var sign=card?card.querySelector(\".bn-btn--primary\"):null;var tools=$$('[data-account-tools=\"true\"]');" +
  'out.push(ok(!!acc&&acc.classList.contains("is-featured")&&acc.getAttribute("data-open")==="true","signed-out account sign-in stays the featured open top section"));' +
  'out.push(ok(!!card&&inView(card)&&card.textContent.indexOf("登录后可同步收藏夹")>=0,"sign-in explanation renders directly in the top card"));' +
  'out.push(ok(!!sign&&inView(sign)&&sign.textContent.trim()==="登录 B站账号","primary sign-in button is directly visible"));' +
  'out.push(ok(!!$$(".bn-account-state")&&$$(".bn-account-state").textContent.indexOf("未连接")>=0,"status chip honestly says not connected"));' +
  "out.push(ok(!tools,\"sync CTA and folder count stay hidden until signed in, avoiding conflicting account state\"));" +
  "out.push(ok(!!ident&&!ident.classList.contains(\"is-compact\")&&getComputedStyle(ident).boxShadow===\"none\"&&getComputedStyle(acc).boxShadow.indexOf(\"inset\")<0,\"signed-out identity uses a neutral surface without red rail\"));" +
  'out.push(ok(!!acc&&acc.scrollWidth<=acc.clientWidth+1,"account hero does not overflow"));' +
  'return out;')

const PROBE_ACCOUNT_COOKIE = P('var out=[];' + PROBE_SHELL +
  'var login=$$(".bn-account-login");out.push(ok(!!login&&inView(login),"login panel rendered inside viewport"));' +
  'var input=$$(".bn-account-login input[type=password]");out.push(ok(!!input&&inView(input),"cookie password field visible"));' +
  'var acts=$$all(".bn-account-login .bn-account-actions button");var labels=acts.map(function(b){return b.textContent.trim()});' +
  'out.push(ok(labels.indexOf("保存 Cookie")>=0&&labels.indexOf("清除 Cookie")>=0&&labels.indexOf("取消")>=0,"cookie pane exposes save, clear and cancel: "+labels.join(" / ")));' +
  'var save=acts.filter(function(b){return b.textContent.trim()==="保存 Cookie"})[0];out.push(ok(!!save&&save.disabled===true,"save disabled while password field is empty"));' +
  'var cancel=acts.filter(function(b){return b.textContent.trim()==="取消"})[0];out.push(ok(!!cancel&&inView(cancel)&&w(cancel)>=44&&h(cancel)>=24,"cancel control visible and hittable"));' +
  'var field=$$(".bn-account-login .bn-account-field"),inputBox=input?input.getBoundingClientRect():null,actionsBox=$$(".bn-account-login .bn-account-actions");var gap=inputBox&&actionsBox?Math.round(actionsBox.getBoundingClientRect().top-inputBox.bottom):-1;' +
  'out.push(ok(!!field&&h(field)<=72&&gap>=0&&gap<=16,"cookie field hugs its input and the action row follows closely: fieldHeight="+h(field)+", inputToActions="+gap+"px"));' +
  'out.push(ok(!!login&&login.scrollWidth<=login.clientWidth+1,"login panel does not overflow"));' +
  'return out;')

const PROBE_ACCOUNT_WRITES = P(
  'var out=[];' + PROBE_SHELL +
  "var sec=$$(\".bn-account-write\");out.push(ok(!!sec,\"account write section rendered\"));" +
  "var cards=$$all('.bn-account-write [data-write-card=\"action\"]'),family=$$all('.bn-account-write [data-write-card=\"family\"]');out.push(ok(cards.length===12&&family.length===1,\"twelve write action cards plus one relations family mount, got actions=\"+cards.length+\" family=\"+family.length));" +
  "var order=$$all(\".bn-account-write [data-write-card]\").map(function(s){return s.getAttribute(\"data-write-action\")}).join(\",\");out.push(ok(order===\"folder-create,fav-add,fav-move,folder-rename,folder-delete,relations,follow,group-create,group-rename,group-delete,group-move,toview-add,batch\",\"write cards appear in the expected work order: \"+order));" +
  "var toggles=$$all(\".bn-account-write [data-write-toggle-button]\");out.push(ok(toggles.length===13&&toggles.every(function(b){return b.getAttribute(\"aria-expanded\")===\"false\"}),\"thirteen write card headers are collapsed by default, got \"+toggles.length));" +
  "var topToggles=toggles.filter(function(b){var card=b.closest(\".bn-write-card\"),par=card&&card.parentElement;return !!par&&((par.classList.contains(\"bn-account-steps\")&&par.parentElement&&par.parentElement.classList.contains(\"bn-account-write\"))||par.classList.contains(\"bn-account-write\"));});out.push(ok(topToggles.length===6&&topToggles.every(function(b){return inView(b)&&h(b)>=44}),\"five top-level write headers plus the relations family header are visible and at least 44px tall, got \"+topToggles.length));" +
  "var bodies=$$all(\".bn-account-write [data-write-card-body]\");out.push(ok(bodies.length===13&&bodies.every(function(b){return b.hasAttribute(\"hidden\")}),\"all thirteen write bodies stay mounted but hidden until opened\"));" +
  "for(var hi=0;hi<toggles.length;hi++){var ctrl=toggles[hi].getAttribute(\"aria-controls\"),body=document.getElementById(ctrl);if(!body||!body.hasAttribute(\"hidden\")||body.getAttribute(\"data-write-card-body\")!==toggles[hi].getAttribute(\"data-write-toggle-button\")){out.push(ok(false,\"card header aria-controls must point at its own hidden body\"));break}}" +
  "var writeKeys=$$all(\"[data-account-write-button]\").map(function(b){return b.getAttribute(\"data-account-write-button\")}).join(\",\");out.push(ok(writeKeys===\"follow,unfollow,group-create,group-rename,group-delete,group-move,toview-add,toview-remove\",\"follow/unfollow, group create/rename/delete/move and watch-later add/remove controls are present: \"+writeKeys));" +
  "var secText=sec?sec.textContent:\"\";out.push(ok(secText.indexOf(\"当前账号通道不支持此操作\")<0,\"supported transport shows all thirteen actions without unsupported hints\"));" +
  "out.push(ok(secText.indexOf(\"账号写开关关闭\")<0&&secText.indexOf(\"账号写入授权尚未开启\")<0,\"active single-confirm grant shows controls, not gate-off hint\"));" +
  "var btns=$$all(\".bn-account-write button\").map(function(b){return b.textContent.trim()});out.push(ok(btns.indexOf(\"查看日志 / 撤销\")>=0&&btns.indexOf(\"刷新结果\")>=0&&btns.indexOf(\"创建收藏夹\")>=0&&btns.indexOf(\"收藏到收藏夹\")>=0&&btns.indexOf(\"移动到目标收藏夹\")>=0&&btns.indexOf(\"重命名\")>=0&&btns.indexOf(\"删除收藏夹\")>=0&&btns.indexOf(\"关注\")>=0&&btns.indexOf(\"取消关注\")>=0&&btns.indexOf(\"新建分组\")>=0&&btns.indexOf(\"重命名分组\")>=0&&btns.indexOf(\"删除分组\")>=0&&btns.indexOf(\"移动到目标分组\")>=0&&btns.indexOf(\"加入稍后再看\")>=0&&btns.indexOf(\"移出稍后再看\")>=0&&btns.indexOf(\"批量执行\")>=0,\"journal, refresh and all thirteen action labels present: \"+btns.join(\" / \")));" +
  "var buttons=$$all(\".bn-account-write button\");out.push(ok(buttons.length===29,\"thirteen card toggles, fourteen write submits and journal/refresh render: got \"+buttons.length));" +
  "var selects=$$all(\".bn-account-write select\");out.push(ok(selects.length===13&&selects.every(function(s){return !!s.closest(\"[data-write-card-body][hidden]\")}),\"thirteen selects stay mounted inside the hidden write bodies, got \"+selects.length));" +
  "var searches=$$all(\".bn-account-write input[type=search]\");out.push(ok(searches.length===2,\"both video pickers carry a search input, got \"+searches.length));" +
  "var ident=$$(\".bn-account-ident\");out.push(ok(!!ident&&ident.classList.contains(\"is-compact\")&&h(ident)<=64&&getComputedStyle(ident).boxShadow===\"none\",\"expanded write group leaves identity compact on neutral surface without red rail: height=\"+h(ident)+\"px\"));" +
  "var batch=$$('[data-write-batch=\"true\"]'),batchAction=$$('[data-batch-field=\"action\"]'),batchTarget=$$('[data-batch-field=\"fav-target\"]'),batchSubmit=$$('[data-batch-action=\"submit\"]');var batchOpts=batchAction?Array.prototype.map.call(batchAction.options,function(o){return o.value}):[];out.push(ok(!!batch&&batch.getAttribute(\"data-write-action\")===\"batch\"&&!!batchAction&&batchOpts.join(\",\")===\"fav-add,follow,unfollow,toview-add,toview-remove\"&&!!batchTarget&&batchTarget.options.length===4&&!!batchSubmit&&batchSubmit.disabled===true&&batchSubmit.textContent.trim()===\"批量执行\",\"batch composer offers the five supported multi-object actions and starts disabled without a target or items\"));" +
  "out.push(ok(!!batch&&batch.textContent.indexOf(\"批量不是事务\")>=0&&batch.textContent.indexOf(\"先选择目标收藏夹\")>=0,\"batch composer states it is not a transaction and asks for a target before selection\"));" +
  "var cardBg=cards&&cards.length?getComputedStyle(cards[0].closest(\".bn-set-sec\")).backgroundColor:\"\";var cardOk=cards.length===12&&cards.every(function(c){var cs=getComputedStyle(c);return cs.borderTopStyle===\"solid\"&&parseFloat(cs.borderTopWidth)>=1&&parseFloat(cs.borderRadius)>=10&&cs.backgroundColor!==\"rgba(0, 0, 0, 0)\"&&cs.backgroundColor!==cardBg&&Array.prototype.every.call(c.querySelectorAll(\"button:disabled,input:not([type=checkbox]):not([type=radio]):disabled,select:disabled,textarea:disabled\"),function(el){return parseFloat(getComputedStyle(el).opacity)>=0.99;});});out.push(ok(cardOk,\"twelve write cards are distinct solid collapsible cards on the tinted group surface with full-opacity readable disabled labels\"));" +
  "var gapOk=true,groups=$$all(\".bn-account-write > .bn-account-steps\");if(groups.length<1)gapOk=false;for(var gi=0;gi<groups.length;gi++){var gCards=Array.prototype.filter.call(groups[gi].children,function(el){return el.classList&&el.classList.contains(\"bn-write-card\")});if(gCards.length<2)gapOk=false;for(var ci=1;ci<gCards.length;ci++){var pg=gCards[ci].getBoundingClientRect().top-gCards[ci-1].getBoundingClientRect().bottom;if(pg<10||pg>16)gapOk=false;}}out.push(ok(gapOk,\"the six top-level write cards in each stack are separated by a steady 10-16px gap\"));" +
  "var alignOk=cards.every(function(c){var grid=c.querySelector(\".bn-account-write-grid\");if(!grid)return true;var btn=grid.querySelector(\".bn-btn\");var fields=grid.querySelectorAll(\"input,select\");if(!btn||!fields.length)return true;var b=btn.getBoundingClientRect();var mb=0;for(var fi=0;fi<fields.length;fi++){mb=Math.max(mb,fields[fi].getBoundingClientRect().bottom);}return b.top>=mb-1||Math.abs(b.bottom-mb)<=2;});out.push(ok(alignOk,\"each submit button shares the bottom baseline of its card inputs when expanded\"));" +
  "var aw=null;var allN=$$all(\".bn-set-sec.is-nested\");for(var ni=0;ni<allN.length;ni++){if(allN[ni].getAttribute(\"data-settings-section\")===\"account.write\")aw=allN[ni];}var awT=aw?aw.querySelector(\":scope > .bn-set-sec-h .bn-set-sec-toggle\"):null;var awB=aw?aw.querySelector(\":scope > .bn-set-sec-body\"):null;var lumOf=function(el){var s=getComputedStyle(el).backgroundColor;var m=s.replace(/[^0-9.,]/g,\" \").trim().split(/[ ,]+/).map(Number);var r=m[0],g=m[1],b=m[2];if(s.indexOf(\"color(srgb\")<0){r/=255;g/=255;b/=255;}return 0.2126*r+0.7152*g+0.0722*b;};var headLum=awT?lumOf(awT):1,secLum=aw?lumOf(aw):0;out.push(ok(!!aw&&aw.classList.contains(\"is-open\")&&!!awT&&headLum<secLum-0.01&&parseFloat(getComputedStyle(awB).borderTopWidth)>=1,\"the open write group header is a visibly darker warm band than its body and divided by a real line: headerLum=\"+headLum.toFixed(3)+\" sectionLum=\"+secLum.toFixed(3)));" +
  "var bar=$$('.bn-settings-embedded[data-part=\"accountWrites\"]');var barCs=bar?getComputedStyle(bar):null;out.push(ok(!!barCs&&barCs.borderTopStyle===\"solid\"&&parseFloat(barCs.borderTopWidth)>=1&&parseFloat(barCs.borderRadius)>=8&&barCs.backgroundColor!==\"rgba(0, 0, 0, 0)\",\"account writes permission sits in a bordered pale licence strip\"));" +
  "var grant=$$('.bn-grant[data-write-grant=\"active\"]');out.push(ok(!!grant&&grant.getAttribute(\"data-grant-writable\")===\"true\"&&grant.textContent.indexOf(\"已开启 · 账号写入授权\")>=0&&grant.textContent.indexOf(\"授权编号\")>=0&&grant.textContent.indexOf(\"10001\")>=0&&grant.textContent.indexOf(\"不再逐笔确认\")>=0,\"active grant shows its id, bound mid, writable state and the no-per-write scope\"));" +
  "var revoke=$$('[data-action=\"revoke-write-grant\"]'),gsw=$$('[data-setting=\"gate-accountWrites\"]');out.push(ok(!!revoke&&revoke.textContent.trim()===\"关闭账号写入授权\"&&inView(revoke)&&!!gsw&&gsw.getAttribute(\"aria-checked\")===\"true\",\"active grant exposes revoke and its switch reflects on\"));" +
  'return out;')

const PROBE_ACCOUNT_WRITE_GATE = P('var out=[];' + PROBE_SHELL +
  'var sec=$$(".bn-account-write");var notice=sec?sec.querySelector(".bn-account-gate"):null;var text=notice?notice.textContent:"";' +
  "out.push(ok(!!notice&&inView(notice)&&text.indexOf(\"账号写入授权尚未开启\")>=0&&text.indexOf(\"确认一次\")>=0&&text.indexOf(\"「收藏夹与视频写入」\")<0,\"default-off grant explains the single-confirmation authorization without pointing back to its own group\"));" +
  'out.push(ok(!!sec&&sec.textContent.indexOf("accountWrites")<0,"raw internal gate key is not shown in the account tools"));' +
  'var go=notice?notice.querySelector(\'[data-action=open-write-gate]\'):null;out.push(ok(!!go&&go.tagName==="BUTTON"&&go.textContent.trim()==="去开启"&&inView(go)&&h(go)>=32,"gate notice offers a visible real button directly beside the explanation"));' +
  "var writes=$$all(\".bn-account-write [data-write-card-body] button:not([data-write-toggle-button])\");var fields=$$all(\".bn-account-write input,.bn-account-write select,.bn-account-write textarea\");out.push(ok(writes.length===14&&writes.every(function(b){return b.disabled===true})&&fields.length===25&&fields.every(function(el){return el.disabled===true}),\"default grant keeps all fourteen write submits and all 25 form fields disabled; got buttons=\"+writes.length+\" fields=\"+fields.length));" +
  'var strip=$$(\'.bn-settings-embedded[data-part="accountWrites"]\'),gi=strip?strip.querySelector(\'.bn-grant[data-write-grant="inactive"]\'):null;out.push(ok(!!gi&&gi.textContent.indexOf("账号写入授权未开启")>=0&&gi.textContent.indexOf("确认一次")>=0&&!$$(\'.bn-grant[data-write-grant="active"]\'),"default grant panel stays inactive and explains the single confirmation"));' +
  'var journal=$$(\'[data-action="open-write-journal"]\'),refresh=sec?sec.querySelector(".bn-account-write > .bn-account-head .bn-account-actions .bn-btn:last-child"):null;out.push(ok(!!journal&&journal.disabled===false&&inView(journal)&&!!refresh&&refresh.disabled===false,"journal and refresh remain available while writes are off"));' +
  'return out;')

const PROBE_ACCOUNT_WRITE_GATE_TARGET = P('var out=[];' +
  "var more=$$('[data-settings-section=\"account\"]'),gates=$$('[data-settings-section=\"account.write\"]'),target=$$(\"[data-setting=\\\"gate-accountWrites\\\"]\");" +
  "out.push(ok(!!more&&more.getAttribute(\"data-open\")===\"true\"&&!!gates&&gates.getAttribute(\"data-open\")===\"true\",\"shortcut keeps Account block open and opens the Account write group\"));" +
  'out.push(ok(!!target&&target.getAttribute("role")==="switch"&&target.getAttribute("aria-checked")==="false"&&!target.disabled,"destination is the real Account writes switch, still off until the operator enables it"));' +
  'out.push(ok(!!target&&target.getBoundingClientRect().height>0&&String(getComputedStyle(target).visibility)!=="hidden","destination switch is rendered, not a dead anchor"));' +
  'out.push(ok(!$$(\'.bn-grant[data-write-grant="active"]\')&&!$$(\'[data-action="enable-write-grant"]\')&&!!$$(\'[data-setting="gate-accountWrites"]\'),"shortcut opens the real group without skipping the single confirmation"));' +
  "var writes=$$all(\".bn-account-write [data-write-card-body] button:not([data-write-toggle-button])\");var fields=$$all(\".bn-account-write input,.bn-account-write select,.bn-account-write textarea\");out.push(ok(writes.length===14&&writes.every(function(b){return b.disabled===true})&&fields.length===25&&fields.every(function(el){return el.disabled===true}),\"shortcut keeps all fourteen write submits and all 25 form fields disabled; got buttons=\"+writes.length+\" fields=\"+fields.length));" +
  'return out;')

const PROBE_ACCOUNT_WRITE_CONFIRM = P('var out=[];' +
  'var ct=$$(\'[data-write-toggle-button="folder-create"]\'),cb=ct?document.getElementById(ct.getAttribute("aria-controls")):null;out.push(ok(!!ct&&ct.getAttribute("aria-expanded")==="true"&&!!cb&&!cb.hasAttribute("hidden"),"create card is expanded after toggling its header"));' +
  'var create=$$(\'[data-write-action="folder-create"]\'),btn=create?create.querySelector(".bn-write-card-body .bn-btn"):null,notice=create?create.querySelector(".bn-account-notice"):null,confirm=$$(\'.bn-account-confirm[data-write-kind]\');' +
  'out.push(ok(!confirm,"no per-write confirmation block appears under an active grant"));' +
  'out.push(ok(!!create&&!!btn,"create row and its button remain rendered"));' +
  'out.push(ok(!!notice&&notice.getAttribute("data-kind")==="ok"&&notice.getAttribute("data-write-status")==="succeeded"&&notice.textContent.indexOf("收藏夹「周末下厨」已创建。")>=0,"clicking create under an active grant sends directly and shows its success receipt: "+(notice?notice.textContent:"missing")));' +
  'out.push(ok(!$$(\'.bn-account-notice[data-kind="error"]\')&&!$$(\'.bn-account-notice[data-kind="warn"]\'),"direct create shows no error or warning feedback"));' +
  'out.push(ok(document.body.textContent.indexOf("将立即在 B站创建收藏夹")<0,"old per-write confirmation copy is not rendered"));' +
  'if(create&&notice){notice.scrollIntoView({block:"center"});var b=btn.getBoundingClientRect(),c=notice.getBoundingClientRect();' +
  'out.push(ok(c.top<window.innerHeight&&c.bottom>0,"success receipt is inside the viewport (top="+Math.round(c.top)+", bottom="+Math.round(c.bottom)+", viewport="+window.innerHeight+")"));' +
  'out.push(ok(c.top-b.bottom>=-4&&c.top-b.bottom<120,"success receipt sits adjacent to the create row, not after all actions (gap="+Math.round(c.top-b.bottom)+"px)"));}' +
  'return out;')

const PROBE_ACCOUNT_GRANT_CONFIRM = P(
  'var out=[];' + PROBE_SHELL +
  "var first=$$('.bn-grant[data-write-grant=\"confirm\"]'),sw=$$('[data-setting=\"gate-accountWrites\"]');" +
  "out.push(ok(!!first&&first.getAttribute(\"role\")===\"group\"&&first.textContent.indexOf(\"确认开启账号写入授权\")>=0&&first.textContent.indexOf(\"本次授权绑定当前登录账号：演***（mid 100***01）\")>=0&&first.textContent.indexOf(\"确认后立即生效\")>=0,\"single confirmation names the action, binds the masked current account and explains immediate effect\"));" +
  "out.push(ok(!!first&&first.textContent.indexOf(\"演示用户\")<0,\"the confirmation does not expose the full account name\"));" +
  "out.push(ok(!!first&&first.textContent.indexOf(\"授权不会过期\")>=0&&first.textContent.indexOf(\"手动关闭、退出登录或切换账号\")>=0&&first.textContent.indexOf(\"重新登录不会自动恢复\")>=0,\"confirmation explains the real lifecycle: no expiry, explicit revocation, no auto-restore\"));" +
  "out.push(ok(!!first&&first.textContent.indexOf(\"批量不是事务\")>=0&&first.textContent.indexOf(\"可能部分成功\")>=0&&first.textContent.indexOf(\"不可逆\")>=0&&first.textContent.indexOf(\"只读核对\")>=0,\"confirmation states partial-batch and irreversible risk with read-only reconciliation advice\"));" +
  "var scope=first?first.querySelector(\"[data-grant-scope]\"):null,st=scope?scope.textContent:\"\";out.push(ok(st.indexOf(\"13 个动作\")>=0&&[\"收藏视频\",\"取消收藏视频\",\"新建收藏夹\",\"重命名收藏夹\",\"删除收藏夹\",\"关注 UP 主\",\"取消关注 UP 主\",\"新建关注分组\",\"重命名关注分组\",\"删除关注分组\",\"移动 UP 主到另一个关注分组\",\"加入稍后再看\",\"移出稍后再看\"].every(function(x){return st.indexOf(x)>=0}),\"confirmation lists the complete authoritative scope of all thirteen actions\"));" +
  "var labels=first?$$all('.bn-grant[data-write-grant=\"confirm\"] button').map(function(b){return b.textContent.trim()}):[];out.push(ok(labels.length===2&&labels.indexOf(\"确认并开启\")>=0&&labels.indexOf(\"取消\")>=0&&!!$$('[data-action=\"enable-write-grant\"]')&&!$$('[data-action=\"begin-write-grant\"]')&&!$$('[data-action=\"confirm-write-grant\"]'),\"the confirmation offers exactly one explicit enable action and cancel; legacy two-step controls are gone: \"+labels.join(\" / \")));" +
  "out.push(ok(!!sw&&sw.getAttribute(\"aria-checked\")===\"false\"&&!$$('.bn-grant[data-write-grant=\"active\"]')&&!$$('[data-action=\"revoke-write-grant\"]'),\"opening the confirmation leaves the switch off; nothing is active before confirmation\"));" +
  "var writes=$$all(\".bn-account-write [data-write-card-body] button:not([data-write-toggle-button])\"),fields=$$all(\".bn-account-write input,.bn-account-write select,.bn-account-write textarea\");out.push(ok(writes.length===14&&writes.every(function(b){return b.disabled===true})&&fields.length===25&&fields.every(function(el){return el.disabled===true}),\"opening the confirmation keeps every write-area button and form field disabled; got buttons=\"+writes.length+\" fields=\"+fields.length));" +
  'return out;')

const PROBE_ACCOUNT_GRANT_ACTIVE = P(
  'var out=[];' + PROBE_SHELL +
  "var grant=$$('.bn-grant[data-write-grant=\"active\"]'),sw=$$('[data-setting=\"gate-accountWrites\"]'),revoke=$$('[data-action=\"revoke-write-grant\"]');" +
  "out.push(ok(!!grant&&grant.getAttribute(\"role\")===\"status\"&&grant.getAttribute(\"data-grant-writable\")===\"true\"&&grant.textContent.indexOf(\"已开启 · 账号写入授权\")>=0&&grant.textContent.indexOf(\"不再逐笔确认\")>=0&&grant.textContent.indexOf(\"10001\")>=0&&grant.textContent.indexOf(\"授权编号\")>=0&&grant.textContent.indexOf(\"确认时间\")>=0,\"active grant is announced as On with its id, bound account mid, confirmation time and no-per-write scope\"));" +
  "var codes=grant?$$all('.bn-grant[data-write-grant=\"active\"] code').map(function(c){return c.textContent.trim()}):[];var actionCode=codes.filter(function(c){return c.indexOf(\"fav-add\")>=0})[0]||\"\";var acts=actionCode?actionCode.split(/\\s+/):[];out.push(ok(acts.length===13&&acts.indexOf(\"fav-move\")>=0&&acts.indexOf(\"follow\")>=0&&acts.indexOf(\"unfollow\")>=0&&acts.indexOf(\"group-move\")>=0&&acts.indexOf(\"toview-add\")>=0&&acts.indexOf(\"toview-remove\")>=0,\"grant covers all thirteen write actions: \"+acts.join(\",\")));" +
  "out.push(ok(!!sw&&sw.getAttribute(\"aria-checked\")===\"true\"&&!!revoke&&revoke.textContent.trim()===\"关闭账号写入授权\"&&inView(revoke),\"the one confirmation flips the switch on, marks the grant writable and exposes revoke\"));" +
  "var status=$$('.bn-settings-embedded[data-part=\"accountWrites\"] .bn-settings-status[data-kind=\"ok\"]');out.push(ok(!!status&&status.textContent.indexOf(\"已开启账号写入授权。\")>=0,\"success status confirms the active grant\"));" +
  "out.push(ok(!$$(\".bn-account-gate\")&&!$$('.bn-account-confirm[data-write-kind]')&&document.body.textContent.indexOf(\"将立即在 B站创建收藏夹\")<0&&!$$('.bn-grant[data-write-grant=\"confirm\"]'),\"active grant removes gate-off, confirmation and per-write prompts\"));" +
  "var follow=$$('[data-account-input=\"follow-mid\"]'),gcreate=$$('[data-account-input=\"group-create-name\"]'),toview=$$('[data-account-input=\"toview-bvid\"]'),batchAction=$$('[data-batch-field=\"action\"]'),create=$$('[aria-label=\"收藏夹名称\"]');out.push(ok(!!follow&&!follow.disabled&&!!gcreate&&!gcreate.disabled&&!!toview&&!toview.disabled&&!!batchAction&&!batchAction.disabled&&!!create&&!create.disabled,\"grant unlocks relation, watch-later, batch and folder-create inputs even before their cards are expanded\"));" +
  "var hint=$$(\".bn-account-write\");out.push(ok(!!hint&&hint.textContent.indexOf(\"当前账号通道不支持此操作\")<0&&hint.textContent.indexOf(\"账号写入授权尚未开启\")<0,\"active grant shows no gate-off or unsupported hint\"));" +
  'return out;')

const PROBE_ACCOUNT_GRANT_REVOKED = P(
  'var out=[];' + PROBE_SHELL +
  "var grant=$$('.bn-grant[data-write-grant=\"inactive\"]'),sw=$$('[data-setting=\"gate-accountWrites\"]'),status=$$('.bn-settings-embedded[data-part=\"accountWrites\"] .bn-settings-status[data-kind=\"ok\"]');" +
  "out.push(ok(!!grant&&grant.textContent.indexOf(\"账号写入授权未开启\")>=0&&!!sw&&sw.getAttribute(\"aria-checked\")===\"false\"&&!$$('.bn-grant[data-write-grant=\"active\"]')&&!$$('[data-action=\"revoke-write-grant\"]'),\"revoke returns the grant to inactive and switch to off\"));" +
  "out.push(ok(!!grant&&grant.textContent.indexOf(\"已撤销：你手动关闭了账号写入授权。需要重新开启并确认一次。\")>=0,\"the inactive grant states why it is off and how to turn it on again\"));" +
  "out.push(ok(!!status&&status.textContent.indexOf(\"账号写入授权已关闭并立即撤销；尚未发送的队列项已取消。\")>=0,\"revoke status confirms immediate revocation and cancellation of unsent queued items\"));" +
  "var notice=$$(\".bn-account-gate\"),txt=notice?notice.textContent:\"\";out.push(ok(!!notice&&txt.indexOf(\"账号写入授权尚未开启\")>=0&&txt.indexOf(\"确认一次\")>=0,\"gate-off hint returns after revocation with the single-confirmation copy\"));" +
  "var writes=$$all(\".bn-account-write [data-write-card-body] button:not([data-write-toggle-button])\"),fields=$$all(\".bn-account-write input,.bn-account-write select,.bn-account-write textarea\");out.push(ok(writes.length===14&&writes.every(function(b){return b.disabled===true})&&fields.length===25&&fields.every(function(el){return el.disabled===true}),\"revocation disables all write controls again; got buttons=\"+writes.length+\" fields=\"+fields.length));" +
  "var journal=$$('[data-action=\"open-write-journal\"]'),refresh=$$(\".bn-account-write > .bn-account-head .bn-account-actions .bn-btn:last-child\");out.push(ok(!!journal&&journal.disabled===false&&!!refresh&&refresh.disabled===false,\"journal and refresh stay usable after revocation\"));" +
  'return out;')

const PROBE_ACCOUNT_AUTOSYNC = P('var out=[];' + PROBE_SHELL +
  'var auto=$$(\'.bn-account-autosync[data-auto-sync="true"]\'),state=$$("[data-auto-sync-state]"),input=$$(\'[data-auto-sync-input="minutes"]\'),notice=$$("[data-auto-sync-notice]"),details=$$(\'[data-auto-sync-details="true"]\');' +
  'out.push(ok(!!auto&&auto.getAttribute("data-enabled")==="true"&&!!state&&state.textContent.indexOf("自动同步收藏夹：已开启，每 15 分钟")>=0&&!!input&&input.value==="15","saving 15 minutes enables the independent auto-sync loop"));' +
  'out.push(ok(!!notice&&notice.getAttribute("data-kind")==="ok"&&notice.textContent.indexOf("自动同步设置已保存。")>=0,"auto-sync save reports success without claiming a manual sync ran"));' +
  'out.push(ok(!!details&&!!$$("[data-auto-sync-next]")&&auto.textContent.indexOf("互不替代")>=0&&auto.textContent.indexOf("手动同步不会开启自动同步")>=0,"auto-sync details show next run and keep the independence hint"));' +
  'var manual=$$all(\'[data-step="01"] button\').map(function(b){return b.textContent.trim()});out.push(ok(manual.indexOf("立即同步收藏夹")>=0&&manual.indexOf("保存自动同步设置")>=0,"manual sync and auto-sync save remain separate controls"));' +
  'return out;')

const PROBE_ACCOUNT_BATCH_READY = P('var out=[];' + PROBE_SHELL +
  'var rt=$$(\'[data-write-toggle-button="relations"]\'),bt=$$(\'[data-write-toggle-button="batch"]\'),rb=rt?document.getElementById(rt.getAttribute("aria-controls")):null,bb=bt?document.getElementById(bt.getAttribute("aria-controls")):null,tg=$$(\'[data-batch-field="fav-target"]\');out.push(ok(!!rt&&rt.getAttribute("aria-expanded")==="true"&&!!rb&&!rb.hasAttribute("hidden")&&!!bt&&bt.getAttribute("aria-expanded")==="true"&&!!bb&&!bb.hasAttribute("hidden")&&!!tg&&tg.getBoundingClientRect().width>0,"relations and batch cards are expanded through their headers and the batch fields have layout"));' +
  'var batch=$$(\'[data-write-batch="true"]\'),target=$$(\'[data-batch-field="fav-target"]\'),checks=$$all(\'[data-batch-field="fav-video"]\'),checked=checks.filter(function(c){return c.checked}),submit=$$(\'[data-batch-action="submit"]\'),selected=$$(\'[data-batch-selected="true"]\');' +
  'out.push(ok(!!batch&&!!target&&target.getAttribute("value")==="fav_3"&&!!$$(\'[data-batch-list="videos"]\'),"batch composer targets fav_3 and renders its candidate list"));' +
  'out.push(ok(checks.length===3&&checked.length===2&&checked.every(function(c){return !c.disabled}),"fav_3 lists three local videos and two are checked without being disabled"));' +
  'out.push(ok(!!selected&&selected.textContent.indexOf("已选 2 项，将收藏到「NAS 相关」。")>=0,"selection summary names two items and the target folder"));' +
  'out.push(ok(!!submit&&submit.disabled===false&&submit.textContent.trim()==="批量执行 2 项"&&batch.getAttribute("data-disabled")==="false","batch submit enables with the selected object count"));' +
  'out.push(ok(batch.textContent.indexOf("批量不是事务")>=0&&batch.textContent.indexOf("可能部分成功")>=0&&!$$("[data-batch-results]")&&!$$(".bn-account-notice"),"active composer states partial-success risk and shows no receipt before submit"));' +
  'return out;')

const PROBE_ACCOUNT_BATCH_DONE = P('var out=[];' + PROBE_SHELL +
  'var batch=$$(\'[data-write-batch="true"]\'),notice=batch?batch.querySelector(".bn-account-notice"):null,rows=$$all(\'[data-write-batch="true"] [data-batch-result]\'),checks=$$all(\'[data-batch-field="fav-video"]\'),submit=$$(\'[data-batch-action="submit"]\'),selected=$$(\'[data-batch-selected="true"]\');' +
  'out.push(ok(!!notice&&notice.getAttribute("data-kind")==="ok"&&notice.getAttribute("data-write-status")==="batch-ok"&&notice.textContent.indexOf("批量写入完成：2 项成功，共 2 项。")>=0,"batch success receipt reports both items succeeded"));' +
  'out.push(ok(rows.length===2&&rows.every(function(r){return r.getAttribute("data-batch-tone")==="ok"})&&rows[0].textContent.indexOf("01 · fav-add · 辣子鸡")>=0&&rows[1].textContent.indexOf("02 · fav-add · 重复的视频")>=0,"ordered per-item receipt lists both favourite additions"));' +
  'out.push(ok(!!$$(\'[data-batch-results="true"]\')&&checks.filter(function(c){return c.checked}).length===0&&!!submit&&submit.disabled===true&&!!selected&&selected.textContent.indexOf("已选 0 项")>=0&&batch.getAttribute("data-disabled")==="true","succeeded objects leave the composer, leaving an empty disabled batch"));' +
  'return out;')

const PROBE_WATCH_RULES = P('var out=[];' + PROBE_SHELL +
  'var sec=$$(".bn-settings-watch");out.push(ok(!!sec&&sec.getAttribute("data-state")==="ready"&&inView(sec),"watch settings panel is visible and ready"));' +
  'var interval=$$(\'[data-watch-field="intervalMinutes"]\'),cap=$$(\'[data-watch-field="maxPerRun"]\');out.push(ok(!!interval&&interval.value==="90"&&interval.min==="0"&&interval.max==="4320"&&!!cap&&cap.value==="2"&&cap.min==="1"&&cap.max==="99","watch rules expose interval minutes 0-4320 and per-run cap 1-99"));' +
  'var checks=$$all(".bn-settings-watch .bn-watch-check input[type=checkbox]");out.push(ok(checks.length===3&&checks.every(function(c){return c.checked}),"all three fixture folders are checked for scheduled polling"));' +
  'var run=$$(\'[data-watch-action="run"]\'),save=$$(\'[data-watch-action="save"]\');out.push(ok(!!run&&run.disabled===true&&!!save&&save.disabled===false,"run stays disabled until rules are saved and previewed while save is available"));' +
  `var grp=document.querySelector('[data-settings-section="account.watch"]'),txt=grp?grp.textContent:"";out.push(ok(!!grp&&txt.indexOf("0 为关")>=0&&txt.indexOf("1–4320")>=0&&txt.indexOf("最长 72 小时")>=0&&txt.indexOf("不受勾选限制")>=0&&txt.indexOf("不补历史")>=0,"watch group explains interval bounds, folder scope and first-run baseline"));` +
  'out.push(ok(txt.indexOf("每天")<0&&!$$(\'[data-watch-field="schedule"]\')&&!$$(\'[data-watch-field="time"]\'),"obsolete daily schedule fields are gone"));' +
  'return out;')

const PROBE_WATCH_PREVIEW_ARMED = P('var out=[];' + PROBE_SHELL +
  'var interval=$$(\'[data-watch-field="intervalMinutes"]\'),preview=$$(".bn-watch-preview"),status=$$(".bn-settings-watch ~ .bn-settings-status, .bn-settings-watch .bn-settings-status"),editorialStatus=$$(\'[data-watch-action="save"]\');' +
  'out.push(ok(!!interval&&interval.value==="120","edited interval of 120 minutes is reflected after save"));' +
  'out.push(ok(!!preview&&preview.textContent.indexOf("新增合计 2")>=0&&preview.textContent.indexOf("餐饮 · 新增 2")>=0,"saving rules refreshes a read-only preview before running"));' +
  'var run=$$(\'[data-watch-action="run"]\'),confirm=$$(\'.bn-settings-confirm[data-for="watch-run"]\');out.push(ok(!!run&&run.disabled===false&&!!confirm&&confirm.textContent.indexOf("确认手动立即运行")>=0&&confirm.textContent.indexOf("不受收藏夹勾选限制")>=0&&confirm.textContent.indexOf("不会开启定时轮询")>=0,"run opens an explicit manual-run confirmation that states its scope"));' +
  'var runText=$$all(\'.bn-settings-confirm[data-for="watch-run"] button\').map(function(b){return b.textContent.trim()});out.push(ok(runText.indexOf("立即手动运行")>=0&&runText.indexOf("取消")>=0&&!$$(".bn-watch-result"),"confirmation offers run and cancel and no result is claimed before confirmation"));' +
  'return out;')

const PROBE_EDITORIAL_AI = P('var out=[];' + PROBE_SHELL +
  'var a=$$(\'[data-ai-profile="assessment"]\'),s=$$(\'[data-ai-profile="synthesis"]\');out.push(ok(!!a&&a.hasAttribute("open")&&!!s&&s.hasAttribute("open")&&!!a.querySelector(".bn-ai-body")&&!!s.querySelector(".bn-ai-body"),"assessment and synthesis profiles both load and expand independently"));' +
  'function val(root,field){var el=root?root.querySelector(\'[data-ai-field="\'+field+\'"]\'):null;return el?(el.tagName==="SELECT"?(el.getAttribute("value")||""):el.value):""}' +
  'var am=a?a.querySelector(\'[data-ai-model-status]\'):null,sm=s?s.querySelector(\'[data-ai-model-status]\'):null;out.push(ok(!!am&&am.getAttribute("data-custom")==="true"&&val(a,"provider")==="magpie"&&val(a,"model")==="model-a","assessment model saved as custom magpie / model-a"));' +
  'out.push(ok(!!sm&&sm.getAttribute("data-custom")==="true"&&val(s,"provider")==="local"&&val(s,"model")==="plain","synthesis model independently saved as custom local / plain"));' +
  'var asum=$$(\'[data-ai-summary="assessment"]\'),ssum=$$(\'[data-ai-summary="synthesis"]\');out.push(ok(!!asum&&asum.textContent.indexOf("自定义 · model-a")>=0&&!!ssum&&ssum.textContent.indexOf("自定义 · plain")>=0&&asum.textContent.indexOf("plain")<0&&ssum.textContent.indexOf("model-a")<0,"summary badges keep the two model choices separate"));' +
  'var ap=$$all(\'[data-ai-profile="assessment"] .bn-ai-prompt\'),sp=$$all(\'[data-ai-profile="synthesis"] .bn-ai-prompt\');out.push(ok(ap.length===2&&sp.length===2,"each feature exposes its own system and user prompt pair"));' +
  'function promptState(root,field){var ta=root?root.querySelector(\'[data-ai-field="prompt-\'+field+\'"]\'):null;var row=ta?ta.closest(".bn-ai-prompt"):null;var badge=row?row.querySelector("[data-ai-prompt-badge]"):null;return {value:ta?ta.value:"",mode:ta?ta.getAttribute("data-ai-prompt-mode"):"",custom:badge?badge.getAttribute("data-custom"):"",notice:row?row.querySelector("[data-ai-prompt-notice]"):null};}' +
  'var aSys=promptState(a,"system"),aUsr=promptState(a,"user"),sSys=promptState(s,"system"),sUsr=promptState(s,"user");' +
  'out.push(ok(aSys.mode==="custom"&&aSys.custom==="true"&&aSys.value.indexOf("判断自定义系统模板")>=0&&aUsr.mode==="default"&&aUsr.custom==="false"&&aUsr.value.indexOf("ASSESS_USER_DEFAULT")>=0,"assessment system prompt saves custom while its user prompt stays default"));' +
  'out.push(ok(sUsr.mode==="custom"&&sUsr.custom==="true"&&sUsr.value.indexOf("成文自定义用户模板")>=0&&sSys.mode==="default"&&sSys.custom==="false"&&sSys.value.indexOf("SYNTH_SYSTEM_DEFAULT")>=0,"synthesis user prompt saves custom while its system prompt stays default"));' +
  'out.push(ok(aSys.value.indexOf("SYNTH_")<0&&sUsr.value.indexOf("ASSESS_")<0&&!!aSys.notice&&aSys.notice.textContent.indexOf("提示词已保存。")>=0&&!!sUsr.notice&&sUsr.notice.textContent.indexOf("提示词已保存。")>=0,"prompt saves stay feature-local and report success on their own row"));' +
  'var ar=$$(\'[data-ai-profile="assessment"] [data-ai-action="reset-prompt"]\'),sr=$$(\'[data-ai-profile="synthesis"] [data-ai-action="reset-prompt"]\');out.push(ok(!!ar&&ar.getAttribute("data-ai-prompt")==="system"&&!!sr&&sr.getAttribute("data-ai-prompt")==="user","only the custom prompt rows expose reset-to-default actions"));' +
  'return out;')


const PROBE_READ_OFF = P('var out=[];' + PROBE_SHELL +
  'out.push(ok(!!$$(".bn-rd-paper"),"note body still rendered"));' +
  'out.push(ok($$all(".bn-rd-proof").length===0,"no receipt card when default expand is off"));' +
  'out.push(ok($$all(".bn-rd-row.is-on").length===0,"no selected row when default expand is off"));' +
  'out.push(ok($$all(".bn-rd-tm").length>=3,"timecode buttons remain clickable"));' +
  PROBE_READ_HEADER +
  'return out;')

const PROBE_SIDE_WIDE_DRAG = P('var out=[];' +
  'var side=$$(".bn-side");var sw=w(side);' +
  'out.push(ok(sw>=500&&sw<=530,"dragged sidebar widened past the old 300px cap, got "+sw));' +
  'var app=$$(".bn-app");out.push(ok(!!app&&Math.abs(sw-524)<=1,"--bn-side-w follows the drag to ~524px, got "+sw));' +
  'var rz=$$(\'[data-rz="side"]\');out.push(ok(!!rz&&Number(rz.getAttribute("aria-valuenow"))===Math.round(sw),"resize handle reports aria-valuenow "+sw));' +
  'out.push(ok(!!rz&&Number(rz.getAttribute("aria-valuemax"))===1384,"aria-valuemax follows the live container minus the 56px handle reserve (1384), got "+(rz?rz.getAttribute("aria-valuemax"):"missing")));' +
  'var root=$$(".bn-root");out.push(ok(!!root&&root.getAttribute("data-focus-mode")==="narrow","a 524px sidebar puts the 916px main column into narrow mode, got "+(root?root.getAttribute("data-focus-mode"):"missing")));' +
  'out.push(ok(!!app&&app.scrollWidth<=app.clientWidth+1,"no horizontal overflow after wide drag"));' +
  'var top=$$(".bn-top");out.push(ok(!!top&&top.scrollWidth<=top.clientWidth+1,"topbar does not overflow after wide drag"));' +
  'var cl=$$(".bn-top-chat-t");out.push(ok(!!cl&&getComputedStyle(cl).display!=="none"&&w(cl)>5,"a tight reading toolbar keeps the full 收起对话 label"));' +
  PROBE_READ_HEADER +
  SIDEBAR_ROWS_CHECK +
  'return out;')

const PROBE_ADAPTIVE_NARROW = P('var out=[];' +
  'var root=$$(".bn-root");var mode=root?root.getAttribute("data-focus-mode"):"";' +
  'out.push(ok(mode==="narrow","520px sidebar leaves a narrow main column, got "+mode));' +
  'var side=$$(".bn-side");var sw=w(side);out.push(ok(sw>=500,"sidebar is allowed wider than the old 300px cap, got "+sw));' +
  'var app=$$(".bn-app");out.push(ok(!!app&&app.scrollWidth<=app.clientWidth+1,"no page overflow in narrow main"));' +
  'var top=$$(".bn-top");out.push(ok(!!top&&top.scrollWidth<=top.clientWidth+1,"topbar fits its narrow column"));' +
  'var cl=$$(".bn-top-chat-t");out.push(ok(!!cl&&getComputedStyle(cl).display!=="none","narrow toolbar keeps the chat toggle label"));' +
  'var bar=$$(".bn-s-bar");out.push(ok(!!bar&&bar.getAttribute("data-bar-wide")==="true","wide sidebar uses the wide toolbar layout"));' +
  SIDEBAR_ROWS_CHECK +
  'return out;')

const PROBE_ADAPTIVE_STACKED = P('var out=[];' +
  'var root=$$(".bn-root");var mode=root?root.getAttribute("data-focus-mode"):"";' +
  'out.push(ok(mode==="stacked","700px sidebar leaves a stacked main column, got "+mode));' +
  'var side=$$(".bn-side");var sw=w(side);out.push(ok(sw>=680,"sidebar keeps its chosen wide width, got "+sw));' +
  'var app=$$(".bn-app");out.push(ok(!!app&&app.scrollWidth<=app.clientWidth+1,"no horizontal overflow in stacked layout"));' +
  'var main=$$(".bn-main");out.push(ok(!!main&&main.scrollWidth<=main.clientWidth+1,"main does not overflow in stacked layout"));' +
  'var cells=$$all(".bn-rd-cell");var receipt=$$(".bn-rd-cell--receipt");if(cells.length){out.push(ok(!!receipt&&getComputedStyle(receipt).display!=="none","stacked shows the active receipt inline under its step"));out.push(ok(cells.filter(function(c){return c!==receipt}).every(function(c){return getComputedStyle(c).display==="none"}),"non-active margin marks are hidden in stacked layout"));}' +
  'var mb=$$(\'[data-tool="margin"]\');if(mb)out.push(ok(mb.offsetParent===null,"the margin toggle hides when stacked reading folds the margin"));' +
  'var cl=$$(".bn-top-chat-t");out.push(ok(!!cl&&getComputedStyle(cl).display!=="none","stacked keeps the chat toggle label visible"));' +
  'var bar=$$(".bn-s-bar");out.push(ok(!!bar&&bar.getAttribute("data-bar-wide")==="true","wide sidebar uses the wide toolbar layout"));' +
  SIDEBAR_ROWS_CHECK +
  'var top=$$(".bn-top");out.push(ok(!!top&&top.scrollWidth<=top.clientWidth+1,"topbar fits or wraps in stacked layout"));' +
  'return out;')

const PROBE_STRESS_280 = P('var out=[];' +
  'var root=$$(".bn-root");var mode=root?root.getAttribute("data-focus-mode"):"";' +
  'out.push(ok(mode==="stacked","280px main column is stacked, got "+mode));' +
  'var side=$$(".bn-side");var sw=w(side);out.push(ok(sw>=900&&sw<=920,"sidebar reaches the new 916px ceiling, got "+sw));' +
  'var main=$$(".bn-main");var mw=w(main);out.push(ok(Math.abs(mw-280)<=1.5,"main column keeps the halved 280px floor, got "+mw));' +
  'var app=$$(".bn-app");out.push(ok(!!app&&app.scrollWidth<=app.clientWidth+1,"no app overflow at 280px main"));' +
  'var top=$$(".bn-top");out.push(ok(!!top&&top.scrollWidth<=top.clientWidth+1,"topbar fits or wraps within the 280px main"));' +
  'var topH=top?h(top):0;out.push(ok(topH<260,"stacked topbar remains compact enough at 280px, height "+topH));' +
  'var buttons=$$all(".bn-top-actbar button").filter(function(b){var br=b.getBoundingClientRect();return br.width>0&&br.height>0});out.push(ok(buttons.length>0&&buttons.every(inView),"visible topbar controls stay inside the viewport at 280px, count="+buttons.length));' +
  'return out;')

// Same 280px stress geometry, plus the reading-only title visibility contract.
const PROBE_READ_STRESS_280 = P('var out=[];' +
  'var root=$$(".bn-root");var mode=root?root.getAttribute("data-focus-mode"):"";' +
  'out.push(ok(mode==="stacked","280px reading column is stacked, got "+mode));' +
  'var side=$$(".bn-side");var sw=w(side);out.push(ok(sw>=900&&sw<=920,"reading stress keeps the wide sidebar, got "+sw));' +
  'var main=$$(".bn-main");var mw=w(main);out.push(ok(Math.abs(mw-280)<=1.5,"reading main column keeps the 280px floor, got "+mw));' +
  'var app=$$(".bn-app");out.push(ok(!!app&&app.scrollWidth<=app.clientWidth+1,"no app overflow at 280px reading main"));' +
  'var top=$$(".bn-top");out.push(ok(!!top&&top.scrollWidth<=top.clientWidth+1,"reading topbar fits or wraps within its 280px main"));' +
  'var topH=top?h(top):0;out.push(ok(topH<260,"stacked reading topbar remains compact enough at 280px, height "+topH));' +
  'var buttons=$$all(".bn-top-actbar button").filter(function(b){var br=b.getBoundingClientRect();return br.width>0&&br.height>0});out.push(ok(buttons.length>0&&buttons.every(inView),"visible reading topbar controls stay inside the viewport at 280px, count="+buttons.length));' +
  PROBE_READ_HEADER +
  'return out;')

const PROBE_BOUNDARY_480 = P('var out=[];' +
  'var root=$$(".bn-root");out.push(ok(root&&root.getAttribute("data-main-mini")==="false","480px main uses regular stacked rules, not mini"));' +
  'var main=$$(".bn-main");var mw=w(main);out.push(ok(Math.abs(mw-480)<=1.5,"main is 480px at the boundary, got "+mw));' +
  'var app=$$(".bn-app");out.push(ok(!!app&&app.scrollWidth<=app.clientWidth+1,"no app overflow at the 480px boundary"));' +
  'var row=$$(".bn-lib-row");var title=$$(".bn-lib-t b");out.push(ok(!!row&&!!title&&w(title)>=90,"library title keeps a readable column, got "+(title?w(title):0)));' +
  'return out;')

const PROBE_NARROW_DRAWER = P('var out=[];' +
  'var drawer=$$(".bn-side-drawer");out.push(ok(!!drawer&&inView(drawer),"navigation drawer visible"));' +
  'out.push(ok(!!drawer&&Math.abs(w(drawer)-204)<=1,"drawer is 204px wide, got "+w(drawer)));' +
  'out.push(ok(!!drawer&&drawer.getAttribute("role")==="dialog"&&drawer.getAttribute("aria-modal")==="true","drawer is a modal dialog"));' +
  'out.push(ok(!!$$(".bn-side-scrim"),"drawer has a scrim"));' +
  'out.push(ok($$all(".bn-side-drawer .bn-s-tree-item").length===4,"drawer lists the library and three favourites, got "+$$all(".bn-side-drawer .bn-s-tree-item").length));' +
  'out.push(ok(!!$$(".bn-side-drawer .bn-s-import-hint")&&$$(".bn-side-drawer .bn-s-import-hint").textContent.indexOf("在对话里发链接即可导入")>=0,"drawer explains import instead of a fake button"));' +
  'return out;')

const PROBE_PALETTE = P('var out=[];' +
  'var pal=$$(".bn-palette");out.push(ok(!!pal&&inView(pal),"command palette visible"));' +
  'out.push(ok(!!$$(".bn-palette-backdrop"),"palette backdrop present"));' +
  'return out;')

const PROBE_PROJECT_MANAGER = P('var out=[];' +
  'var mgr=$$(".bn-project-manager");out.push(ok(!!mgr&&inView(mgr),"project manager visible"));' +
  'out.push(ok(!!mgr&&mgr.getAttribute("role")==="dialog","project manager is a dialog"));' +
  'var mr=mgr?mgr.getBoundingClientRect():null;out.push(ok(!!mr&&mr.top>=0&&mr.bottom<=window.innerHeight&&mr.left>=0&&mr.right<=window.innerWidth,"project manager lies fully inside the viewport"));' +
  'var groups=$$all(".bn-project-group");out.push(ok(groups.length===2,"project manager has two groups, got "+groups.length));' +
  'out.push(ok(!!$$(\'[data-project-group="sources"]\')&&!!$$(\'[data-project-group="collections"]\'),"sources and collections groups are present"));' +
  'out.push(ok(!!mgr&&mgr.textContent.indexOf("切换位置时原生对话")<0,"the stale binding promise is gone"));' +
  'out.push(ok($$all(".bn-project-mini").length===12,"reorder and hide actions remain for the non-pinned rows, got "+$$all(".bn-project-mini").length));' +
  'return out;')

const PROBE_RAIL_TREE = P('var out=[];' +
  "out.push(ok($$all('.bn-side nav.bn-s-nav').length===1,'one tree navigation, got '+$$all('.bn-side nav.bn-s-nav').length));" +
  "var root=$$('.bn-s-nav [data-nav=\"kb\"]');out.push(ok(!!root&&root.getAttribute('aria-current')==='page'&&root.textContent.indexOf('知库')>=0,'root row names 知库 and is current on kb'));" +
  "var src=$$('.bn-s-nav .bn-s-source[data-source=\"bilibili\"]');out.push(ok(!!src&&src.textContent.indexOf('B站笔记')>=0,'source row names B站笔记'));" +
  "var chev=$$('[data-rail-toggle=\"bilibili\"]');out.push(ok(!!chev&&chev.getAttribute('aria-expanded')==='true'&&chev.getAttribute('aria-controls')==='bn-rail-tree-bilibili','source starts expanded and controls its tree'));" +
  "var tree=$$('[data-rail-tree=\"bilibili\"]');out.push(ok(!!tree&&tree.getAttribute('id')==='bn-rail-tree-bilibili','tree carries the controlled id'));" +
  "var items=$$all('.bn-s-nav .bn-s-tree-item');out.push(ok(items.length===4,'library plus three favourites, got '+items.length));" +
  "var all=$$('.bn-s-tree-item[data-nav=\"library\"]');out.push(ok(!!all&&all.textContent.indexOf('笔记库')>=0,'library row present'));" +
  "var din=$$('.bn-s-tree-item[data-collection=\"fav_1\"]');out.push(ok(!!din&&din.textContent.indexOf('餐饮')>=0&&din.textContent.indexOf('1')>=0,'collection row shows its note count'));" +
  "out.push(ok($$all('.bn-s-folder').length===0,'legacy flat favourites are gone'));" +
  "out.push(ok($$all('.bn-s-note').length===0,'legacy recent notes list is gone'));" +
  "out.push(ok($$all('.bn-s-import-hint').length===1&&!$$('.bn-s-import'),'import is an explanation, not a button'));" +
  "out.push(ok($$all('.bn-top-crumb-link').length===0,'kb breadcrumb is a single current segment'));" +
  "var title=$$('.bn-top-crumb-title');out.push(ok(!!title&&title.textContent==='知库','kb title is 知库, got '+(title?title.textContent:'missing')));" +
  "return out;")

const PROBE_RAIL_COLLAPSED = P('var out=[];' +
  "out.push(ok(!$$('[data-rail-tree]')&&$$all('.bn-s-tree-item').length===0,'tree children are collapsed away'));" +
  "var chev=$$('[data-rail-toggle=\"bilibili\"]');out.push(ok(!!chev&&chev.getAttribute('aria-expanded')==='false','chevron reports aria-expanded=false'));" +
  "out.push(ok($$all('.bn-s-tree-item').length===0,'no collection rows while collapsed'));" +
  "var src=$$('.bn-s-nav .bn-s-source');out.push(ok(!!src&&src.getAttribute('title')==='B站笔记','source row keeps its name as title for the icon rail'));" +
  "return out;")

const PROBE_READ_COLLECTION = P('var out=[];' +
  "var links=$$all('.bn-top-crumb-link');out.push(ok(links.length===3&&links[0].getAttribute('data-crumb')==='kb'&&links[1].getAttribute('data-crumb-source')==='bilibili'&&links[2].getAttribute('data-crumb-collection')==='fav_1','reading breadcrumb is 知库 / B站笔记 / 餐饮, got '+links.length+' links'));" +
  "var ctitle=$$('.bn-top-crumb-title');out.push(ok(!!ctitle&&ctitle.textContent.indexOf('辣子鸡')>=0,'reading breadcrumb ends with the note title'));" +
  "var picked=$$('.bn-s-tree-item[data-collection=fav_1]');if(picked)out.push(ok(picked.className.indexOf('is-on')>=0,'rail marks the collection the note came from'));" +
  PROBE_READ_HEADER +
  "return out;")

const PROBE_MAIN_SHELL = P("var out=[];" +
  "var shell=$$('.bn-root.bn-shell');out.push(ok(!!shell&&shell.getAttribute('data-surface')==='main'&&shell.getAttribute('data-panel')==='zhiku','main shell carries surface=main and panel=zhiku'));" +
  "var ex=$$('.bn-top-exit');out.push(ok(!!ex&&ex.getAttribute('data-exit')==='true'&&ex.textContent.indexOf('关闭知库')>=0,'the main shell carries the real close Zhiku button'));" +
  "out.push(ok($$all('.bn-side').length===1,'the main shell renders one rail'));" +
  "var cs=shell?getComputedStyle(shell):null;out.push(ok(!!cs&&cs.paddingTop==='32px','main shell consumes --dsh-frame-top-clearance, got '+(cs?cs.paddingTop:'missing')));" +
  "out.push(ok(!!cs&&cs.paddingLeft==='12px','main shell consumes --dsh-frame-leading-clearance, got '+(cs?cs.paddingLeft:'missing')));" +
  "var top=$$('.bn-top');out.push(ok(!!top&&top.getBoundingClientRect().top>=32,'topbar sits below the frame clearance, top='+(top?Math.round(top.getBoundingClientRect().top):'missing')));" +
  "var app=$$('.bn-app');out.push(ok(!!app&&app.scrollWidth<=app.clientWidth+1,'app does not overflow'));" +
  "return out;")

const PROBE_MAIN_READ_FALLBACK = P("var out=[];" +
  "var pages=$$('.bn-pages');out.push(ok(!!pages&&pages.getAttribute('data-page')==='read','reader renders in the main panel'));" +
  "out.push(ok(!!$$('.bn-rd-paper'),'paper body rendered'));" +
  "out.push(ok($$all('.bn-rd-proof').length>=1,'receipt card rendered'));" +
  "out.push(ok($$all('.bn-top-seg .bn-seg-btn').length===4,'four read views available'));" +
  "var links=$$all('.bn-top-crumb-link');out.push(ok(links.length===3&&links[0].getAttribute('data-crumb')==='kb'&&links[1].getAttribute('data-crumb-source')==='bilibili'&&links[2].getAttribute('data-crumb-scope')==='all','fallback reader keeps 知库 / B站笔记 / 笔记库'));" +
  "var ex=$$('.bn-top-exit');out.push(ok(!!ex&&ex.getAttribute('data-exit')==='true'&&ex.textContent.indexOf('关闭知库')>=0,'fallback reader carries the real close Zhiku button'));" +
  "out.push(ok(!!$$('.bn-shell')&&$$('.bn-shell').getAttribute('data-page')==='read','the shell itself is on the read page'));" +
  "out.push(ok(!$$('.bn-state'),'no error or empty state shown'));" +
  "return out;")

const PROBE_KB_TITLE_LINK = P('var out=[];' +
  "var pages=$$('.bn-pages');out.push(ok(!!pages&&pages.getAttribute('data-page')==='read','clicking a note title enters the reader'));" +
  "var title=$$('.bn-rd-title');out.push(ok(!!title&&title.textContent.indexOf('辣子鸡')>=0,'the clicked note is the one shown in the paper'));" +
  "return out;")

const READ_UI = function (fixtures) {
  return {
    activeNoteId: fixtures.note.id,
    activeClaimId: fixtures.note.claims[1].id,
    activeAnchorId: fixtures.note.anchors[1].id,
    receiptOpen: true
  }
}

function countStressScenario(fixtures) {
  const note = fixtures.note
  const pending = note.claims.filter(function (claim) { return claim.unresolved })
  const extra = []
  for (let i = 0; i < 10; i++) {
    const base = pending[i % pending.length]
    extra.push(Object.assign({}, base, { id: 'claim_count_stress_' + i }))
  }
  note.claims = note.claims.concat(extra)
  note.quality = Object.assign({}, note.quality, { secondSource: { status: 'unavailable' } })
  return {}
}


// ---------------------------------------------------------------------------
// Evidence-first structured reading: original human subtitles first, named
// external pages and community replies folded into compact native cards.
// ---------------------------------------------------------------------------
function sourceCardsScenario(fixtures) {
  const note = fixtures.note
  note.id = 'note_source_cards_fixture'
  note.title = '水煮蛋：火候、时间与多来源对照'
  note.template = 'recipe'
  note.templateId = 'recipe'
  note.templateVersion = 'sha256:source-cards-browser-fixture'
  note.updatedAt = '2026-12-26T08:30:00.000Z'
  note.source = Object.assign({}, note.source, {
    bvid: 'BV1xx411c7mD',
    url: 'https://www.bilibili.com/video/BV1xx411c7mD',
    title: '水煮蛋：不同时间的蛋黄状态实测',
    owner: '家常厨房实验',
    durationSec: 305
  })
  note.claims = [
    { id: 'claim_1', text: '先等水完全烧开，再下入常温鸡蛋。', cite: [1], anchors: ['anchor_1'], references: ['ref_1'], unresolved: false, pendingReason: null },
    { id: 'claim_2', text: '水开后转中小火约七分钟，这是原片演示的做法。', cite: [2], anchors: ['anchor_2'], references: ['ref_3', 'ref_2', 'ref_1'], unresolved: false, pendingReason: null },
    { id: 'claim_3', text: '网页说全熟通常要十至十二分钟；这只是外部资料的另一个口径。', cite: [], anchors: [], references: ['ref_2'], unresolved: true, pendingReason: 'NO_SECOND_SOURCE' }
  ]
  note.anchors = [
    { id: 'anchor_1', start: 42, end: 49, kind: 'subtitle', sourceLevel: 'original', provenance: 'human', quote: '先把水烧到大开，再把常温的鸡蛋顺着锅边轻轻放进去。', sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?t=42' },
    { id: 'anchor_2', start: 133, end: 146, kind: 'subtitle', sourceLevel: 'original', provenance: 'human', quote: '水烧开后下鸡蛋，转中小火煮约七分钟，这个时间来蛋黄刚好。', sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?t=133' }
  ]
  note.references = [
    { id: 'ref_1', kind: 'comment', title: '', quote: '水开后煮八分钟更好剥壳。', sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD#reply-9', sourceLevel: 'community', provenance: 'unknown' },
    { id: 'ref_2', kind: 'external', title: '鸡蛋全熟时间指南：蛋黄、剥壳与水温', quote: '全熟水煮蛋通常需要十至十二分钟。', sourceUrl: 'https://example.org/guides/eggs/full-cook-time-guide?from=bilibili', sourceLevel: 'third_party', provenance: 'ai' },
    { id: 'ref_3', kind: 'external', title: '食品安全指南：鸡蛋彻底加热', quote: '蛋黄完全凝固通常表示蛋已经熟透。', sourceUrl: 'https://food.example.gov.cn/eggsafety/heat', sourceLevel: 'official', provenance: 'html' }
  ]
  note.templateData = {
    outcome: '同一批常温鸡蛋从沸水下锅，以原片演示的七分钟为主，对照评论区与网页给出的其他时间。',
    ingredients: [{ category: '主料', name: '常温鸡蛋', amount: '六枚', prep: '洗净，水开后下锅', claimId: 'claim_1' }],
    params: [{ label: '水煮时间', value: '原片演示约七分钟；其他来源说的八分钟、十至十二分钟保留对照' }],
    steps: [
      { n: 1, title: '水开再下蛋', text: '先把水烧到大开，再把常温鸡蛋顺着锅边轻轻放进去。', detail: '原片字幕把水开放在第一步，冷水下锅的时间不能直接套用。', claimId: 'claim_1' },
      { n: 2, title: '保持微沸约七分钟', text: '水开后转中小火，让水面保持微微沸腾，按原片演示计时约七分钟。', detail: '评论区有人八分钟更好剥壳，网页则给出十至十二分钟；时间不同，不折中成一个数字。', claimId: 'claim_2' },
      { n: 3, title: '其他口径只作旁证', text: '网页说全熟通常需要十至十二分钟，作为另一个口径保留。', detail: '这是外部网页的说法，和原片七分钟不一致；它尚未经过独立佐证，原文与链接留在这里备查。', claimId: 'claim_3' }
    ],
    summary: '水煮蛋这件事，先等水烧开再下锅，日常按原片演示的七分钟为主；评论区多煮的一分钟和网页给出的十至十二分钟属于不同来源，不替读者合并成一个数字，原文和原链接都收在每步的来源卡里。',
    cautions: [{ kind: 'pending', title: '外部时间与原片不一致', reason: '蛋的大小、从冰箱取出的温度和个人喜欢的蛋黄软硬都会影响时间。', claimId: 'claim_2' }],
    practice: { todo: [{ text: '按原片七分钟试煮一批，再逐分钟延长对比蛋白与蛋黄状态', done: false }], reviewDate: '2027-01-02' }
  }
  note.pending = [{ claimId: 'claim_3', text: note.claims[2].text, reason: 'NO_SECOND_SOURCE' }]
  note.divergence = []
  fixtures.summaries[0] = Object.assign({}, fixtures.summaries[0], {
    id: note.id, title: note.title, template: 'recipe', updatedAt: note.updatedAt, claimCount: 3, pendingCount: 1, divergenceCount: 0
  })
  return {}
}

const PROBE_SOURCE_CARDS = P(`
var out=[];
var paper=document.querySelector('.bn-rd-paper');
out.push(ok(!!paper,'structured recipe paper rendered'));
var traces=Array.prototype.slice.call(document.querySelectorAll('.bn-rd-src'));
out.push(ok(traces.length===4,'three steps plus the closing caution each carry one compact source trace, got '+traces.length));
var cards=Array.prototype.slice.call(document.querySelectorAll('details.bn-rd-src-more'));
out.push(ok(cards.length===4,'each trace keeps detailed evidence inside a native details card, got '+cards.length));
out.push(ok(cards.every(function(d){return !d.open&&d.textContent.trim().indexOf('来源卡')===0}),'all source cards start collapsed, showing only their compact label'));
var steps=Array.prototype.slice.call(document.querySelectorAll('.bn-rd-step-t'));
out.push(ok(steps.some(function(el){return el.textContent.indexOf('水开再下蛋')>=0})&&steps.some(function(el){return el.textContent.indexOf('保持微沸约七分钟')>=0}),'the three-step recipe prose renders in full'));
var summary=document.querySelector('.bn-rd-sec[data-section="summary"]');
out.push(ok(!!summary&&summary.textContent.indexOf('不替读者合并成一个数字')>=0,'the own-words closing summary renders below the steps'));
var cautionNote=document.querySelector('.bn-rd-cau-p');
out.push(ok(!!cautionNote&&cautionNote.textContent.indexOf('待核原因：蛋的大小、从冰箱取出的温度和个人喜欢的蛋黄软硬都会影响时间。')>=0,'a human-written pending explanation is shown verbatim instead of being replaced by generic copy: '+(cautionNote?cautionNote.textContent:'missing')));
function tr(id){return document.querySelector('.bn-rd-src[data-source-trace="'+id+'"]')}
var t1=tr('claim_1'),t2=tr('claim_2'),t3=tr('claim_3');
out.push(ok(!!t1&&!!t2&&!!t3,'all three step claims have a source trace container'));
function a(tr){return tr?tr.querySelector('a.bn-rd-src-main'):null}
var a1=a(t1),a2=a(t2),a3=a(t3);
out.push(ok(!!a1&&a1.getAttribute('href')==='https://www.bilibili.com/video/BV1xx411c7mD?t=42'&&a1.target==='_blank'&&a1.rel==='noopener noreferrer','first primary pill is a safe direct link to the original human subtitle at 00:42: '+(a1?a1.textContent:'missing')));
out.push(ok(!!a1&&a1.textContent.indexOf('主来源：原片 00:42')>=0,'first primary pill names the original source and time without repeating prose: '+(a1?a1.textContent:'missing')));
out.push(ok(!!a2&&a2.getAttribute('href')==='https://www.bilibili.com/video/BV1xx411c7mD?t=133'&&a2.textContent.indexOf('主来源：原片 02:13')>=0,'second primary pill prefers the original subtitle over official page, third-party page and comment: '+(a2?a2.textContent:'missing')));
out.push(ok(!!a3&&a3.getAttribute('href')==='https://example.org/guides/eggs/full-cook-time-guide?from=bilibili'&&a3.textContent.indexOf('主来源：鸡蛋全熟时间指南')>=0,'an external-only step names its actual page as primary and links to that page: '+(a3?a3.textContent:'missing')));
out.push(ok(a1&&a1.getAttribute('data-source-primary')==='anchor_1'&&a2&&a2.getAttribute('data-source-primary')==='anchor_2'&&a3&&a3.getAttribute('data-source-primary')==='ref_2','primary markers point to the actual evidence ids'));
out.push(ok(!Array.prototype.some.call(document.querySelectorAll('.bn-rd-src-main'),function(el){return el.textContent.indexOf('主来源：评论')>=0}),'a comment is never promoted into the primary slot'));
out.push(ok(t1.querySelector('summary').textContent.indexOf('来源卡 · 2')>=0&&t2.querySelector('summary').textContent.indexOf('来源卡 · 4')>=0&&t3.querySelector('summary').textContent.indexOf('来源卡 · 1')>=0,'each card announces how many sources it holds: '+(t1?t1.querySelector('summary').textContent:'')+' / '+(t2?t2.querySelector('summary').textContent:'')+' / '+(t3?t3.querySelector('summary').textContent:'')));
function inside(el,box,tol){var r=el.getBoundingClientRect();return r.left>=box.left-tol&&r.right<=box.right+tol&&r.width>0&&r.height>0}
var pr=paper.getBoundingClientRect();
out.push(ok(traces.every(function(el){return inside(el,pr,1)}),'collapsed source pills stay inside the paper content box'));
out.push(ok(traces.every(function(el){return el.scrollWidth<=el.clientWidth+1}),'collapsed source pills do not overflow their own line'));
var summaryLabels=Array.prototype.slice.call(document.querySelectorAll('.bn-rd-src-more>summary'));
out.push(ok(summaryLabels.every(function(el){var r=el.getBoundingClientRect();return r.width>=44&&r.height>=24}),'each 来源卡 toggle has a real, usable box of at least 44x24px'));
// Expand the second step (original + official + third-party + comment) and
// the external-only first-source card; native details is what the user clicks.
t2.querySelector('details').open=true;
t3.querySelector('details').open=true;
void document.body.offsetWidth;
var second=t2.querySelector('.bn-rd-src-card');
var third=t3.querySelector('.bn-rd-src-card');
out.push(ok(!!second&&!!third&&second.getBoundingClientRect().height>0&&third.getBoundingClientRect().height>0,'opened cards reveal their evidence bodies'));
var sr=second.getBoundingClientRect(),stw=t2.getBoundingClientRect();
out.push(ok(sr.width>=stw.width*0.68,'an opened multi-source card uses the trace row width instead of squeezing into a narrow side column: card '+Math.round(sr.width)+' / row '+Math.round(stw.width)));
out.push(ok(inside(second,pr,1)&&inside(third,pr,1),'opened evidence cards stay inside the paper horizontally'));
out.push(ok(second.scrollWidth<=second.clientWidth+1&&third.scrollWidth<=third.clientWidth+1,'opened evidence cards do not introduce horizontal overflow'));
var cardLinks=Array.prototype.slice.call(t2.querySelectorAll('.bn-ref-link')).concat(Array.prototype.slice.call(t3.querySelectorAll('.bn-ref-link')));
out.push(ok(cardLinks.length===5&&cardLinks.every(function(el){return el.textContent.indexOf('http')===0&&(el.getAttribute('href')===el.textContent)&&el.target==='_blank'&&el.rel==='noopener noreferrer'}),'opened cards expose raw URLs as safe clickable links with matching href: '+cardLinks.length+' links'));
var secondRect=second.getBoundingClientRect(),thirdRect=third.getBoundingClientRect();
out.push(ok(cardLinks.every(function(el){var r=el.getBoundingClientRect();return r.height>=24&&inside(el,second.contains(el)?secondRect:thirdRect,1)}),'opened raw URL links are at least 24px tall and stay inside their card: '+cardLinks.map(function(el){return el.getBoundingClientRect().height}).join(',')));
var ids=Array.prototype.map.call(second.querySelectorAll('[data-source-id]'),function(el){return el.getAttribute('data-source-id')});
out.push(ok(ids.join(',')==='anchor_2,ref_3,ref_2,ref_1','source order is original human subtitle > official page > third-party page > comment, got '+ids.join(',')));
var secondText=second.textContent.replace(/\\s+/g,' ');
var thirdText=third.textContent.replace(/\\s+/g,' ');
out.push(ok(secondText.indexOf('水烧开后下鸡蛋，转中小火煮约七分钟')>=0&&secondText.indexOf('食品安全指南：鸡蛋彻底加热')>=0&&secondText.indexOf('鸡蛋全熟时间指南：蛋黄、剥壳与水温')>=0&&secondText.indexOf('水开后煮八分钟更好剥壳')>=0,'opened card keeps each verbatim quote and full page title instead of anonymous “网络资料”: '+secondText.slice(0,180)));
out.push(ok(thirdText.indexOf('模型检索报告')>=0&&thirdText.indexOf('第三方长文')>=0,'model-reported external evidence is honestly labelled as a search report rather than treated as a fetched page: '+thirdText.slice(0,160)));
out.push(ok(second.querySelector('[data-source-id="ref_3"]').textContent.indexOf('官网')>=0||second.querySelector('[data-source-id="ref_3"]').textContent.indexOf('官方')>=0,'official page keeps its role label in the card'));
// Restore a quiet collapsed reading surface for the captured screenshot.
t2.querySelector('details').open=false;
t3.querySelector('details').open=false;
return out;`)



const PROBE_HOST_TIGHT_WIDE = P('var out=[];' +
  'var root=$$(".bn-root"),main=$$(".bn-main");' +
  'out.push(ok(!!root&&root.getAttribute("data-focus-mode")==="wide"&&root.getAttribute("data-top-tight")==="true"&&root.getAttribute("data-main-mini")==="false","1188px main is in the 1180-1199px top-tight-only band: mode="+(root?root.getAttribute("data-focus-mode"):"missing")+" tight="+(root?root.getAttribute("data-top-tight"):"missing")));' +
  'out.push(ok(!!main&&Math.abs(w(main)-1188)<=1.5,"squeezed reading main keeps the intended 1188px width, got "+(main?w(main):0)));' +
  PROBE_READ_HEADER +
  'return out;')

const PROBE_HOST_COOL = P('var out=[];' +
  PROBE_PAPER +
  'var root=$$(".bn-root");out.push(ok(!!root&&root.getAttribute("data-page")==="read","custom cool host renders the reading view"));' +
  'return out;')

const RECEIPT_FIT_CHECKS = [
  'var rfProof=$$(".bn-rd-proof"),rfHead=$$(".bn-rd-proof-head"),rfStamp=$$(".bn-rd-proof-stamp"),rfNo=$$(".bn-rd-proof-no"),rfK=$$(".bn-rd-proof-k");',
  'out.push(ok(!!rfProof&&!!rfHead&&!!rfStamp&&!!rfNo&&!!rfK,"receipt header with kicker, number and status badge is in the DOM for the fit check"));',
  'if(rfProof&&rfHead&&rfStamp&&rfNo&&rfK){',
  '  var rfRect=function(el){return el.getBoundingClientRect()};',
  '  var rfPR=rfRect(rfProof),rfHR=rfRect(rfHead),rfSR=rfRect(rfStamp),rfKR=rfRect(rfK),rfNR=rfRect(rfNo);',
  '  var rfPS=getComputedStyle(rfProof),rfCS=getComputedStyle(rfStamp),rfHS=getComputedStyle(rfHead);',
  '  var rfLeft=rfPR.left+parseFloat(rfPS.borderLeftWidth)+parseFloat(rfPS.paddingLeft),rfRight=rfPR.right-parseFloat(rfPS.borderRightWidth)-parseFloat(rfPS.paddingRight);',
  '  out.push(ok(rfSR.width>0&&rfSR.height>0&&rfCS.display!=="none"&&rfCS.visibility==="visible"&&Number(rfCS.opacity)===1,"receipt status badge is a real visible box: "+rfSR.width.toFixed(1)+"x"+rfSR.height.toFixed(1)+" label="+rfStamp.textContent));',
  '  out.push(ok(rfSR.left>=rfLeft-0.51&&rfSR.right<=rfRight+0.51&&inView(rfStamp),"receipt status badge stays inside the paper content box and viewport: badge="+Math.round(rfSR.left)+".."+Math.round(rfSR.right)+" content="+Math.round(rfLeft)+".."+Math.round(rfRight)+" label="+rfStamp.textContent));',
  '  out.push(ok(rfHS.flexWrap==="wrap"&&parseFloat(rfCS.flexShrink)>=1&&rfCS.whiteSpace==="normal"&&rfCS.overflowWrap==="anywhere","receipt header can wrap and badge can shrink and break long labels: wrap="+rfHS.flexWrap+" shrink="+rfCS.flexShrink+" white-space="+rfCS.whiteSpace+" overflow-wrap="+rfCS.overflowWrap));',
  '  out.push(ok(rfStamp.scrollWidth<=rfStamp.clientWidth+1,"receipt status badge has no clipped horizontal text: scroll="+rfStamp.scrollWidth+" client="+rfStamp.clientWidth));',
  '  out.push(ok(rfHead.scrollWidth<=rfHead.clientWidth+1&&rfProof.scrollWidth<=rfProof.clientWidth+1,"receipt header and paper do not overflow horizontally: head="+rfHead.scrollWidth+"/"+rfHead.clientWidth+" proof="+rfProof.scrollWidth+"/"+rfProof.clientWidth));',
  '  var rfOverlap=function(a,b){return a.left<b.right-0.51&&a.right>b.left+0.51&&a.top<b.bottom-0.51&&a.bottom>b.top+0.51};',
  '  out.push(ok(!rfOverlap(rfSR,rfKR)&&!rfOverlap(rfSR,rfNR)&&!rfOverlap(rfKR,rfNR),"receipt badge, number and kicker do not overlap: badge="+JSON.stringify([Math.round(rfSR.left),Math.round(rfSR.top),Math.round(rfSR.right),Math.round(rfSR.bottom)])+" kicker="+JSON.stringify([Math.round(rfKR.left),Math.round(rfKR.top),Math.round(rfKR.right),Math.round(rfKR.bottom)])+" number="+JSON.stringify([Math.round(rfNR.left),Math.round(rfNR.top),Math.round(rfNR.right),Math.round(rfNR.bottom)])));',
  '  var rfRange=document.createRange();rfRange.selectNodeContents(rfStamp);',
  '  var rfLines=Array.prototype.slice.call(rfRange.getClientRects()).filter(function(r){return r.width>0.5&&r.height>0.5});',
  '  var rfOut=rfLines.filter(function(r){return r.left<rfSR.left-0.51||r.right>rfSR.right+0.51||r.top<rfSR.top-0.51||r.bottom>rfSR.bottom+0.51||r.left<rfLeft-0.51||r.right>rfRight+0.51});',
  '  out.push(ok(rfLines.length>=1&&rfOut.length===0,"every rendered line of the receipt status label stays inside its pill and the paper: lines="+rfLines.length+" height="+rfSR.height.toFixed(1)+" label="+rfStamp.textContent));',
  '}',
  ''
].join('\n')
const PROBE_RECEIPT_FIT = P('var out=[];' + RECEIPT_FIT_CHECKS + 'return out;')
const RECEIPT_LONG_LABEL = '仅一处来源 · 等待第二独立来源交叉核验，长状态标签换行后仍须完整保留在回执内'
const PROBE_RECEIPT_LONG_STAMP = P('var out=[];' +
  'var rfOriginal=$$(".bn-rd-proof-stamp");out.push(ok(!!rfOriginal&&rfOriginal.textContent==="仅一处来源","single-source receipt starts with the real localized badge label"));' +
  'if(rfOriginal)rfOriginal.textContent=' + JSON.stringify(RECEIPT_LONG_LABEL) + ';' +
  RECEIPT_FIT_CHECKS +
  'var rfFinal=$$(".bn-rd-proof-stamp");out.push(ok(!!rfFinal&&rfFinal.textContent===' + JSON.stringify(RECEIPT_LONG_LABEL) + ',"the full long stress label is still present, not clipped or abbreviated in the DOM"));' +
  'return out;')

const PROBE_COUNT_STRESS = P('var out=[];' +
  PROBE_READ_HEADER +
  'var root=$$(".bn-root"),main=$$(".bn-main"),stats=$$(".bn-top-stats");' +
  'var mode=root?root.getAttribute("data-focus-mode"):"";out.push(ok(mode===(window.innerWidth>500?"narrow":"stacked"),"count stress at "+window.innerWidth+"px exercises "+(window.innerWidth>500?"narrow":"stacked/mini")+" mode, got "+mode));' +
  'var spans=stats?$$all(".bn-top-stats > span"):[];out.push(ok(spans.length===4,"verified + single + pending + conflict all render in the count stress fixture, got "+spans.length));' +
  'var txt=function(sel){var el=stats?stats.querySelector(sel):null;return el?el.textContent.replace(/\\s+/g," ").trim():"missing"};' +
  'var warmOk=txt(".is-ok").slice(-1)==="0"&&txt(".is-single").indexOf("仅一处来源 3")>=0&&txt(".is-wait").slice(-2)==="12"&&txt(".is-conf").slice(-1)==="1";' +
  'out.push(ok(warmOk,"multi-digit pending and optional single-source counts stay untruncated: "+txt(".is-ok")+" / "+txt(".is-single")+" / "+txt(".is-wait")+" / "+txt(".is-conf")));' +
  'var rects=spans.map(function(el){var r=el.getBoundingClientRect();return {l:Math.round(r.left),t:Math.round(r.top),r:Math.round(r.right),b:Math.round(r.bottom),text:el.textContent.trim()}});' +
  'out.push(ok(spans.every(function(el){var r=el.getBoundingClientRect();return r.top>=0&&r.bottom<=window.innerHeight&&r.left>=(main?main.getBoundingClientRect().left:0)-0.51&&r.right<=(main?main.getBoundingClientRect().right:window.innerWidth)+0.51}),"all four count items use real boxes within main/columns: "+JSON.stringify(rects)));' +
  RECEIPT_FIT_CHECKS +
  'return out;')

const PROBE_ACCOUNT_SWITCHED = P(`var out=[];
var sel=document.querySelector('[data-account-switcher-select]');
out.push(ok(!!sel&&sel.getAttribute('data-active-value')==='20002','switcher select tracks switched account 20002, value='+(sel&&sel.getAttribute('data-active-value'))));
var opts=sel?sel.querySelectorAll('option'):[];
out.push(ok(opts.length===3,'three saved accounts listed, got '+opts.length));
var signedOutOpt=Array.prototype.some.call(opts,function(o){return o.textContent.indexOf('已退出')>=0});
out.push(ok(signedOutOpt,'signed-out saved account marked in option labels'));
var ident=document.querySelector('.bn-account-ident');
out.push(ok(!!ident&&ident.textContent.indexOf('森哥二号')>=0,'identity card shows new account name'));
var side=document.querySelector('.bn-side');
out.push(ok(!!side,'sidebar rendered'));
if(window.innerWidth>1180){out.push(ok(side.textContent.indexOf('笔记软件')>=0&&side.textContent.indexOf('餐饮')<0,'left workspace sidebar folders follow account switch: '+side.textContent.slice(0,120)))}
var addBtn=Array.prototype.find.call(document.querySelectorAll('.bn-account-actions button'),function(b){return b.textContent.trim()==='登录新账号'});
out.push(ok(!!addBtn,'add-account button is labelled 登录新账号 to separate it from saved-account switcher'));
var j0=document.querySelector('[data-settings-jump="account"]');
out.push(ok(!!j0&&j0.textContent.indexOf('账号登录与操作')>=0,'jump chip 1 matches target section title 账号登录与操作'));
var lo=document.querySelector('[data-account-action="logout"]'),rm=document.querySelector('[data-account-action="remove"]');
out.push(ok(!!lo&&!!rm&&lo.getBoundingClientRect().width>0&&rm.getBoundingClientRect().width>0,'logout and remove account buttons visible'));
return out;`)

const PROBE_ACCOUNT_LOGOUT_CONFIRM = P(`var out=[];
var box=document.querySelector('.bn-account-confirm[data-for="logout"]');
out.push(ok(!!box,'logout inline confirmation rendered'));
var tgt=box?box.querySelector('[data-confirm-target]'):null;
out.push(ok(!!tgt&&tgt.textContent.indexOf('演示用户')>=0,'logout confirmation explicitly names current account'));
var st=document.querySelector('.bn-account-state');
out.push(ok(!!st&&st.getAttribute('data-on')==='true','account still signed in after cancelling once'));
var btn=document.querySelector('[data-account-confirm="logout"]');
out.push(ok(!!btn&&!btn.disabled&&btn.getBoundingClientRect().right<=window.innerWidth+1&&btn.getBoundingClientRect().left>=-1,'confirm logout button enabled and inside viewport'));
return out;`)

const PROBE_ACCOUNT_LOGOUT_DONE = P(`var out=[];
var st=document.querySelector('.bn-account-state');
out.push(ok(!!st&&st.getAttribute('data-on')==='false','account status badge switched to signed out'));
var sel=document.querySelector('[data-account-switcher-select]');
var opts=sel?sel.querySelectorAll('option'):[];
var acctOpts=Array.prototype.filter.call(opts,function(o){return o.value!==''});out.push(ok(!!sel&&acctOpts.length===3,'saved account metadata list preserved after logout, account options='+acctOpts.length));
var aOpt=Array.prototype.filter.call(opts,function(o){return o.value==='10001'})[0];
out.push(ok(!!aOpt&&aOpt.textContent.indexOf('已退出')>=0,'logged-out account option marked as signed out'));
var rm=document.querySelector('[data-account-action="remove"]');
out.push(ok(!!rm&&!rm.disabled,'remove account remains available after logout'));
return out;`)

const PROBE_ACCT_CLEAN_PANEL = P(`var out=[];
var p=document.querySelector('[data-cleanup-panel="true"]');
out.push(ok(!!p,'local cleanup panel rendered'));
var r=p?p.getBoundingClientRect():null;
out.push(ok(!!r&&r.left>=-1&&r.right<=window.innerWidth+1,'cleanup panel inside viewport horizontally'));
var sel=document.querySelector('[data-cleanup-owner]');
out.push(ok(!!sel&&p.getAttribute('data-target-mid')==='20002','cleanup panel targets owner 20002'));
var fc=document.querySelector('[data-cleanup-folder="fav_201"]');
out.push(ok(!!fc&&fc.checked===true,'selected folder checkbox checked'));
var nc=document.querySelector('[data-cleanup-note="note_second_a"]');
out.push(ok(!!nc&&nc.checked===true&&nc.disabled===true,'note inside selected folder checked and covered'));
var rv=document.querySelector('[data-cleanup-review]');
out.push(ok(!!rv&&!rv.disabled,'review button enabled after selection'));
return out;`)

const PROBE_ACCT_CLEAN_CONFIRM = P(`var out=[];
var box=document.querySelector('[data-cleanup-confirm="true"]');
out.push(ok(!!box,'final local cleanup confirm rendered'));
var tgt=box?box.querySelector('[data-cleanup-confirm-target]'):null;
out.push(ok(!!tgt&&tgt.textContent.indexOf('200***02')>=0,'confirm target names masked mid 200***02'));
var b=document.querySelector('[data-cleanup-confirm-btn]');
out.push(ok(!!b&&!b.disabled&&b.getBoundingClientRect().right<=window.innerWidth+1&&b.getBoundingClientRect().left>=-1,'confirm remove local files button enabled and inside viewport'));
return out;`)

const PROBE_ACCT_CLEAN_AFTER_REMOVE = P(`var out=[];
var p=document.querySelector('[data-cleanup-panel="true"]');
out.push(ok(!!p&&p.getAttribute('data-target-mid')==='20002','cleanup panel auto-opened targeting removed account 20002'));
var rv=document.querySelector('[data-cleanup-review]');
out.push(ok(!!rv&&rv.disabled===true,'review button stays disabled (nothing auto-selected after account removal)'));
var fcs=Array.prototype.slice.call(document.querySelectorAll('[data-cleanup-folder]'));
out.push(ok(fcs.length===2&&fcs.every(function(el){return !el.checked}),'all removable folders listed and unchecked by default'));
return out;`)

const PROBE_ACCT_CLEAN_ACTIVE_WARN = P(`var out=[];
var w=document.querySelector('[data-cleanup-current-warn="true"]');
out.push(ok(!!w&&w.textContent.indexOf('正在使用中')>=0,'active account warning visible when current account selected'));
return out;`)

const PROBE_ACCOUNT_REMOVE_CONFIRM = P(`var out=[];
var box=document.querySelector('.bn-account-confirm[data-for="remove"]');
out.push(ok(!!box,'remove inline confirmation rendered'));
var sel=document.querySelector('[data-remove-target]');
out.push(ok(!!sel&&sel.querySelectorAll('option').length===3,'remove target select lists all three saved accounts'));
out.push(ok(!!sel&&sel.getAttribute('value')==='20002','remove defaults to non-current account 20002, got '+(sel&&sel.getAttribute('value'))));
var st=document.querySelector('.bn-account-state');
out.push(ok(!!st&&st.getAttribute('data-on')==='true','account still signed in before confirming remove'));
var btn=document.querySelector('[data-account-confirm="remove"]');
out.push(ok(!!btn&&!btn.disabled&&btn.getBoundingClientRect().right<=window.innerWidth+1&&btn.getBoundingClientRect().left>=-1,'confirm remove button enabled and inside viewport'));
return out;`)

const PROBE_ACCOUNT_REMOVE_INACTIVE = P(`var out=[];
var sel=document.querySelector('[data-account-switcher-select]');
var opts=sel?sel.querySelectorAll('option'):[];
var hasB=Array.prototype.some.call(opts,function(o){return o.value==='20002'});
out.push(ok(!!sel&&opts.length===2&&!hasB,'removed account dropped from dropdown, options='+opts.length));
out.push(ok(!!sel&&sel.getAttribute('data-active-value')==='10001','switcher stays on original active account'));
var ident=document.querySelector('.bn-account-ident');
out.push(ok(!!ident&&ident.textContent.indexOf('演示用户')>=0,'active account identity unchanged'));
if(window.innerWidth>1180){var side=document.querySelector('.bn-side');out.push(ok(!!side&&side.textContent.indexOf('餐饮')>=0,'active account workspace folders unchanged'))}
return out;`)

const PROBE_WATCH_SELECT_NONE_SAVED = P(`var out=[];
var sec=document.querySelector('[data-settings-section="account.watch"]');
var body=document.getElementById('bn-set-body-account-watch');
out.push(ok(!!sec&&sec.getAttribute('data-open')==='true'&&!!body&&!body.hasAttribute('hidden')&&body.getBoundingClientRect().height>0,'watch group opened via quick-jump and visible'));
var m=document.querySelector('[data-watch-select-all="true"]');
out.push(ok(!!m&&!m.checked&&m.getAttribute('data-indeterminate')==='false','master checkbox unchecked after select-none + save'));
 var boxes=Array.prototype.slice.call(document.querySelectorAll('[data-watch-folder]'));
 out.push(ok(boxes.length===3&&boxes.every(function(b){return !b.checked}),'all 3 folder checkboxes unchecked after save round-trip'));
 out.push(ok(!document.querySelector('[data-watch-bulk-dirty]'),'no unsaved dirty badge after save'));
 var notice=document.querySelector('[data-watch-notice="true"]');
 out.push(ok(!!notice&&notice.getBoundingClientRect().height>0&&notice.textContent.indexOf('勾选已保存')>=0,'auto-save shows persisted acknowledgement'));
 out.push(ok(!!sec&&sec.textContent.indexOf('手动立即运行预览')>=0&&sec.textContent.indexOf('不受上方勾选限制')>=0,'preview explicitly labelled manual run ignoring folder ticks'));
var jw=document.querySelector('[data-settings-jump="account.watch"]');
out.push(ok(!!jw&&jw.getAttribute('data-active')==='true','clicked watch jump chip marked active'));
return out;`)

const PROBE_WATCH_INDETERMINATE = P(`var out=[];
var m=document.querySelector('[data-watch-select-all="true"]');
out.push(ok(!!m&&!m.checked&&m.getAttribute('data-indeterminate')==='true','master checkbox reports indeterminate state'));
 var boxes=Array.prototype.slice.call(document.querySelectorAll('[data-watch-folder]'));
 var on=boxes.filter(function(b){return b.checked}).length;
 out.push(ok(boxes.length===3&&on===1,'exactly 1 of 3 folder boxes ticked, got '+on));
 out.push(ok(!document.querySelector('[data-watch-bulk-dirty]'),'tick changes are saved immediately, so no unsaved badge is shown'));
 out.push(ok(!document.querySelector('[data-watch-selection-saving]'),'no in-flight saving marker is left after the auto-save settles'));
 var notice=document.querySelector('[data-watch-notice="true"]');
 out.push(ok(!!notice&&notice.getBoundingClientRect().height>0&&notice.textContent.indexOf('勾选已保存')>=0,'saved acknowledgement replaces the old dirty badge'));
 return out;`)

export const PAGES = [
  {
    name: 'reading',
    label: '阅读默认正文 + 选中结论证据卡（宽/窄容器）',
    theme: 'light',
    viewports: ['1440x900', '1280x800', '1024x768', '900x800'],
    ui: READ_UI,
    bodySelectors: ['.bn-rd-title', '.bn-rd-step-t', '.bn-rd-outcome-text', '.bn-rd-cau-p', '.bn-rd-proof-quote'],
    expect: ['bn-rd-proof', 'bn-rd-paper', 'bn-rd-mark', 'bn-tool-btn', 'bn-rd-paper'],
    expectText: ['辣子鸡', '步骤', '注意事项', '本句证据', '收起证据栏'],
    probe: PROBE_READ
  },
  {
    name: 'reading-source-cards',
    label: '证据优先的阅读页：水煮蛋三步正文、收束总结、主来源直达胶囊与原链接来源卡（桌面/移动）',
    theme: 'light',
    viewports: ['1440x900', '1024x768', '390x800'],
    scenario: sourceCardsScenario,
    ui: function (fixtures) { return { activeNoteId: fixtures.note.id, activeClaimId: 'claim_2', activeAnchorId: 'anchor_2', receiptOpen: true } },
    bodySelectors: ['.bn-rd-title', '.bn-rd-step-t', '.bn-rd-step-x', '.bn-rd-sec[data-section="summary"] .bn-rd-para', '.bn-rd-cau-p'],
    expect: ['bn-rd-paper', 'bn-rd-src-main', 'bn-rd-src-more', 'data-source-trace="claim_2"', 'data-source-primary="anchor_2"'],
    expectText: ['水煮蛋：火候、时间与多来源对照', '水开再下蛋', '保持微沸约七分钟', '来源卡 · 4', '来源卡 · 1', '收束总结', '不替读者合并成一个数字', '外部时间与原片不一致'],
    probe: PROBE_SOURCE_CARDS
  },
  {
    name: 'reading-source-cards-dark',
    label: '证据优先阅读页的暗色宿主令牌：主来源胶囊、展开来源卡、原文链接与收束总结仍清晰',
    theme: 'dark',
    viewports: ['1440x900'],
    scenario: sourceCardsScenario,
    ui: function (fixtures) { return { activeNoteId: fixtures.note.id, activeClaimId: 'claim_2', activeAnchorId: 'anchor_2', receiptOpen: true } },
    bodySelectors: ['.bn-rd-title', '.bn-rd-step-t', '.bn-rd-step-x', '.bn-rd-sec[data-section="summary"] .bn-rd-para', '.bn-rd-cau-p'],
    expect: ['bn-rd-paper', 'bn-rd-src-main', 'bn-rd-src-more', 'data-source-trace="claim_2"', 'data-source-primary="anchor_2"'],
    expectText: ['水煮蛋：火候、时间与多来源对照', '水开再下蛋', '保持微沸约七分钟', '来源卡 · 4', '来源卡 · 1', '收束总结', '不替读者合并成一个数字', '蛋的大小、从冰箱取出的温度和个人喜欢的蛋黄软硬都会影响时间'],
    probe: PROBE_SOURCE_CARDS
  },
  {
    name: 'reading-dark',
    label: '阅读默认正文（宿主暗色令牌）',
    theme: 'dark',
    viewports: ['1440x900'],
    ui: READ_UI,
    bodySelectors: ['.bn-rd-title', '.bn-rd-step-t', '.bn-rd-proof-quote'],
    expect: ['bn-rd-proof', 'bn-rd-paper'],
    expectText: ['辣子鸡'],
    probe: PROBE_READ
  },
  {
    name: 'reading-host-cool',
    label: '自定义冷色宿主：暖洗仍尊重宿主底色，不输出固定米色',
    theme: 'host-cool',
    viewports: ['1440x900'],
    ui: READ_UI,
    bodySelectors: ['.bn-rd-title', '.bn-rd-step-t'],
    expect: ['bn-rd-paper', 'bn-top-stats'],
    expectText: ['辣子鸡'],
    probe: PROBE_HOST_COOL
  },
  {
    name: 'reading-host-tightwide',
    label: '真实挤窄类型：1188px 正文仍 wide 但 topTight，两行顶栏统计完整可见',
    theme: 'light',
    viewports: ['1440x900'],
    ui: function (fixtures) { return Object.assign({}, READ_UI(fixtures), { sideWidth: 252 }) },
    bodySelectors: ['.bn-rd-title', '.bn-rd-step-t'],
    expect: ['bn-rd-paper', 'bn-rd-proof', 'bn-top-exit'],
    expectText: ['辣子鸡', '正文', '视频', '证据', '网页存档'],
    probe: PROBE_HOST_TIGHT_WIDE
  },
  {
    name: 'reading-count-stress',
    label: '多位数、单源统计与回执徽章：已核0/仅一处来源3/待核12/冲突1 与单源徽章在 narrow/390px 均完整留在纸面内',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    scenario: countStressScenario,
    ui: function (fixtures) { return Object.assign({}, READ_UI(fixtures), { sideWidth: 376, receiptOpen: true }) },
    bodySelectors: ['.bn-rd-title', '.bn-rd-step-t', '.bn-rd-proof-stamp'],
    expect: ['bn-rd-paper', 'bn-top-stats', 'bn-rd-proof', 'bn-rd-proof-stamp'],
    expectText: ['辣子鸡', '已核 0', '仅一处来源 3', '待核 12', '冲突 1', '仅一处来源'],
    probe: PROBE_COUNT_STRESS
  },
  {
    name: 'reading-receipt-long-stamp',
    label: '窄主区回执：单源徽章换成超长说明后自动换行，文字与原编号都留在纸面内',
    theme: 'light',
    viewports: ['1440x900'],
    scenario: countStressScenario,
    ui: function (fixtures) { return Object.assign({}, READ_UI(fixtures), { sideWidth: 376, receiptOpen: true }) },
    bodySelectors: ['.bn-rd-title', '.bn-rd-proof-stamp'],
    expect: ['bn-rd-paper', 'bn-rd-proof', 'bn-rd-proof-stamp'],
    expectText: ['辣子鸡', '仅一处来源', '待核 12'],
    probe: PROBE_RECEIPT_LONG_STAMP
  },
  {
    name: 'reading-margin-closed',
    label: '证据栏整栏收起：正文变宽、选中态保留',
    theme: 'light',
    viewports: ['1440x900'],
    ui: READ_UI,
    bodySelectors: ['.bn-rd-title', '.bn-rd-step-t'],
    steps: ['collapseMargin'],
    expect: ['bn-rd-paper is-margin-off'],
    expectAbsent: ['bn-rd-cell', 'bn-rd-proof'],
    expectText: ['展开证据栏'],
    probe: PROBE_MARGIN_CLOSED
  },
  {
    name: 'reading-side-collapsed',
    label: '左栏收起为 64px 图标轨',
    theme: 'light',
    viewports: ['1440x900'],
    ui: READ_UI,
    bodySelectors: ['.bn-rd-title'],
    steps: ['toggleSide'],
    expect: ['bn-side is-collapsed'],
    probe: PROBE_SIDE_COLLAPSED
  },
  {
    name: 'reading-side-drag',
    label: '拖拽左栏边缘改宽（204 → ~274）',
    theme: 'light',
    viewports: ['1440x900'],
    ui: READ_UI,
    bodySelectors: ['.bn-rd-title'],
    steps: ['dragSide'],
    expect: [],
    probe: PROBE_SIDE_DRAGGED
  },
  {
    name: 'reading-chat-drag',
    label: '原生对话栏拖拽（300–460，CSS 变量 --bn-chat-w）',
    theme: 'light',
    render: 'overlay',
    viewports: ['1440x900'],
    ui: READ_UI,
    bodySelectors: ['.bn-rd-title'],
    steps: ['dragChat'],
    expect: ['bn-top-exit'],
    probe: PROBE_CHAT_DRAGGED
  },
  {
    name: 'reading-video',
    label: '视频视图：同秒证据（占位放映窗）',
    theme: 'light',
    viewports: ['1440x900'],
    ui: READ_UI,
    steps: ['openVideo'],
    expect: ['bn-vd-screen', 'bn-vd-evi'],
    expectText: ['原片回放', '同秒字幕', '在对话里追问'],
    probe: PROBE_VIDEO
  },
  {
    name: 'reading-evidence',
    label: '证据视图：证据明细',
    theme: 'light',
    viewports: ['1440x900'],
    ui: READ_UI,
    steps: ['openEvidence'],
    expect: ['bn-ev-paper', 'bn-ev-group'],
    expectText: ['证据明细', '核对结论', '原声字幕'],
    probe: PROBE_EVIDENCE
  },
  {
    name: 'reading-web-empty',
    label: '网页存档视图：无快照时的诚实空态 + 抓取网页存档',
    theme: 'light',
    viewports: ['1440x900'],
    ui: READ_UI,
    steps: ['openWeb', 'refreshWeb'],
    expect: ['bn-web-empty', 'bn-web-paper'],
    expectText: ['还没有网页存档', '暂无快照', '抓取失败'],
    probe: PROBE_WEB_EMPTY
  },
  {
    name: 'reading-default-off',
    label: '默认展开关闭：打开笔记不选中、不展开证据卡',
    theme: 'light',
    scenario: { receiptDefaultOpen: false },
    viewports: ['1440x900'],
    ui: function (fixtures) { return { activeNoteId: fixtures.note.id, receiptDefaultOpen: false } },
    bodySelectors: ['.bn-rd-title', '.bn-rd-step-t'],
    expect: ['bn-rd-paper', 'bn-rd-tm'],
    expectAbsent: ['bn-rd-proof', 'bn-rd-row is-on'],
    probe: PROBE_READ_OFF
  },
  {
    name: 'reading-empty',
    label: '空态：还没有笔记',
    theme: 'light',
    viewports: ['1440x900'],
    scenario: { empty: true },
    ui: function () { return { activeNoteId: null, activeClaimId: null, activeAnchorId: null, receiptOpen: false } },
    expect: ['bn-state'],
    expectText: ['还没有可读的笔记'],
    probe: P('var out=[];' + PROBE_SHELL + 'out.push(ok(!!$$(".bn-state"),"empty state rendered"));return out;')
  },
  {
    name: 'reading-error',
    label: '失败态：宿主接口读不到',
    theme: 'light',
    viewports: ['1440x900'],
    scenario: { error: true },
    ui: function () { return { activeNoteId: null, activeClaimId: null, activeAnchorId: null, receiptOpen: false } },
    expect: ['bn-state'],
    expectText: ['未能读取知库数据'],
    probe: P('var out=[];' + PROBE_SHELL + 'out.push(ok(!!$$(".bn-state"),"error state rendered"));return out;')
  },
  {
    name: 'kb',
    label: '知识库页：目录 + 待核/最近',
    theme: 'light',
    viewports: ['1440x900', '1024x768', '900x800'],
    steps: ['openKb'],
    expect: ['bn-pg-kb', 'bn-kb-parent', 'bn-kb-child'],
    expectText: ['知库', 'B站笔记', '餐饮', '待核与冲突', '最近笔记'],
    probe: PROBE_KB
  },
  {
    name: 'kb-dark',
    label: '知识库页（宿主暗色令牌）',
    theme: 'dark',
    viewports: ['1440x900'],
    steps: ['openKb'],
    expect: ['bn-pg-kb', 'bn-kb-parent'],
    expectText: ['知库'],
    probe: PROBE_KB
  },
  {
    name: 'kb-title-link',
    label: '聚合页待核/最近笔记：点标题直接打开同一篇笔记',
    theme: 'light',
    viewports: ['1440x900'],
    steps: ['openKb', 'openKbTitle'],
    expect: ['bn-rd-paper', 'bn-pages', 'data-page="read"'],
    expectAbsent: ['bn-state'],
    probe: PROBE_KB_TITLE_LINK
  },
  {
    name: 'library',
    label: '笔记库页：全部笔记 + 三态筛选',
    theme: 'light',
    viewports: ['1440x900', '900x800'],
    steps: ['openLibrary'],
    expect: ['bn-pg-lib', 'bn-lib-row', 'bn-lib-tag'],
    expectText: ['笔记库', '全部', '待核', '冲突', '辣子鸡'],
    probe: PROBE_LIBRARY
  },
  {
    name: 'library-collection',
    label: '笔记库页：点收藏夹进入筛选',
    theme: 'light',
    viewports: ['1440x900'],
    steps: ['chooseCollection'],
    expect: ['bn-pg-lib', 'bn-lib-folder-note', 'bn-lib-row'],
    expectText: ['收藏夹：餐饮', '看全部'],
    probe: PROBE_LIBRARY_COLLECTION
  },
  {
    name: 'library-error-retry',
    label: '笔记库页：收藏夹索引读取失败时给出可点的原地重试',
    theme: 'light',
    viewports: ['1440x900', '900x800'],
    scenario: { collectionError: true },
    ui: function () { return { page: 'library', libraryCollectionId: 'fav_1' } },
    expect: ['bn-pg-lib', 'data-lib-retry="true"'],
    expectText: ['笔记库读取失败', '重试'],
    probe: P('var out=[];' + PROBE_SHELL +
      'var retry=$$(\'[data-lib-retry="true"]\');out.push(ok(!!retry&&retry.disabled===false&&retry.textContent.indexOf("重试")>=0,"retry button shown and enabled"));' +
      'var block=$$(".bn-lib-empty-block");out.push(ok(!!block&&block.scrollWidth<=block.clientWidth+1,"error block fits its column"));' +
      'var lib=$$(".bn-pg-lib");out.push(ok(!!lib&&lib.scrollWidth<=lib.clientWidth+1,"library error state does not overflow"));' +
      'var txt=lib?lib.textContent:"";out.push(ok(txt.indexOf("收藏夹：餐饮")>=0&&txt.indexOf("fav_1")<0,"collection title replaces raw id in error state"));' +
      'out.push(ok(txt.indexOf("0 篇笔记")<0&&txt.indexOf("— 篇笔记")<0,"failure hides the heading count entirely"));' +
      'out.push(ok(!!$$(".bn-pg-lib .bn-state.bn-pg-state")&&txt.indexOf("原数据不会因此丢失")>=0,"failure uses the full state block with a recovery hint"));' +
      'return out;')
  },
  {
    name: 'rail-tree',
    label: '左栏一棵树：知库 / B站笔记（可折叠）/ 笔记库 + 收藏夹 / 模板 / 设置',
    theme: 'light',
    viewports: ['1440x900'],
    steps: ['openKb'],
    expect: ['bn-s-root', 'bn-s-source', 'bn-s-chev', 'data-rail-toggle="bilibili"', 'bn-s-tree-item', 'bn-s-import-hint', 'data-rail-tree="bilibili"', 'aria-expanded="true"'],
    expectAbsent: ['bn-s-folder', 'bn-s-note'],
    expectText: ['知库', 'B站笔记', '笔记库', '餐饮', '在对话里发链接即可导入'],
    probe: PROBE_RAIL_TREE
  },
  {
    name: 'rail-collapsed',
    label: '左栏来源树折叠：chevron 只负责折叠，aria-expanded 同步为 false',
    theme: 'light',
    viewports: ['1440x900'],
    steps: ['openKb', 'toggleRail'],
    expect: ['aria-expanded="false"'],
    expectAbsent: ['data-rail-tree="bilibili"'],
    probe: PROBE_RAIL_COLLAPSED
  },
  {
    name: 'reading-collection-crumb',
    label: '阅读页四段面包屑：知库 / B站笔记 / 餐饮 / 笔记标题',
    theme: 'light',
    viewports: ['1440x900', '900x800'],
    ui: function (fixtures) {
      return Object.assign({}, READ_UI(fixtures), { readOrigin: { page: 'library', libraryCollectionId: 'fav_1', libraryFilter: 'all' } })
    },
    bodySelectors: ['.bn-rd-title'],
    expect: ['data-crumb-collection="fav_1"'],
    expectText: ['知库', 'B站笔记', '餐饮'],
    probe: PROBE_READ_COLLECTION
  },
  {
    name: 'main-kb',
    label: 'main 形态页面壳：知库聚合页（A-3 宿主留白）',
    theme: 'light',
    render: 'main',
    viewports: ['1440x900', '900x800'],
    frameCss: ':root{--dsh-frame-top-clearance:32px;--dsh-frame-leading-clearance:12px}',
    steps: ['openKb'],
    expect: ['bn-shell', 'data-surface="main"', 'data-panel="zhiku"', 'bn-pg-kb', 'bn-kb-parent', 'bn-kb-child', 'bn-top-exit'],
    expectText: ['知库', 'B站笔记', '餐饮', '待核与冲突', '最近笔记', '关闭知库'],
    probe: PROBE_MAIN_SHELL
  },
  {
    name: 'main-library',
    label: 'main 形态页面壳：笔记库页（A-3 宿主留白）',
    theme: 'light',
    render: 'main',
    viewports: ['1440x900', '900x800'],
    frameCss: ':root{--dsh-frame-top-clearance:32px;--dsh-frame-leading-clearance:12px}',
    steps: ['openLibrary'],
    expect: ['bn-shell', 'data-surface="main"', 'bn-pg-lib', 'bn-lib-row', 'bn-top-exit'],
    expectText: ['笔记库', '全部', '辣子鸡', '关闭知库'],
    probe: PROBE_MAIN_SHELL
  },
  {
    name: 'main-library-open-note',
    label: 'main 形态就地阅读：点笔记渲染阅读页，不偷偷打开对话，不白屏不报错',
    theme: 'light',
    render: 'main',
    viewports: ['1440x900'],
    frameCss: ':root{--dsh-frame-top-clearance:32px;--dsh-frame-leading-clearance:12px}',
    steps: ['openLibrary', 'openFirstNote'],
    expectHostCalls: [],
    expect: ['bn-shell', 'bn-rd-paper', 'bn-rd-proof', 'bn-top-seg', 'bn-pages', 'bn-top-exit'],
    expectAbsent: ['bn-state'],
    expectText: ['知库', 'B站笔记', '笔记库', '辣子鸡', '正文', '视频', '证据', '网页存档', '关闭知库'],
    probe: PROBE_MAIN_READ_FALLBACK
  },
  {
    name: 'main-chat-collapsed',
    label: 'main 壳：对话折叠时右上角提供展开对话，左下角是自适应按钮条',
    theme: 'light',
    scenario: { chatDefaultOpen: false },
    render: 'main',
    chat: true,
    viewports: ['1440x900'],
    frameCss: ':root{--dsh-frame-top-clearance:32px;--dsh-frame-leading-clearance:12px}',
    ui: function () { return { page: 'kb', chatDefaultOpen: false } },
    expect: ['bn-top-chat', 'data-top="toggle-chat"', 'aria-expanded="false"', 'bn-s-bar', 'data-side-bar="true"', 'data-bar-action="fold"', 'data-bar-action="search"', 'bn-top-exit'],
    expectAbsent: ['bn-s-fold'],
    expectText: ['展开对话', '收起侧栏', '关闭知库'],
    probe: PROBE_MAIN_SHELL
  },
  {
    name: 'reading-chat-expanded',
    label: '浮层形态：右上角提供收起对话，按钮状态与对话展开一致',
    theme: 'light',
    chat: true,
    viewports: ['1440x900'],
    ui: READ_UI,
    expect: ['bn-top-chat', 'data-top="toggle-chat"', 'aria-expanded="true"', 'bn-s-bar', 'data-side-bar="true"'],
    expectText: ['收起对话', '辣子鸡'],
    probe: PROBE_READ
  },
  {
    name: 'templates',
    label: '模板页：五套模板卡 + 新建',
    theme: 'light',
    viewports: ['1440x900', '900x800'],
    steps: ['openTemplates'],
    expect: ['bn-pg-tpl', 'bn-tpl-card', 'bn-tpl-ghost'],
    expectText: ['做法型', '拆解型', '评测型', '康奈尔式', '时间轴型', '新建模板', '编辑'],
    probe: PROBE_TEMPLATES
  },
  {
    name: 'template-editor',
    label: '模板编辑器（可读写模态）',
    theme: 'light',
    viewports: ['1440x900'],
    steps: ['openTemplates', 'openTemplateEditor'],
    modal: '.bn-pg-modal',
    expect: ['bn-pg-modal', 'role="dialog"', 'bn-tpl-editor'],
    expectText: ['模板编辑器', '编辑后保存会写入', '文件位置：templates/recipe.json', '保存模板', '关闭'],
    probe: PROBE_TEMPLATE_EDITOR
  },
  {
    name: 'settings',
    label: '设置页：账号优先分组顺序（写入在轮询前）+ 独立自动同步 + 新轮询规则 + 单次确认授权未开启状态',
    theme: 'light',
    viewports: ['1440x900', '900x800', '390x800'],
    steps: ['openSettings'],
    expect: ['bn-pg-settings', 'bn-set-sec', 'bn-setting-row', 'data-write-card="action"', 'data-write-card="family"'],
    expectText: ['打开笔记时默认展开证据卡', '网页存档', '保存原片备份', '原片备份清晰度', '查看日志 / 撤销', '全部收起', '自动同步收藏夹：已关闭', '账号写入授权未开启', '只需确认一次'],
    probe: PROBE_SETTINGS
  },  {
    name: 'settings-off',
    label: '设置页：关闭默认展开开关',
    theme: 'light',
    viewports: ['1440x900'],
    steps: ['openSettings', 'toggleReceiptDefault'],
    expect: ['bn-pg-settings'],
    probe: PROBE_SETTINGS_OFF
  },
  {
    name: 'settings-account-signed-out',
    label: '设置页（未登录）：账号登录卡置顶，登录说明与主按钮直接可见，账号工具保持收起',
    theme: 'light',
    viewports: ['1440x900', '900x800', '390x800'],
    scenario: { accountSignedOut: true },
    steps: ['openSettings'],
    expect: ['bn-pg-settings', 'bn-account'],
    expectAbsent: ['data-account-tools="true"'],
    expectText: ['账号登录与操作', '未连接', '登录 B站账号', '收藏夹与视频写入'],
    probe: PROBE_ACCOUNT_SIGNED_OUT
  },
  {
    name: 'settings-account-cookie',
    label: '设置页：账号登录置顶 → 切换账号 → Cookie 导入，保存/清除/取消三个动作完整可见',
    theme: 'light',
    viewports: ['1440x900', '900x800', '390x800'],
    steps: ['openSettings', 'openAccountLogin', 'chooseCookieLogin'],
    expect: ['bn-account-login', 'type="password"'],
    expectText: ['B站 Cookie', '保存 Cookie', '清除 Cookie', '取消'],
    probe: PROBE_ACCOUNT_COOKIE
  },
  {
    name: 'settings-account-writes',
    label: '设置页：授权有效时 12 张动作卡 + 关系分组共 13 张写入卡默认折叠，13 个动作、关注/分组/稍后再看分区与批量 composer 完整挂载',
    theme: 'light',
    viewports: ['1440x900', '900x800'],
    scenario: { accountWritesOn: true },
    steps: ['openSettings', 'expandAccountTools'],
    expect: ['bn-account-write', 'data-write-grant="active"', 'data-grant-writable="true"', 'data-write-card="action"', 'data-write-card="family"', 'data-write-toggle-button="folder-create"', 'data-write-toggle-button="relations"', 'data-write-toggle-button="batch"', 'data-account-write-button="follow"', 'data-account-write-button="unfollow"', 'data-account-write-button="toview-remove"', 'data-batch-action="submit"', 'aria-expanded="false"'],
    expectText: ['收藏夹与视频写入', '新建收藏夹', '收藏视频到收藏夹', '移动视频到其他收藏夹', '重命名收藏夹', '删除收藏夹', '关注、分组与稍后再看', '关注 UP 主', '取消关注', '新建关注分组', '重命名关注分组', '删除关注分组', '把 UP 主移到另一个关注分组', '稍后再看', '加入稍后再看', '移出稍后再看', '批量写入（多个对象）', '批量不是事务', '刷新结果'],
    probe: PROBE_ACCOUNT_WRITES
  },  {
    name: 'settings-account-write-gate-off',
    label: '设置页写入默认门控：单次确认授权关闭时说明原因并提供去开启，14 个写提交按钮与 25 个表单控件保持禁用',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    steps: ['openSettings', 'expandAccountTools'],
    expect: ['bn-account-gate', 'data-action="open-write-gate"', 'data-action="open-write-journal"', 'data-write-grant="inactive"', 'data-write-toggle-button="folder-create"'],
    expectText: ['账号写入授权尚未开启', '确认一次', '去开启', '查看日志 / 撤销', '刷新结果'],
    probe: PROBE_ACCOUNT_WRITE_GATE
  },  {
    name: 'settings-account-write-gate-target',
    label: '设置页写入默认门控：点去开启只导航并暴露真实单次确认入口，不跳过确认，写入仍禁用',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    steps: ['openSettings', 'expandAccountTools', 'openWriteGate'],
    expect: ['bn-account-gate', 'data-setting="gate-accountWrites"', 'data-write-grant="inactive"'],
    expectAbsent: ['data-write-grant="active"', 'data-write-grant="confirm"'],
    probe: PROBE_ACCOUNT_WRITE_GATE_TARGET
  },  {
    name: 'settings-account-write-confirm',
    label: '设置页：展开新建收藏夹卡后直接执行，不出现逐笔确认，成功回执紧跟按钮并处于当前视口',
    theme: 'light',
    viewports: ['1440x900', '900x800'],
    scenario: { accountWritesOn: true },
    steps: ['openSettings', 'expandAccountTools', 'expandFolderCreateCard', 'fillFolderCreateName', 'armCreateFolder'],
    expect: ['data-write-status="succeeded"', '收藏夹「周末下厨」已创建。'],
    expectAbsent: ['data-write-kind="create"', '将立即在 B站创建收藏夹'],
    expectText: ['收藏夹「周末下厨」已创建。'],
    probe: PROBE_ACCOUNT_WRITE_CONFIRM
  },  {
    name: 'settings-account-grant-first',
    label: '设置页单次确认授权：点开关只弹出一次确认，写明完整范围、风险与生命周期，确认前不开启写入',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    steps: ['openSettings', 'expandAccountTools', 'clickGrantSwitch'],
    expect: ['data-write-grant="confirm"', 'data-action="enable-write-grant"', 'data-action="cancel-write-grant"', 'data-grant-scope="true"', 'data-grant-confirm-account="true"', 'aria-checked="false"'],
    expectAbsent: ['data-write-grant="active"', 'data-action="revoke-write-grant"', 'data-action="begin-write-grant"', 'data-action="confirm-write-grant"'],
    expectText: ['确认开启账号写入授权', '确认并开启', '授权不会过期', '批量不是事务', '13 个动作', '演***（mid 100***01）'],
    probe: PROBE_ACCOUNT_GRANT_CONFIRM
  },  {
    name: 'settings-account-grant-active',
    label: '设置页单次确认授权：确认一次后立即生效并显示已开启；13 动作全覆盖、开关翻转、写入控件解锁且无逐笔确认',
    theme: 'light',
    viewports: ['1440x900', '900x800'],
    steps: ['openSettings', 'expandAccountTools', 'clickGrantSwitch', 'enableWriteGrant'],
    expect: ['data-write-grant="active"', 'data-grant-writable="true"', 'data-action="revoke-write-grant"', 'aria-checked="true"', 'data-grant-confirmed-at="true"'],
    expectAbsent: ['data-write-grant="confirm"', 'data-write-grant="inactive"', 'data-write-kind="create"', 'data-action="enable-write-grant"'],
    expectText: ['已开启 · 账号写入授权', '已开启账号写入授权。', '不再逐笔确认', '关闭账号写入授权', '授权编号', '确认时间'],
    probe: PROBE_ACCOUNT_GRANT_ACTIVE
  },  {
    name: 'settings-account-grant-revoked',
    label: '设置页单次确认授权：撤销后立即关闭写入、说明已撤销原因并重新禁用写提交按钮与表单',
    theme: 'light',
    viewports: ['1440x900'],
    steps: ['openSettings', 'expandAccountTools', 'clickGrantSwitch', 'enableWriteGrant', 'revokeWriteGrant'],
    expect: ['data-write-grant="inactive"', 'data-action="open-write-gate"', 'aria-checked="false"', 'data-grant-reason="user_revoked"'],
    expectAbsent: ['data-write-grant="active"', 'data-write-grant="confirm"', 'data-action="revoke-write-grant"'],
    expectText: ['账号写入授权未开启', '账号写入授权已关闭并立即撤销；尚未发送的队列项已取消。', '账号写入授权尚未开启', '已撤销：你手动关闭了账号写入授权。需要重新开启并确认一次。'],
    probe: PROBE_ACCOUNT_GRANT_REVOKED
  },  {
    name: 'settings-account-autosync',
    label: '设置页独立自动同步：填 15 分钟保存后显示已开启、下次时间与独立于手动同步的说明',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    steps: ['openSettings', 'fillAutoSync15', 'saveAutoSync'],
    expect: ['data-auto-sync="true"', 'data-enabled="true"', 'data-auto-sync-details="true"', 'data-auto-sync-notice="true"', 'data-auto-sync-next="true"'],
    expectText: ['自动同步收藏夹：已开启，每 15 分钟', '自动同步设置已保存。', '立即同步收藏夹', '保存自动同步设置'],
    probe: PROBE_ACCOUNT_AUTOSYNC
  },
  {
    name: 'settings-account-batch',
    label: '设置页批量 composer：展开关系分组与批量卡，选择目标与两个视频后显示准确计数，提交前无回执',
    theme: 'light',
    viewports: ['1440x900', '900x800'],
    scenario: { accountWritesOn: true },
    steps: ['openSettings', 'expandAccountTools', 'expandRelations', 'expandBatchCard', 'selectBatchTargetFav3', 'checkBatchVideos'],
    expect: ['data-write-batch="true"', 'data-batch-field="fav-video"', 'data-batch-selected="true"', 'data-batch-action="submit"'],
    expectAbsent: ['data-batch-results="true"', 'data-batch-stopped="true"'],
    expectText: ['批量写入（多个对象）', '已选 2 项，将收藏到「NAS 相关」。', '批量执行 2 项', '批量不是事务'],
    probe: PROBE_ACCOUNT_BATCH_READY
  },  {
    name: 'settings-account-batch-submit',
    label: '设置页批量 composer：展开后提交，逐项成功回执显示且成功对象从待提交集合移除',
    theme: 'light',
    viewports: ['1440x900'],
    scenario: { accountWritesOn: true },
    steps: ['openSettings', 'expandAccountTools', 'expandRelations', 'expandBatchCard', 'selectBatchTargetFav3', 'checkBatchVideos', 'submitBatch'],
    expect: ['data-batch-results="true"', 'data-batch-tone="ok"', 'data-batch-status="succeeded"'],
    expectText: ['批量写入完成：2 项成功，共 2 项。', '01 · fav-add · 辣子鸡', '02 · fav-add · 重复的视频', '已选 0 项'],
    probe: PROBE_ACCOUNT_BATCH_DONE
  },  {
    name: 'settings-watch-rules',
    label: '设置页轮询新规则：分钟间隔 0–4320、单轮 1–99 上限、每夹勾选范围与预览前禁止立即运行',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    steps: ['openSettings', 'expandAccountWatch'],
    expect: ['data-watch-field="intervalMinutes"', 'data-watch-field="maxPerRun"', 'data-watch-scope-hint="true"', 'data-watch-interval-hint="true"', 'data-watch-manual-hint="true"'],
    expectAbsent: ['data-watch-field="schedule"', 'data-watch-field="time"'],
    expectText: ['单轮上限（篇）', '1–4320', '最长 72 小时', '不受勾选限制', '不补历史'],
    probe: PROBE_WATCH_RULES
  },
  {
    name: 'settings-watch-preview-armed',
    label: '设置页轮询新流程：保存规则后刷新只读预览，点立即运行先弹出手动运行确认而非直接执行',
    theme: 'light',
    viewports: ['1440x900'],
    steps: ['openSettings', 'expandAccountWatch', 'fillWatchInterval120', 'saveWatchRules', 'armWatchRun'],
    expect: ['bn-watch-preview', 'data-for="watch-run"', 'data-watch-action="run"'],
    expectAbsent: ['bn-watch-result'],
    expectText: ['确认手动立即运行', '立即手动运行', '新增合计 2', '不会开启定时轮询'],
    probe: PROBE_WATCH_PREVIEW_ARMED
  },
  {
    name: 'settings-account-switcher',
    label: '设置页多账号：下拉切换到第二账号后身份与左侧工作区收藏夹同步切换',
    theme: 'light',
    viewports: ['1440x900', '900x800', '390x800'],
    scenario: { multiAccount: true },
    steps: ['openSettings', 'switchAccountToSecond', 'verifySwitchApiCalled'],
    expect: ['data-account-switcher="true"', 'data-account-action="logout"', 'data-account-action="remove"'],
    expectText: ['森哥二号', '退出账号', '清除账号'],
    probe: PROBE_ACCOUNT_SWITCHED
  },
  {
    name: 'settings-account-login-with-switcher',
    label: '设置页多账号：打开登录新账号面板时已保存账号下拉仍常驻且位于上方',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    scenario: { multiAccount: true },
    steps: ['openSettings', 'openAccountLogin'],
    expect: ['data-account-switcher="true"', 'data-account-switcher-select', 'bn-account-login'],
    probe: P(`var out=[];
var sw=document.querySelector('[data-account-switcher-select]');
var tabs=document.querySelector('.bn-account-login-tabs');
out.push(ok(!!sw&&sw.getBoundingClientRect().height>0,'saved account switcher visible while login panel open'));
out.push(ok(!!sw&&!!tabs&&sw.getBoundingClientRect().top<tabs.getBoundingClientRect().top,'saved account switcher placed above login tabs'));
var opts=sw?sw.querySelectorAll('option'):[];
out.push(ok(opts.length===3,'all three saved accounts still selectable during login'));
return out;`)
  },
  {
    name: 'settings-account-logout-confirm',
    label: '设置页退出账号：先取消一次不发请求再打开二次确认，写明撤销写授权且不删本地笔记',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    scenario: { multiAccount: true },
    steps: ['openSettings', 'armLogout', 'cancelLogout', 'verifyNoLogoutApiCalled', 'armLogout'],
    expect: ['data-for="logout"', 'data-account-confirm="logout"'],
    expectText: ['确认退出当前 B 站账号', '撤销账号写入授权', '不会删除'],
    probe: PROBE_ACCOUNT_LOGOUT_CONFIRM
  },
  {
    name: 'settings-account-logout-done',
    label: '设置页退出账号：确认后回到未登录入口、该账号标记已退出且保留在列表',
    theme: 'light',
    viewports: ['1440x900'],
    scenario: { multiAccount: true },
    steps: ['openSettings', 'armLogout', 'confirmLogout', 'verifyLogoutApiCalledOnce'],
    expect: ['data-account-switcher="true"'],
    expectText: ['已退出 B 站账号', '登录 B站账号'],
    expectAbsent: ['data-for="logout"'],
    probe: PROBE_ACCOUNT_LOGOUT_DONE
  },
  {
    name: 'settings-account-remove-confirm',
    label: '设置页清除账号：确认面板提供目标账号下拉并写明不删本地笔记',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    scenario: { multiAccount: true },
    steps: ['openSettings', 'armRemove'],
    expect: ['data-for="remove"', 'data-remove-target="true"', 'data-account-confirm="remove"'],
    expectText: ['确认清除已保存账号', '要清除的账号', '本地已生成的笔记', '永远不会被删除'],
    probe: PROBE_ACCOUNT_REMOVE_CONFIRM
  },
  {
    name: 'settings-account-remove-inactive',
    label: '设置页清除账号：选择非当前账号清除后从下拉移除，当前登录与当前工作区文件夹不变',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    scenario: { multiAccount: true },
    steps: ['openSettings', 'armRemove', 'chooseRemoveTargetSecond', 'confirmRemove', 'verifyRemoveApiPayload'],
    expect: ['data-account-switcher="true"'],
    expectText: ['已清除账号 200***02'],
    expectAbsent: ['森哥二号'],
    probe: PROBE_ACCOUNT_REMOVE_INACTIVE
  },
  {
    name: 'settings-account-cleanup-panel',
    label: '设置页清理本地文件：选定归属账号与收藏夹文件夹，内部笔记自动计入且默认不自动删',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    scenario: { multiAccount: true },
    steps: ['openSettings', 'openLocalCleanup', 'chooseCleanupOwnerSecond', 'tickCleanupFolder201', 'verifyNoCleanupRemoveYet'],
    expect: ['data-cleanup-panel="true"', 'data-cleanup-folder="fav_201"', 'data-cleanup-review="true"'],
    expectText: ['移除账号本地文件', '收藏夹文件夹', '单独笔记文件', '随文件夹移除'],
    probe: PROBE_ACCT_CLEAN_PANEL
  },
  {
    name: 'settings-account-cleanup-confirm',
    label: '设置页清理本地文件：二次确认写明回收站可恢复、目录删除与非当前账号无额外警示',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    scenario: { multiAccount: true },
    steps: ['openSettings', 'openLocalCleanup', 'chooseCleanupOwnerSecond', 'tickCleanupFolder201', 'armCleanupReview', 'verifyNoCleanupRemoveYet'],
    expect: ['data-cleanup-confirm="true"', 'data-cleanup-confirm-btn="true"'],
    expectText: ['确认移除所选本地文件', '回收站', '200***02'],
    expectAbsent: ['data-cleanup-current-warn'],
    probe: PROBE_ACCT_CLEAN_CONFIRM
  },
  {
    name: 'settings-account-cleanup-after-remove',
    label: '设置页清除账号后：自动展开本地文件清理并预选被清除账号，默认零勾选不自动删文件',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    scenario: { multiAccount: true },
    steps: ['openSettings', 'armRemove', 'chooseRemoveTargetSecond', 'confirmRemove', 'verifyRemoveApiPayload', 'verifyCleanupAutoOpenedClean'],
    expect: ['data-cleanup-panel="true"', 'data-target-mid="20002"'],
    expectText: ['移除账号本地文件', '已不在账号列表'],
    probe: PROBE_ACCT_CLEAN_AFTER_REMOVE
  },
  {
    name: 'settings-account-cleanup-active-warn',
    label: '设置页清理本地文件：手动选回当前使用账号时出现当前使用中额外警示',
    theme: 'light',
    viewports: ['1440x900'],
    scenario: { multiAccount: true },
    steps: ['openSettings', 'openLocalCleanup', 'chooseCleanupOwnerFirst', 'tickCleanupFolderFirst', 'armCleanupReview'],
    expect: ['data-cleanup-current-warn="true"'],
    expectText: ['当前正在使用中'],
    probe: PROBE_ACCT_CLEAN_ACTIVE_WARN
  },
  {
    name: 'settings-account-cleanup-done',
    label: '设置页清理本地文件：确认后发送正确参数并展示回收站与目录清理回执',
    theme: 'light',
    viewports: ['1440x900'],
    scenario: { multiAccount: true },
    steps: ['openSettings', 'openLocalCleanup', 'chooseCleanupOwnerSecond', 'tickCleanupFolder201', 'armCleanupReview', 'confirmCleanupRemove', 'verifyCleanupRemoveApiPayload'],
    expect: ['data-cleanup-result="ok"'],
    expectText: ['已移除', '回收站'],
  },
  {
    name: 'settings-watch-select-none-saved',
    label: '设置页轮询全选/全不选：跳轮询组点全不选即自动保存，全部未勾且干净',
    theme: 'light',
    viewports: ['1440x900'],
    steps: ['openSettings', 'jumpToWatch', 'watchSelectNone', 'verifyWatchSavedAllFalse'],
    expect: ['data-watch-bulkbar="true"', 'data-watch-select-all="true"', 'data-watch-notice="true"'],
    expectText: ['全选/全不选', '已选 0 / 3'],
    probe: PROBE_WATCH_SELECT_NONE_SAVED
  },
  {
    name: 'settings-watch-select-indeterminate',
    label: '设置页轮询全选/全不选：部分勾选时主复选框呈半选态，勾选即自动保存且不显示未保存脏标记',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    steps: ['openSettings', 'jumpToWatch', 'watchSelectNone', 'watchTickFirstRow'],
    expect: ['data-watch-bulkbar="true"', 'data-watch-select-all="true"', 'data-watch-notice="true"'],
    expectText: ['全选/全不选', '已选 1 / 3'],
    probe: PROBE_WATCH_INDETERMINATE
  },
  {
    name: 'settings-editorial-ai',
    label: '设置页判断/成文独立 AI：各自保存不同模型与自定义提示词，互不串写，默认项保持默认',
    theme: 'light',
    viewports: ['1440x900'],
    steps: ['openSettings', 'expandEditorial', 'openAiAssessment', 'openAiSynthesis', 'chooseAssessmentProviderMagpie', 'saveAssessmentModel', 'chooseSynthesisProviderLocal', 'saveSynthesisModel', 'editAssessmentSystemPrompt', 'fillAssessmentSystemPrompt', 'saveAssessmentSystemPrompt', 'editSynthesisUserPrompt', 'fillSynthesisUserPrompt', 'saveSynthesisUserPrompt'],
    expect: ['data-ai-profile="assessment"', 'data-ai-profile="synthesis"', 'data-ai-model-status="true"', 'data-custom="true"', 'data-ai-prompt-notice="system"', 'data-ai-prompt-notice="user"', 'data-ai-action="reset-prompt"'],
    expectText: ['自定义 · model-a', '自定义 · plain', '判断自定义系统模板', '成文自定义用户模板', '提示词已保存。'],
    probe: PROBE_EDITORIAL_AI
  },
  {
    name: 'settings-runtime',
    label: '设置页批处理并发与备用模型：展开并发输入与两行备用模型下拉，窄屏不横向溢出',
    theme: 'light',
    viewports: ['1440x900', '900x800', '390x800'],
    steps: ['openSettings', 'expandEditorial', 'openRuntimeCard', 'addRuntimeFallback', 'addRuntimeFallback'],
    expect: ['data-editorial-runtime="true"', 'data-fallback-row="0"', 'data-fallback-row="1"', 'data-setting="runtimeConcurrency"'],
    probe: P("var out=[];" + 'var d=document.querySelector(\'[data-editorial-runtime]\');out.push(ok(!!d&&d.hasAttribute(\'open\'),\'runtime details card is expanded\'));' + 'var ci=d?d.querySelector(\'input[data-setting]\'):null;out.push(ok(!!ci,\'concurrency input rendered\'));' + 'var rows=d?d.querySelectorAll(\'[data-fallback-row]\'):[];out.push(ok(rows.length===2,\'two fallback rows rendered, got \'+rows.length));' + 'var fits=true;var heightsOk=true;for(var i=0;i<rows.length;i++){var rr=rows[i].getBoundingClientRect();var sels=rows[i].querySelectorAll(\'select\');if(sels.length!==3)fits=false;for(var j=0;j<sels.length;j++){var sr=sels[j].getBoundingClientRect();if(sr.width<20||sr.right>rr.right+2||sr.left<rr.left-2)fits=false;if(sr.height<24)heightsOk=false;}}' + 'out.push(ok(fits,\'three selects per row fit inside card width without overflow\'));out.push(ok(heightsOk,\'all fallback selects are at least 24px tall\'));' + 'return out;')
  },
  {
    name: 'settings-note-making-gate',
    label: '设置页：做笔记许可开关位于「笔记操作 → 判断与信源」内层子组顶部',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    steps: ['openSettings', 'expandEditorial'],
    expect: ['data-settings-section="editorial"', 'data-setting="gate-noteMaking"'],
    probe: P("var out=[];" + "var sec=$$('[data-settings-section=\"editorial\"]');var sw=sec?sec.querySelector('[data-setting=\"gate-noteMaking\"]'):null;out.push(ok(!!sec&&sec.classList.contains(\"is-nested\")&&sec.getAttribute(\"data-open\")===\"true\",\"editorial is open nested group\"));out.push(ok(!!sw&&inView(sw),\"noteMaking switch renders and is in view inside editorial\"));return out;")
  },
  {
    name: 'settings-snapshot-gate',
    label: '设置页：允许下载原片开关位于「笔记操作 → 画面与版本」内层子组内',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    steps: ['openSettings', 'expandSnapshotGroup'],
    expect: ['data-settings-section="snapshot"', 'data-setting="gate-allowDownloads"'],
    probe: P("var out=[];" + "var sec=$$('[data-settings-section=\"snapshot\"]');var sw=sec?sec.querySelector('[data-setting=\"gate-allowDownloads\"]'):null;out.push(ok(!!sec&&sec.classList.contains(\"is-nested\")&&sec.getAttribute(\"data-open\")===\"true\",\"snapshot is open nested group\"));out.push(ok(!!sw&&inView(sw),\"allowDownloads switch renders and is in view inside snapshot\"));return out;")
  },
  {
    name: 'settings-cleanup',
    label: '设置页：快照清理预览弹窗（候选 + 确认）',
    theme: 'light',
    viewports: ['1440x900', '900x800'],
    steps: ['openSettings', 'expandSettingsSnapshot', 'openPrune'],
    modal: '.bn-prune-modal',
    expect: ['bn-prune-modal', 'role="dialog"', 'data-action="prune-confirm"'],
    expectText: ['清理旧快照', '共 1 个候选快照', 'BV1cZWu6ZENJ', '确认删除', '关闭'],
    probe: PROBE_CLEANUP_PREVIEW
  },
  {
    name: 'settings-cleanup-confirm',
    label: '设置页：确认清理快照后 toast 结果并刷新',
    theme: 'light',
    viewports: ['1440x900'],
    steps: ['openSettings', 'expandSettingsSnapshot', 'openPrune', 'confirmPrune'],
    expect: ['bn-toast', 'bn-toast-x'],
    expectAbsent: ['bn-prune-modal'],
    expectText: ['已删除 1 个快照', '16 MB'],
    probe: PROBE_CLEANUP_CONFIRM
  },
  {
    name: 'journal',
    label: '账号写入日志弹窗：暖纸表格、回滚入口、空撤销提示与关闭',
    theme: 'light',
    viewports: ['1440x900', '900x800'],
    ui: function () { return { page: 'settings', settingsOpen: { account: true, notes: false } } },
    scenario: {
      journal: {
        ok: true, total: 4,
        entries: [
          { seq: 4, at: '2026-12-21T09:18:00.000Z', action: 'favorite-add', object: { bvid: 'BV1demo00001', aid: 1000001, folderId: 'fav_1' }, outcome: 'OK', requestSent: true, phase: 'done' },
          { seq: 3, at: '2026-12-21T09:16:00.000Z', action: 'folder-create', object: { folderId: 'folder_2' }, outcome: 'OK', requestSent: true, phase: 'done' },
          { seq: 2, at: '2026-12-20T14:02:00.000Z', action: 'favorite-move', object: { bvid: 'BV1demo00002', aid: 1000002, folderId: 'fav_2' }, outcome: 'FAILED', requestSent: false, phase: 'done' },
          { seq: 1, at: '2026-12-20T13:55:00.000Z', action: 'favorite-add', object: { bvid: 'BV1demo00003', aid: 1000003, folderId: 'fav_3' }, outcome: 'UNKNOWN', requestSent: 'unknown', phase: 'done' }
        ],
        rollbackableBatches: [{ batchId: 'batch_20261221_01', kind: 'single', itemCount: 1, status: 'done' }]
      }
    },
    steps: ['openSettings', 'expandAccountTools', 'openJournal'],
    modal: '.bn-j-modal',
    expect: ['bn-j-modal', 'role="dialog"', 'data-action="rollback-batch"', 'data-j-unknown="true"'],
    expectText: ['写入日志与撤销', '收藏到收藏夹', '创建收藏夹', '移动收藏', '成功', '失败', '结果未知', '单条', '已发送', '未发送', '撤销这次操作'],
    probe: PROBE_JOURNAL
  },
  {
    name: 'video-backup-failed',
    label: '视频视图：原片备份失败 + 重试下载入口',
    theme: 'light',
    viewports: ['1440x900'],
    scenario: { notePatch: VIDEO_BACKUP_NOTE },
    ui: READ_UI,
    steps: ['openVideo'],
    expect: ['bn-vd-video', 'data-video-backup="failed"', 'data-video-retry="true"'],
    expectText: ['原片备份失败', '重试下载原片'],
    probe: PROBE_VIDEO_BACKUP_FAILED
  },
  {
    name: 'video-backup-retry',
    label: '视频视图：重试下载原片成功后显示已备份',
    theme: 'light',
    viewports: ['1440x900'],
    scenario: { notePatch: VIDEO_BACKUP_NOTE, videoRetry: 'ok' },
    ui: READ_UI,
    steps: ['openVideo', 'retryVideo'],
    expect: ['bn-vd-video', 'data-video-backup="ok"'],
    expectAbsent: ['data-video-retry="true"'],
    expectText: ['已备份原片', '原片已补齐备份'],
    probe: PROBE_VIDEO_BACKUP_OK
  },
  {
    name: 'web-video-backup',
    label: '网页存档视图：低清原片备份失败 + 重试入口',
    theme: 'light',
    viewports: ['1440x900'],
    scenario: { snapshot: WEB_VIDEO_SNAPSHOT },
    steps: ['openWeb'],
    expect: ['bn-web-video', 'data-video-backup="failed"', 'data-web-action="retry-video"'],
    expectText: ['原片备份失败', '重试下载原片'],
    probe: PROBE_WEB_VIDEO_BACKUP
  },
  {
    name: 'template-apply',
    label: '模板页：套用到当前笔记并提示',
    theme: 'light',
    viewports: ['1440x900', '900x800'],
    steps: ['openTemplates', 'applyTemplate'],
    expect: ['bn-tpl-apply', 'data-tpl-apply="recipe"'],
    expectText: ['套用到当前笔记', '已套用「做法型」'],
    probe: PROBE_TEMPLATE_APPLY
  },
  {
    name: 'kb-sources',
    label: '知识库页：可用来源分组 + 隐藏未接入占位 + 已归档折叠',
    theme: 'light',
    viewports: ['1440x900', '900x800'],
    scenario: { sources: KB_SOURCES, collections: KB_SOURCES_COLLECTIONS },
    steps: ['openKb'],
    expect: ['bn-kb-source', 'data-source="bilibili"', 'data-available="true"', 'data-kb-archived="bilibili"'],
    expectText: ['1 个来源', '已归档 1', 'B站笔记'],
    expectAbsent: ['data-source="xhs"', '小红书笔记', '未接入'],
    probe: PROBE_KB_SOURCES
  },
  {
    name: 'kb-source-link',
    label: '知识库页：点击可用来源行进入未筛范围的笔记库',
    theme: 'light',
    viewports: ['1440x900', '900x800'],
    scenario: { sources: KB_SOURCES, collections: KB_SOURCES_COLLECTIONS },
    steps: ['openKb', 'chooseSource'],
    expect: ['bn-pg-lib', 'data-page="library"', 'bn-lib-row'],
    expectText: ['笔记库', '辣子鸡', '全部'],
    expectAbsent: ['bn-pg-kb', 'data-open-source="bilibili"', 'bn-kb-table'],
    probe: PROBE_KB_SOURCE_LINK
  },
  {
    name: 'palette',
    label: '命令面板（左栏搜索入口）',
    theme: 'light',
    viewports: ['1440x900', '900x800'],
    ui: READ_UI,
    steps: ['openPalette'],
    modal: '[role="dialog"]',
    expect: ['bn-palette', 'role="dialog"'],
    expectText: ['命令面板'],
    probe: PROBE_PALETTE
  },
  {
    name: 'project-manager',
    label: '项目管理弹层',
    theme: 'light',
    viewports: ['1440x900'],
    steps: ['openKb', 'openProjectManager'],
    modal: '.bn-project-manager',
    expect: ['bn-project-manager', 'role="dialog"'],
    expectText: ['管理来源与收藏夹', '来源', '收藏夹'],
    probe: PROBE_PROJECT_MANAGER
  },
  {
    name: 'reading-side-wide-drag',
    label: '侧栏拖拽突破旧 300px 上限（204→~524）并让 916px 主区进入 narrow 自适应',
    theme: 'light',
    viewports: ['1440x900'],
    ui: READ_UI,
    chat: true,
    bodySelectors: ['.bn-rd-title'],
    steps: ['dragSideWide'],
    expect: [],
    probe: PROBE_SIDE_WIDE_DRAG
  },
  {
    name: 'adaptive-kb-side520',
    label: '宽侧栏 520px：聚合页在主区 920px 下按 narrow 自适应，无横向溢出',
    theme: 'light',
    viewports: ['1440x900'],
    chat: true,
    ui: function () { return { page: 'kb', sideWidth: 520 } },
    expect: ['bn-pg-kb', 'bn-kb-parent', 'bn-kb-child', 'bn-top-exit'],
    probe: PROBE_ADAPTIVE_NARROW
  },
  {
    name: 'adaptive-kb-side700',
    label: '超宽侧栏 700px：主区 740px 进入 stacked 单列，表格不横向溢出',
    theme: 'light',
    viewports: ['1440x900'],
    chat: true,
    ui: function () { return { page: 'kb', sideWidth: 700 } },
    expect: ['bn-pg-kb', 'bn-kb-parent', 'bn-kb-child', 'bn-top-exit'],
    probe: PROBE_ADAPTIVE_STACKED
  },
  {
    name: 'adaptive-reading-side700',
    label: '阅读页 + 700px 侧栏：主区 740px 切 stacked，单列正文/顶栏换行无溢出',
    theme: 'light',
    viewports: ['1440x900'],
    chat: true,
    ui: function (fixtures) { return Object.assign({}, READ_UI(fixtures), { sideWidth: 700 }) },
    bodySelectors: ['.bn-rd-title', '.bn-rd-step-t', '.bn-rd-proof-quote'],
    expect: ['bn-rd-paper', 'bn-rd-proof', 'bn-top-exit'],
    expectText: ['辣子鸡', '正文', '视频', '证据', '网页存档'],
    probe: PROBE_ADAPTIVE_STACKED
  },
  {
    name: 'adaptive-library-side700',
    label: '笔记库页 + 700px 侧栏：列表行在 stacked 主区里自适应无溢出',
    theme: 'light',
    viewports: ['1440x900'],
    chat: true,
    ui: function () { return { page: 'library', sideWidth: 700 } },
    steps: ['openLibrary'],
    expect: ['bn-pg-lib', 'bn-lib-row', 'bn-top-exit'],
    expectText: ['笔记库', '全部', '辣子鸡'],
    probe: PROBE_ADAPTIVE_STACKED
  },
  {
    name: 'adaptive-templates-side700',
    label: '模板页 + 700px 侧栏：模板卡切单列不溢出',
    theme: 'light',
    viewports: ['1440x900'],
    chat: true,
    ui: function () { return { page: 'templates', sideWidth: 700 } },
    steps: ['openTemplates'],
    expect: ['bn-pg-tpl', 'bn-tpl-card', 'bn-top-exit'],
    probe: PROBE_ADAPTIVE_STACKED
  },
  {
    name: 'adaptive-settings-side700',
    label: '设置页 + 700px 侧栏：账号登录置顶与展开的账号工具在 stacked 主区里自适应无溢出',
    theme: 'light',
    viewports: ['1440x900'],
    chat: true,
    ui: function () { return { page: 'settings', sideWidth: 700 } },
    steps: ['openSettings', 'expandAccountTools'],
    expect: ['bn-pg-settings', 'bn-set-sec', 'bn-top-exit'],
    probe: PROBE_ADAPTIVE_STACKED
  },
  {
    name: 'stress-kb-280',
    label: '极小主区 280px（1196 overlay + 916 侧栏顶格）：知识库表、顶栏与底栏仍不溢出',
    theme: 'light',
    viewports: ['1196x900'],
    chat: true,
    ui: function () { return { page: 'kb', sideWidth: 916 } },
    expect: ['bn-pg-kb', 'bn-kb-parent', 'bn-kb-ghost-btn', 'bn-top-exit'],
    expectText: ['来源', '类型', '接入新来源'],
    probe: PROBE_STRESS_280
  },
  {
    name: 'boundary-library-480',
    label: 'mini 边界：480px 主区回到常规 stacked 行网格，笔记库列表仍不溢出',
    theme: 'light',
    viewports: ['1196x900'],
    chat: true,
    ui: function () { return { page: 'library', sideWidth: 716 } },
    steps: ['openLibrary'],
    expect: ['bn-pg-lib', 'bn-lib-row', 'bn-top-exit'],
    expectText: ['笔记库', '全部', '辣子鸡'],
    probe: PROBE_BOUNDARY_480
  },
  {
    name: 'stress-reading-280',
    label: '极小主区 280px：阅读单列证卡内联、四视图与工具按钮仍可用',
    theme: 'light',
    viewports: ['1196x900'],
    chat: true,
    ui: function (fixtures) { return Object.assign({}, READ_UI(fixtures), { sideWidth: 916 }) },
    bodySelectors: ['.bn-rd-title', '.bn-rd-step-t', '.bn-rd-proof-quote'],
    expect: ['bn-rd-paper', 'bn-rd-proof', 'bn-top-exit'],
    expectText: ['辣子鸡', '正文', '视频', '证据', '网页存档'],
    probe: PROBE_READ_STRESS_280
  },
  {
    name: 'stress-library-280',
    label: '极小主区 280px：笔记库筛选、行内徽标与顶栏自适应不溢出',
    theme: 'light',
    viewports: ['1196x900'],
    chat: true,
    ui: function () { return { page: 'library', sideWidth: 916 } },
    steps: ['openLibrary'],
    expect: ['bn-pg-lib', 'bn-lib-row', 'bn-top-exit'],
    probe: PROBE_STRESS_280
  },
  {
    name: 'stress-templates-280',
    label: '极小主区 280px：模板单列卡与标签仍完整可读、不溢出',
    theme: 'light',
    viewports: ['1196x900'],
    chat: true,
    ui: function () { return { page: 'templates', sideWidth: 916 } },
    steps: ['openTemplates'],
    expect: ['bn-pg-tpl', 'bn-tpl-card', 'bn-top-exit'],
    probe: PROBE_STRESS_280
  },
  {
    name: 'stress-settings-280',
    label: '极小主区 280px：账号登录与展开的账号工具、设置行、说明与开关仍可用不溢出',
    theme: 'light',
    viewports: ['1196x900'],
    chat: true,
    ui: function () { return { page: 'settings', sideWidth: 916 } },
    steps: ['openSettings', 'expandAccountTools'],
    expect: ['bn-pg-settings', 'bn-set-sec', 'bn-top-exit'],
    probe: PROBE_STRESS_280
  },
  {
    name: 'narrow-drawer',
    label: '窄容器（900px）：左栏自动收成 64px 轨，点击展开覆盖式导航抽屉',
    theme: 'light',
    viewports: ['900x800'],
    ui: READ_UI,
    steps: ['openRailDrawer'],
    modal: '.bn-side-drawer',
    expect: ['bn-side-drawer', 'bn-side-scrim', 'role="dialog"'],
    expectText: ['知库', 'B站笔记', '笔记库', '餐饮', '在对话里发链接即可导入'],
    probe: PROBE_NARROW_DRAWER
  }
]

// ---------------------------------------------------------------------
// Note-lifecycle browser acceptance. These pages are opt-in: browser-smoke's
// default catalogue (PAGES) is untouched, and note-lifecycle-browser.mjs
// passes LIFECYCLE_PAGES to createPageBuilder({ pages }). Every click below
// goes through the real client.js onClick handler in the fake-React runtime;
// the real browser then audits the rendered HTML's geometry and styles.
// ---------------------------------------------------------------------
const LIFECYCLE_PERSONAL = '自家做法记录：糍粑辣椒最后下锅。\n复炸前把鸡块摊开晾两分钟，别堆在一起。'

function lifecyclePersonalScenario() {
  return {
    lifecycle: true,
    notePatch: { personalNote: LIFECYCLE_PERSONAL, hasPersonalNote: true, manualTitle: true, titleSource: 'manual' }
  }
}

function lifecycleTagsScenario(fixtures) {
  const first = Object.assign({}, fixtures.summaries[0], {
    personalNote: LIFECYCLE_PERSONAL,
    hasPersonalNote: true,
    manualTitle: true,
    titleSource: 'manual'
  })
  return { lifecycle: true, notes: [first, fixtures.summaries[1]] }
}

// The edit dialog reads get_note; prefill a personal note so the textarea
// value, its character count and wrapped lines are exercised in the browser.
function lifecycleEditScenario() {
  return { lifecycle: true, notePatch: { personalNote: LIFECYCLE_PERSONAL } }
}

// New lifecycle classes are fed to the existing audit as optional extras so
// they clear the same 12.5px informational floor, 24px hit rule, contrast and
// horizontal-overflow checks as the rest of the paper UI.
export const LIFECYCLE_INFO_SELECTORS = [
  '.bn-lib-menu-item', '.bn-lib-tag',
  '.bn-trash-t', '.bn-trash-meta', '.bn-trash-tags', '.bn-trash-restoring', '.bn-trash-error',
  '.bn-pg-kicker', '.bn-pg-modal-top h2', '.bn-pg-close',
  '.bn-note-edit-field label', '.bn-note-edit-under', '.bn-note-edit-count',
  '.bn-note-edit-msg', '.bn-note-edit-validation', '.bn-note-edit-input', '.bn-note-edit-textarea',
  '.bn-rd-manual', '.bn-rd-personal-head b', '.bn-rd-personal-head span', '.bn-rd-personal-text'
]

export const LIFECYCLE_OVERFLOW_SELECTORS = [
  '.bn-lib-menu', '.bn-lib-row-wrap', '.bn-trash-row', '.bn-trash-main', '.bn-trash-tags',
  '.bn-note-edit-body', '.bn-note-edit-field', '.bn-rd-title-row', '.bn-rd-personal', '.bn-pg-backdrop'
]

export const LIFECYCLE_CLIP_SELECTORS = [
  '.bn-lib-menu-item', '.bn-lib-menu',
  '.bn-trash-t', '.bn-trash-meta', '.bn-trash-tags', '.bn-trash-row .bn-lib-tag',
  '.bn-pg-modal-top h2', '.bn-pg-kicker', '.bn-pg-close',
  '.bn-note-edit-field label', '.bn-note-edit-under', '.bn-note-edit-count', '.bn-note-edit-msg',
  '.bn-rd-manual', '.bn-rd-personal-head b', '.bn-rd-personal-head span', '.bn-rd-personal-text'
]

const LIFE_PRELUDE = [
  'var out=[];',
  'var vis=function(el){if(!el||el.getClientRects().length===0)return false;var s=getComputedStyle(el);var r=el.getBoundingClientRect();return s.display!=="none"&&s.visibility!=="hidden"&&Number(s.opacity)>0&&r.width>0&&r.height>0};',
  'var rrect=function(el){var r=el.getBoundingClientRect();return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height}};',
  'var rfmt=function(r){return "["+Math.round(r.left)+","+Math.round(r.top)+" "+Math.round(r.width)+"x"+Math.round(r.height)+"]"};',
  'var withinVp=function(r){return r.left>=-1&&r.top>=-1&&r.right<=window.innerWidth+1&&r.bottom<=window.innerHeight+1};',
  'var withinRect=function(r,b){return r.left>=b.left-1&&r.right<=b.right+1&&r.top>=b.top-1&&r.bottom<=b.bottom+1};',
  'var noHScroll=function(el){return !!el&&el.scrollWidth<=el.clientWidth+1};',
  'var fmtGuard=function(el){return el?el.scrollWidth+"/"+el.clientWidth:"missing"};',
  'var txt=function(el){return el?String(el.textContent||"").trim():"";};'
].join('')

function lifecycleMenuProbe(kind) {
  const attr = kind === 'trash' ? 'data-trash-action' : 'data-note-action'
  const expected = kind === 'trash' ? ['restore', 'purge'] : ['edit', 'trash']
  return P(LIFE_PRELUDE + `
    var menu=$$('[data-lib-menu="true"]');
    out.push(ok(!!menu&&vis(menu),'menu visible'));
    var mr=menu?rrect(menu):null;
    out.push(ok(!!mr&&withinVp(mr),'menu inside viewport, rect='+(mr?rfmt(mr):'missing')+' viewport='+window.innerWidth+'x'+window.innerHeight));
    var items=$$all('.bn-lib-menu-item');
    out.push(ok(items.length===2,'menu has two items, got '+items.length));
    var got=items.map(function(el){return el.getAttribute('${attr}')||''});
    out.push(ok(got.join(',')==='${expected.join(',')}','menu actions '+got.join(',')+' expected ${expected.join(',')}'));
    items.forEach(function(el,i){
      out.push(ok(vis(el),'item '+i+' visible'));
      out.push(ok(el.getAttribute('role')==='menuitem','item '+i+' role=menuitem'));
      out.push(ok(el.disabled===false,'item '+i+' enabled'));
      out.push(ok(txt(el).length>0,'item '+i+' has visible copy: '+txt(el)));
      var ir=rrect(el);
      out.push(ok(withinVp(ir),'item '+i+' inside viewport, rect='+rfmt(ir)));
      if(mr)out.push(ok(withinRect(ir,mr),'item '+i+' inside menu bounds, item='+rfmt(ir)+' menu='+rfmt(mr)));
      out.push(ok(noHScroll(el)&&el.scrollHeight<=el.clientHeight+1,'item '+i+' text not clipped, scroll='+el.scrollWidth+'/'+el.clientWidth+' '+el.scrollHeight+'/'+el.clientHeight));
    });
    var label=menu?menu.getAttribute('aria-label'):'';
    out.push(ok(!!menu&&menu.getAttribute('role')==='menu','menu role=menu'));
    out.push(ok(!!label&&label.trim().length>0,'menu aria-label present: '+label));
    if(menu){
      out.push(ok(noHScroll(menu),'menu content fits its box, '+menu.scrollWidth+'/'+menu.clientWidth));
      out.push(ok(menu.scrollHeight<=menu.clientHeight+1,'menu height fits its box, '+menu.scrollHeight+'/'+menu.clientHeight));
      var style=getComputedStyle(menu);
      out.push(ok(style.position==='fixed'||style.position==='absolute','menu is a positioned popover, position='+style.position));
      out.push(ok(Number(style.opacity)>=1&&style.visibility!=='hidden'&&style.display!=='none','menu computed visible'));
    }
    var triggers=$$all('[data-lib-row-menu][aria-expanded="true"]');
    out.push(ok(triggers.length===1,'exactly one trigger reports aria-expanded=true, got '+triggers.length));
    var tr=triggers[0]||null;
    out.push(ok(!!tr&&tr.getAttribute('aria-haspopup')==='menu','trigger aria-haspopup=menu'));
    out.push(ok(!!tr&&vis(tr),'trigger visible'));
    return out;
  `)
}

const PROBE_LIFECYCLE_EDIT = P(LIFE_PRELUDE + `
  var dlg=$$('[data-note-edit-modal="true"]');
  out.push(ok(!!dlg&&vis(dlg),'edit dialog visible'));
  out.push(ok(!!dlg&&dlg.getAttribute('data-note-edit-state')==='ready','edit dialog ready, state='+(dlg?dlg.getAttribute('data-note-edit-state'):'missing')));
  out.push(ok(!!dlg&&dlg.getAttribute('role')==='dialog','edit dialog role=dialog'));
  out.push(ok(!!dlg&&dlg.getAttribute('aria-modal')==='true','edit dialog aria-modal=true'));
  out.push(ok(!!dlg&&!!(dlg.getAttribute('aria-label')||'').trim(),'edit dialog has aria-label: '+(dlg?dlg.getAttribute('aria-label'):'')));
  var dr=dlg?rrect(dlg):null;
  out.push(ok(!!dr&&withinVp(dr),'edit dialog inside viewport, rect='+(dr?rfmt(dr):'missing')+' viewport='+window.innerWidth+'x'+window.innerHeight));
  out.push(ok(noHScroll(dlg),'edit dialog has no horizontal overflow, '+(dlg?dlg.scrollWidth+'/'+dlg.clientWidth:'missing')));
  out.push(ok(!!dlg&&dlg.scrollHeight<=dlg.clientHeight+1,'edit dialog fits vertically, '+(dlg?dlg.scrollHeight+'/'+dlg.clientHeight:'missing')));
  var title=$$('[data-note-edit-title]');
  out.push(ok(!!title&&title.tagName==='INPUT'&&vis(title),'title input visible'));
  out.push(ok(!!title&&title.value==='辣子鸡：复炸、糍粑辣椒与一撮糖','title input holds fixture title, got '+(title?title.value:'missing')));
  out.push(ok(!!title&&title.disabled===false,'title input editable'));
  out.push(ok(!!title&&parseFloat(getComputedStyle(title).fontSize)>=12.5,'title input font >=12.5, got '+(title?getComputedStyle(title).fontSize:'missing')));
  out.push(ok(!!title&&noHScroll(title),'title input value fits its box, '+(title?title.scrollWidth+'/'+title.clientWidth:'missing')));
  var personal=$$('[data-note-edit-personal]');
  out.push(ok(!!personal&&personal.tagName==='TEXTAREA'&&vis(personal),'personal textarea visible'));
  out.push(ok(!!personal&&personal.value.indexOf('糍粑辣椒最后下锅')>=0,'personal textarea holds fixture note, got '+(personal?personal.value.slice(0,24):'missing')));
  out.push(ok(!!personal&&personal.disabled===false,'personal textarea editable'));
  out.push(ok(!!personal&&parseFloat(getComputedStyle(personal).fontSize)>=12.5,'personal textarea font >=12.5, got '+(personal?getComputedStyle(personal).fontSize:'missing')));
  out.push(ok(!!personal&&personal.scrollHeight<=personal.clientHeight+1,'personal textarea shows its whole value, '+(personal?personal.scrollHeight+'/'+personal.clientHeight:'missing')));
  var tl=document.querySelector('label[for="bn-note-edit-title"]');
  var pl=document.querySelector('label[for="bn-note-edit-personal"]');
  out.push(ok(!!tl&&txt(tl)==='标题'&&document.getElementById('bn-note-edit-title')===title,'title label is linked: '+txt(tl)));
  out.push(ok(!!pl&&txt(pl)==='个人补充'&&document.getElementById('bn-note-edit-personal')===personal,'personal label is linked: '+txt(pl)));
  if(dlg){
    var cs=getComputedStyle(dlg);
    out.push(ok(cs.backgroundColor!=='rgba(0, 0, 0, 0)'&&cs.backgroundColor!=='transparent','dialog has a solid paper-sheet background: '+cs.backgroundColor));
    out.push(ok(parseFloat(cs.borderRadius)>=8,'dialog keeps the rounded sheet radius: '+cs.borderRadius));
    out.push(ok(cs.boxShadow!=='none','dialog keeps the sheet shadow: '+cs.boxShadow.slice(0,40)));
    out.push(ok(/Microsoft YaHei|Noto Sans|Segoe UI|sans-serif/.test(cs.fontFamily),'dialog uses the existing UI font stack: '+cs.fontFamily.slice(0,60)));
  }
  var save=$$('[data-note-edit-save]');var cancel=$$('[data-note-edit-cancel]');var close=$$('[data-lifecycle-close]');
  out.push(ok(!!save&&vis(save)&&save.disabled===true,'save button visible and disabled until a change'));
  out.push(ok(!!cancel&&vis(cancel)&&cancel.disabled===false,'cancel button visible and enabled'));
  out.push(ok(!!close&&vis(close),'close button visible'));
  [save,cancel,close].forEach(function(el,i){if(el)out.push(ok(withinVp(rrect(el)),'dialog action '+i+' inside viewport, rect='+rfmt(rrect(el))))});
  out.push(ok($$all('.bn-note-edit-modal .bn-pg-modal-note').some(function(n){return txt(n).indexOf('只修改标题与个人补充')>=0}),'edit lead copy visible'));
  return out;
`)

const PROBE_LIFECYCLE_TRASH_VIEW = P(LIFE_PRELUDE + `
  var page=$$('[data-note-trash-view]');
  out.push(ok(!!page&&page.getAttribute('data-note-trash-view')==='true','trash view is active'));
  var navs=$$all('aside [data-nav="trash"]');
  var nav=navs[0]||null;
  out.push(ok(navs.length===1&&!!nav&&vis(nav),'recycle bin is one visible sidebar tool row'));
  out.push(ok(!!nav&&nav.getAttribute('data-rail')==='tool'&&nav.getAttribute('aria-current')==='page'&&nav.getAttribute('title')==='回收站'&&nav.getAttribute('aria-label')==='回收站','sidebar recycle bin is current with accessible name'));
  out.push(ok($$all('[data-note-trash-toggle]').length===0,'obsolete library-bar recycle bin toggle is removed'));
  if(nav){
    var nr=rrect(nav);var side=nav.closest('.bn-side');var sC=side?side.className.indexOf('is-collapsed')>=0:false;var icon=nav.querySelector('svg');
    out.push(ok(withinVp(nr),'sidebar recycle bin target inside viewport, rect='+rfmt(nr)));
    out.push(ok(!!icon&&vis(icon)&&Math.abs(icon.getBoundingClientRect().width-16)<=0.51&&Math.abs(icon.getBoundingClientRect().height-16)<=0.51,'recycle bin uses a 16px outline icon'));
    if(sC){out.push(ok(Math.abs(nr.width-40)<=0.51&&Math.abs(nr.height-40)<=0.51,'collapsed recycle bin is a 40x40 icon target, got '+Math.round(nr.width)+'x'+Math.round(nr.height)));}
    else{var set=$$('[data-nav="settings"]');var srow=set?set.closest('.bn-s-item'):null;var sr=srow?rrect(srow):null;out.push(ok(nr.height>=32&&!!sr&&Math.abs(nr.left-sr.left)<=0.51&&Math.abs(nr.right-sr.right)<=0.51,'expanded recycle bin aligns with settings row: '+rfmt(nr)+' vs '+(sr?rfmt(sr):'missing')));out.push(ok(txt(nav)==='回收站','expanded recycle bin text visible: '+txt(nav)));}
  }
  var rows=$$all('.bn-trash-row');
  out.push(ok(rows.length===2,'two trash rows, got '+rows.length));
  rows.forEach(function(row,i){
    var rr=rrect(row);
    out.push(ok(rr.left>=-1&&rr.right<=window.innerWidth+1,'trash row '+i+' fits viewport horizontally, rect='+rfmt(rr)));
    out.push(ok(noHScroll(row),'trash row '+i+' has no horizontal overflow, '+row.scrollWidth+'/'+row.clientWidth));
    var title=row.querySelector('.bn-trash-t');var meta=row.querySelector('.bn-trash-meta');
    out.push(ok(!!title&&vis(title)&&txt(title).length>0,'trash row '+i+' title visible: '+txt(title).slice(0,20)));
    out.push(ok(!!meta&&vis(meta)&&txt(meta).length>0,'trash row '+i+' meta visible'));
    out.push(ok(!!title&&noHScroll(title)&&title.getBoundingClientRect().right<=window.innerWidth+1,'trash row '+i+' title not clipped, '+fmtGuard(title)));
    out.push(ok(!!meta&&noHScroll(meta)&&meta.getBoundingClientRect().right<=window.innerWidth+1,'trash row '+i+' meta not clipped, '+fmtGuard(meta)));
    var main=row.querySelector('.bn-trash-main');
    out.push(ok(!!main&&noHScroll(main),'trash row '+i+' main column fits'));
    var mb=row.querySelector('[data-lib-row-menu]');
    out.push(ok(!!mb&&vis(mb),'trash row '+i+' menu button visible'));
    out.push(ok(!!mb&&mb.getAttribute('aria-haspopup')==='menu'&&mb.getAttribute('aria-expanded')==='false','trash row '+i+' menu aria'));
    out.push(ok(!!mb&&!!(mb.getAttribute('aria-label')||'').trim(),'trash row '+i+' menu button has an accessible label'));
  });
  var yes=$$all('[data-trash-transcript="yes"]');var no=$$all('[data-trash-transcript="no"]');
  out.push(ok(yes.length===1&&txt(yes[0])==='含逐字稿','one row advertises transcript: '+txt(yes[0])));
  out.push(ok(no.length===1&&txt(no[0])==='无逐字稿','one row says no transcript: '+txt(no[0])));
  var tags=$$all('.bn-trash-tags .bn-lib-tag').map(txt);
  out.push(ok(tags.some(function(x){return x==='3 个历史版本'})&&tags.some(function(x){return x==='0 个历史版本'}),'history version tags rendered: '+tags.join(' | ')));
  var list=$$('.bn-lib-list');out.push(ok(!!list&&noHScroll(list),'trash list has no horizontal overflow'));
  return out;
`)

const PROBE_LIFECYCLE_PURGE = P(LIFE_PRELUDE + `
  var dlg=$$('[data-note-purge-confirm="true"]');
  out.push(ok(!!dlg&&vis(dlg),'purge confirm dialog visible'));
  out.push(ok(!!dlg&&dlg.getAttribute('role')==='dialog','purge dialog role=dialog'));
  out.push(ok(!!dlg&&dlg.getAttribute('aria-modal')==='true','purge dialog aria-modal=true'));
  out.push(ok(!!dlg&&!!(dlg.getAttribute('aria-label')||'').trim(),'purge dialog aria-label present: '+(dlg?dlg.getAttribute('aria-label'):'')));
  out.push(ok(!!dlg&&dlg.getAttribute('data-note-purge-trash')==='trash_demo_lajizi_001','purge dialog carries the chosen trashId: '+(dlg?dlg.getAttribute('data-note-purge-trash'):'')));
  var dr=dlg?rrect(dlg):null;
  out.push(ok(!!dr&&withinVp(dr),'purge dialog inside viewport, rect='+(dr?rfmt(dr):'missing')+' viewport='+window.innerWidth+'x'+window.innerHeight));
  out.push(ok(noHScroll(dlg),'purge dialog has no horizontal overflow, '+(dlg?dlg.scrollWidth+'/'+dlg.clientWidth:'missing')));
  out.push(ok(!!dlg&&dlg.scrollHeight<=dlg.clientHeight+1,'purge dialog fits vertically, '+(dlg?dlg.scrollHeight+'/'+dlg.clientHeight:'missing')));
  var h2=dlg?dlg.querySelector('h2'):null;
  out.push(ok(!!h2&&txt(h2)==='永久清除这条笔记？','purge heading: '+txt(h2)));
  var msg=dlg?dlg.querySelector('.bn-note-edit-msg'):null;
  var mt=txt(msg);
  out.push(ok(mt.indexOf('将永久删除')>=0&&mt.indexOf('辣子鸡')>=0&&mt.indexOf('全部历史版本和逐字稿')>=0&&mt.indexOf('之后无法恢复')>=0,'purge warning explains irreversibility: '+mt.slice(0,60)));
  out.push(ok(!!msg&&noHScroll(msg),'purge warning wraps inside its box, '+(msg?msg.scrollWidth+'/'+msg.clientWidth:'missing')));
  var cancel=$$('[data-note-purge-cancel]');var submit=$$('[data-note-purge-submit]');var close=$$('[data-lifecycle-close]');
  out.push(ok(!!cancel&&vis(cancel)&&cancel.disabled===false,'purge cancel visible and enabled'));
  out.push(ok(!!submit&&vis(submit)&&submit.disabled===false,'purge confirm visible and enabled'));
  out.push(ok(!!close&&vis(close),'purge close visible'));
  [cancel,submit,close].forEach(function(el,i){if(el)out.push(ok(withinVp(rrect(el)),'purge action '+i+' inside viewport, rect='+rfmt(rrect(el))))});
  out.push(ok(!!cancel&&!!dlg&&dlg.contains(cancel)&&!!submit&&dlg.contains(submit),'purge actions stay inside the dialog'));
  var bd=$$('[data-lifecycle-backdrop="purge"]');var br=bd?rrect(bd):null;
  out.push(ok(!!bd&&vis(bd)&&!!br&&br.width>=window.innerWidth-1&&br.height>=window.innerHeight-1,'purge backdrop covers the viewport, rect='+(br?rfmt(br):'missing')));
  return out;
`)

const PROBE_LIFECYCLE_TRASH_CONFIRM = P(LIFE_PRELUDE + `
  var dlg=$$('[data-note-trash-confirm="true"]');
  out.push(ok(!!dlg&&vis(dlg),'trash confirm dialog visible'));
  out.push(ok(!!dlg&&dlg.getAttribute('data-note-trash-state')==='ready','trash confirm ready, state='+(dlg?dlg.getAttribute('data-note-trash-state'):'missing')));
  out.push(ok(!!dlg&&dlg.getAttribute('role')==='dialog','trash confirm role=dialog'));
  out.push(ok(!!dlg&&dlg.getAttribute('aria-modal')==='true','trash confirm aria-modal=true'));
  out.push(ok(!!dlg&&!!(dlg.getAttribute('aria-label')||'').trim(),'trash confirm aria-label present: '+(dlg?dlg.getAttribute('aria-label'):'')));
  var dr=dlg?rrect(dlg):null;
  out.push(ok(!!dr&&withinVp(dr),'trash confirm inside viewport, rect='+(dr?rfmt(dr):'missing')+' viewport='+window.innerWidth+'x'+window.innerHeight));
  out.push(ok(noHScroll(dlg),'trash confirm has no horizontal overflow, '+(dlg?dlg.scrollWidth+'/'+dlg.clientWidth:'missing')));
  out.push(ok(!!dlg&&dlg.scrollHeight<=dlg.clientHeight+1,'trash confirm fits vertically, '+(dlg?dlg.scrollHeight+'/'+dlg.clientHeight:'missing')));
  var h2=dlg?dlg.querySelector('h2'):null;
  out.push(ok(!!h2&&txt(h2)==='移入回收站？','trash confirm heading: '+txt(h2)));
  var msg=dlg?dlg.querySelector('.bn-note-edit-msg'):null;var mt=txt(msg);
  out.push(ok(mt.indexOf('将“辣子鸡：复炸、糍粑辣椒与一撮糖”移入回收站')>=0,'trash confirm names the note: '+mt.slice(0,48)));
  out.push(ok(mt.indexOf('之后可恢复')>=0&&mt.indexOf('不会改动 B 站收藏或来源快照')>=0,'trash confirm explains recovery and untouched favorites'));
  out.push(ok(!!msg&&noHScroll(msg),'trash confirm copy wraps inside its box, '+(msg?msg.scrollWidth+'/'+msg.clientWidth:'missing')));
  var cancel=$$('[data-note-trash-cancel]');var submit=$$('[data-note-trash-submit]');var close=$$('[data-lifecycle-close]');
  out.push(ok(!!cancel&&vis(cancel)&&cancel.disabled===false,'trash cancel visible and enabled'));
  out.push(ok(!!submit&&vis(submit)&&submit.disabled===false,'trash submit visible and enabled'));
  out.push(ok(!!close&&vis(close),'trash close visible'));
  [cancel,submit,close].forEach(function(el,i){if(el)out.push(ok(withinVp(rrect(el)),'trash action '+i+' inside viewport, rect='+rfmt(rrect(el))))});
  out.push(ok(!!cancel&&!!dlg&&dlg.contains(cancel)&&!!submit&&dlg.contains(submit),'trash actions stay inside the dialog'));
  var bd=$$('[data-lifecycle-backdrop="trash"]');var br=bd?rrect(bd):null;
  out.push(ok(!!bd&&vis(bd)&&!!br&&br.width>=window.innerWidth-1&&br.height>=window.innerHeight-1,'trash backdrop covers the viewport, rect='+(br?rfmt(br):'missing')));
  return out;
`)

const PROBE_LIFECYCLE_READ_PERSONAL = P(LIFE_PRELUDE + `
  var section=$$('[data-read-personal-note="true"]');
  out.push(ok(!!section&&vis(section),'personal note section visible'));
  var r=section?rrect(section):null;
  out.push(ok(!!r&&r.left>=-1&&r.right<=window.innerWidth+1,'personal note section inside viewport horizontally, rect='+(r?rfmt(r):'missing')));
  out.push(ok(noHScroll(section),'personal note section does not overflow horizontally'));
  var headB=section?section.querySelector('.bn-rd-personal-head b'):null;
  out.push(ok(!!headB&&txt(headB)==='个人补充','personal heading is 个人补充'));
  var hint=section?section.querySelector('.bn-rd-personal-head span'):null;
  out.push(ok(!!hint&&txt(hint)==='本人填写，不是视频证据','personal hint visible: '+txt(hint)));
  var body=section?section.querySelector('.bn-rd-personal-text'):null;
  out.push(ok(!!body&&vis(body),'personal note body visible'));
  out.push(ok(!!body&&txt(body).indexOf('糍粑辣椒最后下锅')>=0,'personal note body shows fixture text'));
  out.push(ok(!!body&&noHScroll(body),'personal note body not clipped horizontally, '+(body?body.scrollWidth+'/'+body.clientWidth:'missing')));
  out.push(ok(!!body&&getComputedStyle(body).whiteSpace.indexOf('pre-wrap')>=0,'personal note keeps line breaks, white-space='+(body?getComputedStyle(body).whiteSpace:'missing')));
  out.push(ok(!!body&&body.getBoundingClientRect().right<=window.innerWidth+1,'personal note body inside viewport'));
  var badge=$$('[data-read-manual-title="true"]');
  out.push(ok(!!badge&&vis(badge)&&txt(badge)==='已人工修改','manual title badge visible on the reading page'));
  out.push(ok(!!badge&&badge.getBoundingClientRect().right<=window.innerWidth+1,'manual title badge inside viewport'));
  var titleRow=$$('.bn-rd-title-row');
  out.push(ok(!!titleRow&&vis(titleRow),'reader title row visible'));
  var rdTitle=titleRow?titleRow.querySelector('h1.bn-rd-title'):null;
  out.push(ok(!!rdTitle&&txt(rdTitle).indexOf('辣子鸡')>=0,'same paper title stays inside the title row'));
  out.push(ok(!!rdTitle&&noHScroll(rdTitle),'long title wraps inside its flex column, '+(rdTitle?rdTitle.scrollWidth+'/'+rdTitle.clientWidth:'missing')));
  var titleEdit=titleRow?titleRow.querySelector('button[data-read-title-edit="true"]'):null;
  out.push(ok(!!titleEdit&&vis(titleEdit),'title-adjacent edit button visible'));
  out.push(ok(!!titleEdit&&titleEdit.tagName==='BUTTON'&&titleEdit.type==='button'&&titleEdit.disabled===false,'title edit is a native enabled button'));
  out.push(ok(!!titleEdit&&titleEdit.closest('.bn-rd-title-row')===titleRow&&!titleEdit.closest('.bn-rd-tools'),'title edit belongs to the title row, not the reading tools'));
  out.push(ok(!!titleEdit&&titleEdit.getAttribute('aria-label')==='编辑标题与补充'&&titleEdit.getAttribute('title')==='编辑标题与补充','title edit has accessible name and tooltip: '+(titleEdit?titleEdit.getAttribute('aria-label'):'missing')));
  out.push(ok(!!titleEdit&&txt(titleEdit)==='修改','title edit visible label: '+(titleEdit?txt(titleEdit):'missing')));
  var pen=titleEdit?titleEdit.querySelector('svg'):null;
  out.push(ok(!!pen&&pen.hasAttribute('aria-hidden')&&pen.getAttribute('fill')==='none'&&pen.getAttribute('stroke')==='currentColor'&&getComputedStyle(pen).stroke!=='none','pen line icon renders in text ink, '+(pen?getComputedStyle(pen).stroke:'missing')));
  out.push(ok(!!pen&&pen.getBoundingClientRect().width===16&&pen.getBoundingClientRect().height===16&&pen.querySelectorAll('path').length===2,'pen icon is 16px with two strokes'));
  var editRect=titleEdit?rrect(titleEdit):null;var titleRect=rdTitle?rrect(rdTitle):null;var rowRect=titleRow?rrect(titleRow):null;
  out.push(ok(!!editRect&&withinVp(editRect),'title edit inside viewport, rect='+(editRect?rfmt(editRect):'missing')));
  out.push(ok(!!editRect&&editRect.height>=34&&editRect.width>=44,'title edit keeps a usable target, rect='+(editRect?rfmt(editRect):'missing')));
  out.push(ok(!!editRect&&!!rowRect&&!!titleRect&&editRect.left>=rowRect.left-1&&editRect.right<=rowRect.right+1&&titleRect.left>=rowRect.left-1&&titleRect.right<=rowRect.right+1,'title and edit both stay inside the title row and paper column, row='+(rowRect?rfmt(rowRect):'missing')+' title='+(titleRect?rfmt(titleRect):'missing')+' edit='+(editRect?rfmt(editRect):'missing')));
  out.push(ok(!!titleRow&&noHScroll(titleRow),'title row has no horizontal overflow, '+(titleRow?titleRow.scrollWidth+'/'+titleRow.clientWidth:'missing')));
  var beside=!!editRect&&!!titleRect&&editRect.top<titleRect.bottom-1;
  if(beside){
    out.push(ok(editRect.left>=titleRect.right-1&&Math.abs(editRect.top-titleRect.top)<=8,'title edit sits beside the title with a gap, title='+(titleRect?rfmt(titleRect):'missing')+' edit='+(editRect?rfmt(editRect):'missing')));
  }else{
    out.push(ok(!!editRect&&!!titleRect&&editRect.top>=titleRect.bottom-1&&editRect.left>=titleRect.left-1,'when narrow, title edit wraps below without squeezing or overlapping, title='+(titleRect?rfmt(titleRect):'missing')+' edit='+(editRect?rfmt(editRect):'missing')));
  }
  out.push(ok(!!titleRow&&!!titleRect&&!!editRect&&Array.prototype.some.call(titleRow.children,function(el){return el===titleEdit})&&editRect.left>=titleRect.left-1,'title and edit share the title row starting at the same left edge'));
  return out;
`)

const PROBE_LIFECYCLE_LIBRARY_TAGS = P(LIFE_PRELUDE + `
  var mt=$$('[data-note-flag="manual-title"]');var pn=$$('[data-note-flag="personal-note"]');
  out.push(ok(!!mt&&vis(mt)&&txt(mt)==='已人工修改','manual-title tag visible: '+txt(mt)));
  out.push(ok(!!pn&&vis(pn)&&txt(pn)==='含个人补充','personal-note tag visible: '+txt(pn)));
  out.push(ok(!!mt&&!!pn&&mt.closest('.bn-lib-row-wrap')&&mt.closest('.bn-lib-row-wrap')===pn.closest('.bn-lib-row-wrap'),'both tags belong to the same note row'));
  [mt,pn].forEach(function(el,i){
    if(!el)return;
    var r=rrect(el);
    out.push(ok(r.left>=-1&&r.right<=window.innerWidth+1,'tag '+i+' inside viewport, rect='+rfmt(r)));
    out.push(ok(noHScroll(el),'tag '+i+' label not clipped, '+el.scrollWidth+'/'+el.clientWidth));
  });
  var row=mt?mt.closest('.bn-lib-row-wrap'):null;var tags=row?row.querySelector('.bn-lib-tags'):null;
  out.push(ok(!!tags&&noHScroll(tags),'note tags wrap without horizontal overflow, '+(tags?tags.scrollWidth+'/'+tags.clientWidth:'missing')));
  var wrap=row?rrect(row):null;
  out.push(ok(!!wrap&&wrap.right<=window.innerWidth+1,'note row fits viewport, rect='+(wrap?rfmt(wrap):'missing')));
  var list=$$('.bn-lib-list');out.push(ok(!!list&&noHScroll(list),'library list has no horizontal overflow'));
  return out;
`)

export const LIFECYCLE_PAGES = [
  {
    name: 'lifecycle-row-menu',
    label: '笔记库行操作菜单：编辑/移入回收站两项可见、不越界、ARIA 完整',
    theme: 'light',
    viewports: ['1440x900'],
    scenario: { lifecycle: true },
    steps: ['openLibrary', 'openNoteMenu'],
    expect: ['data-lib-menu="true"', 'role="menu"', 'data-note-action="edit"', 'data-note-action="trash"', 'aria-expanded="true"'],
    expectText: ['编辑标题与补充', '移入回收站'],
    probe: lifecycleMenuProbe('note')
  },
  {
    name: 'lifecycle-edit',
    label: '编辑标题与个人补充弹窗：get_note revision 加载成功，暖纸表单可见且不裁切（宽/窄）',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    scenario: lifecycleEditScenario,
    steps: ['openLibrary', 'openNoteMenu', 'clickNoteEdit'],
    modal: '.bn-note-edit-modal',
    expect: ['data-note-edit-modal="true"', 'data-note-edit-state="ready"', 'data-note-edit-title', 'data-note-edit-personal', 'role="dialog"', 'aria-modal="true"'],
    expectText: ['编辑标题与补充', '只修改标题与个人补充', '标题', '个人补充', '保存', '取消'],
    probe: PROBE_LIFECYCLE_EDIT
  },
  {
    name: 'lifecycle-trash-view',
    label: '回收站视图：两条合成条目、历史版本与逐字稿标签、恢复/清除入口（宽/窄）',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    scenario: { lifecycle: true },
    steps: ['openLibrary', 'toggleTrashView'],
    expect: ['data-note-trash-view="true"', 'bn-trash-row', 'data-trash-id="trash_demo_lajizi_001"', 'data-trash-id="trash_demo_oil_002"', 'data-trash-transcript="yes"', 'data-trash-transcript="no"'],
    expectText: ['回收站', '已移入回收站的笔记，可恢复或永久清除。', '辣子鸡', '红油', '3 个历史版本', '0 个历史版本', '含逐字稿', '无逐字稿'],
    probe: PROBE_LIFECYCLE_TRASH_VIEW
  },
  {
    name: 'lifecycle-trash-collapsed',
    label: '侧栏回收站自适应：桌面收起为 64px 图标轨后仍选中当前项，40×40 命中区',
    theme: 'light',
    viewports: ['1440x900'],
    scenario: { lifecycle: true },
    steps: ['openLibrary', 'toggleTrashView', 'toggleSide'],
    expect: ['data-note-trash-view="true"', 'bn-side is-collapsed', 'data-nav="trash"'],
    expectAbsent: ['bn-s-tree-item'],
    probe: PROBE_LIFECYCLE_TRASH_VIEW
  },
  {
    name: 'lifecycle-trash-wide',
    label: '侧栏回收站自适应：拖宽到 ≥240px 后仍与设置行对齐，无横向溢出',
    theme: 'light',
    viewports: ['1440x900'],
    scenario: { lifecycle: true },
    steps: ['openLibrary', 'toggleTrashView', 'dragSide'],
    expect: ['data-note-trash-view="true"', 'data-nav="trash"', 'data-bar-wide="true"'],
    probe: PROBE_LIFECYCLE_TRASH_VIEW
  },
  {
    name: 'lifecycle-trash-drawer',
    label: '侧栏回收站自适应：390px 窄屏从抽屉点回收站后收起抽屉并直达列表',
    theme: 'light',
    viewports: ['390x800'],
    scenario: { lifecycle: true },
    steps: ['openRailDrawer', 'toggleTrashView'],
    expect: ['data-note-trash-view="true"', 'data-nav="trash"', 'bn-side is-collapsed'],
    expectAbsent: ['bn-side-scrim', 'is-drawer-open'],
    probe: PROBE_LIFECYCLE_TRASH_VIEW
  },
  {
    name: 'lifecycle-trash-menu',
    label: '回收站行操作菜单：恢复 / 永久清除两项可见、不越界（宽/窄）',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    scenario: { lifecycle: true },
    steps: ['openLibrary', 'toggleTrashView', 'openTrashMenu'],
    expect: ['data-lib-menu="true"', 'data-lib-menu-kind="trash"', 'data-trash-action="restore"', 'data-trash-action="purge"', 'aria-expanded="true"'],
    expectText: ['恢复', '永久清除'],
    probe: lifecycleMenuProbe('trash')
  },
  {
    name: 'lifecycle-purge-confirm',
    label: '永久清除二次确认：不可逆说明、取消/永久清除按钮、弹窗几何与对比度（宽/窄）',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    scenario: { lifecycle: true },
    steps: ['openLibrary', 'toggleTrashView', 'openTrashMenu', 'clickTrashPurge'],
    modal: '.bn-note-purge-modal',
    expect: ['data-note-purge-confirm="true"', 'data-note-purge-trash="trash_demo_lajizi_001"', 'role="dialog"', 'aria-modal="true"', 'data-note-purge-submit="true"', 'data-note-purge-cancel="true"'],
    expectText: ['永久清除这条笔记？', '将永久删除', '全部历史版本和逐字稿', '之后无法恢复', '取消', '永久清除'],
    probe: PROBE_LIFECYCLE_PURGE
  },
  {
    name: 'lifecycle-trash-confirm',
    label: '移入回收站确认：最新版本加载就绪、说明与取消/移入按钮（宽/窄）',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    scenario: { lifecycle: true },
    steps: ['openLibrary', 'openNoteMenu', 'clickNoteTrash'],
    modal: '.bn-trash-confirm-modal',
    expect: ['data-note-trash-confirm="true"', 'data-note-trash-state="ready"', 'data-note-trash-submit="true"', 'data-note-trash-cancel="true"', 'role="dialog"', 'aria-modal="true"'],
    expectText: ['移入回收站？', '将“辣子鸡：复炸、糍粑辣椒与一撮糖”移入回收站', '之后可恢复', '不会改动 B 站收藏或来源快照', '取消', '移入回收站'],
    probe: PROBE_LIFECYCLE_TRASH_CONFIRM
  },
  {
    name: 'lifecycle-read-personal',
    label: '阅读页标题旁修改按钮：笔图标、可点按钮、与标题并排或窄屏换行且不裁切；正文展示个人补充与已人工修改',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    ui: READ_UI,
    scenario: lifecyclePersonalScenario,
    bodySelectors: ['.bn-rd-title', '.bn-rd-step-t', '.bn-rd-proof-quote', '.bn-rd-personal-text'],
    expect: ['data-read-personal-note="true"', 'data-read-manual-title="true"', 'bn-rd-personal-text', 'bn-rd-manual', 'data-read-title-edit="true"', 'aria-label="编辑标题与补充"'],
    expectText: ['个人补充', '本人填写，不是视频证据', '已人工修改', '糍粑辣椒最后下锅'],
    probe: PROBE_LIFECYCLE_READ_PERSONAL
  },
  {
    name: 'lifecycle-library-tags',
    label: '笔记库摘要标签：manualTitle/hasPersonalNote 显示已人工修改与含个人补充（宽/窄）',
    theme: 'light',
    viewports: ['1440x900', '390x800'],
    scenario: lifecycleTagsScenario,
    steps: ['openLibrary'],
    expect: ['data-note-flag="manual-title"', 'data-note-flag="personal-note"', 'data-lib-row-wrap'],
    expectText: ['已人工修改', '含个人补充'],
    probe: PROBE_LIFECYCLE_LIBRARY_TAGS
  }
]

export function pageHtml(body, theme, css, extraCss) {
  const tokens = theme === 'dark' ? TOKENS.dark : (theme === 'host-cool' ? TOKENS.hostCool : TOKENS.light)
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>browser-smoke</title>' +
    '<style>' +
    'html,body{margin:0;height:100%;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);' +
    'font-family:"Microsoft YaHei UI","Noto Sans SC","Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}' +
    'body{overflow:hidden}' +
    '.frame{height:100%;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base)}' +
    '.frame>.bn-root{height:100%;flex:1 1 auto;min-height:0;display:flex;flex-direction:column}' +
    ':root{' + tokens + '}' +
    (extraCss || '') +
    '</style>' +
    '<style data-bn-style="dsh-zhiku">' + css + '</style>' +
    '</head><body><div class="frame" data-smoke-theme="' + theme + '">' + body + '</div></body></html>'
}

function navTo(page) {
  return function (el) {
    return el.tag === 'button' && typeof el.props.className === 'string' && el.props.className.indexOf('bn-s-item') >= 0 && el.props['data-nav'] === page
  }
}

function byProp(key, value) {
  return function (el) { return el.tag === 'button' && el.props[key] === value }
}

function labelText(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(labelText).join('')
  if (typeof node === 'object' && node.children) return labelText(node.children)
  return ''
}

function byButtonLabel(label) {
  return function (el) {
    return el.tag === 'button' && labelText(el.children).replace(/\s+/g, ' ').trim() === label
  }
}

function drag(runtime, key, dx) {
  const props = runtime.elementProps(function (el) { return el.props && el.props['data-rz'] === key })
  if (!props) return false
  const start = Number(props['aria-valuenow']) || 0
  const started = runtime.callHandler(function (el) { return el.props && el.props['data-rz'] === key }, 'onPointerDown', { button: 0, clientX: start })
  if (!started) return false
  runtime.fireWindow('pointermove', { clientX: start + dx })
  runtime.fireWindow('pointerup', {})
  return true
}

/** Step implementations: click the same trigger a user would click. */
// The Node runtime's stub nodes have no CSS layout, so a plain runtime.click
// would hand the menu a viewport-sized trigger rect. For the lifecycle menu
// triggers we pass a currentTarget rectangle measured from the real rendered
// page at these viewports (the trigger button sits 37px / 31px from the right
// edge at 1440 / 390), so client.js's own clamp is exercised with the geometry
// it really sees. Menu items and dialogs still use plain runtime.click.
function menuTriggerBox(width, kind) {
  if (width === 1440) {
    const top = kind === 'trash' ? 232.875 : 220.375
    return { left: 1369, top: top, right: 1403, bottom: top + 34, width: 34, height: 34 }
  }
  if (width === 390) return { left: 327, top: 375.125, right: 359, bottom: 407.125, width: 32, height: 32 }
  const wide = width > 760
  const size = wide ? 34 : 32
  const right = width - (wide ? 37 : 31)
  const top = wide ? (kind === 'trash' ? 233 : 220) : 375
  return { left: right - size, top: top, right: right, bottom: top + size, width: size, height: size }
}

function clickRowMenu(runtime, ctx, value, kind) {
  const box = menuTriggerBox(ctx.width, kind)
  const target = {
    getBoundingClientRect: function () { return Object.assign({ x: box.left, y: box.top }, box) },
    focus: function () {}, blur: function () {}, contains: function () { return false },
    querySelector: function () { return null }, querySelectorAll: function () { return [] },
    closest: function () { return null }
  }
  return runtime.callHandler(function (el) {
    return el.tag === 'button' && el.props && el.props['data-lib-row-menu'] === value
  }, 'onClick', { currentTarget: target, target: target })
}

function aiProfilePart(runtime, feature, predicate) {
  const root = runtime.elements().find(function (el) {
    return el.tag === 'details' && el.props && el.props['data-ai-profile'] === feature
  })
  if (!root) return function () { return false }
  const prefix = root.path + '/'
  return function (el) {
    return el.path && el.path.indexOf(prefix) === 0 && predicate(el)
  }
}

const STEPS = {
  openKb: function (runtime) { return runtime.click(navTo('kb')) },
  openLibrary: function (runtime) { return runtime.click(navTo('library')) },
  openFirstNote: function (runtime, ctx) { return runtime.click(byProp('data-open-note', ctx.fixtures.note.id)) },
  openKbTitle: function (runtime, ctx) { return runtime.click(byProp('data-open-note-title', ctx.fixtures.note.id)) },
  openTemplates: function (runtime) { return runtime.click(navTo('templates')) },
  openSettings: function (runtime) { return runtime.click(navTo('settings')) },
  expandAccountTools: function (runtime) { return runtime.click(byProp('data-settings-toggle', 'account.write')) },
  expandAccountWatch: function (runtime) { return runtime.click(byProp('data-settings-toggle', 'account.watch')) },
  expandEditorial: function (runtime) { return runtime.click(byProp('data-settings-toggle', 'editorial')) },
  openRuntimeCard: function (runtime) {
    const handled = runtime.callHandler(function (el) { return el.tag === 'details' && el.props && el.props['data-editorial-runtime'] === 'true' }, 'onToggle', { currentTarget: { open: true } })
    return handled
  },
  addRuntimeFallback: function (runtime) { return runtime.click(byProp('data-setting', 'runtimeFallbackAdd')) },
  expandSnapshotGroup: function (runtime) { return runtime.click(byProp('data-settings-toggle', 'snapshot')) },
  openAccountLogin: function (runtime, ctx) { return runtime.click(byButtonLabel(ctx.t('accountSwitch'))) },
  chooseCookieLogin: function (runtime, ctx) { return runtime.click(byButtonLabel(ctx.t('accountLoginUseCookie'))) },
  fillFolderCreateName: function (runtime, ctx) {
    return runtime.callHandler(function (el) { return el.tag === 'input' && el.props['aria-label'] === ctx.t('accountWriteName') }, 'onChange', { target: { value: '周末下厨' } })
  },
  armCreateFolder: function (runtime, ctx) { return runtime.click(byButtonLabel(ctx.t('accountWriteCreate'))) },
  clickGrantSwitch: function (runtime) { return runtime.click(byProp('data-setting', 'gate-accountWrites')) },
  cancelGrantFirst: function (runtime, ctx) { return runtime.click(byButtonLabel(ctx.t('cancel'))) },
  enableWriteGrant: function (runtime) { return runtime.click(byProp('data-action', 'enable-write-grant')) },
  revokeWriteGrant: function (runtime) { return runtime.click(byProp('data-action', 'revoke-write-grant')) },
  expandFolderCreateCard: function (runtime) { return runtime.click(byProp('data-write-toggle-button', 'folder-create')) },
  expandRelations: function (runtime) { return runtime.click(byProp('data-write-toggle-button', 'relations')) },
  expandBatchCard: function (runtime) { return runtime.click(byProp('data-write-toggle-button', 'batch')) },
  fillAutoSync15: function (runtime) { return runtime.callHandler(function (el) { return el.tag === 'input' && el.props['data-auto-sync-input'] === 'minutes' }, 'onChange', { target: { value: '15' } }) },
  saveAutoSync: function (runtime) { return runtime.click(byProp('data-auto-sync-action', 'save')) },
  fillWatchInterval120: function (runtime) { return runtime.callHandler(function (el) { return el.tag === 'input' && el.props['data-watch-field'] === 'intervalMinutes' }, 'onChange', { target: { value: '120' } }) },
  saveWatchRules: function (runtime) { return runtime.click(byProp('data-watch-action', 'save')) },
  armWatchRun: function (runtime) { return runtime.click(byProp('data-watch-action', 'run')) },
  switchAccountToSecond: function (runtime) {
    return runtime.callHandler(function (el) { return el.tag === 'select' && el.props['data-account-switcher-select'] === 'true' }, 'onChange', { target: { value: '20002' } })
  },
  verifySwitchApiCalled: function (runtime, ctx) {
    const calls = ctx.api.calls.filter(function (c) { return c.action === 'switch_account' })
    return calls.length === 1 && Number(calls[0].payload && calls[0].payload.mid) === 20002
  },
  armLogout: function (runtime) { return runtime.click(byProp('data-account-action', 'logout')) },
  cancelLogout: function (runtime, ctx) { return runtime.click(byButtonLabel(ctx.t('cancel'))) },
  verifyNoLogoutApiCalled: function (runtime, ctx) {
    return ctx.api.calls.filter(function (c) { return c.action === 'logout_account' || c.action === 'clear_bili_cookie' }).length === 0
  },
  confirmLogout: function (runtime) { return runtime.click(byProp('data-account-confirm', 'logout')) },
  verifyLogoutApiCalledOnce: function (runtime, ctx) {
    return ctx.api.calls.filter(function (c) { return c.action === 'logout_account' }).length === 1
  },
  armRemove: function (runtime) { return runtime.click(byProp('data-account-action', 'remove')) },
  chooseRemoveTargetSecond: function (runtime) {
    return runtime.callHandler(function (el) { return el.tag === 'select' && el.props['data-remove-target'] === 'true' }, 'onChange', { target: { value: '20002' } })
  },
  confirmRemove: function (runtime) { return runtime.click(byProp('data-account-confirm', 'remove')) },
  verifyRemoveApiPayload: function (runtime, ctx) {
    const removes = ctx.api.calls.filter(function (c) { return c.action === 'remove_account' })
    const logouts = ctx.api.calls.filter(function (c) { return c.action === 'logout_account' || c.action === 'clear_bili_cookie' })
    return removes.length === 1 && Number(removes[0].payload && removes[0].payload.mid) === 20002 && logouts.length === 0
  },
  openLocalCleanup: function (runtime) { return runtime.click(byProp('data-account-action', 'clean-local')) },
  chooseCleanupOwnerSecond: function (runtime) {
    return runtime.callHandler(function (el) { return el.tag === 'select' && el.props['data-cleanup-owner'] === 'true' }, 'onChange', { target: { value: '20002' } })
  },
  chooseCleanupOwnerFirst: function (runtime) {
    return runtime.callHandler(function (el) { return el.tag === 'select' && el.props['data-cleanup-owner'] === 'true' }, 'onChange', { target: { value: '10001' } })
  },
  tickCleanupFolder201: function (runtime) {
    return runtime.callHandler(function (el) { return el.tag === 'input' && el.props['data-cleanup-folder'] === 'fav_201' }, 'onChange', { target: { checked: true } })
  },
  tickCleanupFolderFirst: function (runtime) {
    return runtime.callHandler(function (el) { return el.tag === 'input' && el.props['data-cleanup-folder'] === 'fav_1' }, 'onChange', { target: { checked: true } })
  },
  armCleanupReview: function (runtime) { return runtime.click(byProp('data-cleanup-review', 'true')) },
  confirmCleanupRemove: function (runtime) { return runtime.click(byProp('data-cleanup-confirm-btn', 'true')) },
  verifyNoCleanupRemoveYet: function (runtime, ctx) {
    return ctx.api.calls.filter(function (c) { return c.action === 'remove_account_local_assets' }).length === 0
  },
  verifyCleanupAutoOpenedClean: function (runtime, ctx) {
    const removes = ctx.api.calls.filter(function (c) { return c.action === 'remove_account_local_assets' }).length
    const lists = ctx.api.calls.filter(function (c) { return c.action === 'list_account_local_assets' && Number(c.payload && c.payload.mid) === 20002 }).length
    return removes === 0 && lists >= 1
  },
  verifyCleanupRemoveApiPayload: function (runtime, ctx) {
    const calls = ctx.api.calls.filter(function (c) { return c.action === 'remove_account_local_assets' })
    if (calls.length !== 1) return false
    const p = calls[0].payload || {}
    return p.confirm === true && Number(p.mid) === 20002 && (p.collectionIds || []).indexOf('fav_201') >= 0 && (p.noteIds || []).indexOf('note_second_a') >= 0
  },
  jumpToWatch: function (runtime) { return runtime.click(byProp('data-settings-jump', 'account.watch')) },
  watchSelectNone: function (runtime) {
    return runtime.callHandler(function (el) { return el.tag === 'input' && el.props['data-watch-select-all'] === 'true' }, 'onChange', { target: { checked: false } })
  },
  watchTickFirstRow: function (runtime) {
    return runtime.callHandler(function (el) { return el.tag === 'input' && el.props['data-watch-folder'] !== undefined }, 'onChange', { target: { checked: true } })
  },
  verifyWatchSavedAllFalse: function (runtime, ctx) {
    const saves = ctx.api.calls.filter(function (c) { return c.action === 'set_watch_rules' })
    if (saves.length !== 1) return false
    const folders = saves[0].payload && saves[0].payload.patch && saves[0].payload.patch.folders
    return !!folders && Object.keys(folders).length === 3 && Object.keys(folders).every(function (k) { return folders[k].autoNote === false })
  },
  selectBatchTargetFav3: function (runtime) { return runtime.callHandler(function (el) { return el.tag === 'select' && el.props['data-batch-field'] === 'fav-target' }, 'onChange', { target: { value: 'fav_3' } }) },
  checkBatchVideos: function (runtime) {
    const first = runtime.callHandler(function (el) { return el.tag === 'input' && el.props['data-batch-field'] === 'fav-video' && el.props['data-bvid'] === 'BV1demo00001' }, 'onChange', { target: { checked: true } })
    const second = runtime.callHandler(function (el) { return el.tag === 'input' && el.props['data-batch-field'] === 'fav-video' && el.props['data-bvid'] === 'BV1demo00002' }, 'onChange', { target: { checked: true } })
    return first && second
  },
  submitBatch: function (runtime) { return runtime.click(byProp('data-batch-action', 'submit')) },
  openAiAssessment: function (runtime) {
    return runtime.callHandler(function (el) { return el.tag === 'details' && el.props['data-ai-profile'] === 'assessment' }, 'onToggle', { currentTarget: { open: true } })
  },
  openAiSynthesis: function (runtime) {
    return runtime.callHandler(function (el) { return el.tag === 'details' && el.props['data-ai-profile'] === 'synthesis' }, 'onToggle', { currentTarget: { open: true } })
  },
  chooseAssessmentProviderMagpie: function (runtime) {
    return runtime.callHandler(aiProfilePart(runtime, 'assessment', function (el) { return el.tag === 'select' && el.props['data-ai-field'] === 'provider' }), 'onChange', { target: { value: 'magpie' } })
  },
  saveAssessmentModel: function (runtime) {
    return runtime.click(aiProfilePart(runtime, 'assessment', function (el) { return el.tag === 'button' && el.props['data-ai-action'] === 'save-model' }))
  },
  chooseSynthesisProviderLocal: function (runtime) {
    return runtime.callHandler(aiProfilePart(runtime, 'synthesis', function (el) { return el.tag === 'select' && el.props['data-ai-field'] === 'provider' }), 'onChange', { target: { value: 'local' } })
  },
  saveSynthesisModel: function (runtime) {
    return runtime.click(aiProfilePart(runtime, 'synthesis', function (el) { return el.tag === 'button' && el.props['data-ai-action'] === 'save-model' }))
  },
  editAssessmentSystemPrompt: function (runtime) {
    return runtime.click(aiProfilePart(runtime, 'assessment', function (el) { return el.tag === 'button' && el.props['data-ai-action'] === 'edit-prompt' && el.props['data-ai-prompt'] === 'system' }))
  },
  fillAssessmentSystemPrompt: function (runtime) {
    return runtime.callHandler(aiProfilePart(runtime, 'assessment', function (el) { return el.tag === 'textarea' && el.props['data-ai-field'] === 'prompt-system' }), 'onChange', { target: { value: '判断自定义系统模板 {{evidenceJson}}' } })
  },
  saveAssessmentSystemPrompt: function (runtime) {
    return runtime.click(aiProfilePart(runtime, 'assessment', function (el) { return el.tag === 'button' && el.props['data-ai-action'] === 'save-prompt' && el.props['data-ai-prompt'] === 'system' }))
  },
  editSynthesisUserPrompt: function (runtime) {
    return runtime.click(aiProfilePart(runtime, 'synthesis', function (el) { return el.tag === 'button' && el.props['data-ai-action'] === 'edit-prompt' && el.props['data-ai-prompt'] === 'user' }))
  },
  fillSynthesisUserPrompt: function (runtime) {
    return runtime.callHandler(aiProfilePart(runtime, 'synthesis', function (el) { return el.tag === 'textarea' && el.props['data-ai-field'] === 'prompt-user' }), 'onChange', { target: { value: '成文自定义用户模板 {{evidenceJson}}' } })
  },
  saveSynthesisUserPrompt: function (runtime) {
    return runtime.click(aiProfilePart(runtime, 'synthesis', function (el) { return el.tag === 'button' && el.props['data-ai-action'] === 'save-prompt' && el.props['data-ai-prompt'] === 'user' }))
  },
  openPalette: function (runtime) { return runtime.click(function (el) { return el.tag === 'button' && (el.props['data-search'] === 'true' || el.props['data-more'] === 'true') }) },
  openVideo: function (runtime) { return runtime.click(byProp('data-set-view', 'video')) },
  openEvidence: function (runtime) { return runtime.click(byProp('data-set-view', 'evidence')) },
  openWeb: function (runtime) { return runtime.click(byProp('data-set-view', 'web')) },
  collapseMargin: function (runtime) { return runtime.click(byProp('data-tool', 'margin')) },
  toggleSide: function (runtime) { return runtime.click(byProp('data-fold', 'true')) },
  openRailDrawer: function (runtime) { return runtime.click(byProp('data-fold', 'true')) },
  refreshWeb: function (runtime) { return runtime.click(byProp('data-web-action', 'refresh')) },
  chooseCollection: function (runtime) { return runtime.click(byProp('data-collection', 'fav_1')) },
  chooseSource: function (runtime) { return runtime.click(byProp('data-open-source', 'bilibili')) },
  toggleRail: function (runtime) { return runtime.click(byProp('data-rail-toggle', 'bilibili')) },
  filterWait: function (runtime) { return runtime.click(byProp('data-lib-filter', 'wait')) },
  filterConf: function (runtime) { return runtime.click(byProp('data-lib-filter', 'conf')) },
  openTemplateEditor: function (runtime) { return runtime.click(byProp('data-tpl-edit', 'recipe')) },
  toggleReceiptDefault: function (runtime) { return runtime.click(byProp('data-setting', 'receiptDefaultOpen')) },
  expandSettingsSnapshot: function (runtime) { return runtime.click(byProp('data-settings-toggle', 'snapshot')) },
  expandSettingsEditorial: function (runtime) { return runtime.click(byProp('data-settings-toggle', 'editorial')) },
  expandSettingsTranscript: function (runtime) { return runtime.click(byProp('data-settings-toggle', 'transcript')) },
  expandSettingsEvidence: function (runtime) { return runtime.click(byProp('data-settings-toggle', 'evidence')) },
  expandSettingsMore: function (runtime) { return runtime.click(byProp('data-settings-toggle', 'notes.workspace')) },
  openPrune: function (runtime) { return runtime.click(byProp('data-setting', 'cleanup')) },
  openJournal: function (runtime) { return runtime.click(byProp('data-action', 'open-write-journal')) },
  openWriteGate: function (runtime) { return runtime.click(byProp('data-action', 'open-write-gate')) },
  confirmPrune: function (runtime) { return runtime.click(byProp('data-action', 'prune-confirm')) },
  applyTemplate: function (runtime) { return runtime.click(byProp('data-tpl-apply', 'recipe')) },
  retryVideo: function (runtime) { return runtime.click(byProp('data-video-retry', 'true')) },
  expandArchived: function (runtime) { return runtime.click(byProp('data-kb-archived', 'bilibili')) },
  openProjectManager: function (runtime) { return runtime.click(byProp('data-top', 'manage-projects')) },
  dragSide: function (runtime) { return drag(runtime, 'side', 70) },
  dragSideWide: function (runtime) { return drag(runtime, 'side', 320) },
  dragChat: function (runtime) { return drag(runtime, 'chat', -70) },
  openNoteMenu: function (runtime, ctx) { return clickRowMenu(runtime, ctx, ctx.fixtures.note.id, 'note') },
  clickNoteEdit: function (runtime) { return runtime.click(byProp('data-note-action', 'edit')) },
  clickNoteTrash: function (runtime) { return runtime.click(byProp('data-note-action', 'trash')) },
  toggleTrashView: function (runtime) { return runtime.click(byProp('data-nav', 'trash')) },
  openTrashMenu: function (runtime, ctx) { return clickRowMenu(runtime, ctx, ctx.fixtures.trash.items[0].trashId, 'trash') },
  clickTrashPurge: function (runtime) { return runtime.click(byProp('data-trash-action', 'purge')) },
  clickTrashRestore: function (runtime) { return runtime.click(byProp('data-trash-action', 'restore')) }
}

export function createPageBuilder(options) {
  const pluginDir = options.pluginDir
  const clientPath = process.env.BN_SMOKE_CLIENT || path.join(pluginDir, 'client.js')
  const pageSpecs = options.pages || PAGES
  const cache = new Map()

  async function build(name, viewport) {
    const cacheKey = name + '@' + viewport
    if (cache.has(cacheKey)) return cache.get(cacheKey)
    const spec = pageSpecs.find(function (page) { return page.name === name })
    if (!spec) throw new Error('browser-smoke: unknown page ' + name)
    const parts = String(viewport).split('x')
    const width = Number(parts[0])
    const height = Number(parts[1])
    const runtime = createRuntime({ width: width, height: height })
    const module2 = await runtime.load(clientPath)
    const T = module2.__test
    const H = T.helpers
    const C = T.components
    const D = T.dictionaries.zh
    const missingKeys = new Set()
    const t = function (key) {
      const value = D[key]
      if (typeof value !== 'string') {
        missingKeys.add(key)
        return key
      }
      return value
    }
    const fixtures = createFixtures(T, H, pluginDir)
    const scenario = typeof spec.scenario === 'function' ? (spec.scenario(fixtures) || {}) : (spec.scenario || {})
    const api = createApi(fixtures, scenario)
    const seed = Object.assign({}, H.defaultUiState(), { activeNoteId: fixtures.note.id }, spec.ui ? spec.ui(fixtures, api, H) : {})
    runtime.storage.set(T.storageKey, JSON.stringify(H.storedUiPayload(H.normalizeUiState(seed))))
    const projectStore = createProjectStore(WORKSPACE_PROJECT.activeProject, WORKSPACE_PROJECT.projects, null)
    const theme = spec.theme || 'light'
    const quotes = []
    const common = {
      t: t,
      api: api,
      focusNative: function () { return { ok: true } },
      projectStore: projectStore,
      runtime: createRuntimeStore(),
      overlay: true,
      onClose: function () {},
      quoteToChat: function (payload) { quotes.push(payload); return { ok: true, mode: 'quote', inserted: true } },
      canQuote: function () { return true },
      canAskNative: function () { return true }
    }
    let root
    const hostPanels = []
    const chatStub = spec.chat
      ? {
          prepare: function () { return Promise.resolve({ ok: true }) },
          canOpen: function () { return true },
          consumeSuppressed: function () { return false },
          open: function () { return Promise.resolve({ ok: true, id: 'stub' }) },
          syncScope: function () { return Promise.resolve({ ok: true }) }
        }
      : null
    if (spec.render === 'overlay') {
      const base = { left: 0, top: 0, width: Math.max(600, width - 340), height: height }
      const splitSnap = { active: true, busy: false, chatW: 340, geom: base }
      const listeners = []
      const split = {
        snapshot: function () { return Object.assign({}, splitSnap) },
        subscribe: function (fn) { listeners.push(fn); return function () { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1) } },
        close: function () {},
        setChatW: function (value) {
          splitSnap.chatW = Math.max(0, Math.round(Number(value) || 340))
          splitSnap.geom = Object.assign({}, base, { width: Math.max(0, width - splitSnap.chatW) })
          for (const fn of listeners.slice()) fn(split.snapshot())
        }
      }
      root = runtime.React.createElement(C.OverlayShell, Object.assign({}, common, { split: split, chat: chatStub }))
    } else if (spec.render === 'main') {
      const mainSplit = {
        snapshot: function () { return { active: false, busy: false, chatW: 340, geom: null } },
        subscribe: function () { return function () {} },
        open: function () { return Promise.resolve({ ok: false, error: 'NO_CONVERSATION' }) },
        close: function () { return { ok: true, active: false } },
        setChatW: function () {}
      }
      root = runtime.React.createElement(C.Workbench, Object.assign({}, common, {
        overlay: false,
        surface: 'main',
        split: mainSplit,
        chatW: seed.chatWidth,
        selectHostPanel: function (id) { hostPanels.push(id); return true },
        chat: chatStub,
        readerWaitMs: 0
      }))
    } else {
      root = runtime.React.createElement(C.Workbench, Object.assign({}, common, { chat: chatStub, chatW: seed.chatWidth }))
    }
    let html = await runtime.settle(root)
    const missing = []
    for (const stepName of spec.steps || []) {
      const step = STEPS[stepName]
      if (!step) { missing.push('unknown step ' + stepName); continue }
      const clicked = step(runtime, { t: t, api: api, root: root, quotes: quotes, fixtures: fixtures, width: width, height: height })
      if (!clicked) { missing.push('trigger for ' + stepName + ' was not rendered'); continue }
      html = await runtime.settle(root)
    }
    const expect = (spec.expect || []).slice()
    for (const needle of expect) {
      if (needle.indexOf(' ') > 0) {
        // "bn-side is-collapsed" means a class token list: every token must appear inside one class attribute.
        const tokens = needle.split(' ')
        const pattern = new RegExp('class="[^"]*' + tokens.map(function (token) { return '(?=[^"]*\\b' + token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b)' }).join('') + '[^"]*"')
        if (!pattern.test(html)) missing.push('expected class combination missing: ' + needle)
        continue
      }
      if (html.indexOf(needle) < 0) missing.push('expected markup missing: ' + needle)
    }
    for (const needle of spec.expectAbsent || []) {
      if (html.indexOf(needle) >= 0) missing.push('unexpected markup present: ' + needle)
    }
    for (const needle of spec.expectText || []) {
      if (html.indexOf(needle) < 0) missing.push('expected copy missing: ' + needle)
    }
    let hostFailure = ''
    if (spec.expectHostCalls && JSON.stringify(hostPanels) !== JSON.stringify(spec.expectHostCalls)) {
      hostFailure = 'host panel calls ' + JSON.stringify(hostPanels) + ' != ' + JSON.stringify(spec.expectHostCalls)
    }
    const result = {
      name: name,
      label: spec.label,
      hostFailure: hostFailure,
      theme: theme,
      viewport: viewport,
      width: width,
      height: height,
      html: html,
      bodySelectors: spec.bodySelectors || [],
      probe: spec.probe || '',
      missing: missing,
      renderErrors: runtime.errors.slice(),
      renderWarnings: runtime.warnings.slice(),
      missingKeys: Array.from(missingKeys).sort(),
      quotes: quotes.slice(),
      stats: runtime.stats()
    }
    result.fileHtml = pageHtml(result.html, theme, T.css, spec.frameCss || '')
    cache.set(cacheKey, result)
    return result
  }

  function list() {
    return pageSpecs.map(function (page) {
      return { name: page.name, label: page.label, theme: page.theme, viewports: page.viewports.slice(), steps: (page.steps || []).slice(), modal: page.modal || '' }
    })
  }

  return { list: list, build: build, clipSelectors: CLIP_SELECTORS }
}
