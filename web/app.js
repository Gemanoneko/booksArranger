'use strict';
const $ = id => document.getElementById(id);
const token = document.querySelector('meta[name="books-token"]').content;
let offset = 0, search = '', selectedPath = null, selectedRow = null, reviewRow = null, rows = [], lastKey = null;
let dirty = false, busy = false, polling = false, ended = false, timer = null, state = null;
let view='candidates',totalRows=0,selectedLibrary=null;
let automaticRequest=null,automaticFlight=null,automaticResultKey=null,automaticInspectorKey=null;
const jobControlFlights=new Map();let jobControlNote='';
const STOPPING_LINE='Stopping automatic processing…';  // Stop's own line (Q8), cleared once processing has stopped
let manualMetadataTouched=false,manualTrackTouched=false,manualDraftLease=null,draftLeaseFailure='',draftLeaseQueue=Promise.resolve();
const filters={files:'all',candidates:'converted'};
const filterOptions={files:[['all','All files'],['errors','Read errors'],['review','Needs metadata review'],['preview','Preview available'],['missing','No longer found']],candidates:[['converted','Audiobook Ready'],['all','All candidates'],['jobs','Queued / creating'],['held','Held'],['recording_review','Recording review'],['errors','Source read errors'],['changed','Candidate changed'],['output_attention','Output needs attention'],['restarted','Started over']]};
const form = $('review-form');
const fields = ['original_language','title','author','canonical_author','narrator','universe','series','number','genre','topic'];
// Futaba's 0.22.0 QA, m-4: the Accepted evidence never shows names or rule numbers ("(Sergei 2026-10-24, ruling 6b)",
// "Sergei's rule (ruling 12)"). The stored evidence stays as recorded; only its display is worded neutrally, as the
// grouping line is (groups.shown_grouping).
function plainEvidence(text){
  return String(text ?? '').replace(/\s*\((?:Sergei\b|rulings?\s+\d)[^()]*\)/g,'').replace(/\bSergei's\b/g,'your').replace(/\bSergei\s+rulings?\s+\d+[a-z]?/g,'your earlier answer')
    .replace(/\brulings?\s+\d+[a-z]?(?:\s+and\s+\d+[a-z]?)?(?:'s)?/gi,'your rules').replace(/\bSergei\b/g,'you');
}
let proposalId=null,coverId=null,trackDraft=null,trackDirty=false,noteOnlyDirty=false,coverSequence=0,mergeRenderKey=null,proposalRenderKey=null,memberRenderKey=null,coverRenderKey=null;
const selectedBooks=new Map(),coverObjects=[];
let inspectorIdentity=null,inspectSequence=0;
const inspectorObjects=[];
let recoveryPanel=null,recoveryConfirmation=null,recoverySubmitting=false,recoveryDisconnected=false;
let retryPending=null,retryResult=null,retryEpoch=0;
// v0.16.12: a Retry/Repair press the server accepted (or may have) is remembered per book, so a list read from
// before it never repaints the book as an enabled Retry; only the server's own state or refusal replaces it.
const pressed=new Map(),PRESS_MEMORY=10*60*1000;let heldRow=null,retrySelectedConfirm=null,retrySelectedRun=false;
let listTicket=0,listPending='',paintedContext='',attentionGroup='all',retryAllRun=null,retryAllConfirm=null,stripNote='',listGeneration=0;
const rowRetries=new Map();
const lookupNotes=new Map();  // 0.31.0 (Judy 5): the hint of a book that waits for its online answer, by book id
const pendingFolders=new Set(),folderMessages=new Map(),folderAttempts=new Map();
// Start over, "Let the app handle it" and Clear working files (RefusedRetry follow-ups 2-4, Sergei 2026-10-19).
// restartResult: the panel note for a book whose press left it with no control (it now shows its Started over state).
let restartResult=null,discardConfirmation=null,releaseRun=false,restartCounts=null;
// The one to-do list (Judy, AttentionTodo UX 2026-10-24): rows that ask Sergei, by book id. Drafts survive polls, paging and
// chip changes and are dropped on Approve; done/results/checked are the per-row outcomes shown until the row leaves.
let askBulk=false,approveConfirm=null;
const askPendings=new Map();  // book id -> {id, kind, at}: a row's press on its way (one per row; rows never hold each other)
const metadataApprovals=new Set();
let editSeq=0,metaSave=null,metaAgain=false;  // Save preview metadata (2026-10-26)
const askRows=new Map(),askDrafts=new Map(),askDone=new Map(),askResults=new Map(),askChecked=new Map();
// Delete book (ruling 23): its row buttons, its row hints, the press reading the list, and the open dialog.
const deleteButtons=new Map(),deleteNotes=new Map();let deletePending=null,deleteDialog=null,focusPlan=null,deleteNext=null;
// The Delete book or Remove this copy pressed while another book's dialog was being prepared or open: it opens next (ruling 35).
function deleteNextPress(){const id=deleteNext;deleteNext=null;if(id && deleteButtons.has(id) && !deletePending && !deleteDialog)deletePress(id);}
// Queued Retry, Repair and Delete book (0.22.1, Judy's spec section 1): the engine's queue as last read, and the page's own
// notes. queuePresses: a Retry press on its way while the page is busy (book id). queueNotes: an outcome's row line until
// the next press, a filter change or a status change. queueLate: queued ids whose Cancel came too late (its line, Cancel
// hidden).
let queueState={queued:[],running:null},queueStripOutcome=null;
const queuePresses=new Map(),queueNotes=new Map(),queueSeen=new Set(),queueCancels=new Set(),queueLate=new Map();
// 0.30.0 item D (Join into one book) and Sergei's answer 9 (Cancel an accepted Retry or Repair): see joinSelection below.
const joinRows=new Map(),joinCancels=new Set(),joinLate=new Map(),withdrawing=new Set(),keepPending=new Set(),keepNotes=new Map();let joinDialog=null,joinSeq=0,joinShow=null;

let routingPreviewTimer=null,routingPreviewSequence=0;
function queueRoutingPreview(){
  if(routingPreviewTimer!==null)clearTimeout(routingPreviewTimer);const seq=++routingPreviewSequence;
  if(selectedRow?.kind!=='candidate')return;
  const original=selectedRow,library=selectedLibrary,review={};for(const field of fields)review[field]=form.elements.namedItem(field).value.trim();
  review.multi_author=form.elements.namedItem('multi_author').checked;review.anthology=form.elements.namedItem('anthology').checked;review.light_novel=!!form.elements.namedItem('light_novel')?.checked && !review.anthology;
  $('routing-preview-label').textContent='Unsaved destination preview';$('routing-preview-path').textContent='Checking destination…';
  routingPreviewTimer=setTimeout(async()=>{routingPreviewTimer=null;try{const response=await request('/api/candidate/routing-preview',{library,id:original.id,revision:original.revision,review});if(seq!==routingPreviewSequence||selectedRow?.id!==original.id)return;$('routing-preview-path').textContent=response.preview?.path || response.preview?.reason || 'Confirm the cycle or universe';}catch(error){if(seq===routingPreviewSequence&&selectedRow?.id===original.id)$('routing-preview-path').textContent=error.message;}},250);
}
function routingControls() {
  const audio=['audiobook','candidate'].includes(selectedRow?.kind);
  const anthology=audio && form.elements.namedItem('anthology').checked;
  for(const element of document.querySelectorAll('.audio-only'))element.hidden=!audio;
  form.elements.namedItem('author').disabled=false;
  form.elements.namedItem('multi_author').disabled=false;
  $('author-folder-help').hidden=!anthology;
  $('multi-author-help').hidden=false;
  renderNamesInputs();  // 0.22.3 (ruling 40): a book's name inputs stay off and hidden
}
function viewControls(){
  const audio=$('library').value==='Audiobooks';
  $('view').hidden=!audio;$('view-label').hidden=!audio;
  if(!audio)view='files';
  if(!filterOptions[view].some(([value])=>value===filters[view]))filters[view]=view==='candidates'?'converted':'all';
  $('view').value=view;
  $('filter').replaceChildren();
  // Before the library part arrives the Status filter has one option, "Loading…" ("Not loaded" when Stopped), 3.5.
  if(LS && loadingActive && !(state && partReady('library'))){const option=document.createElement('option');option.textContent=loadStopped()?'Not loaded':loadedByShell()?(loadedStuck?'Not ready':'Preparing…'):'Loading…';$('filter').append(option);}
  else for(const [value,label] of filterOptions[view]){const option=document.createElement('option');option.value=value;option.textContent=label;if(FILTER_TITLES[value])option.title=FILTER_TITLES[value];$('filter').append(option);}
  $('filter').value=filters[view];
  $('filter').title=FILTER_TITLES[filters[view]] || 'Filter the saved results in this library.';
  for(const id of ['automatic-controls','automatic-help','automatic-policy','automatic-status-block'])$(id).hidden=!audio;
  $('search-label').textContent=view==='files'?'Path contains':'Candidate contains';
  inventoryIntro.textContent=view==='files'?'Each row is a source file, including chapter tracks and companion files. Switch to Book candidates to review audiobook groups.':'Automatic processing researches book candidates and converts confident matches. Held books stay out of the queue; manual review is optional.';
  $('batch-controls').hidden=!audio || view!=='candidates' || !booksOnScreen();  // no "Select this page" before the books
  gateLoading();  // the titles above are the controls' own; while loading the gate's sentence stays (3.6)
}
const FILTER_TITLES={held:'Show books that automatic processing could not safely approve.',recording_review:'Show recordings marked for comparison, including verified distinct recordings.',
  restarted:'Show books you started over that automatic processing has not queued yet.'};
const connectionText='Connection interrupted; automatic processing may still be running. Retrying…';
const receivedStatus=new Map();
let refreshSequence=0;
let connectionNotice=$('connection-notice');
if(!connectionNotice){
  connectionNotice=document.createElement('p');connectionNotice.id='connection-notice';connectionNotice.hidden=true;
  connectionNotice.setAttribute('role','status');connectionNotice.setAttribute('aria-live','polite');
  $('message').insertAdjacentElement('afterend',connectionNotice);
}
let inventoryIntro=$('inventory-intro');
if(!inventoryIntro){inventoryIntro=document.createElement('p');inventoryIntro.id='inventory-intro';$('search-form').insertAdjacentElement('beforebegin',inventoryIntro);}
inventoryIntro.textContent='Each row is a source file, including chapter tracks and companion files. Book grouping, online metadata matching and merging are later steps.';

// ── Busy engine (Judy's 0.22.1 spec, section 4) ──
// In the desktop window a missing answer means "busy", never "interrupted": the shell closes the app itself, with its own
// message, when the engine process exits. So a slow answer sets no page-wide offline flag; a notice speaks after 3 s of
// silence, presses keep their pending face with the ladder below, and nothing reads "Connection interrupted" or "Local
// server unavailable". Browser mode (launch-web), where the server really can disappear, keeps the old words.
const BUSY_NOTICE='The app is busy with background work and answers slowly. This page refreshes by itself.';
const NOT_CONFIRMED={press:"This hasn't been confirmed yet. The app is busy with background work, so it may still go through. Check this row in a moment.",
  bulk:"The retry requests haven't been confirmed yet. They may still go through. Check the list in a moment.",
  discard:"The review may not have been discarded. The app hasn't confirmed it. Check the book before trying again.",
  delete:"The delete may not have finished. The app hasn't confirmed it. Check the list before trying again.",
  copy:"The removal may not have finished. The app hasn't confirmed it. Check the list before trying again."};
// A press that got no answer at all (4.3): the desktop's "not confirmed" line, else the browser's old one.
function lostLine(kind='press'){return desktopMode()?NOT_CONFIRMED[kind]:'Connection interrupted. Check the status above before trying again.';}
function desktopMode(){return !!shellApi;}
// Requests still waiting for an answer, and when each status read was answered, per library. Ruling 75a (Judy 0.24.1
// section 1.4): one source of truth for "the app is silent". List reads (/api/inventory) never count: a slow list beside a
// healthy status read is the stale-list line's (#list-stale), not "No answer for 2 min". The status read counts from the
// first one left unanswered (statusSilentSince), so its time limit and the next poll's read never restart that clock.
const inflight=new Map(),receivedAt=new Map();let inflightSeq=0,busyShown=false,statusSilentSince=null;
function oldestWait(now=Date.now()){let oldest=statusSilentSince;for(const started of inflight.values())if(oldest===null || started<oldest)oldest=started;return oldest===null?0:Math.max(0,now-oldest);}
const STATE_TIMEOUT=30000;  // ruling 75a: a status read with no answer by then ends, and the next poll asks again
// The press ladder (4.3): the normal pending note, then one sentence more as time passes.
let ladderClock=null;  // the tick's own time while it renders (a fake clock in tests)
function ladderNote(note,since,now=ladderClock ?? Date.now()){
  if(!note || !Number.isFinite(since))return note;const age=now-since;
  if(age<3000)return note;
  if(age<60000)return `${note} The app is busy with background work, so this takes longer.`;
  return `${note} Still waiting (${Math.floor(age/60000)} min). The app is busy with background work.`;
}
function wallClock(ms){const d=new Date(ms);return [d.getHours(),d.getMinutes(),d.getSeconds()].map(v=>String(v).padStart(2,'0')).join(':');}
// The work the last update named (4.2). 0.30.0 (Judy's spec, section 5): every running row, by its own label.
function busyPasses(){
  if(!state?.work)return [];
  return runningActs(shownRows(workOf())).map(row=>rowName(row));
}
// The top of the page while an answer is missing (4.2), desktop only and only after loading (the load strip owns it then).
function renderBusy(now=Date.now()){
  const age=desktopMode() && !ended && !loadingActive?oldestWait(now):0;
  if(age<3000){if(busyShown)clearBusy();return;}
  const passes=busyPasses();
  const text=age<120000?BUSY_NOTICE+(passes.length?'\nBusy with: '+passes.join(', ')+'.':''):`No answer for ${Math.floor(age/60000)} min: the app is busy with background work. Your files are not touched. If it goes on, quit from the tray and open Books Arranger again.`;
  if(connectionNotice.textContent!==text)connectionNotice.textContent=text;connectionNotice.hidden=false;
  const library=$('library').value,at=receivedAt.get(library),status=`Last update ${at?wallClock(at):'not received yet'} · ${receivedStatus.get(library) || 'No status received yet.'}`;
  if($('status').textContent!==status)$('status').textContent=status;
  if(!busyShown){busyShown=true;renderJobs();}
}
function clearBusy(){
  busyShown=false;connectionNotice.hidden=true;if(connectionNotice.textContent)connectionNotice.textContent='';
  const text=receivedStatus.get($('library').value);if(text && $('status').textContent!==text)$('status').textContent=text;
  if(state?.audiobook_jobs)renderJobs();
}
// Once a second: the notice, and the ladder of any press waiting 3 s or more.
function pressTick(now=Date.now()){
  renderBusy(now);renderListStale(now);  // the stale-list line (ruling 75a) moves on the same clock
  if(!loadingActive && state?.audiobook_jobs)renderFreshness(now);  // 0.30.0: the counts' age, once a second
  const since=[retryPending?.at,...[...askPendings.values()].map(item=>item.at),metaSave?.at,['deleting','queuing'].includes(deleteDialog?.state)?deleteDialog.at:null,...[...queuePresses.values()].map(item=>item.at)].filter(Number.isFinite);
  const clocks=clockSince(),reload=listWait && now-listWait.at>=1000 && !listWait.shown;if(reload)listWait.shown=true;
  if(since.some(at=>now-at>=3000) || clocks.some(at=>now-at>=2000) || since.some(at=>now-at>=2000) || reload){ladderClock=now;try{controls();if(rulesView.pending.size)renderAuthorRules();}finally{ladderClock=null;}if(['deleting','queuing'].includes(deleteDialog?.state))deleteStatusLine(now);}
}
function clearConnectionNotice(){
  recoveryDisconnected=false;
  // A status answer does not end the busy notice while another request (a slow press) still waits (4.2): no flicker.
  if(busyShown && oldestWait()>=3000)renderBusy();
  else{busyShown=false;connectionNotice.hidden=true;if(connectionNotice.textContent)connectionNotice.textContent='';}updateRecovery();renderAutomatic();renderJobs();controls();}
function refreshFailed(error){
  if(ended)return;
  if(loadingActive)return;  // the load strip owns silence while it is up: no notice, no "Last received" (Judy 7.7)
  // Desktop (4.1): no offline flag. An answer with an error is still shown; silence is the busy notice's (renderBusy).
  if(desktopMode()){if(error?.httpStatus){const prior=$('message').textContent;if(!prior.includes(error.message))message(prior ? prior+'\n'+error.message : error.message);}return;}
  if(error.httpStatus){
    const prior=$('message').textContent;
    if(!prior.includes(error.message))message(prior ? prior+'\n'+error.message : error.message);
  }
  recoveryDisconnected=true;closeRecoveryDialog();updateRecovery();
  if(connectionNotice.textContent!==connectionText)connectionNotice.textContent=connectionText;
  connectionNotice.hidden=false;
  $('status').textContent='Last received: '+(receivedStatus.get($('library').value) || 'No status received yet.');
  renderAutomatic();renderJobs();controls();
}

async function request(route, data, timeoutMs=0, signal=null) {
  const options = {headers:{'X-Books-Token':token}, credentials:'same-origin', cache:'no-store'};
  if (data !== undefined && recoveryDisconnected)throw Error('Connection interrupted. Wait for the local server to reconnect.');
  if (data !== undefined) { options.method='POST'; options.headers['Content-Type']='application/json'; options.body=JSON.stringify(data); }
  // An optional bound: a request with no reply by then ends like a lost connection (no httpStatus). signal: the caller's
  // own cancel (a list read asked again after a long wait, ruling 75a).
  const controller=(timeoutMs || signal) && typeof AbortController==='function'?new AbortController():null;
  if(controller)options.signal=controller.signal;
  if(controller && signal){if(signal.aborted)controller.abort();else signal.addEventListener?.('abort',()=>controller.abort());}
  const timer=controller && timeoutMs?setTimeout(()=>controller.abort(),timeoutMs):null;
  const kind=route.startsWith('/api/inventory')?'list':route.startsWith('/api/state')?'status':'other';
  const ticket=kind==='other'?++inflightSeq:null;if(ticket!==null)inflight.set(ticket,Date.now());
  if(kind==='status' && statusSilentSince===null)statusSilentSince=Date.now();
  let response,result;
  try{response = await fetch(route, options);if(kind==='status')statusSilentSince=null;result=await response.json();}  // any reply is the app answering, an error status included
  finally{if(timer)clearTimeout(timer);if(ticket!==null)inflight.delete(ticket);if(busyShown)renderBusy();}
  if (!response.ok) {const error=new Error(result.error || `Local request failed (${response.status})`);error.httpStatus=response.status;error.automaticProcessing=result.automatic_processing;error.body=result;throw error;}
  return result;
}
// Durable book decisions have their own prompt acceptance path. They never enter
// the cancellable in-page operation queue and a transport failure is not a refusal.
const decisionFlights=new Map(),decisionBooks=new Map(),decisionSubmissions=new Map(),decisionDisplays=new Map(),decisionClosed=new Set();
const DECISION_STORAGE='books-decisions-v1',DECISION_STATES=new Set(['accepted','applying','applied','needs_review','superseded']);
function decisionPacked(value){if(value===null || typeof value!=='object')return JSON.stringify(value);if(Array.isArray(value))return '['+value.map(decisionPacked).join(',')+']';return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+decisionPacked(value[key])).join(',')+'}';}
async function decisionHash(value){const bytes=new TextEncoder().encode(decisionPacked(value));return [...new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256',bytes))].map(n=>n.toString(16).padStart(2,'0')).join('');}
function decisionEffects(action,payload){const keys=action==='names'?Object.keys(payload.names).map(k=>'names.'+k):action==='approve'?['approval',...Object.keys(payload.names || {}).map(k=>'names.'+k),...['title','author'].filter(k=>typeof payload[k]==='string'&&payload[k].trim()).map(k=>'names.'+k)]:[action];return [...new Set(keys)].sort();}
function rememberDecisions(required=false){
  try{
    if(!globalThis.localStorage)throw Error('Storage unavailable');
    const kept=new Map(JSON.parse(globalThis.localStorage.getItem(DECISION_STORAGE)||'[]').filter(f=>f?.body?.request_id&&f.hash).map(f=>[f.body.request_id,f]));
    for(const id of decisionClosed)kept.delete(id);
    for(const f of decisionFlights.values())kept.set(f.body.request_id,{body:f.body,hash:f.hash,title:f.title});
    globalThis.localStorage.setItem(DECISION_STORAGE,JSON.stringify([...kept.values()]));
  }catch{if(required)throw Error('This decision could not be kept for recovery. Your draft is kept.');}
}
try{for(const kept of JSON.parse(globalThis.localStorage?.getItem(DECISION_STORAGE)||'[]'))if(kept?.body?.request_id&&kept.hash)decisionFlights.set(kept.body.request_id,{...kept,uncertain:true});}catch{}
function decisionKey(library,id){return library+'\n'+id;}
function sameDecisionRow(current,original){return !!current && current.id===original.id && current.path===original.path && current.revision===original.revision && current.fingerprint===original.fingerprint && current.size===original.size && current.modified===original.modified;}
function decisionName(row){return row.review?.title || row.title_clue || row.path || 'this book';}
function decisionAction(action){return {names:'Names',approve:'Approval',review:'Metadata',tracks:'Track review',metadata_choices:'Choices',file_review:'Metadata'}[action] || 'Changes';}
function decisionLine(flight,receipt){const name=flight.title,verb=(flight.body.action==='approve' || flight.body.action==='review'&&flight.body.payload?.approve===true)?'Approval saved for ':flight.body.action==='names'?'Saved names for ':'Saved '+decisionAction(flight.body.action).toLowerCase()+' for ';return verb+name+'.'+(receipt.state==='needs_review'&&receipt.reason?' Audiobook work is on hold: '+receipt.reason:'');}
function decisionFeedback(row,action,text,warn=false){
  if(action==='names'){const pending=namesState.get(row.id)?.pending;if(pending)pending.text=text;namesNotes.set(row.id,{text,warn});updateNamesRows();}
  else if(action==='approve'){const pending=askPendings.get(row.id);if(pending)pending.text=text;askResults.set(row.id,{text,warn});updateAskRows();}
  else if(selectedRow?.id===row.id || selectedRow?.path===row.path){if(action==='tracks' && trackSave)trackSave.text=text;else if(action==='metadata_choices' && choiceSave)choiceSave.text=text;else if(metaSave)metaSave.text=text;setText(action==='tracks'?'track-save-status':action==='metadata_choices'?'metadata-question-status':'review-note',text);}
}
function checkDecisionReceipt(flight,answer){
  const d=answer?.decision,b=flight.body;
  if(!d || d.schema!=='books-durable-decision-v1' || d.request_id!==b.request_id || d.book_id!==b.id || d.action!==b.action || d.payload_sha256!==flight.hash || d.observed_revision!==b.revision || d.source_fingerprint!==b.fingerprint || d.predecessor!==b.predecessor || !Number.isSafeInteger(d.sequence) || d.sequence<1 || !DECISION_STATES.has(d.state))throw Error('Saved decision response does not match this book and these exact choices.');
  decisionClosed.add(b.request_id);decisionFlights.delete(b.request_id);rememberDecisions();return {durable:true,decision:d,application:answer.application,...(d.state==='applied'&&d.result&&typeof d.result==='object'?d.result:{})};
}
async function deliverDecision(flight,row){
  const verb=flight.body.action==='review'&&flight.body.payload?.approve===true?'Approval':decisionAction(flight.body.action);
  const b=flight.body;
  if(flight.hash!==await decisionHash({book_id:b.id,action:b.action,revision:b.revision,fingerprint:b.fingerprint,payload:b.payload,effects:decisionEffects(b.action,b.payload),predecessor:b.predecessor}))throw Error('The retained decision does not match its exact choices. Your current draft is kept.');
  for(let attempt=0;attempt<2;attempt++){
    try{const answer=await request(attempt?'/api/book-decisions/status':'/api/book-decisions',attempt?{request_id:flight.body.request_id}:flight.body,5000);return checkDecisionReceipt(flight,answer);}
    catch(error){
      if(!attempt){const definite=[400,409,422].includes(error.httpStatus);if(!definite)flight.uncertain=true;flight.refusal=definite&&!flight.uncertain?error:null;}
      decisionFeedback(row,flight.body.action,verb+' not confirmed. Checking this book\'s saved decision…');
      if(attempt){
        if(error.httpStatus===404&&error.body?.code==='decision_not_found'){
          if(flight.refusal){decisionClosed.add(flight.body.request_id);decisionFlights.delete(flight.body.request_id);rememberDecisions();throw flight.refusal;}
          try{return checkDecisionReceipt(flight,await request('/api/book-decisions',flight.body,5000));}catch{}  // A retry refusal cannot disprove an earlier unknown acceptance.
        }
        const unknown=new Error(verb+' status unavailable. Check this book before trying again.');unknown.decisionUnknown=true;throw unknown;
      }
    }
  }
}
function bookDecision(row,action,payload,library='Audiobooks'){
  row={...row,review:{...row.review}};payload=JSON.parse(JSON.stringify(payload));
  const key=decisionKey(library,row.id),signature=decisionPacked({action,payload}),prior=decisionSubmissions.get(key);
  if(prior?.signature===signature)return prior.promise;
  const submission={signature};submission.promise=(prior?prior.promise.catch(()=>{}):Promise.resolve()).then(()=>sendBookDecision(row,action,payload,library)).finally(()=>{if(decisionSubmissions.get(key)===submission)decisionSubmissions.delete(key);});decisionSubmissions.set(key,submission);return submission.promise;
}
async function sendBookDecision(row,action,payload,library='Audiobooks'){
  const key=decisionKey(library,row.id),pending=[...decisionFlights.values()].find(f=>decisionKey(f.body.library,f.body.id)===key);
  if(pending){const same=pending.body.action===action&&decisionPacked(pending.body.payload)===decisionPacked(payload);pending.promise ||= deliverDecision(pending,row).finally(()=>{delete pending.promise;});const answer=await pending.promise;return same?answer:sendBookDecision(row,action,payload,library);}
  // Read the authoritative predecessor before allocating the new exact request.
  const current=await request('/api/book-decisions/book',{library,id:row.id},5000);
  const wanted=decisionEffects(action,payload);
  const existing=(current.decisions || []).find(d=>['accepted','applying'].includes(d.state) && d.action===action && d.source_fingerprint===row.fingerprint && d.payload && decisionPacked(d.payload)===decisionPacked(payload) && current.head?.source_fingerprint===row.fingerprint && wanted.every(effect=>d.active_effects?.includes(effect)&&current.head.effects?.[effect]===d.request_id));
  if(existing){
    const body={library,id:row.id,revision:existing.observed_revision,fingerprint:row.fingerprint,request_id:existing.request_id,predecessor:existing.predecessor,action,payload:existing.payload};
    const hash=await decisionHash({book_id:body.id,action,revision:body.revision,fingerprint:body.fingerprint,payload:body.payload,effects:wanted,predecessor:body.predecessor});
    return checkDecisionReceipt({body,hash,title:decisionName(row)},{decision:existing,application:current.application});
  }
  const predecessor=current.head?.request_id || null;
  if(predecessor && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(predecessor))throw Error('This book\'s saved decision could not be read. Your draft is kept.');
  if(!Number.isSafeInteger(row.revision) || row.revision<0 || !/^[0-9a-f]{64}$/.test(row.fingerprint || ''))throw Error('This book\'s source identity is unavailable. Reload this book before saving. Your draft is kept.');
  if(!globalThis.crypto?.randomUUID || !globalThis.crypto?.subtle)throw Error('Secure decision identity is unavailable. Your draft is kept.');
  const body={library,id:row.id,revision:row.revision,fingerprint:row.fingerprint,request_id:globalThis.crypto.randomUUID(),predecessor,action,payload:JSON.parse(JSON.stringify(payload))};
  const effects=decisionEffects(action,body.payload),hash=await decisionHash({book_id:body.id,action,revision:body.revision,fingerprint:body.fingerprint,payload:body.payload,effects,predecessor});
  const flight={body,hash,title:decisionName(row)};decisionFlights.set(body.request_id,flight);try{rememberDecisions(true);}catch(error){decisionFlights.delete(body.request_id);throw error;}
  flight.promise=deliverDecision(flight,row).finally(()=>{delete flight.promise;});return flight.promise;
}
function reconcileBookDecisions(){for(const flight of decisionFlights.values()){if(flight.promise || recoveryDisconnected || ended)continue;const row=rows.find(r=>r.id===flight.body.id) || {id:flight.body.id,title_clue:flight.title};flight.promise=deliverDecision(flight,row).then(answer=>decisionFeedback(row,flight.body.action,decisionLine(flight,answer.decision),answer.decision.state==='needs_review')).catch(()=>{}).finally(()=>{delete flight.promise;});}}
async function readDecisionOwners(row,library='Audiobooks'){
  const answer=await request('/api/book-decisions/book',{library,id:row.id},5000),head=answer.head;
  if(!head || head.source_fingerprint!==row.fingerprint)return [];
  const owners=[];
  for(const d of answer.decisions || []){
    if(d.source_fingerprint!==row.fingerprint || !d.payload || !Array.isArray(d.active_effects))continue;
    if(d.schema!=='books-durable-decision-v1' || d.book_id!==row.id || !Number.isSafeInteger(d.observed_revision) || !DECISION_STATES.has(d.state) || d.payload_sha256!==await decisionHash({book_id:d.book_id,action:d.action,revision:d.observed_revision,fingerprint:d.source_fingerprint,payload:d.payload,effects:decisionEffects(d.action,d.payload),predecessor:d.predecessor}))throw Error('Saved choices do not match this book\'s decision.');
    const active=d.active_effects.filter(effect=>head.effects?.[effect]===d.request_id);
    if(active.length)owners.push({...d,active_effects:active});
  }
  return owners;
}
function decisionOwnerNames(owners,row){
  const names={};
  for(const d of owners){
    for(const effect of d.active_effects){if(!effect.startsWith('names.'))continue;const field=effect.slice(6),p=d.payload;
      const value=d.action==='names'?p.names?.[field]:d.action==='approve'?(Object.hasOwn(p.names || {},field)?p.names[field]:p[field]):undefined;
      if(value!==undefined && NAMES_FIELDS.includes(field))names[field]=value;
    }
  }
  return names;
}
async function durableNamesOverlay(row){return decisionOwnerNames(await readDecisionOwners(row),row);}
function decisionDisplayKey(row,library){return decisionKey(library,row.path);}
function decisionDisplayRow(row,library){
  const kept=decisionDisplays.get(decisionDisplayKey(row,library));
  if(!kept || kept.revision!==row.revision || kept.fingerprint!==row.fingerprint || kept.size!==row.size || kept.modified!==row.modified)return row;
  let shown={...row,review:{...row.review},review_context:{...row.review_context}};
  for(const d of kept.owners){
    const p=d.payload,has=domain=>d.active_effects.includes(domain);
    if(has('review') || has('file_review')){
      const values={...p.review};if(p.names_row_only)for(const key of NAME_INPUTS)delete values[key];
      Object.assign(shown.review,values);
    }
    if(has('tracks')){
      const known=new Set((row.members || []).map(member=>member.member_key || member.path));
      if(Array.isArray(p.order)&&Array.isArray(p.included)&&[...p.order,...p.included].every(key=>known.has(key))){shown.track_order=p.order;shown.included=p.included;Object.assign(shown.review_context,{source_coverage_confirmed:p.source_coverage_confirmed,order_confirmed:p.order_confirmed,chapters:p.chapters,chapters_choice_saved:true});}
    }
    if(has('metadata_choices') && p.signature===row.metadata_questions?.signature){
      shown.metadata_questions={...row.metadata_questions,questions:row.metadata_questions.questions.map(q=>({...q,decision:p.choices.find(choice=>choice.question_id===q.id) || q.decision}))};
      for(const q of shown.metadata_questions.questions){const choice=q.decision,values=choice?.mode==='corrected'?choice.values:choice?.mode==='provider'?q.options?.find(option=>option.id===choice.option_id)?.values:null;
        for(const key of q.type==='work_profile'?(q.profile_fields || ['title','canonical_author','original_language','series','number','universe']):[q.field])if(values && Object.hasOwn(values,key))shown.review[key]=values[key];}
    }
  }
  return shown;
}
let decisionPanelSequence=0,decisionPanelRequest=null;
async function restoreDecisionPanel(row,library){
  const requestKey=decisionPacked([library,row.path,row.revision,row.fingerprint,row.size,row.modified]);
  if(decisionPanelRequest?.key===requestKey)return decisionPanelRequest.promise;
  const flight={key:requestKey};decisionPanelRequest=flight;
  flight.promise=loadDecisionPanel(row,library).finally(()=>{if(decisionPanelRequest===flight)decisionPanelRequest=null;});return flight.promise;
}
async function loadDecisionPanel(row,library){
  const ticket=++decisionPanelSequence,seq=editSeq,tracks=decisionPacked(trackDraft),choices=decisionPacked(metadataChoiceState?.answers || {});
  try{
    let identity=row;
    if(row.kind!=='candidate'){
      if(!['audiobook','ebook'].includes(row.kind) || row.size===undefined || row.modified===undefined)return;
      identity={...row,id:'file:'+await decisionHash({library,path:row.path}),revision:0,fingerprint:await decisionHash({library,path:row.path,size:row.size,modified:row.modified})};
    }
    if(!/^[0-9a-f]{64}$/.test(identity.fingerprint || ''))return;
    const owners=await readDecisionOwners(identity,library);
    if(ticket!==decisionPanelSequence || selectedLibrary!==library || !sameDecisionRow(selectedRow,row))return;
    decisionDisplays.set(decisionDisplayKey(row,library),{revision:row.revision,fingerprint:row.fingerprint,size:row.size,modified:row.modified,owners});
    const shown=decisionDisplayRow(row,library);
    if(metaSaveResult?.retained?.path===row.path)delete metaSaveResult.retained;
    if(trackDraft?.id===row.id)delete trackDraft.retainedDecision;
    const names=decisionOwnerNames(owners,identity);
    decisionBooks.set(row.id,{fingerprint:row.fingerprint,names});
    for(const d of owners){
      const p=d.payload,has=domain=>d.active_effects.includes(domain);
      if((has('review') || has('file_review')) && !dirty && editSeq===seq && !form.contains?.(document.activeElement)){
        const values={...p.review};if(p.names_row_only)for(const key of NAME_INPUTS)delete values[key];
        for(const key of [...fields,'multi_author','anthology','light_novel'])if(Object.hasOwn(values,key)){const input=form.elements.namedItem(key);if(!input)continue;if(['multi_author','anthology','light_novel'].includes(key))input.checked=!!values[key];else input.value=values[key] ?? '';}
        reviewRow={...selectedRow,review:{...selectedRow.review,...values}};
        setText('review-note',decisionLine({body:{action:d.action,payload:d.payload},title:decisionName(row)},d));
      }
      if(has('tracks') && !trackDirty && decisionPacked(trackDraft)===tracks && !$('track-review').contains?.(document.activeElement)){
        const known=new Set((row.members || []).map(member=>member.member_key || member.path));
        if(!Array.isArray(p.order) || !Array.isArray(p.included) || [...p.order,...p.included].some(key=>!known.has(key))){setText('track-save-status','Track review saved. The saved file selection needs review against the current source files.');continue;}
        trackDraft={id:row.id,revision:row.revision,order:[...p.order],included:[...p.included]};
        $('source-coverage').checked=p.source_coverage_confirmed;$('playback-order').checked=p.order_confirmed;$('add-chapters').checked=p.chapters;
        renderMembers(row,true);setText('track-save-status','Track review saved.'+(d.state==='needs_review'&&d.reason?' '+d.reason:''));
      }
      if(has('metadata_choices') && metadataChoiceState?.id===row.id && decisionPacked(metadataChoiceState.answers)===choices && !$('metadata-questions').contains?.(document.activeElement)){
        if(p.signature!==row.metadata_questions?.signature){metadataChoiceState.status='Choices saved. The evidence changed; review the current choices.';updateMetadataChoiceControls();continue;}
        const snapshot={...row.metadata_questions,questions:row.metadata_questions.questions.map(q=>({...q,decision:p.choices.find(choice=>choice.question_id===q.id) || q.decision}))};
        if(!dirty && editSeq===seq && !form.contains?.(document.activeElement))for(const field of fields)if(Object.hasOwn(shown.review,field))form.elements.namedItem(field).value=shown.review[field] ?? '';
        renderMetadataQuestions({...row,metadata_questions:snapshot},false);metadataChoiceState.status='Choices saved.'+(d.state==='needs_review'&&d.reason?' '+d.reason:'');updateMetadataChoiceControls();
      }
      if(has('approval')){askResults.set(row.id,{text:decisionLine({body:{action:'approve'},title:decisionName(row)},d),warn:d.state==='needs_review'});updateAskRows();}
    }
  }catch{if(ticket===decisionPanelSequence && sameDecisionRow(selectedRow,row) && editSeq===seq)setText('review-note',(metaSaveResult?.retained?metaSaveResult.text+' ':'')+'Saved decision status unavailable. Your local draft is kept.');}
}
function message(value='') { $('message').textContent=value; }
// The only writer of #version: the engine's own version, as reported by its state. Hidden while loading (Judy 3.5).
function renderVersion(){const value=typeof state?.version==='string' && state.version && !loadingActive?'v'+state.version:'';if($('version').textContent!==value)$('version').textContent=value;$('version').hidden=!value;}

// ── Startup (ruling 28; Judy's 0.22.1 UX spec, section 3) ──
// The window shows this page from the first frame: from disk until the engine answers (preEngine), then served by the
// engine. One strip says Working, Waiting, Stuck or Stopped from silence (load-state.js); each panel keeps its
// placeholder until its part arrives; looking works once the books are on screen, changing waits until loading ends.
const LS=globalThis.booksLoadState || null,shellApi=globalThis.window?.booksDesktop || null;
const preEngine=globalThis.location?.protocol==='file:';
const NOT_YET='Not yet: Books Arranger is still loading. This works when loading finishes.';
const NOT_YET_BOOKS='Not yet: your books are still loading. This works as soon as they appear.';
const NOT_YET_LIBRARY='Not yet: Books Arranger is still loading. You can switch library when loading finishes.';
const NOT_SAFE='Not safe right now: the engine is changing the catalog. Wait for it to finish.';
// 0.31.1 (Judy's stuck-load spec, section 3): every control that waits, once the shell says loading finished.
const NOT_YET_PREPARING='Not yet: Books Arranger is preparing the library status. This works as soon as it is ready.';
const AUTOMATIC_PREPARING='Automatic processing can start when the library status is ready.';  // section 3.5's line
// 2.2: a refused Restart engine (or Try again) answers beside the button, by the shell's reason.
const ADMISSION_WAIT='Wait for the data folder check to stop before restarting.';
const RESTART_NOTES={loaded:'Loading had already finished, so nothing was restarted.',restarting:'The engine is already restarting.',
  quitting:'Books Arranger is closing, so the engine was not restarted.',admission:ADMISSION_WAIT,unsafe:NOT_SAFE};
const RESTART_UNKNOWN='Nothing was restarted. Your files are not touched.';
// Section 6 (Sergei 2026-11-24): Restart Books Arranger, the way out of State 1's Stuck. Its faces, tooltips and notes.
const RELAUNCH_FACE='Restart Books Arranger',RELAUNCH_BUSY_FACE='Restarting…';
const RELAUNCH_TITLE='Close Books Arranger and open it again. Loading starts over. Your files are not touched.',RELAUNCH_BUSY_TITLE='Restarting Books Arranger…';
const RELAUNCH_CLOSING='Books Arranger is already closing.';
let relaunchBusy=false;
let loadNoteWord=null,restartError='',lastStatusReply='',loadedStuck=false;
let loadingActive=!!LS,loadTracker=LS?LS.createTracker(Date.now()):null,loadAnswer=null,shellStartup=null,loadVerdict='working',loadStep='',loadReadyMs=null;
let stoppedTechnical=null;
const notYetSentences=new Set([NOT_YET,NOT_YET_BOOKS,NOT_YET_LIBRARY,NOT_SAFE,NOT_YET_PREPARING]);
// A part of the engine's answer that has arrived (an engine without a loading object has them all).
function partReady(name,answer=state){return !LS || (!!answer && LS.part(answer,name));}
function booksOnScreen(){return !loadingActive || partReady('books');}
function loadStopped(){return !!shellStartup && shellStartup.phase==='stopped';}
// 0.31.1 (Judy's stuck-load spec, section 1): the shell says this launch finished loading. From then on the strip never shows a
// step again: it waits for the first status answer ("Loaded, preparing the library status"), then settles as before.
function loadedByShell(){return !!LS && !!shellStartup?.loaded && Number.isFinite(shellStartup.loadedAt) && !loadStopped();}
// The note under the strip's buttons (2.2): it stays until the state word changes, Ready settles or a strip button is pressed.
function loadNote(text=''){
  const note=$('load-note');if(!note)return;
  if(note.textContent!==text)note.textContent=text;note.hidden=!text;
  loadNoteWord=text?$('load-word').textContent:null;
}
function announceLoad(text){const node=$('load-announce');if(!node)return;node.textContent='';node.textContent=text;}
// The shell's record (desktop): launch time, exit, port, last load. A new launch (Restart engine) restarts the clocks.
function applyStartup(value){
  if(!LS || !value || typeof value!=='object')return;
  const fresh=!shellStartup || value.startedAt!==shellStartup.startedAt;
  const wasStopped=loadStopped();shellStartup=value;
  if(fresh)stoppedTechnical=null;
  if(fresh && value.phase==='launching')loadTracker.restart(value.startedAt);
  else if(fresh)loadTracker.launchedAt=value.startedAt;
  if(loadingActive && value.loaded && Number.isFinite(value.loadedAt) && loadTracker.statusAt===null && value.phase!=='stopped'){
    // 1.1: the last loading answer goes now, so its step and counts ("1,149 of 1,149 books") cannot come back.
    loadTracker.markLoaded(value.loadedAt);loadAnswer=null;
    announceLoad('Loading finished. Preparing the library status.');
    gateLoading();  // section 3: what still waits says so in this state's own sentence
  }
  if(value.admission&&value.admission.state!=='complete'){
    const a=value.admission;
    loadAnswer={...a,admission:true,step:'admission',n:1,of:4,unit:'items',restart_safe:false,progress_age_ms:Math.max(0,a.updatedAt-a.progressAt)};
    if(a.updatedAt!==null)loadTracker.observe({loading:loadAnswer},a.updatedAt);
  }else if(loadAnswer?.admission){loadAnswer=null;loadTracker.answered=false;}
  if(!wasStopped && loadStopped() && loadingActive)announceLoad(value.admission?'Data folder check stopped.':'Books Arranger stopped loading. Try again is available.');
  renderLoad();loadPlaceholders();
}
// Every engine answer: the loading object, or none (loaded). A "still updating" 503 is an answer too (heard).
function observeLoad(answer){
  if(!LS || !loadingActive)return;
  loadTracker.observe(answer,Date.now());
  loadAnswer=loadedByShell()?null:answer?.loading && typeof answer.loading==='object'?answer.loading:null;
  renderLoad();  // refresh() settles, once the first list is on screen too
}
function loadHeard(){if(LS && loadingActive){loadTracker.heard(Date.now());renderLoad();}}
function loadTick(){if(LS && loadingActive){loadTracker.tick(Date.now());renderLoad();}}
function loadTechnical(verdict){
  const lines=[],step=LS.stepOf(loadTracker.answered?loadAnswer:null),now=Date.now();
  lines.push(`Step: ${step.id} (${step.n} of ${step.of})`);
  if(loadAnswer && Number.isFinite(loadAnswer.done))lines.push(`Counts: ${loadAnswer.done}${Number.isFinite(loadAnswer.total)?' of '+loadAnswer.total:''} ${loadAnswer.unit || 'items'}`);
  lines.push(`${loadAnswer?.admission?'Check updated':'Engine answered'}: ${loadTracker.answered?Math.floor((now-loadTracker.answerAt)/1000)+' s ago':'never'}`);
  lines.push(`Progress: ${Math.floor((now-loadTracker.progressAt)/1000)} s ago`);
  lines.push(`Loading started: ${new Date(loadTracker.launchedAt).toISOString()}`);
  lines.push(`State: ${verdict.state}${loadAnswer?.restart_safe===false?(loadAnswer.admission?' (data folder check has not stopped)':' (the engine is changing the catalog)'):''}`);
  if(loadAnswer?.error)lines.push('Engine: '+loadAnswer.error);
  if(shellStartup?.exited){lines.push(`Engine exit code: ${shellStartup.exited.code ?? 'unknown'}`);if(shellStartup.exited.lastLines)lines.push('Last engine output:\n'+shellStartup.exited.lastLines);}
  if(restartError)lines.push(restartError);
  return lines.join('\n');
}
// Technical details while the first status after loading is missing (1.5): the raw engine text lives only here.
function loadedTechnical(verdict){
  const now=Date.now(),took=shellStartup?.lastLoadMs,lines=[];
  lines.push(`Loading finished: ${new Date(shellStartup.loadedAt).toISOString()}${Number.isFinite(took)?` (took ${LS.duration(took)})`:''}`);
  lines.push(`Library status: not received for ${Math.floor(verdict.since/1000)} s`);
  lines.push(`Last status reply: ${lastStatusReply || 'none yet'}`);
  lines.push(`Engine answered: ${loadTracker.answered?Math.floor(Math.max(0,now-loadTracker.answerAt)/1000)+' s ago':'never'}`);
  lines.push(`State: ${verdict.state}`);
  if(restartError)lines.push(restartError);
  return lines.join('\n');
}
// The strip in State 1 (1.2): every segment done, no stripe, no alert segment; the state line carries the warning.
function renderLoaded(){
  const now=Date.now(),listing=!!state && LS.loaded(state),verdict=LS.evaluateLoaded(loadTracker,now),line=LS.loadedLine(verdict,{listing});
  const stuck=!listing && verdict.state==='stuck',active=globalThis.document?.activeElement;
  const restartFocused=active===$('load-restart') || active===$('load-relaunch') && !stuck;
  setText('load-word',line.word);setText('load-text',line.text);
  if(loadNoteWord!==null && loadNoteWord!==line.word)loadNote();
  if($('load-admission')){$('load-admission').hidden=true;setText('load-admission','');}
  $('load-strip').classList?.toggle('alert',stuck);
  for(const segment of [...(document.querySelectorAll?.('#load-bar .load-segment') || [])]){
    segment.classList?.add('done');segment.classList?.remove('moving');segment.classList?.remove('alert');
    const fill=segment.firstElementChild || segment.firstChild;if(fill?.style)fill.style.width='';
  }
  const bar=$('load-bar'),of=String(LS.stepOf(null).of);
  bar.setAttribute('aria-valuemax',of);bar.setAttribute('aria-valuenow',of);bar.setAttribute('aria-valuetext',LS.loadedValueText(listing?{state:'working'}:verdict));
  const detail=LS.loadedDetailParts(loadTracker,now,shellStartup?.lastLoadMs),detailText=detail.join(' · ');
  if($('load-detail').dataset?.text!==detailText){$('load-detail').replaceChildren(...detail.flatMap((part,i)=>i?[' · ',node('span',part)]:[node('span',part)]));if($('load-detail').dataset)$('load-detail').dataset.text=detailText;}
  $('load-detail').hidden=false;$('load-detail').title='';$('load-detail').removeAttribute?.('aria-description');
  // 2.1: no Restart engine after loading (the shell refuses it); Copy details and Technical details at the warning only.
  $('load-actions').hidden=!stuck;$('load-details').hidden=!stuck;$('load-restart').hidden=true;$('load-retry').hidden=true;
  if($('load-relaunch'))$('load-relaunch').hidden=!(stuck && shellApi?.relaunchApp);  // section 6: State 1 Stuck only
  if(restartFocused)$('filter').focus?.({preventScroll:true});  // the standing fallback (3.7)
  if(stuck)setText('load-technical',loadedTechnical(verdict));
  // Announcements (1.5): Stuck only; Waiting is not announced, and no "moving again" before the first status.
  if(stuck && loadVerdict!=='stuck')announceLoad(`The library status has not arrived after ${LS.duration(verdict.since)}.${shellApi?.relaunchApp?' Restart Books Arranger is available.':''}`);
  loadVerdict=listing?'working':verdict.state;
  // 1.4: the placeholders' word follows the warning ("preparing…", then "not ready yet.").
  if(stuck!==loadedStuck){loadedStuck=stuck;loadPlaceholders();viewControls();}
}
function renderLoad(){
  if(!LS || !loadingActive || !$('load-strip'))return;
  if(loadedByShell())return renderLoaded();
  const now=Date.now(),stopped=loadStopped(),verdict=LS.evaluate(loadTracker,now,{stopped});
  const loading=loadAnswer?.admission?loadAnswer:loadTracker.answered?loadAnswer:null,step=LS.stepOf(loading),line=LS.stateLine(verdict,loading,{portPid:shellStartup?.portPid});
  setText('load-word',line.word);setText('load-text',line.text);
  if(loadNoteWord!==null && loadNoteWord!==line.word)loadNote();
  const admission=loading?.admission===true;
  if($('load-admission')){
    $('load-admission').hidden=!admission;
    setText('load-admission',admission?(stopped&&loading.error?loading.error:now-loading.startedAt>loading.limit_ms?'Waiting for the current check to return.':LS.admissionPhase(loading)):'');
  }
  $('load-strip').classList?.toggle('alert',['stuck','stopped'].includes(verdict.state));
  const fraction=LS.fraction(loading),segments=[...(document.querySelectorAll?.('#load-bar .load-segment') || [])];
  segments.forEach((segment,index)=>{
    const current=index===step.n-1;
    segment.classList?.toggle('done',index<step.n-1);
    // A moving stripe means real movement: only a step that cannot count, only in Working (Judy 3.9).
    segment.classList?.toggle('moving',current && fraction===null && verdict.state==='working' && loadTracker.answered);
    segment.classList?.toggle('alert',current && ['stuck','stopped'].includes(verdict.state));
    const fill=segment.firstElementChild || segment.firstChild;
    if(fill?.style)fill.style.width=current?(fraction===null?(['stuck','stopped'].includes(verdict.state)?'100%':''):Math.round(fraction*100)+'%'):'';
  });
  const bar=$('load-bar');bar.setAttribute('aria-valuemax',String(step.of));bar.setAttribute('aria-valuenow',String(Math.round((step.n-1+(fraction ?? 0))*100)/100));bar.setAttribute('aria-valuetext',LS.valueText(loading));
  const detail=stopped?[]:LS.detailParts(loadTracker,now,loading,shellStartup?.lastLoadMs),detailText=detail.join(' · ');
  if($('load-detail').dataset?.text!==detailText){$('load-detail').replaceChildren(...detail.flatMap((part,i)=>i?[' · ',node('span',part)]:[node('span',part)]));if($('load-detail').dataset)$('load-detail').dataset.text=detailText;}
  $('load-detail').hidden=stopped;
  $('load-detail').title=admission?'If this time is exceeded, startup stops after the current check returns.':'';
  if(admission)$('load-detail').setAttribute('aria-description',$('load-detail').title);
  else $('load-detail').removeAttribute?.('aria-description');
  const stuck=verdict.state==='stuck',actions=stuck || stopped;
  $('load-actions').hidden=!actions;$('load-details').hidden=!actions;
  // Restart engine and Try again are the shell's (desktop); browser mode keeps Copy details only (Judy 3.4).
  $('load-restart').hidden=!(stuck && !stopped && shellApi);$('load-retry').hidden=!(stopped && shellApi);
  if($('load-relaunch'))$('load-relaunch').hidden=true;  // section 6: only once the shell says loading finished
  const unsafe=loading?.restart_safe===false;
  $('load-restart').setAttribute('aria-disabled',unsafe?'true':'false');$('load-restart').title=unsafe?NOT_SAFE:'Stop the engine and start it again. Loading starts over. Your files are not touched.';
  if(admission){
    $('load-restart').title=ADMISSION_WAIT;
    $('load-retry').setAttribute('aria-disabled',stopped&&!loading.verification_required?'false':'true');
    $('load-retry').title=stopped&&!loading.verification_required?'Start the data folder check again.':ADMISSION_WAIT;
    $('load-copy').title='Copy the data folder check details to the clipboard.';
  }else{$('load-retry').setAttribute('aria-disabled','false');$('load-retry').title='Start the engine again.';}
  if(actions){
    // A stopped engine cannot update its diagnostics. Keep the same text node
    // while it is selected; ticking ages used to clear Ctrl+C's selection.
    if(stopped && stoppedTechnical===null)stoppedTechnical=loadTechnical(verdict);
    setText('load-technical',stopped?stoppedTechnical:loadTechnical(verdict));
  }
  // Announcements: events only (a step starts, Stuck, moving again, Stopped); Waiting is not announced.
  const stepKey=`${step.n}/${step.of}/${step.id}/${admission?loading.phase:''}`;
  if(stepKey!==loadStep && !stopped){if(loadStep)announceLoad(admission?LS.admissionPhase({...loading,total:null}):`Step ${step.n} of ${step.of}: ${step.words}.`);loadStep=stepKey;}
  if(verdict.state!==loadVerdict){
    // N4 (Judy's implementation check): an inert Restart engine is never announced as available.
    if(stuck)announceLoad(admission?'Data folder check has stopped reporting progress. Wait for it to stop before restarting.':`Loading is stuck. ${verdict.signal==='answer'?`The engine hasn't answered for ${LS.duration(verdict.quiet)}.`:`No progress for ${LS.duration(verdict.quiet)}.`}${!shellApi?'':unsafe?' The engine is changing the catalog, so Restart engine waits.':' Restart engine is available.'}`);
    else if(loadVerdict==='stuck' && verdict.state==='working')announceLoad('Loading is moving again.');
    loadVerdict=verdict.state;
  }
}
// Placeholders (Judy 3.5): "loading…" while loading, "not loaded" when Stopped. Never a number for a missing part.
function placeholderWord(){return loadStopped()?'not loaded.':loadedByShell()?(loadedStuck?'not ready yet.':'preparing…'):'loading…';}
function loadPlaceholders(){
  if(!LS || !loadingActive)return;
  const word=placeholderWord(),library=state && partReady('library'),books=partReady('books'),preparing=loadedByShell();
  if(!library){setText('root',`Source folders: ${word}`);viewControls();}
  if(!(state && partReady('status')))setText('status',`Library status: ${word}`);
  if(!(state && partReady('jobs'))){
    setText('automatic-status',`Automatic processing: ${word}`);setText('research-status',`Research: ${word}`);
    setText('automatic-start-reason',loadStopped()?'':preparing?AUTOMATIC_PREPARING:'Automatic processing can start when loading finishes.');$('automatic-start-reason').hidden=loadStopped();
    if(preparing && !loadStopped())$('start-automatic').title=AUTOMATIC_PREPARING;  // Futaba's 0.31.1 QA, minor 2: its tooltip too
    // 0.31.0 (1.1): the status parts are in #jobs-status-text; no badge until the jobs part has loaded.
    setText('jobs-status-text',`Jobs: ${word}`);renderBadge(null);setText('book-candidate-counts',`Book candidates: ${word}`);
    $('jobs-idle').hidden=true;
    // Futaba's 0.22.1 QA, m-7: the panel itself was hidden until the jobs part came, so these lines never showed (3.5:
    // the Audiobook jobs panel is shown at its reserved height with them).
    $('audio-jobs').hidden=$('library').value!=='Audiobooks';
  }
  const attention=view==='candidates' && filters.candidates==='output_attention' && !(state && partReady('attention'));
  $('attention-loading').hidden=!attention;if(attention)setText('attention-loading',`Output needs attention: ${word}`);
  if(!books){
    const text=loadStopped()?'Your books are not loaded.':preparing?(loadedStuck?'Your books are not ready yet.':'Preparing your books…'):'Loading your books…';
    setText('empty',text);$('empty').hidden=false;setText('page',text);$('list-skeleton').hidden=loadStopped() || preparing && loadedStuck;
    // M3 (Judy's implementation check): the list's body is busy while its part is on its way, never <body>, which would
    // hold the live regions under it (#load-announce). The first list render clears it, as after a filter change.
    if(loadStopped())$('inventory').removeAttribute?.('aria-busy');else $('inventory').setAttribute?.('aria-busy','true');
  }else $('list-skeleton').hidden=true;
}
// Settling (3.7): one render pass, then the strip is one quiet line for the session.
function settleLoad(tookMs){
  if(!LS || !loadingActive)return;
  loadingActive=false;loadReadyMs=Number.isFinite(tookMs)?tookMs:null;
  const strip=$('load-strip'),focused=strip?.contains?.(globalThis.document?.activeElement);
  loadNote();if($('load-relaunch'))$('load-relaunch').hidden=true;
  ungateAll();
  if(notYetSentences.has($('message').textContent))message();
  $('attention-loading').hidden=true;$('list-skeleton').hidden=true;
  if(strip){
    // Futaba's 0.22.1 QA, m-6: the strip shrank by 53 px at the settle (bar, detail line and margins), moving Quit and
    // everything under it past Judy's 48 px limit (3.7, point 4). Her fallback: the strip keeps its height for the session.
    const height=strip.getBoundingClientRect?.().height;
    if(loadReadyMs===null)strip.hidden=true;  // an engine that loads before it answers: no strip at all
    else{strip.classList?.remove('alert');strip.classList?.add('ready');setText('load-word','Ready');setText('load-text',LS.readyLine(loadReadyMs).replace(/^Ready · /,''));
      if(height>0&&strip.style)strip.style.minHeight=height+'px';}
    for(const id of ['load-bar','load-detail','load-actions','load-details'])$(id).hidden=true;
  }
  if(loadReadyMs!==null)announceLoad('Books Arranger is ready.');
  if(focused)$('filter').focus?.({preventScroll:true});  // the standing fallback (1.7)
  viewControls();renderVersion();controls();
}
// Inert while loading (3.6): aria-disabled (still focusable), the sentence as tooltip; never the disabled attribute.
const LOOKING_CONTROLS=['view','search','filter','clear-filters','previous','next'];
const CHANGING_CONTROLS=['start','stop','resume','start-automatic','stop-automatic','cancel-automatic-start','pause-jobs','resume-jobs','select-page','queue-books','retry-selected','approve-selected','release-selected','join-selected','retry-all','retry-all-go','retry-job'];
function gate(element,sentence){
  if(!element?.setAttribute)return;
  if(sentence){
    if(!element.hasAttribute?.('data-not-yet') && element.dataset){element.dataset.titleBefore=element.title || '';element.dataset.ariaBefore=element.getAttribute('aria-disabled') ?? '';}
    element.setAttribute('data-not-yet','');element.setAttribute('aria-disabled','true');element.disabled=false;
    if(element.title!==sentence)element.title=sentence;
    if(element.tagName==='INPUT' && element.type!=='checkbox' || element.tagName==='TEXTAREA')element.readOnly=true;
  }else if(element.hasAttribute?.('data-not-yet')){
    element.removeAttribute('data-not-yet');element.title=element.dataset?.titleBefore || '';
    if(element.dataset?.ariaBefore)element.setAttribute('aria-disabled',element.dataset.ariaBefore);else element.removeAttribute('aria-disabled');
    if(element.tagName==='INPUT' || element.tagName==='TEXTAREA')element.readOnly=false;
  }
}
// The read-only row and details controls work once the books are on screen; everything else in them changes something.
function lookingOnly(element){return /^(View metadata|Open folder|Open source folder|Open book folder|Source folders)\b/.test(element.getAttribute?.('aria-label') || element.textContent || '');}
function gateLoading(){
  if(!LS || !loadingActive)return;
  const books=booksOnScreen(),preparing=loadedByShell();
  gate($('library'),preparing?NOT_YET_PREPARING:NOT_YET_LIBRARY);
  for(const id of LOOKING_CONTROLS)gate($(id),books?'':preparing?NOT_YET_PREPARING:NOT_YET_BOOKS);
  // Ruling 35 (Sergei 2026-10-26): changing presses are accepted while loading. The toolbar's wait in this page (later())
  // and run when loading finishes; a row's go to the engine, which queues them until it has loaded. Only what cannot work
  // before the books are on screen stays inert: switching library, and the list's own controls.
  for(const element of globalThis.document?.querySelectorAll?.('#inventory button,#inventory input,#details button,#details input,#details select,#details textarea') || [])
    if(lookingOnly(element))gate(element,books?'':preparing?NOT_YET_PREPARING:NOT_YET_BOOKS);
}
function ungateAll(){for(const element of globalThis.document?.querySelectorAll?.('[data-not-yet]') || [])gate(element,'');}
// A press on an inert control is answered in the message line; focus does not move (3.6).
function refuseInert(event){
  const element=event.target?.closest?.('[data-not-yet]');
  if(!element || !loadingActive)return;
  if(event.type==='keydown' && ['Tab','Shift','Escape'].includes(event.key))return;
  event.preventDefault();event.stopImmediatePropagation();
  if(event.type!=='mousedown' || element.tagName==='SELECT')message(element.title);
}
async function copyDiagnosticText(text){
  if(shellApi?.copyDiagnostics)return shellApi.copyDiagnostics(text);
  const clipboard=globalThis.navigator?.clipboard;
  if(!clipboard?.writeText)throw Error('no clipboard');
  return clipboard.writeText(text);
}
async function restartFromStrip(button){
  loadNote();
  if(button.getAttribute('aria-disabled')==='true'){loadNote(button.title);return;}  // the inert press answers beside it too
  let answer;
  try{answer=await shellApi?.restartEngine?.();}catch(error){answer={started:false,error:String(error?.message || error)};}
  if(answer===true || answer?.started===true){restartError='';announceLoad('Restarting the engine.');return;}
  // The shell refused: re-read its record at once, so the strip shows the true state with the note beneath (2.2).
  restartError=answer?.error?'Restart engine: '+answer.error:'';
  const note=RESTART_NOTES[answer?.reason] || RESTART_UNKNOWN;
  try{const value=await shellApi?.startup?.();if(value)applyStartup(value);}catch{}
  loadNote(note);
}
// Section 6: Restart Books Arranger. No question from the page (the shell asks only while a book converts); the busy face at
// the press, the announcement once the shell accepts, a refusal answered in the note; Cancel is no refusal.
function relaunchFace(busy){
  const button=$('load-relaunch');if(!button)return;relaunchBusy=busy;
  button.textContent=busy?RELAUNCH_BUSY_FACE:RELAUNCH_FACE;button.title=busy?RELAUNCH_BUSY_TITLE:RELAUNCH_TITLE;
  button.setAttribute('aria-disabled',busy?'true':'false');
}
async function relaunchFromStrip(){
  loadNote();
  if(relaunchBusy){loadNote(RELAUNCH_CLOSING);return;}  // a second press while the first is under way
  relaunchFace(true);
  let answer;
  try{answer=await shellApi?.relaunchApp?.();}catch(error){answer={started:false,error:String(error?.message || error)};}
  if(answer?.started===true){restartError='';announceLoad('Restarting Books Arranger.');return;}
  relaunchFace(false);
  if(answer?.reason==='cancelled')return;  // Cancel in the shell's question changes nothing
  restartError=answer?.error?'Restart Books Arranger: '+answer.error:'';
  loadNote(answer?.reason==='closing'?RELAUNCH_CLOSING:RESTART_UNKNOWN);
  if(restartError)renderLoad();  // its raw text in Technical details
}
if(LS && $('load-strip')){
  $('load-relaunch')?.addEventListener('click',()=>relaunchFromStrip());
  $('load-restart').addEventListener('click',()=>restartFromStrip($('load-restart')));
  $('load-retry').addEventListener('click',()=>restartFromStrip($('load-retry')));
  $('load-copy').addEventListener('click',async()=>{
    loadNote();
    try{await copyDiagnosticText($('load-technical').textContent || '');setText('load-copy-status','Copied.');}
    catch{setText('load-copy-status',"Couldn't copy. Select the text and press Ctrl+C.");}
  });
  for(const type of ['click','mousedown','keydown'])globalThis.document?.addEventListener?.(type,refuseInert,true);
}
function controls() {
  updateRecovery();updateRetry();updateRowRetries();renderAttentionGroups();updateAskRows();updateDeleteButtons();renderApproveSelected();renderAttentionShortcut();
  const active = state?.active_library;
  const automatic=state?.automatic_processing,automaticOwnsScanner=['Running','Stopping'].includes(automatic?.state);
  // Ruling 35: another press of this page never disables a button (later() holds the press until it is free).
  $('start-automatic').disabled=ended || recoveryDisconnected || automaticRequest==='start' || automatic?.can_start!==true || !!draftLeaseFailure || !!(manualDraftLease?.active && !manualDraftLease.confirmed);
  renderAutomaticEligibility();
  $('stop-automatic').disabled=ended || recoveryDisconnected || automaticRequest==='stop' || automatic?.can_stop!==true;
  // Cancel automatic start (O12): shown only while a start is pending; the notice above says what it waits for.
  if($('cancel-automatic-start')){const cancel=$('cancel-automatic-start'),active=globalThis.document?.activeElement;cancel.hidden=!startPending(automatic) && active!==cancel;cancel.disabled=busy || ended || recoveryDisconnected || automaticRequest!==null || !startPending(automatic);}
  const stopped = ['stopped','offline','failed'].includes(state?.status?.state);
  // Start and Resume scanning queue behind conversion or automatic processing (ruling 35): only a running scan holds them.
  $('start').disabled = ended || recoveryDisconnected || !!active || stopped;
  $('resume').disabled = ended || recoveryDisconnected || !!active || !stopped;
  $('stop').disabled = ended || recoveryDisconnected || !active || state?.stopping || automaticOwnsScanner;
  $('shutdown').disabled = ended || recoveryDisconnected;
  const approving=metadataApprovals.has(selectedRow?.id),approval=$('approve-candidate');
  approval.disabled=ended || recoveryDisconnected || (!approving && (dirty || selectedRow?.kind!=='candidate' || !selectedRow?.can_approve));
  approval.textContent=approving?'Saving decision…':'Approve candidate metadata';approval.title=approving?"Recording this book's decision…":"Confirm this candidate's reviewed title, author, language, series and selected cover. Source files stay unchanged.";
  if(approving)approval.setAttribute('aria-disabled','true');else approval.removeAttribute('aria-disabled');
  if(selectedRow?.kind==='candidate')$('approval-reason').textContent=dirty ? 'Save the draft metadata before approving it.' : selectedRow.approval_reason || '';
  $('approval-reason').hidden=!$('approval-reason').textContent;
  if($('create-audiobook'))$('create-audiobook').disabled=ended || recoveryDisconnected || dirty || trackDirty || !selectedRow?.creation?.can_create || selectedRow?.creation?.status==='Single audiobook file';
  for(const id of ['source-coverage','playback-order'])if($(id))$(id).disabled=ended || recoveryDisconnected;
  if($('add-chapters'))$('add-chapters').disabled=ended || recoveryDisconnected || !selectedRow?.creation?.chapters_available;
  if($('check-metadata')){$('check-metadata').hidden=selectedRow?.kind!=='candidate';$('check-metadata').disabled=ended || recoveryDisconnected || dirty || selectedRow?.kind!=='candidate';$('check-metadata-save').hidden=!dirty;}
  for(const id of ['find-metadata','find-covers','save-tracks'])if($(id))$(id).disabled=ended || recoveryDisconnected || selectedRow?.kind!=='candidate';
  if($('queue-books'))$('queue-books').disabled=ended || recoveryDisconnected || !rows.some(readyForQueue);
  if($('retry-selected'))renderRetrySelected();
  if($('release-selected'))renderReleaseSelected();
  const jobs=state?.audiobook_jobs,admission=jobs?.start_admission,checking=admission?.state==='checking',maintenance=jobs?.maintenance;
  if($('pause-jobs'))$('pause-jobs').disabled=ended || recoveryDisconnected || jobControlFlights.has('pause') || maintenance?.cancel_requested===true || maintenance?.state==='stopping' || !checking && !maintenance && !['Running','running'].includes(jobs?.state);
  if($('resume-jobs')){
    // The rest of ruling 35 (ruling 37): pressed while a Pause settles it is kept, so it is no longer disabled while Pausing;
    // while it is kept, the same button takes it back.
    const waiting=jobs?.start_waiting || (admission?.state==='waiting'?admission:null);
    $('resume-jobs').disabled=ended || recoveryDisconnected || jobControlFlights.has('resume') || jobControlFlights.has('resume-cancel') || checking || admission?.state==='closing' || !waiting && (!(jobs?.queued || jobs?.retry_checks?.waiting) || ['Running','running'].includes(jobs?.state));
    startWaitTip($('resume-jobs'),waiting);
  }
  renderJobControlState();
  renderMetaSave();updateNamesRows();updateFolderRows();updateDestinations();updateLookupNotes();renderLaterButtons();renderJoinSelected();updateJoinRows();if(choiceSave)updateMetadataChoiceControls();if(trackSave)trackSaveLine();renderNamesFacts();
  gateLoading();  // last: while loading it overrides the states above (Judy 3.6)
  drainLater();
}
async function action(route, data) {
  if (ended) return;
  if(['/api/audiobook/resume','/api/audiobook/pause','/api/audiobook/resume-cancel'].includes(route))return jobControlAction(route,data);
  if (busy){pressLater('press:'+route,{'/api/scan/start':'scan_start','/api/scan/resume':'scan_resume','/api/scan/stop':'scan_stop','/api/audiobook/pause':'pause','/api/audiobook/resume':'resume'}[route],'',()=>action(route,data));return;}
  busy=true;busyPress=laterWord({'/api/scan/start':'scan_start','/api/scan/resume':'scan_resume','/api/scan/stop':'scan_stop'}[route]);if(busyPress==='This press')busyPress=''; controls(); message();
  // Ruling 35: Start and Resume scanning are accepted while conversion or automatic processing runs and start when they end.
  const queueable=route==='/api/scan/start' || route==='/api/scan/resume';
  try { const answer=await request(route,queueable?{...data,queue:true}:data); if(answer?.queued===true)message(`${laterWord(route.endsWith('/start')?'scan_start':'scan_resume')} queued. ${blockerSentence(answer.blocker).text}`);
    // The rest of ruling 35 (ruling 37): Resume while a Pause or an earlier start settles is kept; the same button cancels it.
    else if(route==='/api/audiobook/resume' && answer?.start_admission?.state==='waiting')message(startWaitLine(answer.start_admission.reason));
    else if(route==='/api/audiobook/resume-cancel' && answer?.cancelled===true)message('Resume audiobook jobs cancelled. Nothing was started.');
    lastKey=null; await refresh(true); }
  catch(error) {
    const kind={'/api/scan/start':'scan_start','/api/scan/resume':'scan_resume','/api/audiobook/resume':'resume'}[route];
    // A scan that began after the page looked: the press waits for it and is sent again (ruling 35), never refused.
    if(error.body?.code==='scanning' && kind){const item=pressLater('press:'+route,kind,'',()=>action(route,data),scanSeen());message(laterLine(item)+' Press it again to cancel.');}
    else if(route==='/api/audiobook/resume-cancel' && error.body?.code==='started')message('Too late to cancel: Resume audiobook jobs has already started.');
    else message(error.message);
  }
  finally { busy=false;busyPress=''; controls(); }
}
// Provisional copy (ruling 35's rest, sent to Judy): what a kept Resume waits for.
const START_WAITS={pause:'the pause',start:'the earlier start',scan:'the library scan'};
function startWaitLine(reason){return `Resume queued. It starts when ${START_WAITS[reason] || 'the current start check'} finishes. Press Resume again to cancel.`;}
function automaticStartWord(){return state?.automatic_processing?.state==='Paused'?'Resume':'Start';}
function pauseLine(pause,automatic=false){
  const origin={user:'Paused by you.',update:'Paused for an update.',closing:'Paused when Books Arranger closed.',interrupted:'Paused after an interruption.'}[pause?.origin] || 'Paused.';
  return origin+' '+(automatic?'Resume automatic processing to continue.':'Resume continues pending work.');
}
// 0.30.0 (Judy's spec 5): the help text and Resume's tooltip are unchanged, so they keep the checking lines; the status
// line does not, because the start check is a row of its own (work: start_check), named by the first part like any running row.
function admissionHelp(jobs){
  const admission=jobs?.start_admission;
  if(jobControlFlights.has('pause') && admission?.state==='checking')return 'Pausing start checks…';
  if(admission?.state==='checking')return 'Checking pending audiobook work';
  if(jobs?.state==='Running' && jobs.queue_work?.schema==='books-audio-queue-work-v1' && jobs.queue_work.state==='checking_pending')return 'Checking pending audiobook work';
  return admissionLine(jobs);
}
function admissionLine(jobs){
  const admission=jobs?.start_admission;
  if(admission?.state==='waiting')return startWaitLine(admission.reason);
  if(admission?.state==='stale')return 'Start checks stopped. Pending work is kept.';
  if(admission?.state==='closing')return 'Books Arranger is closing. Pending work is kept.';
  if(jobControlFlights.has('resume'))return 'Resume requested. Waiting for the app to respond.';
  return jobs?.start_waiting?startWaitLine(jobs.start_waiting.reason):'';
}
function renderJobControlState(){
  const jobs=state?.audiobook_jobs;if(!jobs || !$('jobs-help'))return;
  const admission=jobs.start_admission,maintenance=jobs.maintenance,disconnected=ended || recoveryDisconnected;
  const stopping=jobControlFlights.has('pause') || ['Pausing','pausing'].includes(jobs.state) || maintenance?.state==='stopping' || maintenance?.cancel_requested===true;
  const status=admissionHelp(jobs),pause=$('pause-jobs'),resume=$('resume-jobs');
  const stopTip='Stopping at the next safe checkpoint. Pending work is kept.';
  pause.title=disconnected?'Current processing status unavailable.':stopping?stopTip:admission?.state==='checking'?'Pause the start checks and keep pending work. The current read may finish before stopping.':maintenance?'Stop finished-book checks at the next safe checkpoint. Pending work is kept.':pause.disabled?'No audiobook work is running.':'Stop the current audiobook operation and save pending books. Finished outputs stay in place.';
  resume.title=disconnected?'Current processing status unavailable.':status || (resume.disabled?'No pending audiobook work can be resumed.':jobs.cleanup_active===true?'Continue pending audiobook work. Paused cleanup resumes without recreating the audiobook.':'Continue pending books. An interrupted book restarts; completed outputs are not recreated.');
  for(const button of [pause,resume])button.setAttribute('aria-describedby','jobs-help jobs-status');
  const paused=['user','update','closing'].includes(jobs.pause?.origin)?pauseLine(jobs.pause):'Audiobook jobs are paused. The app has not identified which book stopped them. Resume continues pending work.';
  const detail=maintenance && stopping?'Stopping finished-book checks…':status || jobControlNote || (['Paused','paused'].includes(jobs.state)?paused:'');
  const base=jobs.cleanup_active===true?'Pausing source cleanup finishes the current file. Resume continues its saved progress.':'An interrupted conversion restarts; completed outputs stay in place.';
  writeText($('jobs-help'),[detail,base,'Scanning has separate stop and resume controls.',Array.isArray(jobs.folder_cleanup_notes)&&jobs.folder_cleanup_notes.length?'Source folders retained: safe automatic removal is unavailable on this drive.':''].filter(Boolean).join(' '));
}
async function jobControlAction(route,data){
  const kind=route.split('/').pop();if(ended || recoveryDisconnected || jobControlFlights.has(kind))return;
  if(kind==='resume')stopAfterFlights=false;  // Senua S-m2: his Resume after Stop is never undone by Stop's late re-pause
  const flight={};jobControlFlights.set(kind,flight);jobControlNote='';renderJobs();controls();
  try{
    const answer=await request(route,data);
    if(answer?.start_admission && state?.audiobook_jobs)state={...state,audiobook_jobs:{...state.audiobook_jobs,start_admission:answer.start_admission}};
    if(kind==='resume-cancel' && answer?.cancelled===true)jobControlNote='Resume cancelled. Pending work is kept.';
    if(kind==='resume' && answer?.start_admission?.state==='waiting')jobControlNote=startWaitLine(answer.start_admission.reason);
    if(jobControlNote)message(jobControlNote);
    lastKey=null;await refresh(true);
  }catch(error){
    if(kind==='resume' && error.body?.code==='scanning'){const item=pressLater('press:'+route,'resume','',()=>action(route,data),scanSeen());message(laterLine(item)+' Press it again to cancel.');}
    else message(kind==='resume-cancel' && error.body?.code==='started'?'Too late to cancel: Resume audiobook jobs has already started.':error.message);
  }
  finally{if(jobControlFlights.get(kind)===flight)jobControlFlights.delete(kind);renderJobs();controls();}
}
function startWaitTip(button,waiting){
  if(!button?.setAttribute || !button.dataset || laterFor('toolbar:resume-jobs'))return;  // a press the page holds says its own line
  if(waiting){if(button.dataset.waitTitle===undefined)button.dataset.waitTitle=button.title || '';const tip=startWaitLine(waiting.reason);if(button.title!==tip)button.title=tip;}
  else if(button.dataset.waitTitle!==undefined){button.title=button.dataset.waitTitle;delete button.dataset.waitTitle;}
}
// One rule (Judy, MissingFiles UX 2026-10-24): a read error is an error on a file that is not gone. A gone file's old error
// stays in the catalog, never on screen; the server's counts and filters use the same predicate.
function readError(row){return row.error && !row.missing ? row.error : '';}
// 0.30.0 (Judy section 10): the two "Book metadata" lines of a candidate, from the engine's scope_view (repaired tag text).
// The grouping key (scope: a path, \x1f, raw tags) is never printed. Line 1: where the files are; line 2: why they are
// one book, or a separate one. Kinds her table does not name reuse the grouping copy the panel already had.
const FOLDER_BASIS={one:'One book: every audio file of its source folder.',ask:'One source folder that may hold more than one book: asked before anything is joined or split.',
  remainder:'The files of a source folder that are not in its existing book: held, never joined to it silently.'};
function shortFolder(path){
  const text=String(path || ''),parts=text.split(/[\\/]+/).filter(Boolean);
  return parts.length<=2?text:`${/^[\\/]{2}/.test(text)?'\\\\':''}${parts[0]}\\…\\${parts.at(-1)}`;
}
function scopeFolders(view){return Array.isArray(view?.folders)?view.folders.filter(folder=>typeof folder==='string' && folder):[];}
function scopeFolderLine(view){
  const folders=scopeFolders(view);
  return !folders.length?'':folders.length===1?folders[0]:`${shortFolder(folders[0])} and ${plural(folders.length-1,'more folder','more folders')}`;
}
function scopeBasisText(view,row=null){
  if(!view || typeof view!=='object')return '';
  // 0.31.0 (Judy's 0.31.0 spec 4.3): a volume named from its own tags says so after "Kept as a separate book".
  // R15: a file whose title tag alone reads "Series NN - Title" says so after the sentence its kind already has.
  const series=row?.place?.series && row.place.number?row.place.origin:'',titleTag=series==='title_tag'?"Title, series and number from this file's title tag.":'';
  const own=titleTag?[titleTag]:[row?.title_from_title_tag===true?"Title from this file's own title tag.":'',series==='tags'?'Series and number from its tags.':''];
  const has=value=>typeof value==='string' && value.trim()!=='',quote=value=>`«${value}»`,count=value=>Number.isInteger(value) && value>0;
  const by=(what,value)=>`Grouped by ${what} ${quote(value)}${has(view.artist)?` and artist ${quote(view.artist)}`:''}.`;
  const album=()=>has(view.album)?`Album ${quote(view.album)}${count(view.track)?`, track ${view.track}${count(view.track_total)?` of ${view.track_total}`:''}`:''}.`:'';
  const parts=[];let tags=false;
  switch(view.kind){
    case 'album':if(has(view.album)){parts.push(by('album',view.album));tags=true;}break;
    case 'single_file':parts.push('One audiobook file.',album());tags=has(view.album);break;
    case 'volume':parts.push(`Kept as a separate book${has(view.basis)?': '+view.basis:''}.`,...own,album(),'If these files are one book, select them and use Join into one book.');tags=has(view.album);break;
    case 'split_book':parts.push('Parts of one book, grouped by the file names.');break;
    case 'filename_work':parts.push(has(view.author) && has(view.title)?`Grouped by the file names: ${quote(view.author)} - ${quote(view.title)}.`:'Grouped by the file names.');break;
    case 'numbered_set':parts.push('Numbered files in one folder. The order comes from the file names.');break;
    case 'standalone':parts.push('One file with no album or numbering.');break;
    case 'same_title':if(has(view.title)){parts.push(by('the title tag',view.title));tags=true;}break;
    case 'folder':parts.push(FOLDER_BASIS[view.basis] || FOLDER_BASIS.one);break;
    case 'anthology':parts.push('One anthology volume: its stories keep their source credits.');break;
    // 0.30.0 item D: a book Sergei joined; basis is how many books he joined.
    case 'joined':parts.push(count(view.basis)?`Joined by you from ${plural(view.basis,'book','books')}.`:'Joined by you.',album());tags=has(view.album);break;
    default:parts.push(album());tags=has(view.album);
  }
  if(tags && view.repaired===true)parts.push('The tag text was repaired from an old encoding.');
  const said=parts.filter(Boolean);if(titleTag && view.kind!=='volume')said.splice(Math.min(1,said.length),0,titleTag);  // a volume carries it in its own place
  return said.join(' ');
}
function showSource(row,candidate){
  const view=candidate?row.scope_view:null,path=candidate?scopeFolderLine(view):row.path || '',basis=candidate?scopeBasisText(view,row):'';
  writeText($('source'),path);$('source').hidden=!path;$('source').title=candidate?scopeFolders(view).join('\n'):'';
  const line=$('source-basis');if(line){writeText(line,basis);line.hidden=!basis;}
}
function select(row, reset) {
  row=decisionDisplayRow(row,row.library || $('library').value);
  $('manual-review').hidden=row.manual_conversion===true;
  const changing=selectedPath!==row.path;
  if(reset && (changing || dirty || trackDirty)){discardManualDraft();if(changing)$('manual-review').open=row.kind!=='candidate';}
  // Technical details: closed again on every selection; "Copied." stays until the selection changes (Judy, section 4.6).
  if(changing && $('technical-details')){$('technical-details').open=false;setText('copy-technical-status','');}
  if(changing){metaSave=null;metaAgain=false;metaSaveResult=null;panelDiscarded=null;trackSave=null;choiceSave=null;if($('track-save-status'))$('track-save-status').textContent='';automaticResultKey=null;automaticInspectorKey=null;closeRecoveryDialog(false);recoveryPanel=null;inspectorIdentity=null;++inspectSequence;$('metadata-inspector').hidden=true;for(const url of inspectorObjects)URL.revokeObjectURL(url);inspectorObjects.length=0;}
  selectedPath=row.path; selectedRow=row;
  updateRecovery();
  selectedLibrary=row.library || $('library').value;
  const candidate=row.kind==='candidate';
  $('details').hidden=false;
  $('details-heading').textContent=inspectorIdentity?.id===recordIdentity(row).id?(candidate?'Book metadata':'File metadata'):(candidate?'Book candidate':'Selected file');
  showSource(row,candidate);
  $('reason').textContent=row.preview.reason;
  $('proposed').textContent=(candidate?'Reviewed destination preview: ':'')+(row.preview.path || 'No destination proposed until canonical metadata is reviewed.');
  $('method').textContent=row.metadata.method || 'Unavailable';
  $('language').textContent=row.metadata.edition_language || 'Unknown';
  $('series-clue').textContent=`${row.metadata.series || 'Unknown'} / ${row.metadata.number || 'Unknown'}`;
  $('genre-clue').textContent=row.metadata.genre || 'Unknown';
  $('notes').textContent=[...(row.metadata.notes || []),readError(row)].filter(Boolean).join(' · ');
  $('tags').textContent=JSON.stringify(row.metadata.tags || {},null,2);
  $('read-error').hidden=!readError(row);
  $('read-error-path').textContent=row.path;
  $('read-error-time').textContent=row.error_time ? `Last failed read: ${row.error_time}` : 'Last failed read time was not recorded.';
  $('read-error-message').textContent=readError(row);
  $('read-error-action').textContent=readError(row).startsWith('File changed during read') ? 'The file changed while its metadata was being read. Let copying finish, then start scanning to retry it.' : row.size===0 && row.kind==='audiobook' && row.metadata.notes?.includes('Metadata read failed; source file untouched') ? 'This audio file is empty. Replace it with a complete copy, then start scanning.' : 'Start scanning to retry unreadable files.';
  $('tags-heading').textContent=row.saved_snapshot?'Saved metadata snapshot':'Existing tag snapshot';
  $('candidate-details').hidden=!candidate;$('candidate-approval').hidden=!candidate;
  if(candidate){
    $('candidate-evidence').textContent=[row.grouping,`Title / album clues: ${row.title_evidence.join('; ') || 'Unknown'}`,'Edition / recording unverified',...row.conflicts].join(' · ');
    $('candidate-coverage').textContent=row.coverage;
    $('companion-count').textContent=`Related companion files — ${row.companions.length}`;
    $('candidate-companions').replaceChildren();for(const companion of row.companions){const p=document.createElement('p');p.textContent=companion.path;$('candidate-companions').append(p);}
  }
  $('audio-preview').hidden=!['audiobook','candidate'].includes(row.kind);
  if(['audiobook','candidate'].includes(row.kind)) {
    const sourceArtist=row.metadata.artist || Object.entries(row.metadata.tags || {}).find(([name])=>name.toLowerCase()==='artist')?.[1];
    $('source-artist').textContent=sourceArtist || 'Unknown';
    const tags=row.tag_preview || {};
    $('future-artist').textContent=tags.ARTIST || 'Needs author review';
    $('artist-fallback').hidden=!tags.artist_from_folder;
    $('future-narrator').textContent=tags.narrator || 'Not reviewed';
    const comments=tags.comment_fields || [];
    let text=comments.length>1 ? comments.map(item=>`${item.field}: ${item.value}`).join('\n') : tags.existing_comments || '';
    if(tags.narrator_appended)text+=(text ? '\n' : '')+`Narrator: ${tags.narrator}`;
    $('future-comments').textContent=text || 'No existing comments';
  }
  form.hidden=!['audiobook','ebook','candidate'].includes(row.kind) || !!row.error || !!row.missing;
  renderNamesInputs();if(candidate)loadNamesFacts(row);  // 0.22.3 (ruling 40): a book's names are facts here, edited on its row
  if (reset || (!dirty && !form.contains?.(document.activeElement))) {
    const kept=metaSaveResult?.retained,values=kept && kept.path===row.path && kept.revision===row.revision && kept.fingerprint===row.fingerprint && kept.size===row.size && kept.modified===row.modified && kept.seq===editSeq?{...row.review,...kept.values}:row.review;
    for (const field of fields) form.elements.namedItem(field).value=values?.[field] || (field==='original_language' ? 'Unknown' : '');
    form.elements.namedItem('multi_author').checked=!!values?.multi_author;
    form.elements.namedItem('anthology').checked=!!values?.anthology;if(form.elements.namedItem('light_novel'))form.elements.namedItem('light_novel').checked=values?.light_novel===true;
    dirty=false;
    reviewRow={...row,review:values};
    $('review-note').textContent=kept?metaSaveResult.text:'Saved only in the local catalog.';
  }
  routingControls();
  renderMergeCandidate(row,reset);
  renderAutomaticResult(row);
  if(candidate)ensureCandidateInspector(row);
  controls();
  const displayed=decisionDisplays.get(decisionDisplayKey(row,selectedLibrary));
  if(changing || reset || displayed?.revision!==row.revision || displayed?.fingerprint!==row.fingerprint || displayed?.size!==row.size || displayed?.modified!==row.modified || metaSaveResult?.retained || trackDraft?.retainedDecision)restoreDecisionPanel(row,selectedLibrary);
  for (const element of $('inventory').children) element.setAttribute('aria-selected',String(element.dataset.path===row.path));
}
function renderRows(force=false) {
  const focused=document.activeElement;
  if(!force && focused && $('inventory').contains?.(focused)){
    // Focus stays put: the attention rows take the fresh data in place (updateRowRetries), so a refusal that lands
    // while Sergei is on a row shows there, and a removed Retry hands focus to the row's next button.
    for(const entry of rowRetries.values()){const fresh=rows.find(row=>row.path===entry.row.path);if(fresh)entry.row=fresh;}
    // The to-do rows take fresh data in place too; a row Sergei settled (approved, removed, found) leaves at this
    // refresh unless it holds focus.
    for(const entry of askRows.values()){const fresh=rows.find(row=>row.id===entry.row.id);if(fresh)entry.row=fresh;}
    // The folder list, the identity lines and the destination block take fresh data in place too (0.23.1).
    for(const map of [folderRows,bookCells,destRows,joinRows,lookupNotes])for(const entry of map.values()){const fresh=rows.find(row=>row.id===entry.row?.id);if(fresh)entry.row=fresh;}
    updateFolderRows();updateDestinations();updateLookupNotes();
    updateNamesRows();  // Edit names takes fresh data in place too (its draft stays)
    for(const tr of [...($('inventory').children || [])]){const id=tr.dataset?.path;if(askDone.has(id) && !rows.some(row=>row.path===id) && (!tr.contains?.(focused) || deletedBooks.has(id))){$('inventory').removeChild?.(tr);askRows.delete(id);askDone.delete(id);}}
    updateAskRows();
    const selected=rows.find(row=>row.path===selectedPath);if(selected)select(selected,false);return;}
  const listFocus=!!document.activeElement && !!$('inventory').contains?.(document.activeElement);  // m-10: focus the rebuild drops
  const body=$('inventory'); body.replaceChildren();askRows.clear();deleteButtons.clear();namesRows.clear();folderRows.clear();bookCells.clear();destRows.clear();joinRows.clear();lookupNotes.clear();
  for(const outcomes of [askDone,askResults,askChecked])for(const id of [...outcomes.keys()])if(!rows.some(row=>row.id===id))outcomes.delete(id);
  const attentionList=view==='candidates' && filters[view]==='output_attention';
  // In this filter the list window grows with the viewport: rows with fields are 150-230 px tall (section 9).
  // Edit names (Judy 1.2): while any editor is open, in every filter, so an open editor is never clipped.
  $('inventory-scroll')?.classList?.toggle('tall',attentionList || namesAny());
  $('inventory-head').replaceChildren();const heading=document.createElement('tr');heading.setAttribute('role','row');
  // The narrow table (follow-up 3, section 5): the bands come from CSS; explicit roles keep the table's meaning when a
  // narrow band shows each row as a block.
  $('inventory-table')?.classList?.toggle('candidates',view==='candidates');$('inventory-table')?.classList?.toggle('files',view!=='candidates');
  for(const label of view==='candidates'?['Select','Book','Author / reader','Audio files','Review status','Actions']:['Type','Arrival','Existing title / filename clue','Existing author / artist clue','Preview status','Proposed destination','Actions']){const th=document.createElement('th');th.textContent=label;th.setAttribute('role','columnheader');heading.append(th);}$('inventory-head').append(heading);
  for (const row of rows) {
    const tr=document.createElement('tr'); tr.dataset.path=row.path; tr.tabIndex=0;tr.setAttribute('role','row');
    tr.setAttribute('aria-selected',String(row.path===selectedPath));
    if(row.kind==='candidate'){const td=document.createElement('td'),label=document.createElement('label'),check=document.createElement('input');td.setAttribute('role','cell');label.className='check';check.type='checkbox';check.checked=selectedBooks.has(row.id);check.setAttribute('aria-label','Select '+row.title_clue);check.title='Select this candidate for the reviewed audiobook queue.';check.addEventListener('click',event=>event.stopPropagation());check.addEventListener('keydown',event=>event.stopPropagation());check.addEventListener('change',()=>{if(check.checked)selectedBooks.set(row.id,row.revision);else selectedBooks.delete(row.id);batchCounts();});label.append(check);td.append(label);tr.append(td);}
    const values=row.kind==='candidate'?[candidateTitle(row),creditsOf(row).author || NOT_DECIDED,row.members.length,candidateStatus(row)]:[row.kind,row.arrival ? 'Yes' : '',row.metadata.title || row.path.split(/[\\/]/).pop(),row.metadata.author || '',readError(row) ? `Read error · ${readError(row).split(/\r?\n/)[0].slice(0,200)}`:row.preview.confidence,row.preview.path || 'Needs review'];
    for (const [index,value] of values.entries()) { const td=document.createElement('td'); td.textContent=value;td.setAttribute('role','cell');
      // A question row's Book and Author / reader columns are labelled lines (Judy 0.23.1 section 4); every other candidate
      // row's Author / reader column is labelled lines too, with the decided author, never the raw tag (ruling 74f).
      if(row.kind==='candidate' && askOf(row) && index===0)buildBookCell(row,td);
      if(row.kind==='candidate' && askOf(row) && index===1)buildAuthorCell(row,td);
      else if(row.kind==='candidate' && index===1)buildCreditCell(row,td);
      // Medium and compact bands fold the two clue columns into a second line of the title cell (follow-up 3, section 5).
      if(row.kind==='candidate' && index===0){const facts=node('p',titleFacts(row),'field-help title-facts');td.append(facts);const cell=bookCells.get(row.id);if(cell){cell.facts=facts;td.append(cell.narrowFlag);}}
      if(row.kind==='candidate' && index===3){
        // One honest state per row: attention, a queued-next press, the Started over marker, or a saved-review hold.
        // (A book waiting its turn after Retry keeps its disabled "Queued" button, v0.16.12.)
        if(askOf(row))buildAskCell(row,td);  // a book only Sergei can move on: its sentence, fields, Goes to (Judy 2026-10-24)
        else{
        const shown=rowState(row);
        if(shown){const hint=node('p','','field-help attention-hint');setHint(hint,shown.hint,shown.clause,shown.warn);td.append(hint);if(attentionOf(row))td.title=cellTip(row);rowRetries.set(row.path,{row,hint,button:null,clear:null,cell:td});}
        else if(repairedText(row.creation?.job?.repaired))td.append(node('p',repairedText(row.creation.job.repaired),'field-help attention-hint'));
        else if(row.creation?.job?.kept===true)td.append(node('p',KEPT_HINT,'field-help attention-hint'));
        else buildLookupNote(row,td);  // 0.31.0 (Judy 5): a book that waits for its online answer, or got none within the limit
        if(recordingMarker(row))td.append(node('p',recordingMarker(row),'field-help'));
        // Where the files are, then where the book goes or is (Judy 0.23.1 sections 3.4, 15 and 16): every candidate row.
        buildSourceLine(row,td);
        if(row.manual_conversion===true){
          const path=row.output?.absolute || row.output?.path || row.creation?.destination;
          if(path)td.append(node('p',path,'path'));
        }else buildDestination(row,td);
        }
        buildJoinLine(row,td);  // 0.30.0 item D: a queued join names itself on every part's row (Judy 8.6)
        if(row.manual_conversion!==true)buildNamesBlock(row,td);  // Edit names (Judy 0.22.2 section 1): Place, Entered by you, the editor when open
      }
      tr.append(td); }
    const actions=node('td'),buttons=node('div','','row-actions'),name=row.title_clue || row.metadata?.title || row.path.split(/[\\/]/).pop();actions.setAttribute('role','cell');
    const rowRetry=rowRetries.get(row.path),action=rowAction(row);
    if(rowRetry && action){
      const retry=node('button',action.label,'quiet row-retry');retry.type='button';rowRetry.button=retry;
      rowRetry.hint.id='attention-hint-'+row.id;retry.setAttribute('aria-describedby',rowRetry.hint.id);
      retry.addEventListener('click',event=>{event.stopPropagation();if(retry.getAttribute?.('aria-disabled')==='true' || retryPending)return;retryFromRow(row,retry);});
      retry.addEventListener('keydown',event=>event.stopPropagation());buttons.append(retry);
      // Cancel retry beside the queued face (Judy 1.3): its own target, hidden until a press is queued.
      // Ruling 35: every row action can be queued (by the engine, or held by the page), so every one has its Cancel.
      rowRetry.cancel=queueCancelButton(row,action.kind);buttons.append(rowRetry.cancel);
    }
    // Clear working files (decision B): beside the action, only while the server says the files are cleanable; never disabled.
    if(rowRetry && workingOf(row)?.state==='cleanable'){
      const clear=node('button','Clear working files','quiet row-clear');clear.type='button';rowRetry.clear=clear;
      clear.addEventListener('click',event=>{event.stopPropagation();if(clear.getAttribute?.('aria-disabled')==='true')return;clearFromRow(row,clear);});
      clear.addEventListener('keydown',event=>event.stopPropagation());buttons.append(clear);
    }
    if(askOf(row))buildAskActions(row,buttons);
    if(row.kind==='candidate')buildJoinCancel(row,buttons);  // 0.30.0 item D: Cancel the whole join, on each part's row (Judy 8.6)
    if(row.kind==='candidate')buildJoinedKeep(row,buttons);  // 0.30.0 (A15): Keep as separate books undoes a join not yet approved
    if(row.kind==='candidate' && row.manual_conversion!==true)buildNamesButton(row,buttons);  // after the row's own buttons, before View metadata (Judy 1.1)
    const inspect=node('button','View metadata','quiet');inspect.type='button';inspect.title='Show metadata, artwork and the file location.';inspect.setAttribute('aria-label','View metadata: '+name);inspect.setAttribute('aria-describedby','inspect-help');inspect.disabled=!recordIdentity(row).id;inspect.addEventListener('click',event=>{event.stopPropagation();viewMetadata(row);});inspect.addEventListener('keydown',event=>event.stopPropagation());buttons.append(inspect);
    // One "Open source folder" on every book row (Judy 0.23.1 section 3; ruling 70: "Open book folder" once the originals are gone).
    if(row.kind==='candidate')buildFolderButton(row,buttons);
    else{const folder=node('button','Open folder','quiet');folder.type='button';folder.title="Open this source file's folder in File Explorer.";folder.setAttribute('aria-label','Open folder: '+name);folder.setAttribute('aria-describedby','folder-help');folder.disabled=!recordIdentity(row).id;const status=node('span','','folder-message');status.setAttribute('role','status');folderState(row,folder,status);folder.addEventListener('click',event=>{event.stopPropagation();select(row,selectedPath!==row.path);openFolder(row,folder,status);});folder.addEventListener('keydown',event=>event.stopPropagation());buttons.append(folder,status);}
    if(askOf(row))buildShowOther(row,buttons);  // 0.31.0 (Judy 4.2a, class Q): the last button of the row, after its own
    if(row.kind==='candidate' && deleteOffer(row))buildDeleteButton(row,buttons);  // ruling 23: last, on its own line
    else if(row.kind==='candidate' && copyOffer(row))buildDeleteButton(row,buttons,'copy');  // ruling 25: the same slot
    actions.append(buttons);
    if(askOf(row) && askRows.get(row.id)){const entry=askRows.get(row.id);entry.block=node('p','','field-help block-why');entry.block.id='block-why-'+row.id;entry.block.hidden=true;actions.append(entry.block);updateAskRow(entry);}
    tr.append(actions);
    tr.addEventListener('click',()=>select(row,selectedPath!==row.path));
    tr.addEventListener('keydown',event=>{if(event.key==='Enter' || event.key===' '){event.preventDefault();select(row,selectedPath!==row.path);}});
    body.append(tr);
  }
  const selected=rows.find(row=>row.path===selectedPath);
  if (selected) select(selected,false);
  else if(!selectedRow){$('details').hidden=true;}
  if(focusPlan && Date.now()>focusPlan.until)focusPlan=null;
  if(focusPlan && (listFocus || !document.activeElement || document.activeElement===document.body))leaveTo(focusPlan.next);
  $('empty').hidden=rows.length>0;
  const unit=view==='candidates'?'candidates':'files';
  const label=filterOptions[view].find(item=>item[0]===filters[view])[1];
  // Judy's copy check (must-fix): not running, the books are waiting, as the strip line above says.
  const waiting=stillChecking(),running=researchChecking();
  const nothing=attentionList && !search?(!waiting?'Nothing needs your attention.':running?`Nothing needs your attention yet. Still checking ${plural(waiting,'book','books')}.`:
    `Nothing needs your attention yet. ${plural(waiting,'book is','books are')} waiting to be checked.`):'';
  const emptyText=view==='candidates' && filters[view]==='converted' && !search && totalRows===0?'No audiobooks are ready yet. Automatic processing progress appears above; choose All candidates or Held to inspect unfinished books.':
    view==='candidates' && filters[view]==='restarted' && !search?'No books are waiting after Start over. Books you start over appear here until automatic processing queues them.':nothing || `No ${unit} match these filters · ${label}.`;
  $('inventory').removeAttribute?.('aria-busy');
  $('empty').textContent=emptyText;
  $('page').textContent=rows.length ? `Showing ${offset+1}–${offset+rows.length} of ${totalRows} ${unit} · ${label}` : nothing || `No ${unit} match these filters · ${label}.`;
  $('previous').disabled=offset===0;
  $('next').disabled=offset+rows.length>=totalRows;
  batchCounts();renderRestartSummary();
}
let restartNoticeSeen=null;
function acknowledgeRestart(current){
  if(current.restart_context!==true || current.application!=='Books Arranger' || current.port!==5210 || !Number.isSafeInteger(current.pid) || current.pid<=0 || !/^[a-f0-9]{32}$/.test(current.instance || '') || current.instance===restartNoticeSeen)return;
  restartNoticeSeen=current.instance;
  const automatic=current.automatic_processing;
  if(automatic?.state==='Paused')message('Books Arranger restarted. Automatic processing is paused.');
  else if(automatic?.state==='Idle' && !automatic.run_id)message('Books Arranger restarted.');
}

// One book-list request; it paints itself if it is still the newest request for the list on screen.
function acknowledgeReacquireArchives(page){
  if(!selectedRow || !Array.isArray(page.reacquire_archives) || !page.reacquire_archives.includes(selectedRow.id))return;
  const focused=$('details').contains?.(document.activeElement),notice='Damaged originals confirmed removed. Scan the replacement for fresh research.';
  if(heldRow?.row?.id===selectedRow.id)heldRow=null;
  selectedRow=null;selectedPath=null;reviewRow=null;dirty=false;trackDirty=false;
  for(const id of ['manual-review','candidate-details','candidate-approval','automatic-result','metadata-inspector','audiobook-output'])$(id).hidden=true;
  $('details').hidden=false;$('details-heading').textContent='Source entry cleared';$('reason').textContent=notice;$('proposed').textContent='Historical jobs and evidence are kept.';
  controls();message(notice);if(focused)$('details-heading').focus?.({preventScroll:true});
}
// ---- The stale list (ruling 75a; Judy 0.24.1 section 1). The poll never waits for a list read: the status keeps updating
// while one is out, and the read paints itself when it answers. A read for the list on screen that is still unanswered
// after LIST_STALE keeps the old rows and says how old they are (#list-stale); after LIST_REASK it is cancelled and asked
// again (listAsk.since is kept, so the line and its 10-minute step never restart); while the app is busy the poll leaves
// LIST_PAUSE between one answer and the next read. Desktop window only, like the busy notice.
const LIST_STALE=5000,LIST_ESCALATE=600000,LIST_REASK=300000,LIST_PAUSE=10000;
const LIST_BUSY=' The app is busy; this updates by itself.',LIST_LONG='the app has been busy for over 10 minutes. If it goes on, quit from the tray and open Books Arranger again.';
const MONTHS=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
// listAsk: {context, since (first ask after the last paint), started (this read), ticket, controller}; paintedAt: when the
// painted list was received; listError: its newest answer was an error other than "busy" (503).
let paintedAt=null,listAsk=null,listError=false,listAnsweredAt=null,lastListTook=0,listLoadingText='';
function listClock(ms,now){
  const d=new Date(ms),n=new Date(now);
  return d.getFullYear()===n.getFullYear() && d.getMonth()===n.getMonth() && d.getDate()===n.getDate()?askClock(d):`${d.getDate()} ${MONTHS[d.getMonth()]}, ${askClock(d)}`;
}
function engineBusy(){
  const jobs=state?.audiobook_jobs?.state,auto=state?.automatic_processing?.state;
  return lastListTook>=LIST_STALE || ['Running','Pausing'].includes(jobs) || ['Running','Stopping'].includes(auto) || !!state?.active_library;
}
function listPaused(now){return listAnsweredAt!==null && engineBusy() && now-listAnsweredAt<LIST_PAUSE;}
function renderListStale(now=Date.now()){
  const line=$('list-stale');if(!line)return;
  const context=listContext(),waiting=listAsk && listAsk.context===context?now-listAsk.since:0,live=desktopMode() && !ended && !loadingActive && booksOnScreen();
  let text='',warn=false;
  if(live && paintedAt!==null && paintedContext===context){
    const time=listClock(paintedAt,now),silent=statusSilentSince!==null && now-statusSilentSince>=3000;
    if(listError || waiting>=LIST_STALE && silent)text=`List from ${time}.`;  // S5, S4: the error line or the page-top notice says the rest
    else if(waiting>=LIST_ESCALATE){text=`List from ${time}; ${LIST_LONG}`;warn=true;}  // S3
    else if(waiting>=LIST_STALE)text=`List from ${time}.${LIST_BUSY}`;  // S1, S2
  }
  if(line.textContent!==text)line.textContent=text;
  line.hidden=!text;line.classList?.toggle?.('escalated',warn);
  // S6: a new filter, page or search that is slow: the rows are blank, and the loading text says why after LIST_STALE.
  if(live && paintedContext!==context && listLoadingText && waiting>=LIST_STALE && String($('empty').textContent).startsWith(listLoadingText)){
    const said=listLoadingText+(waiting>=LIST_ESCALATE?' The app has been busy for over 10 minutes. If it goes on, quit from the tray and open Books Arranger again.':LIST_BUSY);
    if($('empty').textContent!==said)$('empty').textContent=said;
  }
}
function loadList(context,library,requestView,requestFilter,requestOffset,requestSearch,epoch,forceRender){
  const ticket=++listTicket;listPending=context;
  const asked=Date.now(),again=listAsk?.context===context;
  listAsk={context,since:again?listAsk.since:asked,started:asked,ticket,controller:typeof AbortController==='function'?new AbortController():null};
  if(context!==paintedContext && !again)showListLoading();
  const groupQuery=requestView==='candidates' && requestFilter==='output_attention' && attentionGroup!=='all'?`&group=${attentionGroup}`:'';
  const sentAt=Date.now();
  renderListStale(asked);
  return request(`/api/inventory?library=${encodeURIComponent(library)}&offset=${requestOffset}&search=${encodeURIComponent(requestSearch)}&view=${requestView}&status=${requestFilter}${groupQuery}`,undefined,0,listAsk.controller?.signal).then(page=>{
    // A book list requested before Retry was answered predates it and would repaint the old state.
    if (ended || ticket!==listTicket || $('library').value!==library || context!==listContext() || epoch!==retryEpoch) return false;
    acknowledgeReacquireArchives(page);
    const before=rows,focusedTr=globalThis.document?.activeElement?.closest?.('tr'),focusedId=focusedTr?.dataset?.path,focusedAt=before.findIndex(row=>row.path===focusedId);
    rows=page.rows.map(row=>requestView==='candidates'?({...row,path:row.id,kind:'candidate',library}):({...row,library}));totalRows=page.total ?? (requestOffset+rows.length);listGeneration++;pruneQueueNotes();
    if(requestView==='candidates')rows=keepUnderCursor(rows,before);  // 0.29.0 item 3: never vanishes under his cursor
    if(requestView==='candidates')rows=withoutDeleted(rows,sentAt);  // Judy 0.22.2 section 5
    restartCounts=requestFilter==='restarted' && page.restart_counts && typeof page.restart_counts==='object'?page.restart_counts:null;
    if(heldRow && (heldRow.context!==context || Date.now()>heldRow.until))heldRow=null;
    else if(heldRow && !rows.some(item=>item.path===heldRow.path)){rows.splice(Math.min(heldRow.index,rows.length),0,heldRow.row);if(!heldRow.rechecked)recheckHeld(heldRow);}
    noteLeavers(sentAt);
    const changed=context!==paintedContext;paintedContext=context;renderRows(forceRender || changed);
    if(focusedId && !rows.some(row=>row.path===focusedId))moveFocusAfterLeave(focusedAt);
    // S7: the answer is painted; the line goes at once.
    const now=Date.now();paintedAt=now;listAnsweredAt=now;lastListTook=now-sentAt;listAsk=null;listError=false;renderListStale(now);
    return true;
  },error=>{
    if(ticket===listTicket){listAnsweredAt=Date.now();lastListTook=listAnsweredAt-sentAt;if(error?.httpStatus && error.httpStatus!==503)listError=true;renderListStale(listAnsweredAt);}
    else error.superseded=true;  // a newer read for the list replaced it (a re-ask included): its failure says nothing
    throw error;
  }).finally(()=>{if(ticket===listTicket)listPending='';});
}
// A list read the poll started: nobody waits for it. Its failure is reported the way the poll reported it before.
function pollList(context,library,requestView,requestFilter,requestOffset,requestSearch,epoch,key){
  loadList(context,library,requestView,requestFilter,requestOffset,requestSearch,epoch,false).then(painted=>{
    if(!painted)return;
    lastKey=key;
    // Settling (3.7) as the refresh that asked would have done once its list was on screen.
    if(LS && loadingActive && state && LS.loaded(state) && paintedContext===context)settleLoad(state.loading?.took_ms);
  }).catch(error=>{
    if(ended || error?.superseded)return;
    if(error?.httpStatus)loadHeard();  // any reply is the engine answering (Judy 3.4)
    if(error?.httpStatus!==503)refreshFailed(error);
  });
}
// The pressed book left this list (its child was admitted, or the worker refused it). Re-read it once, so the row held
// in place shows what is true now, never a stale "Queued" (RefusedRetry spec section 3, "While on screen").
async function recheckHeld(held){
  held.rechecked=true;
  try{
    const page=await request(`/api/inventory?library=Audiobooks&offset=0&search=${encodeURIComponent(held.row.title_clue || '')}&view=candidates&status=all`);
    const fresh=(page.rows || []).find(item=>item.id===held.row.id);
    if(!fresh || heldRow!==held || ended)return;
    const row={...fresh,path:fresh.id,kind:'candidate',library:held.row.library};held.row=row;
    if(rows.some(item=>item.path===row.path)){rows=rows.map(item=>item.path===row.path?row:item);renderRows(false);}
  }catch(error){}  // the held row keeps its last known state until the list changes
}
async function refresh(force=false) {
  if (ended) return false;
  const sequence=++refreshSequence;
  const library=$('library').value,context=listContext(),requestView=view,requestFilter=filters[view],requestOffset=offset,requestSearch=search,epoch=retryEpoch;
  // A list change (filter, group, page, search, view, library) shows its loading text and asks for its list at
  // once, beside the status read: neither waits for /api/state (v0.16.7 QA: up to 11 s behind a slow status).
  const early=force && booksOnScreen()?loadList(context,library,requestView,requestFilter,requestOffset,requestSearch,epoch,true):null;
  early?.catch(()=>{});
  const stateSent=Date.now();
  let current;
  try{current=await request(`/api/state?library=${encodeURIComponent(library)}`,undefined,STATE_TIMEOUT);}  // ruling 75a: a time limit
  catch(error){if(error?.httpStatus)lastStatusReply=String(error.message || '');throw error;}  // shown in State 1's details
  deletedCounts(current,stateSent);  // Judy 0.22.2 section 5: a status from before a delete still counts that book
  leavingCounts(current);  // 0.29.0 item 3: a row kept under his cursor still counts until it leaves
  observeLoad(current);  // any answer counts, whatever happens to it below (Judy 3.4)
  if (ended || sequence!==refreshSequence || $('library').value!==library || context!==listContext() || epoch!==retryEpoch) return false;
  const libraryWasMissing=!state || !partReady('library');
  state=current;
  syncQueue(current);  // queued Retry, Repair and Delete book, and their outcomes (0.22.1)
  // Each part paints only once it has arrived; until then its placeholder stays (Judy 3.5).
  if(partReady('jobs')){renderJobs();renderAutomatic();renewManualDraft();}
  renderVersion();
  if(libraryWasMissing && partReady('library'))viewControls();
  if(partReady('library')){const sourceRoots=Array.isArray(state.source_roots)&&state.source_roots.length?state.source_roots:[state.root];$('root').textContent=state.library==='Audiobooks'?sourceRoots.map((root,i)=>`Source ${i+1}: ${root}`).concat(state.audiobook_output_root?[`Output: ${state.audiobook_output_root}`]:[]).join('\n'):`Source: ${state.root}`;}
  if(!partReady('status') || !state.status){loadPlaceholders();controls();return true;}
  const status=state.status;
  const activity=state.stopping ? 'Stopping…' : state.active_library ? `Scanning ${state.active_library}` : status.state;
  const scanLabel=!state.active_library && status.state==='failed'?'Last scan':'Discovery';
  const statusText=`${scanLabel}: ${activity} · Files cataloged ${status.count} · Files checked this scan ${status.checked} · Metadata reused this scan ${status.reused} · Pending tasks ${status.pending} · Read failures this scan ${status.errors} · Files with read errors ${status.unresolved_errors ?? status.errors}`;
  receivedStatus.set(library,statusText);receivedAt.set(library,Date.now());$('status').textContent=statusText;if(busyShown)renderBusy();  // one format while the notice shows
  $('error-shortcut').hidden=!(status.unresolved_errors ?? status.errors);$('error-shortcut').textContent=`Read errors · ${status.unresolved_errors ?? status.errors}`;
  $('scan-issues').hidden=!status.scan_issues?.length;$('scan-issues-text').textContent=(status.scan_issues || []).map(issue=>`${issue.path}\n${issue.error}\n${issue.time}`).join('\n\n');
  $('current').textContent=status.current || 'Choose a file to inspect existing metadata and its sorting preview.';
  if (form.elements.namedItem('genre').options.length===1) {
    for (const genre of state.genres) { const option=document.createElement('option');option.value=genre;option.textContent=genre;form.elements.namedItem('genre').append(option); }
  }
  loadPlaceholders();controls();
  if(!booksOnScreen())return true;  // no list read before the books part: its placeholder stays (Judy 3.5)
  const key=JSON.stringify([library,view,filters[view],offset,search,status.count,status.checked,status.state,status.unresolved_errors]);
  if (early) {
    if(!await early)return false;
    lastKey=key;
  } else if (view==='candidates' || key!==lastKey) {
    // The book list is slow on a large catalog: a request already on its way for this exact list paints
    // itself, so polls never restart it; only a newer request for the list replaces it. Ruling 75a: the poll never
    // waits for it (the status keeps updating); after LIST_REASK it is cancelled and asked again; while the app is busy
    // the next read waits LIST_PAUSE after the last answer, unless something asked for a fresh list (lastKey null).
    const now=Date.now();
    if(listPending===context){
      if(listAsk?.context===context && now-listAsk.started>=LIST_REASK){listAsk.controller?.abort?.();pollList(context,library,requestView,requestFilter,requestOffset,requestSearch,epoch,key);}
      acknowledgeRestart(current);return true;
    }
    if(lastKey!==null && listPaused(now)){acknowledgeRestart(current);return true;}
    pollList(context,library,requestView,requestFilter,requestOffset,requestSearch,epoch,key);
  }
  // Settling (3.7): every part has arrived and the first list is on screen; one render pass makes it all live.
  if(LS && loadingActive && LS.loaded(current) && paintedContext===context)settleLoad(current.loading?.took_ms);
  acknowledgeRestart(current);
  return true;
}
async function poll() {
  if (ended) return;
  if (!polling) {
    polling=true;
    const library=$('library').value,sequence=refreshSequence+1;
    try { if(await refresh()){clearConnectionNotice();reconcileBookDecisions();} }
    catch(error) {
      if(sequence===refreshSequence && library===$('library').value){
        // v0.16.8: a busy engine answered 503 "still updating" under load and the page declared the server
        // unavailable, disabling Retry. A reply means the server is there: retry on the next poll.
        if(error.httpStatus)loadHeard();  // any reply is the engine answering (Judy 3.4)
        if(error.httpStatus!==503)refreshFailed(error);
      }
    }
    finally { polling=false; manualConversion?.poll(); }
  }
  if (!ended) timer=setTimeout(poll,800);
}
$('start').addEventListener('click',later('toolbar:start','scan_start',()=>action('/api/scan/start',{library:$('library').value})));
$('resume').addEventListener('click',later('toolbar:resume','scan_resume',()=>action('/api/scan/resume',{library:$('library').value})));
$('stop').addEventListener('click',later('toolbar:stop','scan_stop',()=>action('/api/scan/stop',{library:state.active_library})));
let searchTimer=null;
function listContext(){return JSON.stringify([$('library').value,view,filters[view],offset,search,$('search').value,filters[view]==='output_attention'?attentionGroup:'all']);}
// While a different list is on its way, the old rows are not shown as the new filter's result.
function showListLoading(){
  const label=filterOptions[view].find(item=>item[0]===filters[view])?.[1] || '';
  $('inventory').replaceChildren();rowRetries.clear();askRows.clear();deleteButtons.clear();joinRows.clear();lookupNotes.clear();$('inventory').setAttribute?.('aria-busy','true');
  const text=`Loading ${label}${filters[view]==='output_attention' && attentionGroup!=='all'?' · '+attentionLabels[attentionGroup]:''}…`;
  $('empty').textContent=text;$('empty').hidden=false;$('page').textContent=text;$('previous').disabled=true;$('next').disabled=true;
  listLoadingText=text;  // ruling 75a, S6: renderListStale says why when it lasts
}
function cancelSearchRefresh(){if(searchTimer!==null)clearTimeout(searchTimer);searchTimer=null;}
function updateList(resetPage=true){
  cancelSearchRefresh();search=$('search').value;if(resetPage)offset=0;lastKey=null;
  const context=listContext(),generation=refreshSequence+1;
  return refresh(true).catch(error=>{if(generation===refreshSequence && context===listContext())message(error.message);});
}
$('library').addEventListener('change',()=>{cancelSearchRefresh();viewControls();return updateList();});
$('view').addEventListener('change',()=>{cancelSearchRefresh();view=$('view').value;viewControls();return updateList();});
function resetStrip(){retryAllRun=null;retryAllConfirm=null;stripNote='';stripShow=null;dropQueueStrip();for(const id of [...queueNotes.keys()])dropQueueNote(id);}
$('filter').addEventListener('change',()=>{filters[view]=$('filter').value;attentionGroup='all';resetStrip();restartCounts=null;$('release-selected-status').textContent='';return updateList();});
$('clear-filters').addEventListener('click',()=>{$('search').value='';filters[view]='all';attentionGroup='all';resetStrip();viewControls();return updateList();});
$('error-shortcut').addEventListener('click',()=>{$('search').value='';filters[view]='errors';viewControls();return updateList();});
$('search').addEventListener('input',()=>{cancelSearchRefresh();++refreshSequence;if(!$('search').value)return updateList();searchTimer=setTimeout(()=>{searchTimer=null;updateList();},250);});
$('search-form').addEventListener('submit',event=>{event.preventDefault();return updateList();});
$('previous').addEventListener('click',()=>{offset=Math.max(0,offset-100);return updateList(false);});
$('next').addEventListener('click',()=>{offset+=100;return updateList(false);});
form.addEventListener('input',event=>{metaSaveResult=null;panelDiscarded=null;noteOnlyDirty=false;editSeq++;if(!dirty)reviewRow=selectedRow;dirty=true;manualMetadataTouched=true;syncManualDraft();routingControls();queueRoutingPreview();updateMetadataChoiceControls();controls();$('review-note').textContent='Unsaved local review.';});
// "Save preview metadata" (2026-10-26, the diagnosis of "Save does nothing": the save succeeded and the page never said
// so). The press shows Saving… at once and keeps its focus (aria-disabled); "Saved." lands with the answer, the list reload
// follows outside the save's own error path; a press is never dropped: during a save the newest values are saved next,
// and while another press of this page runs the save waits for it (ruling 35). Edits typed meanwhile stay unsaved. A book
// a background update moved on (Candidate changed) keeps his values and is saved again on its new revision, once.
const SAVE_METADATA_FACE='Save preview metadata',SAVE_METADATA_FILE_TIP='Save these values as a draft and a metadata source for this book.',SAVE_METADATA_BOOK_TIP="Save these values as a draft and a metadata source for this book. Names are edited on the book's row.";
function saveMetadataTip(){return namesLocked()?SAVE_METADATA_BOOK_TIP:SAVE_METADATA_FILE_TIP;}
function metadataReview(){
  // Ruling 40 (Senua's 0.22.3 review, M3): a book's six name fields are hidden and may hold names from before a row Save;
  // they are sent as the saved draft's values, and the request says the names are the row's (names_row_only).
  const locked=namesLocked(),saved=(reviewRow || selectedRow)?.review || {};
  const review={};for(const field of fields)review[field]=locked && NAME_INPUTS.includes(field)?String(saved[field] ?? '').trim():form.elements.namedItem(field).value.trim();
  review.multi_author=form.elements.namedItem('multi_author').checked;
  review.anthology=['audiobook','candidate'].includes(selectedRow.kind) && (locked?saved.anthology===true:form.elements.namedItem('anthology').checked);
  // 0.29.0 item 4: Light novel beside Short-story collection; one or the other. The key is sent only when ticked.
  if(['audiobook','candidate'].includes(selectedRow.kind) && !review.anthology && (locked?saved.light_novel===true:!!form.elements.namedItem('light_novel')?.checked))review.light_novel=true;else delete review.light_novel;
  if(!['audiobook','candidate'].includes(selectedRow.kind)){review.canonical_author='';review.narrator='';}
  return review;
}
function renderMetaSave(){
  const button=$('save-metadata');if(!button)return;const pending=!!metaSave;
  const face=pending?'Saving…':SAVE_METADATA_FACE,tip=pending?'Recording this book\'s decision…':saveMetadataTip();
  // 2.5: the line beside the button counts while it saves, then names what was saved, or why not.
  const note=metaSave?metaSave.text || 'Saving…':metaSaveResult?.text;
  if(note && $('review-note') && $('review-note').textContent!==note)$('review-note').textContent=note;
  if(button.textContent!==face)button.textContent=face;if(button.title!==tip)button.title=tip;
  if(pending)button.setAttribute?.('aria-disabled','true');else button.removeAttribute?.('aria-disabled');
}
async function sendMetadata(row,review){
  if(row.kind!=='candidate'){
    const library=selectedLibrary || $('library').value,identity={library,path:row.path},facts={...identity,size:row.size,modified:row.modified};
    const file={...row,id:'file:'+await decisionHash(identity),revision:0,fingerprint:await decisionHash(facts)};
    return {...await bookDecision(file,'file_review',{path:row.path,size:row.size,modified:row.modified,review},library),sent:row};
  }
  const context=reviewContext(row);
  return {...await bookDecision(row,'review',{review,approve:false,manual_note:context.manual_note,proposal_id:context.proposal_id || null,cover_id:context.cover_id || null,names_row_only:namesLocked()}),sent:row};
}
async function saveMetadata(){
  if(!selectedRow)return;
  if(ended || recoveryDisconnected){message('Local server unavailable. Nothing was saved.');return;}
  if(metaSave){metaAgain=true;return;}  // never dropped: the newest values are saved when this save lands
  const row=reviewRow || selectedRow,library=selectedLibrary,review=metadataReview(),seq=editSeq,before=row.review || {},flight={at:Date.now(),seq,id:row.id,proposal:proposalId,cover:coverId};
  metaSaveResult=null;metaSave=flight;renderMetaSave();controls();message();setText('review-note','Saving…');
  let saved=null,failure=null;
  try{saved=await sendMetadata(row,review);}
  catch(error){failure=error;}
  finally{if(metaSave===flight)metaSave=null;}
  if(selectedLibrary!==library || selectedRow?.path!==row.path){controls();return;}
  if(saved){
    const current=sameDecisionRow(selectedRow,row) && editSeq===seq && decisionPacked(metadataReview())===decisionPacked(review) && proposalId===flight.proposal && coverId===flight.cover;
    if(saved.row?.id===row.id && sameDecisionRow(selectedRow,row)){
      const fresh={...saved.row,path:saved.row.id,kind:'candidate',library:selectedLibrary};
      if(trackDraft?.id===fresh.id && trackDraft.revision===saved.sent.revision)trackDraft.revision=fresh.revision;
      reviewRow=fresh;  // a later save goes to the book's new revision
      if(selectedRow?.id===fresh.id)select(fresh,false);
    }
    if(current){dirty=false;manualMetadataTouched=false;syncManualDraft();const values={...review};if(row.kind==='candidate')for(const field of NAME_INPUTS)delete values[field];metaSaveResult={text:savedFieldsLine(before,review)+leftAttentionLine(row,saved.row?{...saved.row,kind:'candidate'}:null)+(saved.decision?.state==='needs_review'&&saved.decision.reason?' Audiobook work is on hold: '+saved.decision.reason:''),retained:{path:row.path,revision:selectedRow.revision,fingerprint:row.fingerprint,size:row.size,modified:row.modified,seq,values}};setText('review-note',metaSaveResult.text);}
    else setText('review-note',decisionLine({body:{action:row.kind==='candidate'?'review':'file_review'},title:decisionName(row)},saved.decision)+' Your newer edits are not saved yet.');
  }else{
    if(sameDecisionRow(selectedRow,row) && failure?.body?.code==='changed' && failure.body.row){reviewRow={...failure.body.row,path:row.id,kind:'candidate',library:selectedLibrary};select(reviewRow,false);}
    metaSaveResult={text:failure?.decisionUnknown?failure.message:'Metadata not saved: '+(failure?.message || 'Check these values and try again.'),warn:true};setText('review-note',metaSaveResult.text);
  }
  renderMetaSave();controls();
  if(metaAgain){metaAgain=false;if(dirty)return saveMetadata();}
  if(saved){restoreDecisionPanel(selectedRow,selectedLibrary);refresh(true).catch(()=>{});}  // the list follows; its failure is not the save's
}
form.addEventListener('submit',event=>{event.preventDefault();return saveMetadata();});
$('approve-candidate').addEventListener('click',async()=>{const row=reviewRow || selectedRow;if(!row || row.kind!=='candidate' || dirty || ended || metadataApprovals.has(row.id))return;const context=reviewContext(),before=decisionPacked(metadataChoiceValues()),seq=editSeq,proposal=proposalId,cover=coverId;metadataApprovals.add(row.id);controls();setText('review-note','Saving decision…');try{const answer=await bookDecision(row,'review',{review:row.review,approve:true,manual_note:context.manual_note,proposal_id:context.proposal_id || null,cover_id:context.cover_id || null,names_row_only:false});decisionFeedback(row,'review',decisionLine({body:{action:'review',payload:{approve:true}},title:decisionName(row)},answer.decision)+(!sameDecisionRow(selectedRow,row) || editSeq!==seq || before!==decisionPacked(metadataChoiceValues()) || proposal!==proposalId || cover!==coverId?' Your newer edits are not saved yet.':''));}catch(error){decisionFeedback(row,'review',error.decisionUnknown?error.message:'Metadata not saved: '+error.message,true);}finally{metadataApprovals.delete(row.id);controls();}});
$('shutdown').addEventListener('click',later('toolbar:shutdown','shutdown',async()=>{
  if(busy || ended)return;busy=true;controls();message();
  try{await request('/api/shutdown',{});ended=true;clearConnectionNotice();clearTimeout(timer);$('status').textContent='Server stopping. Saved catalog and pending scans remain available on the next launch.';message('You can close this browser tab.');}
  catch(error){message(error.message);}
  finally{busy=false;controls();}
}));
function node(tag,text='',className=''){const element=document.createElement(tag);element.textContent=text;if(className)element.className=className;return element;}
function recordIdentity(row){return {library:row.library || $('library').value,view:row.kind==='candidate'?'candidates':'files',id:row.kind==='candidate'?row.id:row.record_id};}
function folderKey(row,kind='source',directory=null){return JSON.stringify([recordIdentity(row),kind,directory,row.revision ?? null,row.fingerprint ?? null]);}
function folderState(row,button,status,kind='source',directory=null){const key=folderKey(row,kind,directory);button.disabled=ended || !recordIdentity(row).id || pendingFolders.has(key);status.textContent=folderMessages.get(key) || (pendingFolders.has(key)?'Opening folder…':'');}
async function openFolder(row,button,status,folderKind='source',directoryId=null){
  const key=folderKey(row,folderKind,directoryId);if(ended || button.disabled || pendingFolders.has(key))return;
  const attempt={};folderAttempts.set(key,attempt);pendingFolders.add(key);folderMessages.delete(key);folderState(row,button,status,folderKind,directoryId);
  const current=()=>folderAttempts.get(key)===attempt;
  const waiting=setTimeout(()=>{if(current()){folderMessages.set(key,'Opening folder… Waiting for the app to respond.');folderState(row,button,status,folderKind,directoryId);}},3000);
  const unknown='The app couldn’t confirm whether the folder opened. Check File Explorer, then press Open source folder if needed.';
  try{
    const payload={...recordIdentity(row),folder_kind:folderKind};if(directoryId)payload.directory_id=directoryId;
    const answer=await request('/api/open-folder',payload,STATE_TIMEOUT);
    if(!current())return;
    if(answer?.opened!==true && answer?.dispatched!==true)throw Error(unknown);
    folderMessages.delete(key);
  }catch(error){if(current())folderMessages.set(key,error.httpStatus?error.message || 'Couldn’t open the folder. Check the folder and try again.':unknown);}
  finally{clearTimeout(waiting);if(current()){folderAttempts.delete(key);pendingFolders.delete(key);folderState(row,button,status,folderKind,directoryId);}}
}
async function viewMetadata(row,showFolders=false){if(ended)return;const same=selectedPath===row.path;select(row,!same);const identity=recordIdentity(row),sequence=++inspectSequence;inspectorIdentity=identity;$('metadata-inspector').hidden=false;$('details-heading').textContent=row.kind==='candidate'?'Book metadata':'File metadata';$('details-heading').scrollIntoView?.({block:'start',behavior:'auto'});$('details-heading').focus?.({preventScroll:true});$('inspect-status').textContent='Reading metadata and artwork…';try{const result=await request('/api/inspect',identity);if(sequence!==inspectSequence || selectedPath!==row.path || ended)return;if(!result.inspector || !Array.isArray(result.inspector.sections))throw Error('Metadata inspection unavailable');renderInspector(result.inspector,row,sequence);if(showFolders)$('source-folders').open=true;$('inspect-status').textContent='';}catch(error){if(sequence===inspectSequence)$('inspect-status').textContent=error.message;}}
function inspectedCandidateStatus(section,inspector,row){
  if(section.kind==='created' || section.kind==='snapshot')return section.status || '';
  // The inspection is newer evidence than the selected inventory row.
  if(/error|failed|attention|changed/i.test(section.status || ''))return section.status;
  return candidateStatus({...row,...(typeof inspector.audiobook_ready==='boolean'?{audiobook_ready:inspector.audiobook_ready}:{}),...(Object.hasOwn(inspector,'duplicate_review')?{duplicate_review:inspector.duplicate_review}:{})});
}
function renderInspector(inspector,row,sequence){closeRecoveryDialog(false);recoveryPanel=null;for(const url of inspectorObjects)URL.revokeObjectURL(url);inspectorObjects.length=0;$('inspector-sections').replaceChildren();$('folder-list').replaceChildren();if(!inspector || !Array.isArray(inspector.sections)){ $('inspect-status').textContent='Metadata inspection unavailable';return;}
  const provenanceSection=inspector.sections.find(section=>section.kind==='created') || inspector.sections.find(section=>section.kind==='approved') || inspector.sections[0];
  for(const section of inspector.sections){const panel=node('section','','inspector-section');panel.append(node('h2',section.heading || 'Source metadata'));if(section.status)panel.append(node('p',row.kind==='candidate' && ['approved','created','snapshot'].includes(section.kind)?inspectedCandidateStatus(section,inspector,row):section.status));if(section.kind==='approved' && !inspector.sections.some(item=>item.kind==='created') && !(section.status || '').includes('Not written to a file'))panel.append(node('p','Not written to a file'));if(section.kind==='snapshot' && !(section.status || '').includes('Saved output snapshot'))panel.append(node('p','Saved output snapshot'));
    const location=node('div','','inspector-location');if(section.path)location.append(node('p',section.path,'path'));if(section.kind==='created' && inspector.output_folder_available){const button=node('button','Open output folder','quiet'),status=node('span','','folder-message');button.type='button';button.title='Open the folder containing this created audiobook.';button.setAttribute('aria-label','Open output folder: '+section.path);button.setAttribute('aria-describedby','folder-help');status.setAttribute('role','status');folderState(row,button,status,'output');button.addEventListener('click',()=>openFolder(row,button,status,'output'));location.append(button,status);}panel.append(location);
    const content=node('div','','inspector-content'),facts=node('dl');for(const fact of section.facts || []){if(fact.value===null || fact.value===undefined || fact.value==='')continue;facts.append(node('dt',fact.label),node('dd',typeof fact.value==='string'?fact.value:JSON.stringify(fact.value)));}if(row.kind==='candidate' && section===provenanceSection){const currentFacts={...row,...(inspector.metadata_facts?{metadata_facts:inspector.metadata_facts}:{}),...(Object.hasOwn(inspector,'duplicate_review')?{duplicate_review:inspector.duplicate_review}:{})};for(const [label,value] of Object.entries({...provenanceFacts(currentFacts),...recordingFacts(currentFacts)}))facts.append(node('dt',label),node('dd',String(value)));}content.append(facts);if(section.cover){const artwork=node('div','','inspector-artwork');content.append(artwork);inspectorCover(section.cover,artwork,sequence);}panel.append(content);
    if(section.kind==='created' && row.cleanup?.recovery)panel.append(makeRecoveryPanel());
    if(section.member_values?.length){const mixed=node('details');mixed.append(node('summary','Different values across source tracks'));for(const value of section.member_values)mixed.append(node('p',`${value.path}\n${value.field}: ${typeof value.value==='string'?value.value:JSON.stringify(value.value)}`,'path'));panel.append(mixed);}
    if(section.raw_tags){const raw=node('details');const summary=node('summary','All source tags');summary.title='Inspect all original source tags without changing them.';summary.setAttribute('aria-describedby','inspect-help');raw.append(summary,node('pre',JSON.stringify(section.raw_tags,null,2)));panel.append(raw);}
    if(section.alternatives?.length){const alternatives=node('details');const summary=node('summary','Other source artwork');summary.title='Inspect alternative artwork from source files.';summary.setAttribute('aria-describedby','inspect-help');alternatives.append(summary);for(const cover of section.alternatives){const holder=node('div','','inspector-artwork');alternatives.append(holder);inspectorCover(cover,holder,sequence);}panel.append(alternatives);}$('inspector-sections').append(panel);
  }
  // One builder for the details panel's folders and the row's list (Judy 0.23.1, checklist 3).
  const directories=(inspector.source_directories || []).filter(directory=>typeof directory?.path==='string');$('source-folders').hidden=!directories.length;directories.forEach((directory,i)=>$('folder-list').append(folderLine(row,directory,i+1,directories.length).line));
}
async function inspectorCover(cover,holder,sequence){const caption=node('p',cover.label || 'Source artwork'),status=node('p',cover.error || cover.status || 'Loading artwork…');holder.append(caption,status);if(!cover.thumbnail_url){status.textContent=cover.error || cover.status || 'Cover not found';return;}try{const url=new URL(cover.thumbnail_url,location.origin);if(url.origin!==location.origin)throw Error('Cover preview unavailable');const response=await fetch(url.href,{headers:{'X-Books-Token':token},credentials:'same-origin',cache:'no-store'});if(!response.ok)throw Error('Cover could not be read');const blob=await response.blob();if(sequence!==inspectSequence)return;const object=URL.createObjectURL(blob);inspectorObjects.push(object);const image=node('img');image.alt=cover.label || 'Source artwork';image.src=object;image.addEventListener('error',()=>{image.hidden=true;status.textContent='Cover could not be read';});holder.append(image);status.textContent=cover.status || '';}catch(error){if(sequence===inspectSequence)status.textContent=cover.error || error.message || 'Cover preview unavailable';}}
function sourceLink(url,label){const link=node('a',label);try{const parsed=new URL(url,location.origin);if(!['http:','https:'].includes(parsed.protocol))throw Error();link.href=parsed.href;link.target='_blank';link.rel='noopener noreferrer';}catch{link.removeAttribute('href');link.textContent=label+' (source unavailable)';}return link;}
// Ruling 36 (Sergei 2026-10-26): no evidence field; a save keeps whatever note the catalog already holds (unused).
function keptNote(row){const note=row?.review_context?.manual_note;return typeof note==='string'?note:'';}
function reviewContext(row=reviewRow || selectedRow){return {manual_note:keptNote(row),proposal_id:proposalId,cover_id:coverId,actor:'user'};}
function readyForQueue(row){return row.manual_conversion!==true && !!row.creation?.can_create && row.creation?.status!=='Single audiobook file' && selectedBooks.get(row.id)===row.revision && !(selectedRow?.id===row.id && (dirty || trackDirty));}
function batchCounts(){const visible=rows.filter(row=>row.kind==='candidate'),selected=visible.filter(row=>selectedBooks.has(row.id)),ready=selected.filter(row=>readyForQueue(row));const retryItems=attentionSelection()?retrySelectable():[],retryable=retryItems.length,conditional=conditionalRetries(retryItems),waiting=selected.filter(row=>readmissionOf(row)?.state==='queued').length,queuedSel=selected.filter(row=>queuedFor(row) || queueRunning(row)).length,leftOut=selected.length-retryable-waiting-queuedSel,already=queuedSel?` · ${queuedSel} already queued`:'';const releasable=releaseSelection()?releaseSelectable().length:0;
  // Let the app handle selected (O14): in Started over the selection is counted against it; in Held it is added to the usual line.
  const approvable=bulkChip()?approveSelectable().items.length:0;
  $('batch-count').textContent=bulkChip()?`${selected.length} selected · ${approvable} can be approved as is`+already+(selected.length-approvable-queuedSel>0?` · ${selected.length-approvable-queuedSel} left out`:''):
    needsChip()?`${selected.length} selected`:attentionSelection()?`${selected.length} selected`+(waiting?` · ${waiting} already waiting for retry checks`:String())+(retryable>conditional || !conditional?` · ${retryable-conditional} new retries available`:'')+(conditional?` · ${conditional} can be checked again`:'')+already+(leftOut>0?` · ${leftOut} left out`:''):
    filters[view]==='restarted' && view==='candidates'?`${selected.length} selected · ${releasable} can be handled by the app`+(selected.length-releasable>0?` · ${selected.length-releasable} left out`:''):
    `${selected.length} selected · ${ready.length} ready · ${selected.length-ready.length} need review`+(releaseSelection() && releasable>0?` · ${releasable} can be handled by the app`:'');const takes=pageSelectable(),all=takes.length>0 && takes.every(row=>selectedBooks.has(row.id));$('select-page').checked=all;$('select-page').indeterminate=selected.length>0 && !all;controls();}
function renderJobs(){
  if(loadingActive && !(state && partReady('jobs'))){renderWindowTitle('');return loadPlaceholders();}  // m-7: its placeholders until the part comes (3.5)
  const jobs=state?.audiobook_jobs;$('audio-jobs').hidden=!jobs;if(!jobs)return renderWindowTitle('');
  const text=(id,value)=>{if($(id).textContent!==value)$(id).textContent=value;};
  // 0.30.0 (Judy's 0.30.0 spec): the panel draws /api/state work. Only the counts are as old as the last full status
  // computation (work.snapshot_age_ms); from 30 s they say when they were computed (section 3).
  const now=Date.now(),work=workOf(),asOf=countsAsOf(now),unread=unreadShown(work,now);countsAsOfShown=asOf;
  const counts=Number.isInteger(jobs.converted_total)&&Number.isInteger(jobs.approved_total)&&jobs.converted_total>=0&&jobs.approved_total>=jobs.converted_total;
  const wholeCounts=Number.isInteger(jobs.candidate_total)&&Number.isInteger(jobs.not_approved_total)&&jobs.candidate_total>=0&&jobs.not_approved_total>=0&&jobs.not_approved_total<=jobs.candidate_total;text('book-candidate-counts',wholeCounts?`${jobs.candidate_total} book candidates found · ${jobs.not_approved_total} not approved${asOf}`:'Book candidate totals unavailable');
  const shown=shownRows(work,now);
  // 0.31.0 (1.2, 1.3): the badge is the first thing in #jobs-status, the parts follow it. No badge while the last answer is
  // only "last confirmed" (the engine is not answering now). From 30 s the as-of time follows the badge as plain text.
  const stale=recoveryDisconnected || ended || busyShown,badge=stale?null:badgeState(work,shown,now),parts=statusParts(jobs,work,shown,counts,asOf,badge,stale?null:state?.relinked,stale?null:state?.removed,stale?null:state?.late_cleanup);
  renderBadge(badge);renderWindowTitle(windowTitleState(jobs,work,shown,badge,stale));
  text('jobs-status-text',(stale?'Last confirmed — ':'')+(badge?(asOf?asOf:'')+(parts.length?' · ':''):'')+parts.join(' · '));
  // 0.31.1 (Judy's stuck-load spec, 8.3): the engine's last removal pass was refused; never under "Last confirmed —".
  const removalNote=$('jobs-removal-note');
  if(removalNote){const note=!stale && state?.removal_refused===true?REMOVAL_REFUSED:'';if(removalNote.textContent!==note)removalNote.textContent=note;removalNote.hidden=!note;}
  renderActivities(shown,jobs,unread,asOf);renderWaitingList(work);renderHold(heldRows(jobs));renderFiling(work);renderFreshness(now);renderUnread(unread);renderSourceCheck();
  const cleanup=jobs.cleanup_active===true;
  $('pause-jobs').title=cleanup?'Pause audiobook work. Source cleanup finishes the current file before stopping.':'Stop the current audiobook operation and save pending books. Finished outputs stay in place.';
  $('resume-jobs').title=cleanup?'Continue pending audiobook work. Paused cleanup resumes without recreating the audiobook.':'Continue pending books. An interrupted book restarts; completed outputs are not recreated.';
  const help=cleanup?'Pausing source cleanup finishes the current file. Resume continues its saved progress. Scanning has separate stop and resume controls. An interrupted conversion restarts; completed outputs stay in place.':'An interrupted conversion restarts; completed outputs stay in place. Scanning has separate stop and resume controls.';
  text('jobs-help',help+(Array.isArray(jobs.folder_cleanup_notes)&&jobs.folder_cleanup_notes.length?' Source folders retained: safe automatic removal is unavailable on this drive.':''));
  renderJobControlState();
}
// The status line (sections 1.3, 3 and 4): what runs, then the split counts. Three numbers, three phrases: books waiting to
// convert, cleanups paused or waiting, actions waiting (work.counts); jobs.queued is never read (it adds them together).
// 0.31.1 (Judy's stuck-load spec, 8.1): finished books moved by hand and found again, for 10 minutes after the latest find.
// Finished books removed from the list because they are gone: for an hour after the latest removal; the line under it says
// when the engine refused to remove (8.3).
const RELINK_SHOW_MS=600000,REMOVAL_SHOW_MS=3600000;
// 0.31.3 (Judy's late-write clean-up spec, 4): the clean-up's end, two parts for an hour after its last book settled.
const LATE_CLEANUP_SHOW_MS=3600000;
const REMOVAL_REFUSED='Missing books were not removed. Check that the library drive is connected.';
function burstCount(burst,showMs){
  const count=Number.isInteger(burst?.count) && burst.count>0?burst.count:0,age=Number(burst?.last_age_ms);
  return !count || !Number.isFinite(age) || age>=showMs?0:count;
}
function relinkedPart(relinked){
  const count=burstCount(relinked,RELINK_SHOW_MS);
  return count?`${plural(count,'moved book','moved books')} found, new location${count===1?'':'s'} saved`:'';
}
function removedPart(removed){
  const count=burstCount(removed,REMOVAL_SHOW_MS);
  return count?`${plural(count,'missing book','missing books')} removed from the list, library files untouched`:'';
}
// 0.31.3 (4): removed first, kept second, never merged; each hidden at 0 and from the hour; the size in byteText's words.
function lateCleanupParts(late){
  const age=Number(late?.last_age_ms),count=key=>Number.isInteger(late?.[key]) && late[key]>0?late[key]:0;
  if(!Number.isFinite(age) || age>=LATE_CLEANUP_SHOW_MS)return [];
  const removed=count('removed'),kept=count('kept'),freed=Number.isFinite(late.freed_bytes) && late.freed_bytes>0?late.freed_bytes:0;
  return [removed?`${plural(removed,'old file','old files')} removed, ${byteSize(freed)} freed`:'',kept?`${plural(kept,'old file','old files')} kept: a check failed`:''];
}
function statusParts(jobs,work,shown,counts,asOf,badge=null,relinked=null,removed=null,late=null){
  const c=work.counts,n=key=>Number.isInteger(c?.[key]) && c[key]>0?c[key]:0,paused=n('cleanups_paused'),waiting=n('cleanups_waiting');
  const cleanup=paused && waiting?`Cleanup paused for ${plural(paused,'book','books')}, waiting for ${waiting.toLocaleString()}`:paused?`Cleanup paused for ${plural(paused,'book','books')}`:waiting?`Cleanup waiting for ${plural(waiting,'book','books')}`:'';
  // 0.31.0 (1.3): the badge or the first part; "N on hold" its own part after it when nothing runs; the background
  // look-ups left last. Zero counts are left out. Third round (R18, R19): no part about renames or moves to approve, and
  // none for a series found that is not applied (3.2: it is said once, in the quiet line, and is part of no state).
  const first=admissionLine(jobs) || (badge?'':jobsFirstPart(jobs,shown,work)),lookups=pendingCount(work,'lookups'),held=heldTotal(jobs);
  // "N on hold" stays where it was glued to "Nothing running": beside a badge or a first part that says nothing runs,
  // never beside Paused or a named job (a paused queue that names a look-up included, G7).
  const onHold=held && ['','Continues by itself','Checking what is left','Nothing running that could be read'].includes(first)?`${held} on hold`:'';
  return [first,onHold,n('queued_conversions')?plural(n('queued_conversions'),'book','books')+' waiting to convert':'',cleanup,
    n('actions_waiting')?plural(n('actions_waiting'),'action','actions')+' waiting':'',`${attentionTotal(jobs)} need attention`,
    counts?`${jobs.converted_total} converted out of ${jobs.approved_total} approved books${badge?'':asOf}`:'Approved book progress unavailable',
    n('retry_checks_waiting')?`${n('retry_checks_waiting')} waiting for retry checks`:'',
    lookups?`${plural(lookups,'background look-up','background look-ups')} left`:'',relinkedPart(relinked),removedPart(removed),...lateCleanupParts(late)].filter(Boolean);
}
// 0.29.0 (Sergei 2026-11-17; Judy section 7): the jobs line starts with what is running, in plain words; a held item is never
// counted as running; the queue worker's own momentary state word ("Running") is not shown. 0.30.0 (section 1.3): two or more
// running read "3 tasks running"; every one of them is a row below.
function runningActs(shown){return shown.filter(row=>row && ['running','pausing'].includes(row.state));}
function rowName(row){const subject=rowSubject(row);return workLabel(row)+(subject?': '+subject:'');}
function jobsFirstPart(jobs,shown,work={}){
  // 0.31.0 (2.1): a look-up row counts in "N tasks running" only beside main work; alone, the badge leads the line.
  // Amended (G7): that rule is not for Paused. A paused queue names the work Pause does not stop, a look-up included.
  // R31 (Sergei 2026-11-23; Futaba's 0.31.0 M1): the engine's own 'paused' (table 1.1: paused and nothing runs, so after
  // Stop automatic processing too) reads "Paused" at once, never "Checking what is left"; a queue that is still pausing
  // keeps its own words below.
  const all=runningActs(shown),queuePaused=['Paused','paused'].includes(jobs?.state),running=runningActs(mainRows(shown)).length || queuePaused?all:[],paused=queuePaused || shown.some(row=>row.state==='paused') || work?.state==='paused' && jobs?.state!=='Pausing';
  if(!running.length && paused)return 'Paused';
  if(!running.length && jobs?.state==='Pausing')return 'Pausing audiobook jobs…';
  const named=running.length===1?rowName(running[0]):running.length>1?`${running.length.toLocaleString()} tasks running`:'';
  if(named)return (queuePaused?'Paused · ':'')+named;  // the queue paused while other work (a series update, a check) runs
  // 0.31.0 (1.1, 1.3): bare "Nothing running" is gone from the status line. Main work that waits reads "Continues by
  // itself"; an unread source keeps its 0.30.0 words; a finished state has no first part (its badge leads the line).
  // Amended (G1, G2): the line never starts with the counts. A source unread for 3 s keeps the 0.30.0 words; in every other
  // case with nothing to name (the engine still counting, a finished state whose badge is not up yet) the page is
  // confirming what is left, and says so.
  if(unreadShown(work,Date.now()).length)return 'Nothing running that could be read';
  return work.state==='continues'?'Continues by itself':'Checking what is left';
}
// A failed read (1.1, amended G1): a source has been unread for 3 s or more (one failed poll never flashes). "Not known"
// with no unread source is the engine still counting, never a failed read.
function notReadable(work){return work.state==='unknown' && unreadShown(work,Date.now()).length>0;}
// On hold (Judy section 7, unchanged): the held cleanup (jobs.attention_row) leaves the Running list. Line 2 is the plain
// cause, never the engine's text.
const HOLD_CAUSES={identity_read:"Cleanup stopped. The app couldn't read one file's information."};
function holdCause(row){return HOLD_CAUSES[row.cause] || 'Stopped. See Needs attention.';}
function heldRows(jobs){
  const out=[],held=jobs?.attention_row,progress=jobs?.progress;
  // A stopped conversion the status still shows (0.29.0: its row was On hold, not Running).
  if(jobs?.state==='Needs attention' && typeof jobs.current_title==='string' && jobs.current_title && progress && typeof progress==='object' && progress.phase && !progress.attention)
    out.push({book_id:typeof jobs.current_book_id==='string'?jobs.current_book_id:null,subject:jobs.current_title,cause:'other',held_total:1});
  if(held && typeof held==='object')out.push({book_id:typeof held.book_id==='string'?held.book_id:null,subject:typeof held.title==='string'?held.title:'',cause:held.cause || 'other',held_total:Number.isInteger(held.held_total) && held.held_total>0?held.held_total:1});
  return out;
}
function heldTotal(jobs){return heldRows(jobs).reduce((sum,row)=>sum+row.held_total,0);}
function renderHold(held){
  const block=$('jobs-hold-block'),list=$('jobs-hold');if(!block || !list)return;
  const shown=held.slice(0,3),total=held.reduce((sum,row)=>sum+row.held_total,0),key=JSON.stringify(shown.map(row=>[row.book_id,row.subject,row.cause]));
  block.hidden=!shown.length;
  if(list.dataset.key!==key){
    list.dataset.key=key;list.replaceChildren();
    for(const row of shown){
      const item=node('li','','hold-row'),text=node('div','','hold-text'),button=node('button','Show in list','quiet');
      text.append(node('p','On hold: '+(row.subject || 'a book')),node('p',holdCause(row)));button.type='button';
      button.title='List this book: sets Status to All and searches for its title.';button.setAttribute('aria-label','Show in list: '+(row.subject || 'the held book'));
      button.disabled=!row.subject;button.addEventListener('click',()=>showInList({id:row.book_id,title:row.subject}));
      item.append(text,button);list.append(item);
    }
  }
  const more=$('jobs-hold-more'),extra=total-shown.length;if(more){writeText(more,extra>0?`+${extra} more on hold`:'');more.hidden=!(extra>0);}
}
// Freshness (section 3): the counts' age is the engine's snapshot_age_ms plus the time since this answer arrived. Under 10 s
// nothing; 10 to 29 s a muted cue; from 30 s a warning cue and "(as of …)" on the stale counts. Rows are live, never hedged.
let countsAsOfShown='';
function countsComputedAt(){const age=state?.work?.snapshot_age_ms;if(typeof age!=='number' || !Number.isFinite(age) || age<0)return null;const at=receivedAt.get($('library').value);return Number.isFinite(at)?at-age:null;}
function countsAge(now=Date.now()){const at=countsComputedAt();return at===null?null:Math.max(0,now-at);}
function countsAsOf(now=Date.now()){const age=countsAge(now);return age!==null && age>=30000?` (as of ${wallClock(countsComputedAt())})`:'';}
function freshnessText(age,refreshing){
  if(age===null || age<10000)return '';
  const when=age>=3600000?'over 1 h':age>=120000?`${Math.floor(age/60000)} min`:`${Math.floor(age/1000)} s`;
  return `Counts updated ${when} ago`+(refreshing?'. Refreshing…':'');
}
function renderFreshness(now=Date.now()){
  const cue=$('jobs-fresh');if(!cue)return;
  const age=busyShown?null:countsAge(now),text=freshnessText(age,state?.work?.refreshing===true);
  writeText(cue,text);cue.hidden=!text;cue.classList?.toggle?.('behind',!!text && age>=30000);
  const tip=text?`Need attention, converted and candidate counts were last computed at ${wallClock(countsComputedAt())}. The running jobs below are live.`:'';
  if(cue.title!==tip)cue.title=tip;
  if(countsAsOf(now)!==countsAsOfShown && state?.audiobook_jobs)renderJobs();  // a suffix appears or goes, never on the tick
}
// A source the engine could not read (section 3.3): said once it stays unread for 3 s, so one failed poll never flashes.
const WORK_UNREAD={jobs:'conversion and cleanup',checks:'checks',actions:'queued actions',workers:'background lookups and repairs',automatic:'scan and automatic processing'};
const unreadSince=new Map();
function unreadShown(work,now){
  const list=work.unread.filter(key=>typeof key==='string');
  for(const key of [...unreadSince.keys()])if(!list.includes(key))unreadSince.delete(key);
  for(const key of list)if(!unreadSince.has(key))unreadSince.set(key,now);
  return list.filter(key=>now-unreadSince.get(key)>=3000);
}
function renderUnread(unread){
  const line=$('jobs-unread');if(!line)return;
  const text=unread.length?`Could not read just now: ${unread.map(key=>WORK_UNREAD[key] || key).join(', ')}. Some work may be missing below.`:'';
  writeText(line,text);line.hidden=!text;
}
// Item 1 (Judy section 1): each library root and whether it answers ({path, available, empty, books}), from the engine.
function libraryNotices(){return Array.isArray(state?.library_roots)?state.library_roots.filter(item=>item && typeof item.path==='string'):[];}
// One line per root that does not answer (or answers empty), under the Source lines; its books stay. Check again probes the
// roots now; the page also checks by itself every 30 s while a line shows. A root that answers again loses its line at once.
const sourceChecks=new Set(),sourceStill=new Set();let sourceTimer=null,sourceDetailsOpen=false,sourceClearedSeen=new Set(),sourceKey='';
const sourceClearedWaiting=new Map();  // id -> cleared item whose strip line waits for its row to leave the page (Futaba M-4)
function rootBooks(root){return Number.isInteger(root.books) && root.books>0?`Its ${plural(root.books,'book','books')} stay on the list.`:'Its books stay on the list.';}
function rootLine(root){
  if(sourceChecks.has(root.path))return `Checking ${root.path}…`;
  if(sourceStill.has(root.path))return `${root.path} still isn't available. ${rootBooks(root)}`;
  return root.empty?`${root.path} answers but is empty. ${rootBooks(root)} Check that the drive is connected.`:`${root.path} isn't available. ${rootBooks(root)} Check that the drive is connected.`;
}
async function checkSourcesAgain(path){
  const roots=libraryNotices().filter(root=>!root.available || root.empty).map(root=>root.path),checking=path?[path]:roots;if(!checking.length || ended)return;
  for(const root of checking)sourceChecks.add(root);renderLibraryNotices();
  try{const answer=await request('/api/sources/check',{});const after=Array.isArray(answer?.source_check?.roots)?answer.source_check.roots:null;
    if(after && state)state={...state,library_roots:after};
    for(const root of checking){const now=(after || []).find(item=>item.path===root);if(!now || !now.available || now.empty)sourceStill.add(root);else sourceStill.delete(root);}}
  catch(error){for(const root of checking)sourceStill.add(root);}
  finally{for(const root of checking)sourceChecks.delete(root);renderLibraryNotices();}
}
function renderLibraryNotices(){
  const box=$('library-notices');if(!box)return;
  const away=libraryNotices().filter(root=>!root.available || root.empty);
  for(const root of [...sourceStill])if(!away.some(item=>item.path===root))sourceStill.delete(root);
  const shown=away.slice(0,3),key=JSON.stringify(shown.map(root=>[root.path,rootLine(root)]))+away.length;
  box.hidden=!away.length;
  if(key!==sourceKey){
    sourceKey=key;box.replaceChildren();
    for(const root of shown){
      const line=node('p','','library-notice'),text=node('span',rootLine(root)),button=node('button','Check again','quiet');button.type='button';
      button.title=`Check whether ${root.path} answers now. Nothing is removed while it doesn't.`;
      if(sourceChecks.has(root.path))button.setAttribute('aria-disabled','true');else button.removeAttribute('aria-disabled');
      button.addEventListener('click',()=>{if(!sourceChecks.has(root.path))checkSourcesAgain(root.path);});line.append(text,button);box.append(line);
    }
    if(away.length>3){const more=node('p',`+${away.length-3} more`,'field-help');more.title=away.slice(3).map(root=>rootLine(root)).join('\n');box.append(more);}
  }
  if(away.length && sourceTimer===null && typeof setInterval==='function')sourceTimer=setInterval(()=>checkSourcesAgain(),30000);
  if(!away.length && sourceTimer!==null && typeof clearInterval==='function'){clearInterval(sourceTimer);sourceTimer=null;}
}
// What the last check pass removed (Judy section 1): one line, Details and Dismiss; never a toast, never one line per book.
function sourceRemovedText(check){
  const books=Number.isInteger(check?.removed)?check.removed:0,folders=Number.isInteger(check?.folders)?check.folders:0;
  const parts=[];if(books)parts.push(`Removed ${plural(books,'book','books')} whose files are gone.`);
  if(folders)parts.push(`Deleted ${plural(folders,'source folder','source folders')} that held only leftover files.`);
  else if(books && !(Number.isInteger(check?.files_removed) && check.files_removed>0))parts.push('No files were touched.');  // Senua S-m7
  return parts.join(' ');
}
function renderSourceCheck(){
  renderLibraryNotices();
  const check=state?.source_check,block=$('source-removed');if(!block)return;
  const text=sourceRemovedText(check);block.hidden=!text;writeText($('source-removed-line'),text);
  const list=$('source-details-list');list.hidden=!(text && sourceDetailsOpen);
  if(text && sourceDetailsOpen){
    const items=[];for(const book of check.removed_list || [])items.push(node('li',`${book.title} — ${book.path}`));
    if(check.removed_more>0)items.push(node('li',`+ ${check.removed_more} more`));
    for(const folder of check.folder_list || [])items.push(node('li',`${folder.path} — ${(folder.files || []).join(', ') || 'empty'}`));
    if(check.folders_more>0)items.push(node('li',`+ ${check.folders_more} more`));
    list.replaceChildren(...items);
  }
  // Item 3 (Judy section 3): rows whose problem no longer applies left the list; the Needs attention strip says why. A row
  // Sergei is still working on is still on the page: its line waits until it leaves (Futaba M-4: the strip said "left this
  // list" beside the row).
  const cleared=(Array.isArray(check?.cleared)?check.cleared:[]).filter(item=>item && typeof item.id==='string' && !sourceClearedSeen.has(item.id));
  if(cleared.length){
    for(const item of cleared){sourceClearedSeen.add(item.id);sourceClearedWaiting.set(item.id,item);}
    announceCleared(cleared.filter(item=>!(leavingRows.has(item.id) || underCursor(rows.find(row=>row.id===item.id)))).map(item=>item.id));
  }
}
function announceCleared(ids){
  const items=ids.map(id=>sourceClearedWaiting.get(id)).filter(Boolean);for(const item of items)sourceClearedWaiting.delete(item.id);
  if(!items.length || !(view==='candidates' && filters.candidates==='output_attention'))return;
  if(items.length===1){askNote(`«${items[0].title || 'The book'}» left this list: ${items[0].cause==='name_taken'?'the name is free now':'the problem no longer applies'}. The book is checked again.`);stripShow={id:items[0].id,title:items[0].title};renderStripShow();}
  else askNote(`${plural(items.length,'book','books')} left this list: their problem no longer applies. They are checked again.`);
}
$('source-details')?.addEventListener('click',()=>{sourceDetailsOpen=!sourceDetailsOpen;renderSourceCheck();});
$('source-dismiss')?.addEventListener('click',async()=>{sourceDetailsOpen=false;try{const answer=await request('/api/sources/dismiss',{});if(state)state={...state,source_check:answer?.source_check?{...answer.source_check,roots:undefined}:null};}catch(error){message(error.message);}renderSourceCheck();});
// Window focus (Judy section 0): rows whose cause depends on the outside world are checked again, at most once per 30 s.
let sourceRowsAt=0;
globalThis.addEventListener?.('focus',()=>{if(ended || loadingActive || Date.now()-sourceRowsAt<30000)return;sourceRowsAt=Date.now();request('/api/sources/rows',{}).catch(()=>{});});
// Item 8 (Judy section 8): only Sergei's review can move things on. The engine decides (needs_you_only); the count is the
// Needs attention shortcut's own number. 0.30.0 (section 3): from 30 s old it says when it was counted.
// 0.31.0 (1.4, third round): under the heading "Waiting for you" the block has one line, the books that need attention,
// with Review them. A drive that is not answering and a book on hold keep their own homes and add no line; when they are
// the only reason the block is hidden. Nothing about a finished book's name or place ever appears here (R18: he approves
// no rename or move).
function renderWaitingForYou(shown,jobs,asOf=''){
  const block=$('jobs-you');if(!block)return;
  const n=attentionTotal(jobs);shown=shown && n>0;
  block.hidden=!shown;if(!shown)return;
  const review=$('jobs-review');writeText(review,'Review them');review.title='Show every book that needs you.';
  writeText($('jobs-you-line'),`${plural(n,'book needs','books need')} attention${asOf}.`);
}
// ---- 0.31.0 milestone B (Judy's 0.31.0 spec, 3.3a, 3.4 and 3.4a; R18, R20, R24): finished audiobooks renamed and moved by
// the rules. Every number is the engine's (work.filing, work.pending.could_not_file); the page words them.
// The notice (3.3a): it comes up when more than 5 books are left at once and then stays until none is left, also below 5,
// so it never reads as the end too early. With 5 or fewer from the start it never shows. Its number is the books left as
// the engine counts them at this poll (it can rise when a look-up ends and its book joins), so the sentence is true at
// every poll. Not a control: no button, no tooltip, no focus stop, never announced. While the engine has not counted yet
// the notice stays as it is.
let filingNoticeUp=false;
function renderFilingNotice(work){
  const box=$('jobs-filing-notice');if(!box)return;
  const filing=work.filing,left=filing.known===true && Number.isInteger(filing.left) && filing.left>=0?filing.left:null;
  if(left===null){if(!filingNoticeUp)box.hidden=true;return;}
  if(left===0)filingNoticeUp=false;else if(left>5)filingNoticeUp=true;
  box.hidden=!filingNoticeUp;if(!filingNoticeUp)return;
  writeText($('jobs-filing-count'),left===1?'Filing 1 finished audiobook under the names found for it.':`Filing ${left.toLocaleString()} finished audiobooks under the names found for them.`);
}
// The record and the list: two closed blocks at the bottom of the panel, read-only. Their summaries come with the normal
// state, so they are right while closed; the entries are fetched when a block is opened and again when its number
// changes while it is open. Nothing here acts on a file.
const filingRecord={state:'idle',entries:[],count:0,matching:0,find:'',shownFind:'',seen:null,timer:null,flight:0};
const filingCould={state:'idle',entries:[],seen:null,flight:0};
const FILING_SHOWN=200,FILING_FAILED="The list couldn't be loaded. Close and open it again.";
const COULD_NOT_REASONS={name_exists:'A file with that name is already there.',same_target:'Another audiobook would get the same name.',not_app_name:'Its file name is not one the app gave it.',
  not_where_recorded:'The file is not where the app left it.',no_name:'The app could not work out its new name.',did_not_finish:'The rename or move did not finish.',
  // 0.31.3 (Judy's late-write clean-up spec, 4): the clean-up kept a book's old file; its rename happened, so not "did not finish".
  old_file_kept:'The old file was not removed.'};
// 0.31.3 (6): an entry whose last try did not write the new names (cause tags_not_written) says so in place of "did not finish".
const NAMES_NOT_WRITTEN='The names could not be written; the audiobook is unchanged.';
function couldNotReason(entry){
  if(entry?.names_failure)return entry.names_failure;
  return entry?.key==='did_not_finish' && entry.cause==='tags_not_written'?NAMES_NOT_WRITTEN:COULD_NOT_REASONS[entry?.key] || '';
}
function filingDate(value){
  const date=new Date(value);if(!value || !Number.isFinite(date.getTime()))return '';
  return new Intl.DateTimeFormat('en-GB',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit',hour12:false}).format(date);
}
function filingStamp(kept){return `${kept?.count}|${kept?.last_at}`;}
function renderFiling(work){
  renderFilingNotice(work);
  const record=$('filing-record'),could=$('filing-could-not');if(!record || !could)return;
  // No empty record: the whole block is hidden while the app has never renamed or moved a finished audiobook by its rules.
  const kept=work.filing.record,n=Number.isInteger(kept?.count) && kept.count>0?kept.count:0;record.hidden=!n;
  if(n){
    const at=filingDate(kept.last_at);writeText($('filing-record-summary'),`Renamed or moved by the app · ${n.toLocaleString()}`+(at?` · ${n===1?'':'last '}${at}`:''));
    if(record.open && filingRecord.seen!==filingStamp(kept))loadFilingRecord();
  }
  // The books the rules could not rename or move (3.2): in no state and in no reason; their number is this summary's.
  const m=pendingCount(work,'could_not_file');could.hidden=!m;
  if(m){writeText($('filing-could-not-summary'),`Could not be renamed or moved · ${m.toLocaleString()}`);if(could.open && filingCould.seen!==m)loadFilingCould();}
}
async function loadFilingRecord(){
  const view=filingRecord;if(ended || !$('filing-record'))return;
  const find=view.find.trim(),flight=++view.flight;view.seen=filingStamp(workOf().filing.record);
  // The list stays as it is until the answer is there (no flicker); only a first opening, or one after a failure, says Loading….
  if(view.state!=='ready'){view.state='loading';renderFilingRecord();}
  try{
    const answer=await request('/api/filing/record',find?{search:find}:{});if(flight!==view.flight)return;
    view.entries=Array.isArray(answer?.entries)?answer.entries.filter(entry=>entry && typeof entry==='object'):[];
    view.count=Number.isInteger(answer?.count)?answer.count:view.entries.length;view.matching=Number.isInteger(answer?.matching)?answer.matching:view.entries.length;view.shownFind=find;view.state='ready';
  }catch(error){if(flight!==view.flight)return;view.state='failed';view.entries=[];}
  renderFilingRecord();
}
async function loadFilingCould(){
  const view=filingCould;if(ended || !$('filing-could-not'))return;
  const flight=++view.flight;view.seen=pendingCount(workOf(),'could_not_file');
  if(view.state!=='ready'){view.state='loading';renderFilingCould();}
  try{const answer=await request('/api/filing/could-not',{});if(flight!==view.flight)return;view.entries=Array.isArray(answer?.entries)?answer.entries.filter(entry=>entry && typeof entry==='object'):[];view.state='ready';}
  catch(error){if(flight!==view.flight)return;view.state='failed';view.entries=[];}
  renderFilingCould();
}
function filingNote(note,text,failed){writeText(note,text);note.hidden=!text;const name=failed?'failed':'';if(note.className!==name)note.className=name;}
function renderFilingRecord(){
  const view=filingRecord,list=$('filing-record-list'),note=$('filing-record-note'),more=$('filing-record-more');if(!list || !note || !more)return;
  const ready=view.state==='ready',shown=ready?view.entries:[],find=view.shownFind;
  filingNote(note,view.state==='loading'?'Loading…':view.state==='failed'?FILING_FAILED:ready && find && !shown.length?'No entry matches.':'',view.state==='failed');
  // No paging: the newest 200, and Find book searches every entry (the engine does the search).
  const moreText=!ready || !shown.length?'':find?(view.matching>shown.length?`Showing the newest ${shown.length.toLocaleString()} of ${view.matching.toLocaleString()} that match.`:'')
    :view.count>shown.length?`Showing the newest ${shown.length.toLocaleString()} of ${view.count.toLocaleString()}. Find book searches all of them.`:'';
  writeText(more,moreText);more.hidden=!moreText;
  fillFilingList(list,shown.map(recordEntry));
}
function renderFilingCould(){
  const view=filingCould,list=$('filing-could-not-list'),note=$('filing-could-not-note'),more=$('filing-could-not-more');if(!list || !note || !more)return;
  const ready=view.state==='ready',shown=ready?view.entries.slice(0,FILING_SHOWN):[];
  filingNote(note,view.state==='loading'?'Loading…':view.state==='failed'?FILING_FAILED:'',view.state==='failed');
  const moreText=ready && view.entries.length>shown.length?`Showing ${shown.length.toLocaleString()} of ${view.entries.length.toLocaleString()}.`:'';
  writeText(more,moreText);more.hidden=!moreText;
  fillFilingList(list,shown.map(couldNotEntry));
}
// A refresh never moves the focus and never resets the scroll position: the list keeps where it was scrolled to, and a
// focused Show in list is focused again on the same entry (on the list itself if that entry is gone).
function fillFilingList(list,entries){
  const focused=document.activeElement,keep=focused?.dataset?.filing || '',top=list.scrollTop;
  list.replaceChildren(...entries);
  if(Number.isFinite(top) && top>0)list.scrollTop=top;
  if(keep)(walkFind(list,element=>element.dataset?.filing===keep) || list).focus?.({preventScroll:true});
}
// One path line: its label, then the path under Audiobooks Sorted (the whole path is the tooltip). against: the other
// path of the entry; the leading folders the two share are muted, what differs is in the text colour.
function filingPath(label,shown,full,against){
  const line=node('p','','filing-path'),path=node('span','','filing-where'),text=String(shown || full || '');line.append(node('span',label,'filing-label'),path);line.title=String(full || text);
  const parts=value=>String(value || '').split(/(?<=[\\/])/),mine=parts(text),other=parts(against);let same=0;
  while(against && same<mine.length-1 && same<other.length-1 && mine[same].toLowerCase()===other[same].toLowerCase())same++;
  if(same)path.append(node('span',mine.slice(0,same).join(''),'filing-shared'),node('span',mine.slice(same).join('')));else path.textContent=text;
  return line;
}
function filingShow(key,book,title,present){
  const button=node('button','Show in list','quiet');button.type='button';button.dataset.filing=String(key || '');
  button.title=present?'List this book: sets Status to All and searches for its title.':'This book is not in the app.';
  button.setAttribute('aria-label','Show in list: '+(title || 'the book'));if(!present)button.setAttribute('aria-disabled','true');  // it keeps its focus stop
  button.addEventListener('click',event=>{event?.stopPropagation?.();if(button.getAttribute('aria-disabled')==='true')return;showInList({id:book,title});});
  return button;
}
// Why the rules moved the book, one part per reason, from the engine's fields (never an engine sentence). A source's
// name carries its address as the tooltip.
function filingSource(reason){const name=SERIES_SOURCES[String(reason?.provider || '').toLowerCase()];return name?`found on ${name}`:'found online';}
function filingReasons(reasons){
  const out=[],text=value=>typeof value==='string' || typeof value==='number'?String(value).trim():'';
  for(const reason of Array.isArray(reasons)?reasons:[]){
    if(!reason || typeof reason!=='object')continue;
    const tip=ruleHost(reason.source_url)?String(reason.source_url):'',name=text(reason.name);
    if(reason.kind==='series' && name)out.push({text:[`Series: ${name}`,...(text(reason.number)?[`No. ${text(reason.number)}`]:[])].join(' · ')},{text:filingSource(reason),tip});
    else if(reason.kind==='title')out.push({text:`English title ${filingSource(reason)}`,tip});
    else if(reason.kind==='author' && name)out.push({text:`Author folder: ${name}`});
    else if(reason.kind==='series_name' && name)out.push({text:`Series name: ${name}`});
  }
  return out;
}
// A record entry (3.4): the title and author the book is filed under now, when, each reason; where it was and where it is.
function recordEntry(entry){
  const box=node('div','','filing-entry'),text=node('div','','filing-text'),first=node('p'),title=typeof entry.title==='string'?entry.title:'';
  first.append(node('span',title,'filing-title'));
  for(const part of [typeof entry.author==='string'?entry.author:'',filingDate(entry.at)])if(part)first.append(node('span',' · '+part));
  for(const part of filingReasons(entry.reasons)){const span=node('span',part.text);if(part.tip)span.title=part.tip;first.append(node('span',' · '),span);}
  text.append(first,filingPath('Was in',entry.from_shown,entry.from,''),filingPath('Now in',entry.to_shown,entry.to,entry.from_shown || entry.from));
  // A book deleted from the app since keeps its entry: the record says what happened. Its button only says so.
  box.append(text,filingShow(entry.id,entry.book_id,title,entry.in_app!==false));
  return box;
}
// An entry of the could-not list (3.4a): where the book is, where it would be, and the reason by the engine's key.
function couldNotEntry(entry){
  const box=node('div','','filing-entry'),text=node('div','','filing-text'),first=node('p'),title=typeof entry.title==='string'?entry.title:'';
  first.append(node('span',title,'filing-title'));if(typeof entry.author==='string' && entry.author)first.append(node('span',' · '+entry.author));
  text.append(first,filingPath('Now in',entry.from_shown,entry.from,''));
  if(entry.key!=='no_name' && (entry.to_shown || entry.to))text.append(filingPath('Would be in',entry.to_shown,entry.to,entry.from_shown || entry.from));
  const reason=couldNotReason(entry);if(reason)text.append(node('p',reason,'filing-reason'));
  box.append(text,filingShow(entry.job_id,entry.book_id,title,true));
  return box;
}
function filingFind(now=false){
  const view=filingRecord;if(view.timer){clearTimeout(view.timer);view.timer=null;}
  view.find=$('filing-find')?.value || '';
  if(now || typeof setTimeout!=='function')loadFilingRecord();else view.timer=setTimeout(()=>{view.timer=null;loadFilingRecord();},300);  // 300 ms after he stops typing
}
// 0.30.0 (Judy's BooksArranger_0.30.0_UX.md, section 1): every running, pausing or paused job is a row, in the engine's order
// (work.rows), keyed by its id, updated in place; no cap and no "+N more". A row shows once it has run 1 s, except one a waiting
// sentence names (1.4). The engine sends kinds and step keys; the page words them (tables 1.5, 1.5a, 1.5b).
const activityRows=new Map();let activityTimer=null;
function workOf(){
  const work=state?.work,list=(value,check)=>Array.isArray(value)?value.filter(check):[];
  const item=value=>value && typeof value.id==='string' && typeof value.kind==='string',object=value=>value && typeof value==='object' && !Array.isArray(value)?value:{};
  // 0.31.0 (Judy's BooksArranger_0.31.0_UX.md): the engine's finished state and what is behind it. The page never works the
  // state out from rows; an engine that does not send one (older, or still loading) gives no badge.
  return {rows:list(work?.rows,item),waiting:list(work?.waiting,item),
    counts:work?.counts && typeof work.counts==='object'?work.counts:{},unread:Array.isArray(work?.unread)?work.unread:[],
    state:typeof work?.state==='string'?work.state:'',pending:object(work?.pending),background:object(work?.background),lookups:list(work?.lookups_waiting,item),
    // 0.31.0 (Judy 5): the books not converted yet that wait for their online answer (work.lookup_before_review).
    before:object(work?.lookup_before_review),
    // 0.31.0 milestone B (Judy 3.3 to 3.4a): finished audiobooks renamed and moved by the rules (work.filing).
    filing:object(work?.filing)};
}
// The two background look-ups (2.1): their rows keep the look-up's own bar (no time estimate, never "No progress").
const LOOKUP_KINDS=['series','gap_fill','series_lookup','detail_lookup'];
function isLookup(row){return LOOKUP_KINDS.includes(row?.kind);}
// Which work is "main" (1.1, third round): the engine says so on every row and item (background). Only the asking online
// is a background look-up; writing a series into a finished file changes his files and is main work, so the status line
// names it and no finished-state badge shows over it. An engine that sends no fact is read by the same rule.
function isBackground(row){return typeof row?.background==='boolean'?row.background:isLookup(row) && !(row.kind==='series' && row.step==='updating');}
function mainRows(shown){return shown.filter(row=>!isBackground(row));}
function pendingCount(work,key){const value=key==='lookups'?work.pending?.lookups?.all:work.pending?.[key];return Number.isInteger(value) && value>0?value:0;}
// The badge (1.2): shown only for a finished state, and only while no main job has a row (a page-owned loop is one). No
// flicker: it shows once its state has been reported for 3 s in a row and goes once another has been reported for 1 s.
const BADGES={all_done:['All done','state-done','Nothing is running, queued or waiting, background look-ups included. Nothing waits for you.'],
  waiting_for_you:['Waiting for you','state-you','No conversion, cleanup or other job is running or queued. The items under Waiting for you need your answer.'],
  background_only:['Background look-ups only','state-background','No conversion, cleanup or other job is running or queued, and nothing waits for you. Only online look-ups are left.']};
let badgeSeen={state:null,since:0},badgeShown=null;
function badgeState(work,shown,now){
  const reported=BADGES[work.state] && !mainRows(shown).length?work.state:null;
  if(badgeSeen.state!==reported)badgeSeen={state:reported,since:now};
  const held=now-badgeSeen.since;
  if(reported && held>=3000)badgeShown=reported;
  else if(badgeShown && reported!==badgeShown && held>=1000)badgeShown=null;
  return badgeShown;
}
// 0.31.0 (Judy 1.5; Sergei's R13, 2026-11-22): the main window's title ends with the state, in the status line's own
// words in lower case, so the taskbar and Alt+Tab answer without opening the window. It follows what the status line
// shows, the badge's wait included (never a finished state the badge has not confirmed), and is written only when it
// changes: no flashing, no focus, no sound. While working it says only "working" (a title that changed with every book
// would flicker in the taskbar). Not known with a source unread, the engine not answering, and before the jobs part has
// loaded: the plain name. The shell needs nothing for it: an Electron window takes its page's title unless a
// page-title-updated handler prevents it, and desktop/main.js has none.
const WINDOW_TITLE='Books Arranger';
function windowTitleState(jobs,work,shown,badge,stale){
  if(stale || !jobs)return '';
  if(badge)return BADGES[badge][0].toLowerCase();
  const first=jobsFirstPart(jobs,shown,work);
  if(first==='Nothing running that could be read')return '';
  if(first==='Continues by itself' || first==='Checking what is left')return first.toLowerCase();
  return first==='Paused' || first.startsWith('Paused · ') || first==='Pausing audiobook jobs…'?'paused':'working';
}
function renderWindowTitle(words){
  const title=words?`${WINDOW_TITLE}: ${words}`:WINDOW_TITLE,page=globalThis.document;
  if(page && page.title!==title)page.title=title;
}
function renderBadge(key){
  const badge=$('jobs-state');if(!badge)return;
  const [words,look,tip]=BADGES[key] || ['','',''];
  badge.hidden=!key;writeText(badge,words);badge.title=tip;
  if(badge.className!==look)badge.className=look;  // its only class: the look of its state
}
// Page-owned rows (A9): Approve selected and Let the app handle selected are loops of this page; the engine keeps no record.
let pageRun=null;  // {kind:'approve_selected'|'release_selected', done, total, started}
function withPageRows(rows){
  if(!pageRun)return rows;
  const counted=Number.isInteger(pageRun.done) && Number.isInteger(pageRun.total) && pageRun.total>0 && pageRun.done<=pageRun.total;
  const own={id:'page:'+pageRun.kind,kind:pageRun.kind,label_key:pageRun.kind,subject:'',state:'running',done:counted?pageRun.done:null,total:counted?pageRun.total:null,unit:counted?'books':null,started:pageRun.started,page:true};
  const after=rows.findLastIndex(row=>WORK_ORDER.indexOf(row.kind)>=0 && WORK_ORDER.indexOf(row.kind)<=WORK_ORDER.indexOf('bulk'));
  return [...rows.slice(0,after+1),own,...rows.slice(after+1)];
}
const WORK_ORDER=['conversion','chapter_check','cleanup','queue','source_folders','move','move_recovery','action','bulk','start_check','retry_check','maintenance','finished_check','late_cleanup','series','gap_fill','lookup','decisions','repair_check','recovery_delete','regroup','scan','research','discovery','source_check','drive_check'];
function liveRows(work){
  // A Pause pressed while start checks run: that row says so at once (the engine's row turns at its next check).
  return withPageRows(work.rows.map(row=>row.kind==='start_check' && row.state==='running' && jobControlFlights.has('pause')?{...row,state:'pausing'}:row));
}
// The row a waiting sentence quotes (2.1), drawn even in its first second (1.4).
function blockerRow(blocker,rows){
  if(!blocker || typeof blocker!=='object')return null;
  const cause=blocker.cause,live=row=>['running','pausing'].includes(row.state);
  if(cause==='conversion')return rows.find(row=>row.kind==='conversion' && live(row)) || null;
  if(cause==='cleanup_running')return rows.find(row=>row.kind==='cleanup' && live(row) && (!blocker.book_id || row.book_id===blocker.book_id)) || null;
  if(cause==='cleanup_paused')return rows.find(row=>row.kind==='cleanup' && row.state==='paused' && (!blocker.book_id || row.book_id===blocker.book_id)) || null;
  if(cause==='checking'){const checks=rows.filter(row=>['start_check','retry_check'].includes(row.kind));return checks.length===1?checks[0]:null;}
  if(cause==='action')return rows.find(row=>row.kind==='action') || null;
  if(cause==='source_check')return rows.find(row=>row.kind==='source_check') || null;
  if(cause==='retry_run')return rows.find(row=>row.kind==='bulk') || null;
  if(cause==='approve_run')return rows.find(row=>row.kind==='approve_selected') || null;
  return null;
}
function shownRows(work,now=Date.now()){
  const all=liveRows(work),homes=new Set();
  for(const item of [...work.waiting,...queueState.queued]){const row=blockerRow(item?.blocker,all);if(row)homes.add(row.id);}
  return all.filter(row=>homes.has(row.id) || !Number.isFinite(row.started) || now-row.started>=1000);
}
const conversionStepIndex={'checking sources':1,repairing:1,preparing:1,'source copies':1,'checking audio':2,'matching format':2,normalizing:2,'joined audio':2,creating:3,encoding:3,checking:4,copying:4,publishing:4};
const conversionSteps={'checking sources':'Checking source files',repairing:'Repairing a damaged part',preparing:'Copying and checking source files','source copies':'Checking source copies','checking audio':'Checking source audio','matching format':'Choosing the audio format',normalizing:'Normalizing audio','joined audio':'Checking joined audio',creating:'Encoding audio',encoding:'Encoding audio',checking:'Verifying audiobook',copying:'Copying audiobook to the library',publishing:'Copying audiobook to the library'};
const cleanupSteps={originals:'Removing original files','recovery copies':'Checking recovery copies',temporary:'Removing temporary recovery and working files',folders:'Removing source folders','verifying replacement':'Verifying replacement audiobook','retiring former outputs':'Removing former audiobook versions','former outputs':'Removing former audiobook versions'};
// 1.5a: a running queued action's step; 1.5b: a saved decision's labels (row, Waiting item).
const ACTION_STEPS={cleanup:'Rechecking the audiobook and recovery copies',retry:'Checking this book can be converted again',repair:'Checking the audiobook file for repair',delete:'Deleting files',copy:'Deleting files',
  approve:'Saving the approval',convert:'Queuing the files that remain',separate:'Splitting the folder into separate books',scan_again:"Reading this book's files again",dismiss:'Removing this book from the list',names:'Saving the names',names_forget:'Forgetting the saved names'};
const APPROVE_PASSES={reading:[1,'Reading each source file'],covers:[2,"Reading each file's cover"],checking:[3,'Verifying source files'],confirming:[4,'Confirming source files']};
const APPROVE_STEPS={saving_queue:'Waiting for the app to be free',waiting_operation:'Waiting for the app to be free',waiting_catalog:'Waiting for the app to be free',
  checking_book:'Checking book identity and destination',source_files:'Verifying source files',checking_chapters:'Checking chapters',checking_recordings:'Checking for another recording',saving_approval:'Saving approval',finishing_approval:'Finishing approval'};
function approvalAction(action){return action==='approve' || action==='convert';}
function approvalWaiting(step){return ['saving_queue','waiting_operation','waiting_catalog'].includes(step);}
function approvalStep(step){
  const pass=APPROVE_PASSES[step];
  return pass?'Step '+pass[0]+' of 4 - '+pass[1]:APPROVE_STEPS[step] || 'Checking book';
}
const DECISION_LABELS={decision_names:['Saving names','Save names'],decision_approve:['Saving approval','Approve'],decision_review:['Saving review','Save review'],decision_tracks:['Saving track review','Save track review'],
  decision_metadata_choices:['Saving choices','Save choices'],decision_file_review:['Saving file review','Save file review']};
function decisionLabel(key,waiting){return (DECISION_LABELS[key] || ['Saving your answers','Save your answers'])[waiting?1:0];}
// 0.31.3 (Judy's BooksArranger_LateWriteCleanup_UXSpec_2026-11-25.md, section 2): the books 0.31.2 left with their old file
// beside the updated one. "Old file" is Sergei's word; "Removing originals" is the source-file cleanup, another job.
const LATE_CLEANUP_TIP='These books still have their old file beside the updated one. The app checks both files, then removes the old one.';
const WORK_LABELS={late_cleanup:'Removing old files',queue:'Conversion queue',source_folders:'Removing source folders',move:'Moving',move_recovery:'Finishing interrupted moves',start_check:'Checking books before conversion',retry_check:'Checking retry',
  maintenance:'Checking audiobook before cleanup',finished_check:'Re-checking finished audiobooks',series:'Finding series for finished audiobooks',rename:'Renaming finished audiobook',gap_fill:'Finding English titles and author names',lookup:'Looking up metadata',
  repair_check:'Checking M4B for repair',recovery_delete:'Deleting recovery copies',regroup:'Regrouping split books',scan:'Scanning files',research:'Researching books',discovery:'Automatic processing: finding books',
  source_check:'Checking source folders',drive_check:'Checking drives',chapter_check:'Checking source audio',approve_selected:'Approving selected books',release_selected:'Handing selected books to the app'};
function workLabel(row){
  if(row.task_kind==='duplicate_source_cleanup' && ['conversion','cleanup','chapter_check'].includes(row.kind))return row.kind==='cleanup'?'Removing extra source':'Checking extra source';
  if(row.kind==='conversion')return ({paused:'Audiobook paused',pausing:'Pausing audiobook'})[row.state] || 'Converting';
  if(row.kind==='cleanup')return ['originals','recovery copies'].includes(row.step)?'Removing originals':'Cleaning up';
  if(row.kind==='action')return approvalAction(row.label_key) && !approvalWaiting(row.step) && !['saving_approval','finishing_approval'].includes(row.step)?'Checking book':queueWord(row.label_key);
  if(row.kind==='bulk')return row.label_key==='retry_selected'?'Retrying selected books':'Retrying all books';
  if(row.kind==='decisions')return decisionLabel(row.label_key,false);
  return WORK_LABELS[row.kind] || 'Working';
}
function rowSubject(row){return typeof row.subject==='string'?row.subject:'';}
function moveFolderOf(row){const move=moveOf(rows.find(item=>item.id===row.book_id));return move?String(move.folder || folderOf(move.target) || '').split(/[\\/]/).filter(Boolean).pop() || '':'';}
function workStep(row,finishing){
  const prefix=step=>row.state==='paused'?'Paused - '+step:row.state==='pausing'?'Pausing - '+step:step;
  // An extra source's check and removal keep their own words (0.29.0), as step and label.
  if(row.task_kind==='duplicate_source_cleanup' && ['conversion','cleanup','chapter_check'].includes(row.kind))return prefix(workLabel(row));
  switch(row.kind){
    case 'conversion':{const name=finishing && row.step==='encoding'?'Finalizing conversion':conversionSteps[row.step] || 'Working',index=conversionStepIndex[row.step];return prefix(index?`Step ${index} of 4 - ${name}`:name);}
    case 'chapter_check':return prefix("Checking the complete audio before fixing the last chapter's end");
    case 'cleanup':return row.state==='paused'?'Paused - Resume audiobook jobs to continue':prefix(cleanupSteps[row.step] || 'Working');
    case 'queue':{const n=Number.isInteger(row.count)?row.count:0;return row.state==='pausing'?`Pausing - ${plural(n,'book','books')} waiting.`:`Paused - Resume audiobook jobs to continue.${rowSubject(row)?` Next: ${rowSubject(row)}.`:''}`;}
    case 'source_folders':return prefix('Checking leftovers');
    case 'move':{const folder=moveFolderOf(row);return prefix(folder?`Copying to ${folder}`:'Copying the audiobook to its new folder');}
    case 'move_recovery':return prefix('Finishing moves the last restart interrupted');
    case 'action':{
      // Futaba's 0.30.0 QA A delta, 2: an Approve counts each pass over its files; the pass is named as a step, in the
      // conversion steps' form, so a count that starts again reads as the next step.
      if(approvalAction(row.label_key))return prefix(approvalStep(row.step));
      return prefix(row.label_key==='join'?`Joining ${plural(Number.isInteger(row.count)?row.count:0,'book','books')} into one book`:ACTION_STEPS[row.label_key] || 'Working');
    }
    case 'bulk':case 'approve_selected':case 'release_selected':return prefix('One book at a time');
    case 'start_check':return row.state==='pausing'?'Pausing start checks…':'Checking each waiting book is ready to convert';
    case 'retry_check':return prefix('Checking this book can be converted again');
    case 'maintenance':return row.state==='pausing'?'Stopping finished-book checks…':'Checking the finished audiobook before removing originals';
    case 'finished_check':return prefix('Checking each finished file is still the right one');
    case 'late_cleanup':return prefix('Checking both files, then removing the old one.');
    // 0.31.0 (2.1): each step says what happens this second and whether a file changes.
    case 'series':return prefix(row.step==='updating'?'Writing the series into the file and renaming it. Audio unchanged.':'Asking online sources. No file is changed.');
    // 0.31.0 R27 (3.3): an English title or an author's name written into a finished file (the engine's name write).
    case 'rename':return prefix('Writing the new names into the file and renaming it. Audio unchanged.');
    case 'gap_fill':return prefix('For books you already approved. Recorded only, no file is changed.');
    case 'lookup':return prefix('Asking metadata sources');
    case 'decisions':return prefix('Applying your answers');
    case 'repair_check':return prefix('Reading the M4B file to see if it needs repair');
    case 'recovery_delete':return prefix('Removing the temporary copies of the original files');
    case 'regroup':return prefix("Putting a folder's files back into one book");
    case 'scan':return prefix(typeof row.step_text==='string' && row.step_text?row.step_text:'Working');
    case 'research':return prefix(typeof row.step_text==='string' && row.step_text?row.step_text:'Working');
    case 'discovery':return prefix('Reading the library folders for new books');
    case 'source_check':return prefix(Number.isInteger(row.total) && row.total>0?`Checking ${plural(row.total,'book','books')}`:'Checking books');
    case 'drive_check':return prefix('Waiting for the drives to answer');
  }
  return prefix('Working');
}
function clockText(seconds,withHours){seconds=Math.max(0,Math.floor(seconds));const h=Math.floor(seconds/3600),m=Math.floor(seconds%3600/60),s=String(seconds%60).padStart(2,'0');return withHours || h?`${h}:${String(m).padStart(2,'0')}:${s}`:`${m}:${s}`;}
function byteText(done,total){const units=['B','KB','MB','GB','TB'];let index=0;while(index<units.length-1 && total>=1024**(index+1))index++;const scale=1024**index,format=value=>{const scaled=value/scale;return scaled.toLocaleString(undefined,{maximumFractionDigits:scaled<10 && index?1:0,minimumFractionDigits:0});};return `${format(done)} of ${format(total)} ${units[index]}`;}
// One size in byteText's own words (0.31.3: "74 GB freed"): its unit from the size itself, one decimal under 10, none from 10 up.
function byteSize(value){return byteText(value,value).replace(/^.* of /,'');}
function measured(row){return Number.isFinite(row.total) && row.total>0 && Number.isFinite(row.done) && row.done>=0 && row.done<=row.total;}
function workDetail(row,finishing){
  if(measured(row) && !finishing){
    const done=row.done,total=row.total,whole=value=>Math.floor(value).toLocaleString();
    if(row.unit==='files' || row.unit==='books' || row.unit==='parts'){
      const noun=row.unit==='files'?'file':row.unit==='parts'?'part':'book',kept=row.kind==='late_cleanup' && Number.isInteger(row.kept) && row.kept>0?` · ${whole(row.kept)} kept`:'';
      return `${whole(done)} of ${whole(total)} ${noun}${total===1?'':'s'}${kept}`;  // 0.31.3 (2): a kept book adds "· N kept"
    }
    if(row.unit==='bytes')return byteText(done,total);
    if(row.unit==='seconds'){const hours=total>=3600;return `${clockText(done,hours)} of ${clockText(total,hours)} audio`;}
    return Math.floor(done/total*100)+'%';
  }
  // A row with no amount but a count (1.2): what it stands for.
  if(Number.isInteger(row.count) && row.count>0){
    if(row.kind==='queue')return plural(row.count,'book','books')+' waiting';
    if(row.kind==='repair_check')return plural(row.count,'book','books')+' left';
    if(row.kind==='action')return row.label_key==='join'?'':plural(row.count,'file','files');  // a join's count is in its step (1.5a)
  }
  return '';
}
// 0.30.0 (Judy 9): a damaged part's repair names its file in the step's tooltip; the manual window's stop and end lines.
// 0.31.0 (2.1, fourth round; R20): the series row's tooltip is one sentence, always. The app files a found series by
// itself in 0.31.0, so the "guard at hold" sentence is withdrawn with that state and the page no longer reads whether the
// app applies a found series. Nothing in it is about approval: he approves nothing (R18). The detail look-up's tooltip
// (R1) speaks of this look-up only: a finished audiobook may be renamed afterwards by the rules, which is its own row.
const LOOKUP_TIPS={series:'Finished audiobooks without a series are looked up online, one by one. When author and series are found for certain, the book is filed under them. Otherwise it stays as it is.',
  gap_fill:'Books approved without an English title or a full author name are looked up online, one by one. The answers are recorded. This look-up changes no file.'};
function lookupTip(row){return row?.kind==='series'?LOOKUP_TIPS.series:row?.kind==='gap_fill'?LOOKUP_TIPS.gap_fill:'';}
function repairTip(row){return row?.kind==='conversion' && row.step==='repairing' && typeof row.step_text==='string' && row.step_text?'Repairing '+row.step_text:'';}
function partRepairLine(draft){
  const part=draft?.state==='failed'?draft.part_repair:null,file=typeof part?.file==='string'?part.file:'';if(!file)return '';
  const kept=draft.originals_untouched===true?' Original kept.':'';
  if(part.kind==='failed')return `The app couldn’t finish the repair for ${file}.${kept}`;
  return `Conversion stopped. ${file} is damaged and can't be repaired safely.${kept} Get a new copy of this book.`;
}
function repairedPartsLine(draft){
  const n=Number.isInteger(draft?.repaired_parts) && draft.repaired_parts>0?draft.repaired_parts:0;
  return n && ['cleanup','converted'].includes(draft.state)?` Repaired ${plural(n,'damaged part','damaged parts')}.${draft.originals_untouched===true?' Original kept.':''}`:'';
}
function activityRow(id){
  const item=node('li','','activity-row'),first=node('div','','activity-line activity-first'),head=node('span','','activity-head'),label=node('span','','activity-label'),subject=node('span','','activity-subject'),detail=node('span','','activity-detail'),bar=node('progress'),last=node('div','','activity-line'),step=node('span','','activity-step'),time=node('span','','activity-time');
  item.dataset.id=id;bar.max=100;detail.setAttribute('aria-live','off');time.setAttribute('aria-live','off');step.setAttribute('aria-live','polite');
  head.append(label,subject);first.append(head,detail);last.append(step,time);item.append(first,bar,last);
  return {item,label,subject,detail,bar,step,time,samples:[],eta:'',etaAt:0,frozen:null,key:''};
}
function writeText(element,value){if(element.textContent!==value)element.textContent=value;}
function renderActivities(shown,jobs,unread=[],asOf=''){
  const holder=$('jobs-rows');
  for(const [id,view] of activityRows)if(!shown.some(row=>row.id===id)){view.item.parentElement?.removeChild(view.item);activityRows.delete(id);}
  shown.forEach((row,index)=>{
    let view=activityRows.get(row.id);if(!view){view=activityRow(row.id);activityRows.set(row.id,view);}
    if(holder.children[index]!==view.item)holder.insertBefore(view.item,holder.children[index] || null);
    // A row whose subject is the book in hand of one long run (0.31.3, the clean-up) keeps its samples across books, so its
    // time estimate follows the whole run, as the research row's does (progress-rows spec 5).
    const key=[row.step,['research','late_cleanup'].includes(row.kind)?'':row.subject,row.started].join('\u001f');if(view.key!==key){view.key=key;view.samples=[];view.eta='';view.etaAt=0;}
    view.row=row;updateActivity(view,Date.now());
  });
  // 0.31.0 (1.3, 1.4): the engine's finished state decides (needs_you_only is no longer read). The idle line, shown as
  // before only when the Running list is empty: nothing at all is left ("All done", or "Waiting for you" with no look-up
  // left), or nothing runs right now. Paused and unread keep their 0.30.0 lines.
  const work=workOf(),nothingLeft=work.state==='all_done' || work.state==='waiting_for_you' && !pendingCount(work,'lookups');
  const idle=shown.length?'':unread.length || notReadable(work)?'Nothing running that could be read.':['Paused','paused'].includes(jobs?.state)?'Paused. Resume continues pending books.'
    :nothingLeft?'Nothing is running, queued or waiting.':'Nothing is running right now.';
  writeText($('jobs-idle'),idle);$('jobs-idle').hidden=!idle;
  renderWaitingForYou(work.state==='waiting_for_you' && !mainRows(shown).length && !unread.length,jobs,asOf);
  if(shown.length && activityTimer===null && typeof setInterval==='function')activityTimer=setInterval(()=>{const now=Date.now();for(const view of activityRows.values())updateActivity(view,now);},1000);
  if(!shown.length && activityTimer!==null && typeof clearInterval==='function'){clearInterval(activityTimer);activityTimer=null;}
}
function updateActivity(view,now){
  const row=view.row,running=row.state==='running' || row.state==='pausing',isMeasured=measured(row);
  const approveFiles=row.kind==='action' && row.label_key==='approve' && row.unit==='files';
  const finishing=isMeasured && running && row.done>=row.total && !approveFiles,determinate=isMeasured && !finishing;
  const label=workLabel(row),subject=rowSubject(row),step=workStep(row,finishing),detail=workDetail(row,finishing);
  writeText(view.label,label+(subject?': ':''));writeText(view.subject,subject);view.subject.title=subject;
  const labelTip=row.kind==='late_cleanup'?LATE_CLEANUP_TIP:'';if(view.label.title!==labelTip)view.label.title=labelTip;  // 0.31.3 (2): on the label
  const progressKey=[row.done,row.fraction,row.step,row.subject].join('\u001f');if(view.progressKey!==progressKey){view.progressKey=progressKey;view.progressAt=now;}
  const frozen=running && !isLookup(row) && Number.isFinite(view.progressAt) && now-view.progressAt>=300000;  // 0.31.0 (2.2): never on a look-up that is only being polite to a source
  const stepShown=frozen?'No progress for 5 min':step;view.item.classList.toggle('stalled',frozen);
  writeText(view.detail,detail);writeText(view.step,stepShown);
  // The chapter check's file name is its tooltip (1.5); every other step line carries its own text.
  view.step.title=row.kind==='chapter_check' && typeof row.step_text==='string' && row.step_text?row.step_text:repairTip(row) || lookupTip(row) || stepShown;
  view.item.classList.toggle('paused',row.state==='paused');view.item.classList.toggle('attention',false);
  const fraction=typeof row.fraction==='number' && row.fraction>=0 && row.fraction<=1?row.fraction:row.done/row.total;
  // 0.31.3 (Futaba's QA m3, Judy's ruling): a new <progress> reads 0 with no value attribute, so a row at 0 of N never got
  // one and showed the sliding (indeterminate) bar; the value is written when the attribute is missing too: an empty bar.
  if(determinate){const value=approveFiles && row.done===row.total?100:Math.min(99,Math.floor(fraction*100));if(view.bar.hasAttribute?.('value')===false || view.bar.value!==value)view.bar.value=value;}
  else if(view.bar.hasAttribute?.('value')!==false)view.bar.removeAttribute('value');
  view.bar.setAttribute('aria-label',label+(subject?': '+subject:''));view.bar.setAttribute('aria-valuetext',[step,detail].filter(Boolean).join(', '));
  // Elapsed counts from the job's start (the engine's, or the first poll that saw it); it freezes while paused.
  const started=Number.isFinite(row.started)?row.started:now;
  if(running)view.frozen=null;else if(view.frozen===null)view.frozen=now;
  const elapsed=Math.max(0,((view.frozen ?? now)-started)/1000);
  // ETA from the measured rate over the last 30 s (samples only when the data changed), once trustworthy.
  if(determinate && running && (!view.samples.length || view.samples[view.samples.length-1][1]!==fraction))view.samples.push([now,fraction]);
  // 0.31.3 (Judy's ruling 3, as built): the clean-up's books take from seconds to a minute each, so its rate runs from the
  // first sample this page saw to the latest (the whole observed run); every other row keeps the last 30 s.
  if(row.kind!=='late_cleanup')while(view.samples.length>2 && now-view.samples[1][0]>30000)view.samples.shift();
  if(!(determinate && running) || isLookup(row) || elapsed<10 || fraction<0.05)view.eta='';  // 0.31.0 (2.1): no time estimate on a look-up
  else if(now-view.etaAt>=5000 && view.samples.length>1){
    const [t0,d0]=view.samples[0],[t1,d1]=view.samples[view.samples.length-1],rate=(d1-d0)/((t1-t0)/1000);
    view.etaAt=now;
    if(rate>0){const left=(1-fraction)/rate,minutes=Math.round(left/60);view.eta=left<60?'under 1 min left':minutes<60?`about ${minutes} min left`:`about ${Math.floor(minutes/60)} h ${minutes%60} min left`;}
  }
  writeText(view.time,clockText(elapsed,elapsed>=3600)+' elapsed'+(view.eta?' - '+view.eta:''));view.time.hidden=false;
}
// The Waiting list (section 1.6): everything that waits to run, in the engine's order, one item each; more than 5 cleanups
// not started read as one labelled item. Line 1 says what it is, line 2 what it waits for; Show in list where there is a book.
const waitingItems=new Map();
function waitingList(work){
  // QA D1 (0.30.0): a queued action nothing blocks (blocker null) is about to run: no Waiting item (its row comes when it runs).
  const listed=work.waiting.filter(item=>!(item.kind==='action' && !item.blocker)),after=['drive','resume','automatic_start','automatic'];
  // 0.31.0 (5.1): the books that wait for an online answer are one item of their own, in the place of 0.30.0's "Metadata
  // sources" item. That item stays only for the books that wait for something else (the library drive, the catalog): its
  // count is the engine's count of every waiting book less the online waits, so no book is counted twice.
  const online=onlineAnswerItem(work);
  if(online){
    // The other waits are the engine's own number (other_waits); an engine that sends none is read by the old subtraction.
    const place=listed.findIndex(item=>item.kind==='metadata_sources'),sources=listed[place],sent=work.before?.other_waits;
    const others=Number.isInteger(sent)?sent:Number.isInteger(sources?.count)?sources.count-online.count:0;
    if(place>=0)listed.splice(place,1,online,...(others>0?[{...sources,count:others}]:[]));
    else{const first=listed.findIndex(item=>after.includes(item.kind));listed.splice(first<0?listed.length:first,0,online);}
  }
  // 0.31.0 (2.2): the engine sends the look-ups' items on their own (work.lookups_waiting); their place is the engine's order.
  const at=listed.findIndex(item=>after.includes(item.kind)),waiting=filingGroups(at<0?[...listed,...work.lookups]:[...listed.slice(0,at),...work.lookups,...listed.slice(at)],work,after);
  const cleanups=waiting.filter(item=>item.kind==='cleanup');if(cleanups.length<=5)return waiting;
  const counted=work.counts.cleanups_waiting,n=Number.isInteger(counted) && counted>=cleanups.length?counted:cleanups.length,grouped={...cleanups[0],id:'cleanup:group',group:n};
  const out=[];let placed=false;for(const item of waiting){if(item.kind!=='cleanup'){out.push(item);continue;}if(!placed){out.push(grouped);placed=true;}}
  return out;
}
// 0.31.0 milestone B (Judy 3.3; R20): at the first launch after the update the rules have several hundred finished
// audiobooks to file. With more than 5 series writes, or more than 5 of the app's own moves, waiting, one grouped item
// replaces theirs. Its number is the engine's whole count (work.filing), never the number of items listed: the engine
// lists only the books in hand. Line 2 names the next book and what blocks it. A move he queued himself with Choose
// folder… stays its own item. R27 (2026-11-23): a rename that writes an English title or an author's name into the file
// is a job of its own (rename_write items, work.filing.renames_waiting): its group is the third.
function ownMove(item){return item?.kind==='action' && item.label_key==='move' && item.origin==='rules';}
function filingGroups(waiting,work,after){
  const filing=work.filing || {};
  for(const [kind,mine,count,next] of [['filing_writes',item=>item.kind==='series_write',filing.writes_waiting,filing.next_write],
    ['filing_renames',item=>item.kind==='rename_write',filing.renames_waiting,filing.next_rename],['filing_moves',ownMove,filing.moves_waiting,filing.next_move]]){
    if(!(Number.isInteger(count) && count>5))continue;
    const title=typeof next?.title==='string'?next.title.trim():'',first=waiting.findIndex(mine),rest=waiting.filter(item=>!mine(item));
    const grouped={id:kind,kind,count,next:title,book_id:title && typeof next?.book_id==='string' && next.book_id?next.book_id:null,blocker:next?.blocker || null};
    const before=first>=0?waiting.slice(0,first).filter(item=>!mine(item)).length:rest.findIndex(item=>after.includes(item.kind));
    rest.splice(before<0?rest.length:before,0,grouped);waiting=rest;
  }
  return waiting;
}
// 0.31.0 (Judy 5.1): the Waiting item of the books that wait for an online answer before they convert, from the engine's
// work.lookup_before_review: how many wait (online waits only), the earliest next try, the tries limit, and with one book
// its id and title (Show in list). null while none waits, and while automatic processing is stopped (the engine's
// tries_continue): nothing is waiting to run by itself then, and the row's hint names the button that starts the tries.
function onlineAnswerItem(work){
  const before=work?.before && typeof work.before==='object'?work.before:{},n=onlineWaits(before);
  if(!n || before.tries_continue!==true)return null;
  const only=n===1 && Array.isArray(before.waiting)?before.waiting[0]:null,title=typeof only?.title==='string'?only.title.trim():'';
  return {id:'online_answer',kind:'online_answer',count:n,at:Number.isFinite(before.next_at) && before.next_at>0?before.next_at:null,limit:before.limits?.per_source,
    subject:title,book_id:title && typeof only?.book_id==='string' && only.book_id?only.book_id:null};
}
// The whole number of books that wait for an online answer (the engine's total; its 'count' is the listed ones, at most 100).
function onlineWaits(before){const n=Number.isInteger(before?.total)?before.total:before?.count;return Number.isInteger(n) && n>0?n:0;}
function triesWord(n){return n===1?'1 try':`${n.toLocaleString()} tries`;}
function waitingClock(at){const d=new Date(at<1e12?at*1000:at);return Number.isFinite(d.getTime())?`${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`:'';}
const CLEANUP_RETRY_LABELS={cleanup_retry:'Retry cleanup',cleanup_retry_working:'Retry cleanup of working files',cleanup_retry_temporary:'Retry cleanup of temporary files',cleanup_retry_folder:'Retry cleanup of the source folder'};
function waitingLines(item,work){
  const subject=typeof item.subject==='string'?item.subject:'',n=Number.isInteger(item.count)?item.count:0;
  switch(item.kind){
    case 'action':{const ahead=Number.isInteger(item.ahead) && item.ahead>0?`${item.ahead.toLocaleString()} ahead. `:'',said=blockerSentence(item.blocker,work);return [queueWord(item.label_key),subject,ahead+said.text,said.tip];}
    case 'conversions':return ['Waiting to convert',plural(n,'book','books'),`${subject?`Next: ${subject}. `:''}They convert one at a time.`];
    case 'cleanup':return item.group?['Cleanup waiting',plural(item.group,'book','books'),`Next: ${subject || 'a book'}. They run one at a time.`]:['Cleanup waiting',subject,'Waiting for the output checks.'];
    case 'retry_checks':return ['Retry checks',plural(n,'book','books'),'They run one at a time.'];
    case 'cleanup_retry':return [CLEANUP_RETRY_LABELS[item.label_key] || 'Retry cleanup',subject,`The app tries again by itself${Number.isFinite(item.at)?` at ${waitingClock(item.at)}`:''}.`];
    case 'recovery_delete':return ['Delete recovery copies',subject,RECOVERY_WAITS.deletion];
    case 'decisions':return [decisionLabel(item.label_key,true),subject,'Your answers are recorded. They apply one at a time.'];
    case 'metadata_sources':return ['Metadata sources','',[n?`${plural(n,'book waits','books wait')} for a source to answer.`:'',Number.isFinite(item.at)?`Next try ${waitingClock(item.at)}.`:''].filter(Boolean).join(' ')];
    // 0.31.0 (5.1): one book is named (and has Show in list), several are counted; the limit is the engine's number.
    case 'online_answer':return ['Waiting for an online answer',subject || plural(n,'book','books'),[Number.isFinite(item.at)?`Next try ${waitingClock(item.at)}.`:'',
      Number.isInteger(item.limit) && item.limit>0?`After ${triesWord(item.limit)} a book converts with the names from its files.`:''].filter(Boolean).join(' ')];
    case 'series_lookup':case 'detail_lookup':{
      const limit=(item.kind==='series_lookup'?work.background?.series:work.background?.gap_fill)?.tries,tries=limit?.per_source,hours=Number.isFinite(limit?.spacing_seconds) && limit.spacing_seconds>0?Math.round(limit.spacing_seconds/3600):0;
      const apart=hours?`, ${hours===1?'1 hour':hours.toLocaleString()+' hours'} apart`:'';
      return [item.kind==='series_lookup'?WORK_LABELS.series:WORK_LABELS.gap_fill,plural(n,'book','books'),
        ['Waiting for online sources.',Number.isFinite(item.at)?`Next try ${waitingClock(item.at)}.`:'','No file is changed.'].filter(Boolean).join(' '),
        // R16 (Sergei 2026-11-22): the detail look-up has the series look-up's limit, so both items say one sentence, each
        // with its own numbers from the engine. The no-limit sentence is withdrawn; with no limit sent there is no tooltip.
        !(Number.isInteger(tries) && tries>0)?''
          :tries===1?'Each source is asked once for a book. With no answer, the book is left as it is and the app stops asking.'
          :`Each source is asked up to ${tries} times for a book${apart}. With no answer after that, the book is left as it is and the app stops asking.`];}
    case 'series_write':{const said=blockerSentence(item.blocker,work);return ['Write series into audiobook',subject,said.text,said.tip];}
    case 'rename_write':{const said=blockerSentence(item.blocker,work);return ['Rename finished audiobook',subject,said.text,said.tip];}
    // 0.31.3 (3): the clean-up's books while a library scan holds them: the books left, the row's tooltip, no Show in list.
    case 'late_cleanup':return [WORK_LABELS.late_cleanup,plural(n,'book','books'),'Waiting for the library scan to finish.',LATE_CLEANUP_TIP];
    // 3.3: the grouped items. Line 2: the next book, then what blocks it, else that they run one at a time.
    case 'filing_writes':case 'filing_renames':case 'filing_moves':{const said=item.blocker?blockerSentence(item.blocker,work):null,next=typeof item.next==='string' && item.next?`Next: ${item.next}. `:'';
      return [{filing_writes:'Writing series into finished audiobooks',filing_renames:'Renaming finished audiobooks',filing_moves:'Moving finished audiobooks'}[item.kind],plural(n,'book','books'),next+(said?.text || 'They run one at a time.'),said?.tip];}
    case 'drive':return ['Drive not answering',subject,'Its books stay on the list. Check that the drive is connected, then press Check again in Library scan controls.'];
    case 'resume':return ['Resume audiobook jobs','','It starts when the pause finishes.'];
    case 'automatic_start':return ['Start automatic processing','',pendingNotice(state?.automatic_processing?.start_pending?.kind) || ''];
    case 'automatic':return ['Automatic processing','',item.label_key==='automatic_waiting'?'Waiting between tries. It continues by itself.':'Waiting for audiobook conversion to finish. It continues by itself.'];
  }
  return ['',subject,''];
}
function renderWaitingList(work){
  const block=$('jobs-wait-block'),list=$('jobs-wait');if(!block || !list)return;
  const items=waitingList(work);block.hidden=!items.length;
  for(const [id,view] of waitingItems)if(!items.some(item=>item.id===id)){view.item.parentElement?.removeChild(view.item);waitingItems.delete(id);}
  items.forEach((item,index)=>{
    let view=waitingItems.get(item.id);
    if(!view){
      const li=node('li','','hold-row wait-row'),text=node('div','','hold-text'),first=node('p'),label=node('span','','wait-label'),subject=node('span'),second=node('p'),button=node('button','Show in list','quiet');
      button.type='button';first.append(label,subject);text.append(first,second);li.append(text,button);
      view={item:li,label,subject,second,button,target:null};button.addEventListener('click',()=>{if(view.target)showInList(view.target);});waitingItems.set(item.id,view);
    }
    if(list.children[index]!==view.item)list.insertBefore(view.item,list.children[index] || null);
    const [label,subject,line,tip]=waitingLines(item,work),book=typeof item.book_id==='string' && item.book_id?item.book_id:null;
    const label2=item.kind==='drive' && item.label_key==='drive_empty'?'Drive answers but is empty':label;
    writeText(view.label,label2+(subject?':':''));writeText(view.subject,subject?' '+subject:'');writeText(view.second,line);view.second.title=tip || '';
    // A grouped item of 3.3 lists its next book, whose title is not the item's subject (the number of books).
    const named=typeof item.next==='string' && item.next?item.next:subject;
    view.target=book?{id:book,title:named}:null;view.button.hidden=!book;
    // R26: the app's own move has no Cancel on its row, so its item never says it has (3.3).
    const buttonTip=item.kind==='action' && !ownMove(item)?'List this book: sets Status to All and searches for its title. Its row has Cancel.':'List this book: sets Status to All and searches for its title.';
    if(view.button.title!==buttonTip)view.button.title=buttonTip;view.button.setAttribute('aria-label','Show in list: '+(named || 'the book'));
  });
}
// One blocker sentence (section 2), built from the blocker object {kind, cause, title, book_id, count}: the book row, the
// Waiting list, the queue strip, tooltips and dialogs all use it. A blocker with a row quotes that row's label and subject.
// Returns {text, tip, running}: running is the clause the Delete dialog leads with ("…, so this delete waits its turn").
function blockerSentence(blocker,work=workOf()){
  const b=blocker && typeof blocker==='object'?blocker:{kind:typeof blocker==='string'?blocker:'operation'},cause=b.cause || b.kind || 'unknown';
  const rows=liveRows(work),row=blockerRow({...b,cause},rows),title=typeof b.title==='string' && b.title?b.title:'',count=Number.isInteger(b.count)?b.count:null;
  const quoted=fallback=>row?rowName(row):fallback,cap=text=>text?text[0].toUpperCase()+text.slice(1):text;
  const when=(x,act='',tip='')=>({text:`It runs when ${x} finishes.${act?' '+act:''}`,tip,running:`${cap(x)} is running`});
  const blocked=(clause,act='')=>({text:`It can't run while ${clause}.${act?' '+act:''}`,tip:'',running:cap(clause)});
  const resume='Press Resume audiobook jobs.',free={text:'It runs when the app is free.',tip:'',running:'The app is working on another action'};
  switch(cause){
    case 'own_conversion':return when("this book's conversion");
    case 'own_cleanup':return when("this book's cleanup");
    case 'conversion':return when(quoted(`Converting: ${title || 'a book'}`));
    case 'conversion_queue':return when(`the whole conversion queue (${plural(count ?? 0,'book','books')})`,'','Cleanup never runs beside a conversion, so it waits for every queued book.');
    case 'queue_paused':return blocked(`the conversion queue is paused (${plural(count ?? 0,'book','books')} waiting)`,resume);
    case 'cleanup_running':return when(quoted(`Removing originals: ${title || 'a book'}`));
    case 'cleanup_waiting':return {text:`It runs after the cleanup of ${title || 'another book'}, which goes first.`,tip:'',running:`The cleanup of ${title || 'another book'} goes first`};
    case 'cleanup_paused':return blocked(`the cleanup of ${title || 'another book'} is paused`,resume);
    case 'checking':return when(row?rowName(row):'the book checks');
    case 'action':{const running=queueState.running;return when(quoted(`${queueWord(running?.action)}: ${title || running?.title || 'a book'}`));}
    case 'source_check':return when('Checking source folders');
    case 'retry_run':{const name=row?workLabel(row):'Retrying all books';return {text:`It runs when ${name} finishes${count!==null?` (${plural(count,'book','books')} left)`:''}.`,tip:'',running:`${name} is running`};}
    case 'approve_run':return when('Approving selected books');
    case 'book':return {text:"It runs when this book's processing finishes.",tip:'',running:'This book is being processed'};
    case 'scan':return when('the library scan','Stop scanning to run it sooner.');
    case 'automatic':return state?.automatic_processing?.phase==='waiting'?blocked('automatic processing waits between tries','Press Stop automatic processing to run it now.')
      :{text:'It runs when automatic processing stops. Press Stop automatic processing to run it now.',tip:'',running:'Automatic processing is running'};
    case 'loading':return {text:'It runs when Books Arranger finishes loading.',tip:'',running:'Books Arranger is still loading'};
    case 'page':return when(title || 'the current press');  // a press this page holds back (laterLine)
  }
  return free;  // unknown, operation: a failed read or an unnamed press, never a known cause
}
let candidateFailure=null;
async function candidateRequest(route,extra={},options={}){candidateFailure=null;if(busy || ended || selectedRow?.kind!=='candidate')return;const original=selectedRow,library=selectedLibrary;busy=true;controls();try{const result=await request(route,{library,id:original.id,revision:original.revision,...extra});if(selectedRow?.id===original.id && selectedLibrary===library && result.row){const updated={...result.row,path:result.row.id,kind:'candidate',library};if(dirty)reviewRow=updated;select(updated,false);}lastKey=null;await refresh(true);return result;}catch(error){candidateFailure=error;if(!options.quiet)message(error.message);}finally{busy=false;controls();}}
let metadataChoiceState=null;
function metadataChoiceValues(){const values={};for(const name of fields)values[name]=form.elements.namedItem(name)?.value || '';for(const name of ['multi_author','anthology','light_novel'])values[name]=!!form.elements.namedItem(name)?.checked;return values;}
function metadataChoiceFieldLabel(field){return ({title:'Title',canonical_author:'Author',original_language:'Original language',series:'Cycle',number:'Number in cycle',universe:'Universe',genre:'Genre',topic:'Topic',narrator:'Reader / narrator'})[field] || field.replaceAll('_',' ');}
function metadataChoiceDirtyReason(){
  const saved=metadataChoiceState;if(!saved)return '';
  if(saved.snapshot.signature!==selectedRow?.metadata_questions?.signature)return 'The evidence changed. Your unsaved choices are kept. Review this book again before saving.';
  if(!dirty)return '';
  if(saved.blockedDirty)return 'Save your edits before choosing a result.';
  const allowed=new Set();for(const question of saved.snapshot.questions || [])if(saved.answers[question.id]?.mode==='corrected')for(const field of question.type==='work_profile'?(question.profile_fields || ['title','canonical_author','original_language','series','number','universe']):[question.field])allowed.add(field);
  const values=metadataChoiceValues();if(!allowed.size || Object.keys(values).some(field=>values[field]!==saved.baseline[field] && !allowed.has(field)) || coverId!==saved.cover)return 'Save your edits before choosing a result.';
  return '';
}
function updateMetadataChoiceControls(){
  const saved=metadataChoiceState;if(!saved || $('metadata-questions').hidden)return;
  const reason=metadataChoiceDirtyReason(),button=$('save-metadata-choices');button.disabled=!!(reason || ended || recoveryDisconnected);
  button.textContent=saved.pending?'Saving…':'Save choices';button.title=saved.pending?'Recording this book\'s decision…':reason || 'Save these metadata choices for this book.';
  if(saved.pending)button.setAttribute('aria-disabled','true');else button.removeAttribute('aria-disabled');
  const line=saved.pending && choiceSave?choiceSave.text || 'Saving…':[saved.error,reason || saved.status || ''].filter(Boolean).join(' ');
  if($('metadata-question-status').textContent!==line)$('metadata-question-status').textContent=line;
}
function renderMetadataQuestions(row,reset=false){
  const section=$('metadata-questions'),snapshot=row.metadata_questions;
  if(row.kind!=='candidate' || !snapshot?.questions?.length){section.hidden=true;metadataChoiceState=null;return;}
  section.hidden=false;$('resolve-metadata-question').setAttribute('aria-label','Resolve metadata: '+(row.title_clue || row.id));
  const key=JSON.stringify([row.id,row.fingerprint,snapshot.signature,snapshot.questions.map(question=>[question.id,question.decision,question.renewed])]);
  if(!reset && metadataChoiceState?.id===row.id && metadataChoiceState.fingerprint===row.fingerprint && metadataChoiceState.edited){metadataChoiceState.revision=row.revision;updateMetadataChoiceControls();return;}
  if(metadataChoiceState?.key===key){metadataChoiceState.revision=row.revision;updateMetadataChoiceControls();return;}
  metadataChoiceState={id:row.id,revision:row.revision,fingerprint:row.fingerprint,key,snapshot,answers:{},baseline:metadataChoiceValues(),cover:row.review_context?.cover_id || row.selected_cover?.id || null,blockedDirty:dirty,
    pending:false,status:snapshot.questions.some(question=>question.renewed)?'Sources disagree — choose again.':snapshot.unresolved_count?`Metadata choice needed for ${row.title_clue || 'this book'}.`:'Chosen by you. Review the metadata to continue.'};
  const saved=metadataChoiceState,container=$('metadata-question-fields');container.replaceChildren();
  for(const question of snapshot.questions){
    const fieldset=node('fieldset'),legend=node('legend',question.label),help=node('p','Choose a result for this evidence snapshot. Other sources remain available.','field-help');help.id='metadata-question-help-'+question.id;fieldset.append(legend,help);fieldset.setAttribute('aria-describedby',help.id);
    const grid=node('div','','metadata-choice-grid');fieldset.append(grid);
    function radio(value,text,tooltip){
      const label=node('label','','metadata-choice-label'),input=node('input');input.type='radio';input.name='metadata-question-'+question.id;input.value=value;input.title=tooltip;input.setAttribute('aria-describedby',help.id);
      input.addEventListener('input',event=>event.stopPropagation());label.append(input,node('span',text));grid.append(label);return {input,label};
    }
    const prior=question.decision; saved.answers[question.id]=prior?{mode:prior.mode,option_id:prior.option_id}:{mode:'unresolved'};
    for(const option of question.options || []){
      const values=Object.entries(option.values || {}).map(([field,value])=>`${metadataChoiceFieldLabel(field)}: ${value || 'Not supplied'}`).join(' · '),names=(option.sources || []).map(source=>source.provider).join(', ');
      const item=radio(option.id,values+' — '+names,'Use this result for this conflict after saving your choices.');item.input.checked=prior?.mode==='provider' && prior.option_id===option.id;
      item.input.addEventListener('change',()=>{if(!item.input.checked)return;saved.edited=true;saved.answers[question.id]={mode:'provider',option_id:option.id};updateMetadataChoiceControls();});
      const card=node('section'),details=node('details'),summary=node('summary','View source evidence');card.append(item.label);details.append(summary);
      for(const source of option.sources || []){
        details.append(node('p',`${source.provider} · Record ${source.id || 'not supplied'} · Retrieved ${source.retrieved_utc || 'time not supplied'}`));
        if(source.public_url){const link=sourceLink(source.public_url,'Source record: '+source.provider+' — '+values);link.title='Open the source record for this result.';details.append(link);}
        for(const reference of source.source_links || []){const link=sourceLink(reference.url,'Source record: '+reference.provider+' — '+values);link.title='Open the source record for this result.';details.append(link);}
        details.append(node('pre',JSON.stringify(source.evidence || {},null,2)));
      }
      card.append(details);grid.append(card);
    }
    for(const source of question.not_supplied || [])fieldset.append(node('p',`Not supplied — ${source.provider} · ${source.id || 'Record ID not supplied'}`));
    const corrected=radio('corrected','Enter a corrected value','Enter your own value and save it with this conflict decision.');corrected.input.checked=prior?.mode==='corrected';
    corrected.input.addEventListener('change',()=>{if(!corrected.input.checked)return;saved.edited=true;saved.answers[question.id]={mode:'corrected'};$('manual-review').open=true;const control=form.elements.namedItem(question.type==='work_profile'?'title':question.field);if(control){control.title='Enter the value you want this book to use.';control.scrollIntoView?.({block:'center',behavior:'auto'});control.focus?.({preventScroll:true});}updateMetadataChoiceControls();});
    const unresolved=radio('unresolved','Keep unresolved','Leave this conflict open and keep this book out of automatic conversion.');unresolved.input.checked=!prior || prior.mode==='unresolved';
    unresolved.input.addEventListener('change',()=>{if(unresolved.input.checked){saved.edited=true;saved.answers[question.id]={mode:'unresolved'};updateMetadataChoiceControls();}});
    if(question.previous_decision){const decision=node('details'),summary=node('summary','View decision');summary.title='Show the sources compared and your saved choice.';decision.append(summary,node('p',question.resolved?'Chosen by you':'Earlier choice; current evidence needs review'),node('pre',JSON.stringify(question.previous_decision,null,2)));fieldset.append(decision);}
    container.append(fieldset);
  }
  // No focus/scroll action on a background render, including newly found conflicts.
  updateMetadataChoiceControls();
}
$('resolve-metadata-question').addEventListener('click',()=>{$('manual-review').open=true;$('metadata-questions-heading').scrollIntoView?.({block:'center',behavior:'auto'});$('metadata-questions-heading').focus?.({preventScroll:true});});
$('save-metadata-choices').addEventListener('click',async()=>{
  const saved=metadataChoiceState;if(!saved || saved.pending || ended || metadataChoiceDirtyReason())return;
  const choices=saved.snapshot.questions.map(question=>{const answer=saved.answers[question.id] || {mode:'unresolved'},choice={question_id:question.id,...answer};if(answer.mode==='corrected'){choice.values={};for(const field of question.type==='work_profile'?(question.profile_fields || ['title','canonical_author','original_language','series','number','universe']):[question.field])choice.values[field]=form.elements.namedItem(field)?.value.trim() || '';}return choice;});
  const original=selectedRow,seq=editSeq,answers=decisionPacked(saved.answers),values=decisionPacked(metadataChoiceValues()),flight={at:Date.now()};saved.pending=true;saved.error='';saved.status='';choiceSave=flight;controls();updateMetadataChoiceControls();
  try{
    const result=await bookDecision({...original,id:saved.id,revision:saved.revision},'metadata_choices',{signature:saved.snapshot.signature,choices,manual_note:keptNote(original)});
    const current=sameDecisionRow(selectedRow,original) && metadataChoiceState===saved && editSeq===seq && decisionPacked(saved.answers)===answers && decisionPacked(metadataChoiceValues())===values;
    if(metadataChoiceState===saved){saved.edited=!current;saved.status='Choices saved.'+(current?'':' Your newer choices are not saved yet.')+(result.decision.state==='needs_review' && result.decision.reason?' '+result.decision.reason:'');if(!result.row)decisionFeedback(original,'metadata_choices',saved.status);if(current)restoreDecisionPanel(selectedRow,selectedLibrary);}
    if(selectedRow?.id===saved.id && result.row && current){
      if(trackDraft?.id===saved.id && trackDraft.revision===saved.revision)trackDraft.revision=result.row.revision;
      dirty=false;manualMetadataTouched=false;syncManualDraft();
      for(const field of fields)if(form.elements.namedItem(field)!==document.activeElement)form.elements.namedItem(field).value=result.row.review?.[field] || (field==='original_language'?'Unknown':'');
      select({...result.row,path:result.row.id,kind:'candidate',library:selectedLibrary},false);
      if(metadataChoiceState?.id===saved.id)metadataChoiceState.status=choices.every(choice=>choice.mode==='unresolved')?'Left unresolved. This book stays held.':result.unresolved_count?`Choices saved. ${result.unresolved_count} conflicts remain.`:'Choices saved. Review the metadata to continue.';
    }
  }catch(error){
    if(sameDecisionRow(selectedRow,original) && error.httpStatus===409 && error.body?.row)renderMetadataQuestions({...error.body.row,kind:'candidate'},false);
    if(metadataChoiceState===saved)metadataChoiceState.error=error.decisionUnknown?error.message:'Choices not saved: '+error.message;
  }finally{saved.pending=false;if(choiceSave===flight)choiceSave=null;controls();updateMetadataChoiceControls();}
});
function renderMergeCandidate(row,reset){const candidate=row.kind==='candidate';renderMetadataQuestions(row,reset);for(const id of ['metadata-lookup','metadata-evidence','track-review','audiobook-output','create-audiobook'])$(id).hidden=!candidate;if(!candidate)return;
  const renderKey=JSON.stringify([row.id,row.revision,row.review_context,row.matching,row.cover_choices,row.creation,row.cleanup,row.audiobook_ready,row.metadata_facts,row.duplicate_review,row.manual_metadata_sources,row.metadata_holds,dirty,trackDirty,coverId]);
  if(!reset && renderKey===mergeRenderKey)return;mergeRenderKey=$('manual-review').contains?.(document.activeElement)?null:renderKey;
  // Keep metadata and track editing inside the optional manual disclosure.
  if($('candidate-details').parentElement!==$('manual-review') || $('candidate-details').nextElementSibling!==$('track-review'))$('manual-review').insertBefore($('candidate-details'),$('track-review'));
  const context=row.review_context || {},creation=row.creation || {},matching=row.matching || {};
  if(!dirty){++routingPreviewSequence;$('routing-preview-label').textContent='Output folder';$('routing-preview-path').textContent=creation.destination || row.preview?.reason || '';}
  const metadataHolds=row.metadata_holds || [],questionsPending=(row.metadata_questions?.unresolved_count || 0)>0;const metadataRemedy=questionsPending?'Resolve metadata question':namesHold(row)?'Edit names':'Edit metadata';$('edit-held-metadata').hidden=!metadataHolds.length && !questionsPending;$('edit-held-metadata').textContent=metadataRemedy;$('edit-held-metadata').setAttribute('aria-label',metadataRemedy+': '+(row.title_clue || row.id));$('metadata-hold-fields').hidden=!metadataHolds.length && !questionsPending;$('metadata-hold-fields').textContent=questionsPending?'Choose which recorded values this book should use. Your answer saves a draft for review.':metadataHolds.map(item=>item.reason).join(' · ');
  if(reset || (!dirty && !$('manual-review').contains?.(document.activeElement))){proposalId=context.proposal_id || null;coverId=context.cover_id || row.selected_cover?.id || null;}
  if(reset || (!trackDirty && !(trackDraft?.retainedDecision?.fingerprint===row.fingerprint && trackDraft.retainedDecision.revision===row.revision) && !$('track-review').contains?.(document.activeElement) && !$('candidate-details').contains?.(document.activeElement))){trackDraft={id:row.id,revision:row.revision,order:row.track_order || row.members.map(member=>member.member_key || member.path),included:row.included || row.members.map(member=>member.member_key || member.path)};trackDirty=false;$('source-coverage').checked=!!context.source_coverage_confirmed;$('playback-order').checked=!!context.order_confirmed;const chapterDefault=context.chapters_choice_saved===false && creation.chapters_default===true && creation.chapters_available===true && !creation.job && !/queued|creating|checking|created|completed/i.test(creation.status || '');$('add-chapters').checked=chapterDefault || !!context.chapters;if(chapterDefault)trackDirty=true;}
  const actor=actorValue=>actorValue==='assistant'?'Assistant review':actorValue==='user'?'User review':'Needs review';
  $('candidate-facts').textContent=`Metadata: ${actor(context.metadata_actor)} · ${context.source_coverage_confirmed?'Source files reviewed: '+actor(context.track_actor):'Source files need review'} · Playback order: ${context.order_confirmed?actor(context.track_actor):'Needs review'} · Recording completeness unknown`;
  $('matching-status').textContent=matching.error || (matching.conflicts?.length?`${matching.conflicts.length} metadata disagreements need review.`:null) || (matching.state==='finding' || matching.state==='pending'?'Finding metadata…':matching.proposals?.length?'Original work matches; recording unverified':matching.state==='completed'?'No reliable match found. Review the title and author, then try again.':'Find possible identities or enter verified metadata manually.');
  const proposalKey=JSON.stringify([row.id,matching]);if(proposalKey!==proposalRenderKey && !$('metadata-proposals').contains?.(document.activeElement)){proposalRenderKey=proposalKey;$('metadata-proposals').replaceChildren();for(const proposal of matching.proposals || []){const panel=node('section','','proposal'),authors=Array.isArray(proposal.authors)?proposal.authors.join('; '):proposal.authors || '';panel.append(node('p',`${proposal.title || 'Unknown title'} · ${authors || 'Author unknown'}`),node('p',[proposal.original_language,proposal.series,proposal.number,'Original work match; recording unverified'].filter(Boolean).join(' · ')),proposal.manual_source?node('p','Entered by you · '+(proposal.per_field_evidence?.saved_utc || '')):sourceLink(proposal.public_url,`${proposal.provider || 'Source'}: ${proposal.title || 'book identity'}`));const evidence=node('details');evidence.append(node('summary','View evidence'),node('pre',JSON.stringify(proposal.per_field_evidence || {},null,2)));panel.append(evidence);const use=node('button','Use as proposal');use.type='button';use.title='Fill draft metadata from this match. Review the fields before approving.';use.disabled=ended;use.addEventListener('click',()=>{if(busy || ended)return;if(!dirty)reviewRow=selectedRow;proposalId=proposal.id;const named=!namesLocked();if(named && proposal.title)form.elements.namedItem('title').value=proposal.title;if(authors)form.elements.namedItem('canonical_author').value=authors;if(proposal.original_language && !['unknown','und'].includes(proposal.original_language.toLowerCase())){const lang=proposal.original_language.toLowerCase();form.elements.namedItem('original_language').value=['russian','ru','rus'].includes(lang)?'Russian':'Other';}if(named && proposal.universe)form.elements.namedItem('universe').value=proposal.universe;if(named && proposal.series)form.elements.namedItem('series').value=proposal.series;if(named && proposal.number!==null && proposal.number!==undefined)form.elements.namedItem('number').value=String(proposal.number);dirty=true;noteOnlyDirty=false;manualMetadataTouched=true;syncManualDraft();$('review-note').textContent='Proposal copied to draft. Review its sourced fields before saving.';controls();});panel.append(use);$('metadata-proposals').append(panel);}}
  renderMembers(row);renderCovers(row);
  $('chapters-control').hidden=!creation.chapters_available;$('add-chapters').disabled=!creation.chapters_available || busy;$('chapters-help').textContent=creation.chapters_available?"Preserves source track names when available. Unnamed tracks use Track 01, Track 02, and so on. These markers may differ from the book's written chapters.":creation.chapters_description || 'Chapter boundaries unavailable.';
  $('output-status').textContent=candidateStatus(row);$('output-path').textContent=creation.destination || 'No reviewed destination yet.';
  $('output-summary').textContent=[creation.format || 'M4B audiobook',`Included files: ${trackDraft.included.length}`,`Duration: ${typeof creation.duration_seconds==='number'?creation.duration_seconds.toFixed(2)+' s':'Total duration incomplete'}`,`Title: ${row.review?.title || 'Needs review'}`,`Artist: ${row.review?.canonical_author || 'Needs author review'}`,`Series: ${row.metadata_facts?.series_state==='omitted_unknown'?'Not established':row.review?.series || 'Series not established'}${row.metadata_facts?.series_state==='omitted_unknown'?'':row.review?.number?' / '+row.review.number:''}`,`Reader / comments: ${row.tag_preview?.narrator || row.review?.narrator || 'Unknown optional narrator'}`,`Comments: ${JSON.stringify(row.tag_preview?.comment_fields || [])}`,`Cover: ${provenanceFacts(row).Cover || row.selected_cover?.source_label || 'Artwork not established'}`,chapterSummary(row),...Object.entries({...provenanceFacts(row),...recordingFacts(row)}).filter(([label])=>!['Series','Cover'].includes(label)).map(([label,value])=>label+': '+value),...cleanupFacts(row)].join('\n');
  const cleanupPolicy=creation.cleanup_policy?.enabled===true,recordedRemoval=verifiedCount(row.cleanup?.removed)>0;$('output-policy-notice').textContent=recordedRemoval && !cleanupPolicy?(row.cleanup.status || 'Source cleanup needs attention: review the saved removal progress.'):cleanupPolicy?'Creates one audiobook, verifies it, then removes the included originals and their backup copies.':'Creates one new audiobook. Your source files stay in place.';$('create-audiobook').title=cleanupPolicy?'Create and verify this audiobook, then remove its included originals and their backup copies.':'Create and check one M4B from this reviewed book. Keep the source files.';
  $('output-reasons').textContent=[...(creation.reasons || []),dirty?'Save metadata edits before creating.':'',trackDirty?'Save track review before creating.':''].filter(Boolean).join(' · ');$('output-device').textContent=creation.device || 'Apple Books sync not checked';
}
function verifiedCount(value){return Number.isSafeInteger(value) && value>=0?value:null;}
function folderCleanupFacts(row){
  const folder=row.creation?.job?.folder_cleanup;if(!folder || typeof folder!=='object')return [];
  const facts=[],boundary={'Source library folder is kept':'it is a library folder','Top-level source folder is kept':'it is directly inside a library folder'};
  for(const item of Array.isArray(folder.protected)?folder.protected:[]){if(typeof item.path!=='string')continue;const reason=boundary[item.reason] || item.reason;if(reason)facts.push(`Source folder retained — ${reason}. ${item.path}`);}
  for(const item of Array.isArray(folder.retained_details)?folder.retained_details:[]){
    if(typeof item.path!=='string' || typeof item.reason!=='string')continue;
    const audio='Audio files remain in the folder; retained: ',reason=item.reason.startsWith(audio)?'audio may remain in '+item.reason.slice(audio.length):lowerFirst(item.reason);
    facts.push(`Source folder retained — ${reason.replace(/\.?$/,'.')} ${item.path}`);
  }
  if(folder.retryable===true){const next=retryDate(folder.retry_at);facts.push('Cleanup waiting — '+(folder.reason || 'the source folder cannot be checked yet').replace(/\.?$/,'.')+' The app will retry automatically.'+(next?' Next retry: '+next:''));}
  if(verifiedCount(folder.absent_after_intent)>0)facts.push('Removal outcome not confirmed: '+folder.absent_after_intent+' source folders.');
  return facts;
}
function cleanupFacts(row){const creation=row.creation || {},policy=creation.cleanup_policy || {},receipt=row.cleanup || {},removed=verifiedCount(receipt.removed),total=verifiedCount(receipt.total),progress=removed!==null && total!==null?`${removed} of ${total} removed`:null;const state=typeof receipt.state==='string'?receipt.state.toLowerCase().replaceAll('_',' '):'';let status=typeof receipt.status==='string'?receipt.status:'';if(receipt.state==='completed' && receipt.recovery?.state==='retained')status='Originals removed; deleting recovery copies';if(!status){const states={'waiting':'Waiting for output checks','pending':'Waiting for output checks','checking':'Checking temporary recovery copies','checking recovery':'Checking temporary recovery copies','preparing':'Checking temporary recovery copies','removing':removed!==null && total!==null?`Removing originals: ${removed} of ${total}`:'Removing originals','pausing':'Pausing source cleanup','paused':progress?`Source cleanup paused: ${progress}`:'Source cleanup paused','completed':receipt.temporary_cleanup==='completed'?'Originals removed; verified temporary recovery and working copies removed':'Originals removed; temporary file cleanup pending','needs attention':'Source cleanup needs attention','failed':'Source cleanup needs attention'};status=states[state] || (removed>0?'Source cleanup needs attention':policy.enabled===true?'Waiting for output checks':'Originals retained');}const facts=[`Audiobook output: ${candidateStatus(row)}`,`Source cleanup: ${policy.enabled===true?'remove originals and their backup copies after audiobook verification':'originals retained'}`];if(removed>0 && policy.enabled!==true)facts[1]='Source cleanup: '+status;else if(receipt.state || receipt.status || policy.enabled===true)facts.push('Source cleanup status: '+status);if(queuedFor(row,'cleanup'))facts.push(queueHint(row));/* 0.30.0: a queued Retry cleanup, in the row's words */if(progress && !status.includes(progress) && !status.includes(`${removed} of ${total}`))facts.push(progress);if(receipt.reason && !status.includes(receipt.reason))facts.push('Source cleanup needs attention: '+receipt.reason);if(receipt.recovery)facts.push('Recovery copies: '+recoveryStatus(receipt.recovery));const location=receipt.recovery?null:(receipt.recovery_location || policy.recovery_root);if(!receipt.recovery && receipt.temporary_cleanup==='completed')facts.push('Temporary recovery files: removed');else if(location && receipt.recovery_bytes!==0)facts.push('Temporary recovery storage: '+location);const bytes=verifiedCount(receipt.bytes_removed),recovery=verifiedCount(receipt.recovery_bytes);if(removed>0 && bytes!==null)facts.push(`Removed from Z: ${bytes.toLocaleString('en-US')} bytes`);if(!receipt.recovery && recovery!==null && recovery>0)facts.push(`Temporary recovery storage on C: ${recovery.toLocaleString('en-US')} bytes`);const evidence=verifiedCount(receipt.preserved_evidence_count);if(evidence>0)facts.push(`Unverified legacy evidence retained: ${evidence.toLocaleString('en-US')} files`);const remaining=verifiedCount(receipt.remaining);if(remaining!==null)facts.push('Originals remaining: '+remaining);return facts.concat(folderCleanupFacts(row));}
function chapterSummary(row){if(row.creation?.job)return row.creation.chapters_description || 'Chapter markers: see saved job plan';return $('add-chapters').checked && row.creation?.chapters_available?`Chapter markers: ${trackDraft.included.length} — one per included source track`:'Chapter markers: none';}
function updateChapterSummary(){if(!trackDraft || selectedRow?.kind!=='candidate')return;$('output-summary').textContent=$('output-summary').textContent.replace(/^Chapter markers:.*$/m,chapterSummary(selectedRow));}
function plannedChapter(member,key){if(!$('add-chapters').checked)return 'Chapter markers disabled';if(!trackDraft.included.includes(key))return 'Excluded from output — no chapter marker';if(member.chapter_name_source==='source' && member.chapter_name)return 'Source chapter name: '+member.chapter_name;const position=trackDraft.order.filter(id=>trackDraft.included.includes(id)).indexOf(key)+1;const number=Number.isInteger(member.chapter_number) && member.chapter_number>=0?member.chapter_number:position;return 'Generated chapter label: Track '+String(number).padStart(Math.max(2,String(trackDraft.included.length).length),'0');}
function renderMembers(row,force=false){if(!force && $('candidate-members').contains?.(document.activeElement))return;const focused=document.activeElement?.dataset?.memberFocus;const memberKey=JSON.stringify([row.id,row.members,row.metadata_facts,trackDraft.order,trackDraft.included,$('add-chapters').checked]);if(memberKey===memberRenderKey)return;memberRenderKey=memberKey;$('candidate-members').replaceChildren();const map=new Map(row.members.map(member=>[member.member_key || member.path,member])),order=trackDraft.order;const header=$('candidate-members').parentElement.querySelector('thead tr');header.replaceChildren();for(const label of ['Include','Proposed order','Track title / filename','Source disc / track number','Duration','Order evidence'])header.append(node('th',label));for(let index=0;index<order.length;index++){const key=order[index],member=map.get(key);if(!member)continue;const tr=node('tr'),inc=node('input');inc.type='checkbox';inc.dataset.memberFocus=key+':include';inc.checked=trackDraft.included.includes(key);inc.title='Include this source file in the output audiobook. Excluded files stay untouched.';inc.setAttribute('aria-label','Include '+member.path);inc.setAttribute('aria-describedby','track-save-help');inc.disabled=ended;inc.addEventListener('change',()=>{if(busy || ended){inc.checked=trackDraft.included.includes(key);return;}trackDraft.included=inc.checked?[...trackDraft.included,key]:trackDraft.included.filter(item=>item!==key);tracksChanged();renderMembers(row,true);});const label=node('label','','check');label.append(inc,node('span',inc.checked?'Included':'Excluded from output'));const include=node('td');include.append(label);tr.append(include);const movement=node('td');movement.append(node('p',String(index+1)));const buttons=node('div','','member-actions');for(const [delta,text] of [[-1,'Move up'],[1,'Move down']]){const button=node('button',text,'quiet');button.type='button';button.dataset.memberFocus=key+':'+delta;button.title=`${text}: ${member.path}`;button.setAttribute('aria-label',`${text}: ${member.path}`);button.setAttribute('aria-describedby','order-help');button.disabled=ended || index+delta<0 || index+delta>=order.length;button.addEventListener('click',()=>{if(busy || ended)return;[order[index],order[index+delta]]=[order[index+delta],order[index]];tracksChanged();renderMembers(row,true);});buttons.append(button);}movement.append(buttons);tr.append(movement);for(const value of [`${member.track_title || ''}\n${member.path}${member.missing?'\nNot found':''}\n${plannedChapter(member,key)}${memberComponents(member,row).length?'\n'+memberComponents(member,row).join('\n'):''}`, `${member.source_disc || 'Unknown'} / ${member.source_track || 'Unknown'}`,typeof member.duration==='number'?`${member.duration.toFixed(2)} s`:'Unknown',member.order_evidence || 'Unknown'])tr.append(node('td',value));$('candidate-members').append(tr);}if(focused){const target=[...$('candidate-members').querySelectorAll('[data-member-focus]')].find(element=>element.dataset.memberFocus===focused && !element.disabled);target?.focus({preventScroll:true});}const included=row.members.filter(member=>trackDraft.included.includes(member.member_key || member.path)),known=included.every(member=>typeof member.duration==='number');$('member-count').textContent=`Included audio files — ${included.length} · ${known?included.reduce((sum,member)=>sum+member.duration,0).toFixed(2)+' s':'Total duration incomplete'}`;}
function tracksChanged(){panelDiscarded=null;trackDirty=true;manualTrackTouched=true;syncManualDraft();updateChapterSummary();$('source-coverage').checked=false;$('playback-order').checked=false;controls();$('output-reasons').textContent='Save the changed source selection and playback order. Review confirmations were reset.';}
async function renderCovers(row){const coverKey=JSON.stringify([row.id,row.cover_choices,coverId]);if(coverKey===coverRenderKey || $('selected-cover').contains?.(document.activeElement) || $('cover-choices').contains?.(document.activeElement))return;coverRenderKey=coverKey;const seq=++coverSequence;for(const url of coverObjects)URL.revokeObjectURL(url);coverObjects.length=0;$('selected-cover').replaceChildren();$('cover-choices').replaceChildren();for(const cover of row.cover_choices || []){const panel=node('section','','cover-choice');panel.append(node('p',`${cover.source_label || 'Artwork'} · ${cover.evidence_kind || 'Local artwork — edition unverified'}`));if(cover.source_url)panel.append(sourceLink(cover.source_url,`Cover source: ${cover.source_label || 'Artwork'}`));const image=node('img');image.alt=`Cover: ${row.review?.title || row.title_clue}`;image.hidden=true;panel.append(image);const imageState=node('p','Loading cover…');panel.append(imageState);const use=node('button','Use this cover','quiet');use.type='button';use.title='Select this image as the single cover in the output audiobook.';use.setAttribute('aria-describedby','cover-help');use.disabled=ended;use.addEventListener('click',()=>{if(busy || ended)return;if(!dirty)reviewRow=selectedRow;coverId=cover.id;dirty=true;noteOnlyDirty=false;manualMetadataTouched=true;syncManualDraft();$('review-note').textContent='Cover selection is an unsaved draft.';renderCovers(row);controls();});panel.append(use);(cover.id===coverId?$('selected-cover'):$('cover-choices')).append(panel);if(!cover.thumbnail_url){imageState.textContent='Cover image unavailable';continue;}try{const url=new URL(cover.thumbnail_url,location.origin);if(url.origin!==location.origin)throw Error('Invalid local thumbnail route');const response=await fetch(url.href,{headers:{'X-Books-Token':token},credentials:'same-origin',cache:'no-store'});if(!response.ok)throw Error('Cover image unavailable');const blob=await response.blob();if(seq!==coverSequence)return;const object=URL.createObjectURL(blob);coverObjects.push(object);image.src=object;image.hidden=false;imageState.textContent='';}catch(error){if(seq===coverSequence)imageState.textContent=error.message || 'Cover image unavailable';}}if(!coverId)$('selected-cover').append(node('p',row.metadata_facts?.cover?.kind==='absent'?'No artwork available; the saved policy permits processing without artwork.':'Artwork not selected. Artwork alone does not establish recording identity.'));}
$('select-page').addEventListener('change',()=>{const on=$('select-page').checked;for(const row of on?pageSelectable():rows.filter(item=>item.kind==='candidate')){if(on)selectedBooks.set(row.id,row.revision);else selectedBooks.delete(row.id);}renderRows();});
$('find-metadata').addEventListener('click',later('toolbar:find-metadata','find_metadata',()=>candidateRequest('/api/candidate/match')));
$('edit-held-metadata').addEventListener('click',()=>{if(!selectedRow || ended)return;if(!selectedRow.metadata_questions?.unresolved_count && namesHold(selectedRow))return panelEditNames();if(selectedRow.metadata_questions?.unresolved_count){$('manual-review').open=true;const heading=$('metadata-questions-heading');heading.scrollIntoView?.({block:'center',behavior:'auto'});heading.focus?.({preventScroll:true});return;}$('manual-review').open=true;const field=(selectedRow.metadata_holds || []).flatMap(item=>item.fields || [])[0] || 'title';const control=form.elements.namedItem(field) || form.elements.namedItem('title');control?.scrollIntoView?.({block:'center',behavior:'auto'});control?.focus?.({preventScroll:true});});
$('check-metadata').addEventListener('click',later('toolbar:check-metadata','check_metadata',()=>{if(dirty || busy || ended)return;$('matching-status').textContent='Checking metadata…';return candidateRequest('/api/candidate/match');}));
$('find-covers').addEventListener('click',later('toolbar:find-covers','find_covers',()=>candidateRequest('/api/candidate/covers')));
$('save-tracks').addEventListener('click',async()=>{if(!trackDraft || trackSave || !selectedRow)return;const row=selectedRow,draft=JSON.parse(JSON.stringify(trackDraft)),flight={at:Date.now()},flags={source_coverage_confirmed:$('source-coverage').checked,order_confirmed:$('playback-order').checked,chapters:$('add-chapters').checked};trackSave=flight;trackSaveLine();let text='';try{const answer=await bookDecision({...row,revision:draft.revision},'tracks',{order:draft.order,included:draft.included,...flags,evidence_note:''});if(sameDecisionRow(selectedRow,row) && decisionPacked(trackDraft)===decisionPacked(draft) && flags.source_coverage_confirmed===$('source-coverage').checked && flags.order_confirmed===$('playback-order').checked && flags.chapters===$('add-chapters').checked){if(answer.row?.id===row.id){trackDraft.revision=answer.row.revision;select({...answer.row,path:answer.row.id,kind:'candidate',library:selectedLibrary},false);}trackDirty=false;manualTrackTouched=false;trackDraft.retainedDecision={fingerprint:row.fingerprint,revision:row.revision};syncManualDraft();}if(selectedRow?.id===row.id)restoreDecisionPanel(selectedRow,selectedLibrary);text='Track review saved.'+(trackDirty?' Your newer edits are not saved yet.':'')+(answer.decision.state==='needs_review'&&answer.decision.reason?' '+answer.decision.reason:'');}catch(error){text=error.decisionUnknown?error.message:'Track review not saved: '+error.message;}finally{if(trackSave===flight)trackSave=null;if(selectedRow?.id===row.id)trackSaveLine(text);controls();}});
function trackSaveLine(text){const line=$('track-save-status'),button=$('save-tracks');if(!line)return;const value=trackSave?trackSave.text || 'Saving…':text ?? line.textContent;if(line.textContent!==value)line.textContent=value;if(button && trackSave){button.textContent='Saving…';button.title='Recording this book\'s decision…';button.setAttribute('aria-disabled','true');}else if(button){button.textContent='Save track review';button.removeAttribute('aria-disabled');}}
for(const id of ['source-coverage','playback-order','add-chapters'])$(id).addEventListener('change',()=>{trackDirty=true;manualTrackTouched=true;syncManualDraft();updateChapterSummary();if(id==='add-chapters' && selectedRow?.kind==='candidate')renderMembers(selectedRow);controls();});
$('create-audiobook').addEventListener('click',later('toolbar:create-audiobook','create',()=>{if(!dirty && !trackDirty && selectedRow?.creation?.can_create)candidateRequest('/api/audiobook/create');}));
$('queue-books').addEventListener('click',later('toolbar:queue-books','queue_books',async()=>{const chosen=rows.filter(row=>row.kind==='candidate' && selectedBooks.has(row.id));const ready=chosen.filter(row=>readyForQueue(row));const blocked=chosen.filter(row=>!ready.includes(row));if(!ready.length)return;if(busy || ended)return;busy=true;controls();try{const result=await request('/api/audiobook/queue',{library:'Audiobooks',candidates:ready.map(row=>({id:row.id,revision:row.revision}))});await refresh(true);message([`${ready.length} reviewed candidate(s) requested for queue.`,...blocked.map(row=>`${row.title_clue}: ${(row.creation?.reasons || ['Needs review or candidate changed']).join('; ')}`)].join('\n'));if(result.excluded?.length)message($('message').textContent+'\n'+result.excluded.map(item=>item.reason || 'Candidate needs review').join('\n'));}catch(error){message(error.message);}finally{busy=false;controls();}}));
$('pause-jobs').addEventListener('click',()=>{if(!$('pause-jobs').disabled)return action('/api/audiobook/pause',{});});{const resume=later('toolbar:resume-jobs','resume',()=>action('/api/audiobook/resume',{}));$('resume-jobs').addEventListener('click',event=>{if($('resume-jobs').disabled)return;return (state?.audiobook_jobs?.start_waiting || state?.audiobook_jobs?.start_admission?.state==='waiting') && !laterFor('toolbar:resume-jobs')?action('/api/audiobook/resume-cancel',{}):resume(event);});}
function recoveryDate(value){if(!value)return 'Unavailable';const date=new Date(value);if(!Number.isFinite(date.getTime()))return 'Unavailable';const zone=Intl.DateTimeFormat().resolvedOptions().timeZone;return new Intl.DateTimeFormat('en-GB',{day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit',timeZone:zone}).format(date)+` (${zone})`;}
function recoverySpace(value){return verifiedCount(value)===null?'Unavailable':`${(value/(value>0 && value<1000000?1000:1000000)).toLocaleString('en-US',{maximumFractionDigits:2})} ${value>0 && value<1000000?'KB':'MB'} (${value.toLocaleString('en-US')} bytes)`;}
function recoveryScope(row){const r=row?.cleanup?.recovery;return r?{job_id:row.creation?.job_id || row.creation?.job?.job_id || row.creation?.job?.id,token:r.token,count:r.count,bytes:r.bytes}:null;}
// The rest of ruling 35 (ruling 37): Delete recovery copies is accepted during a scan, a source cleanup or another book's
// deletion, and queued; while queued the same button takes it back. Provisional copy, sent to Judy.
const RECOVERY_WAITS={scan:'It runs when the scan finishes.',cleanup:'It runs when the source cleanup finishes.',deletion:'It runs after the deletion before it.',start:'It starts shortly.'};
// 0.30.0 (Judy's spec, notes): what a new deletion would wait for is named by the one blocker builder.
const RECOVERY_BLOCKERS={scan:{kind:'scan',cause:'scan'},cleanup:{kind:'jobs',cause:'cleanup_running'}};
function recoveryWaiting(waits){const blocker=RECOVERY_BLOCKERS[waits];return blocker?`${blockerSentence(blocker).running}, so the deletion is queued after you confirm.`:'';}
const RECOVERY_BUTTON=['Delete recovery copies…','Permanently delete the verified recovery copies for this book. Keep the finished audiobook.'];
let recoveryCancelling=false;
function recoveryQueuedLine(waits){
  // 0.30.0 (Judy's spec, notes): a scan or a source cleanup is named by the one blocker sentence.
  const said=RECOVERY_BLOCKERS[waits]?blockerSentence(RECOVERY_BLOCKERS[waits]).text:null;
  return 'Deletion queued. '+(said || RECOVERY_WAITS[waits] || RECOVERY_WAITS.start);
}
function recoveryReason(){const r=selectedRow?.cleanup?.recovery;if(ended || recoveryDisconnected)return 'Local server unavailable';if(recoveryCancelling)return 'Cancelling the deletion…';if(recoverySubmitting)return 'Deleting the recovery copies…';if(!r)return 'Recovery details unavailable';if(r.queued===true)return '';if(r.state==='deleted')return 'No recovery copies remain';if(r.state==='deleting')return 'Recovery deletion is in progress';if(r.eligible!==true)return r.reason || 'Recovery copies are not eligible for deletion';if(!(verifiedCount(r.count)>0) || verifiedCount(r.bytes)===null || !r.token || !recoveryScope(selectedRow)?.job_id)return 'Verified recovery scope unavailable';return '';}
function recoveryStatus(r){if(r.queued===true && r.state!=='deleted' && r.state!=='deleting')return recoveryQueuedLine(r.waits);if(r.state==='deleted')return `Recovery copies deleted${r.actor==='automatic'?' automatically':r.actor==='manual'?' manually':''} on ${recoveryDate(r.deleted_at)}`;if(r.state==='deleting')return `Deleting recovery copies: ${verifiedCount(r.removed) ?? 'Unavailable'} of ${verifiedCount(r.total) ?? 'Unavailable'}`;if(r.state==='retained' && !r.eligible)return 'Recovery copies waiting to be deleted. '+(r.reason || 'Deletion is temporarily unavailable');if(r.state==='needs_attention' || !r.eligible)return 'Recovery cleanup needs attention: '+(r.reason || 'Verified recovery scope unavailable');return 'Deleting after the audiobook check';}
function makeRecoveryPanel(){const panel=node('section','','recovery-copies'),facts=node('dl'),values={};panel.append(node('h2','Recovery copies'));for(const key of ['Status','Original tracks backed up','Space on C:','Recovery location']){const label=node('dt',key),value=node('dd');facts.append(label,value);values[key]={label,value};}panel.append(facts);const help=node('p',"Deleting these copies permanently removes the app's backup of the original tracks. The finished audiobook stays in place.",'field-help');help.id='recovery-loss-help';const button=node('button','Delete recovery copies…','quiet');button.type='button';button.title='Permanently delete the verified recovery copies for this book. Keep the finished audiobook.';button.setAttribute('aria-describedby','recovery-loss-help recovery-reason');const reason=node('p','','field-help');reason.id='recovery-reason';const status=node('p');status.setAttribute('role','status');status.setAttribute('aria-live','polite');panel.append(help,button,reason,status);recoveryPanel={panel,values,button,reason,status,path:selectedPath};button.addEventListener('click',()=>selectedRow?.cleanup?.recovery?.queued===true?cancelRecoveryDeletion():openRecoveryDialog());updateRecovery();return panel;}
function updateRecovery(){if(!recoveryPanel || recoveryPanel.path!==selectedPath)return;const r=selectedRow?.cleanup?.recovery;if(!r){recoveryPanel.panel.hidden=true;closeRecoveryDialog();return;}recoveryPanel.panel.hidden=false;const v=recoveryPanel.values;v.Status.value.textContent=recoveryStatus(r);v['Original tracks backed up'].value.textContent=verifiedCount(r.count)===null?'Unavailable':r.count.toLocaleString('en-US');v['Space on C:'].value.textContent=recoverySpace(r.bytes);v['Recovery location'].label.textContent=r.state==='deleted'?'Former recovery location':'Recovery location';v['Recovery location'].value.textContent=r.location || 'Unavailable';v['Recovery location'].value.className='path';const reason=recoveryReason();recoveryPanel.button.disabled=!!reason;recoveryPanel.reason.textContent=reason;
  {const queued=r.queued===true && r.state!=='deleted' && r.state!=='deleting',label=queued?'Cancel deletion':RECOVERY_BUTTON[0],tip=queued?'Take this deletion out of the queue. Nothing was deleted.':recoveryWaiting(r.waits)?RECOVERY_BUTTON[1]+' '+recoveryWaiting(r.waits):RECOVERY_BUTTON[1];
   if(recoveryPanel.button.textContent!==label)recoveryPanel.button.textContent=label;if(recoveryPanel.button.title!==tip)recoveryPanel.button.title=tip;}if(recoveryConfirmation && !recoverySubmitting && (reason || JSON.stringify(recoveryScope(selectedRow))!==JSON.stringify(recoveryConfirmation.scope))){closeRecoveryDialog();recoveryPanel.status.textContent='Recovery copies changed. Review the updated details and try again.';}}
function closeRecoveryDialog(restore=true){if(!recoveryConfirmation)return;const initiating=recoveryConfirmation.button;recoveryConfirmation=null;$('recovery-dialog').close?.();if(restore && initiating && initiating===recoveryPanel?.button){if(!initiating.disabled)initiating.focus?.({preventScroll:true});else{recoveryPanel.reason.setAttribute('tabindex','-1');recoveryPanel.reason.focus?.({preventScroll:true});}}}
function openRecoveryDialog(){if(recoveryReason() || recoveryConfirmation)return;const scope=recoveryScope(selectedRow),r=selectedRow.cleanup.recovery;recoveryConfirmation={scope:{...scope},path:selectedPath,button:recoveryPanel.button};$('recovery-dialog-book').textContent=`${selectedRow.review?.title || selectedRow.title_clue || 'Book'} — ${selectedRow.review?.canonical_author || 'Author unavailable'}`;$('recovery-dialog-size').textContent=`${scope.count} original tracks · ${recoverySpace(scope.bytes)} on C:`;$('recovery-dialog-location').textContent=r.location || 'Unavailable';$('recovery-dialog').showModal?.();$('recovery-cancel').focus?.();}
async function deleteRecoveryCopies(){if(!recoveryConfirmation || recoverySubmitting)return;const saved=recoveryConfirmation;if(recoveryReason() || selectedPath!==saved.path || JSON.stringify(recoveryScope(selectedRow))!==JSON.stringify(saved.scope)){closeRecoveryDialog();if(recoveryPanel)recoveryPanel.status.textContent='Recovery copies changed. Review the updated details and try again.';return;}closeRecoveryDialog();recoverySubmitting=true;updateRecovery();const panel=recoveryPanel;panel.status.textContent='Deleting recovery copies…';try{const answer=await request('/api/audiobook/recovery/delete',saved.scope);await refresh(true);if(panel===recoveryPanel)panel.status.textContent=answer?.queued===true?recoveryQueuedLine(answer.waits):'Recovery deletion request completed.';}catch(error){if(panel===recoveryPanel)panel.status.textContent=error.httpStatus===409?'Recovery copies changed. Review the updated details and try again.':error.message;if(!error.httpStatus)refreshFailed(error);}finally{recoverySubmitting=false;updateRecovery();}}
// A queued Delete recovery copies taken back (ruling 35's rest): nothing was deleted; once it started, too late.
async function cancelRecoveryDeletion(){
  const scope=recoveryScope(selectedRow),panel=recoveryPanel;if(!scope?.job_id || !panel || recoveryCancelling || recoverySubmitting)return;
  recoveryCancelling=true;updateRecovery();
  try{await request('/api/audiobook/recovery/cancel',{job_id:scope.job_id});if(panel===recoveryPanel)panel.status.textContent='Deletion cancelled. Nothing was deleted.';}
  catch(error){if(panel===recoveryPanel)panel.status.textContent=error.body?.code==='started'?'Too late to cancel: the deletion has already started.':error.message;if(!error.httpStatus)refreshFailed(error);}
  finally{recoveryCancelling=false;}
  if(!ended){lastKey=null;try{await refresh(true);}catch(error){if(!error.httpStatus)refreshFailed(error);}}
  updateRecovery();
}
// Retry for an audiobook job refused before it started. One static button, updated in place from
// controls() on every poll; pending and result text belong to one book (candidate id + job id).
function cleanupIdentityOf(row){const c=row?.cleanup?.identity_retry || row?.creation?.job?.attention?.cleanup_identity;return c?.schema==='books-cleanup-identity-retry-v1' && typeof c.allowed==='boolean' && typeof c.cleanup_id==='string'?c:null;}
function cleanupIdentityText(row){
  const c=cleanupIdentityOf(row);if(!c)return null;
  if(c.running)return {status:c.phase || 'Checking cleanup…',hint:'Checking the audiobook, recovery copies and original files before cleanup.'};
  if(!c.allowed)return null;
  const d=c.diagnostic,name=String(d?.path || c.output_path || 'the audiobook').split(/[\\/]/).pop(),code=Number.isInteger(d?.windows_error) && d.windows_error>0?d.windows_error:null;
  const error=code?' (Windows error '+code+(d.windows_message?': '+d.windows_message:'')+')':'';
  const remedy=code===32 || code===33?'Close the program using this file, then Retry cleanup.':[53,64,67,1231,2250].includes(code)?'Reconnect the drive, then Retry cleanup.':code===5?'Check access to this file, then Retry cleanup.':code?'Check the file and drive, then Retry cleanup.':'Retry cleanup rechecks the audiobook and recovery copies before removing originals.';
  return {status:'Cleanup on hold',hint:'The app could not read file information for '+name+error+'. '+remedy,warn:true};
}
const retryReady='Check this book again and queue its audiobook job.';
// A book's press key: its job, or (a held book with no job) its release.
function retryKey(row){const job=row?.kind==='candidate'?row.creation?.job:null;if(job && typeof job.job_id==='string')return JSON.stringify([row.id,job.job_id]);return row?.kind==='candidate' && releaseOf(row)?JSON.stringify([row.id,'release']):'';}
// Repair (Attention spec section 2) is the same control with another label, tooltip and endpoint.
const rowActions={cleanup:{kind:'cleanup',label:'Retry cleanup',pending:'Checking cleanup…',note:'Cleanup retry requested. Waiting for the app to respond.',ready:'Recheck this audiobook, its recovery copies and original files, then continue removing originals only if all checks pass.',endpoint:'/api/audiobook/cleanup/retry',refused:'Cleanup retry was not accepted. Check the status above.'},queued:{kind:'queued',label:'Queued',pending:'Queued',note:'',ready:'',endpoint:null,refused:''},retry:{kind:'retry',label:'Retry',pending:'Checking…',note:'Checking this book…',ready:retryReady,endpoint:'/api/audiobook/retry',refused:'Retry was not accepted. Check the status above.'},
  repair:{kind:'repair',label:'Repair',pending:'Repairing…',note:'Repairing this book…',ready:'Patch the damage found in this book, then queue its audiobook job.',endpoint:'/api/audiobook/repair',refused:'Repair was not accepted. Check the status above.'},
  // Keep files (spec section 3; Judy's stuck-load spec, section 9): the book stops being flagged and its originals and folder
  // stay as they are. The press deletes nothing and starts no job; since 0.31.1 (Sergei 2026-11-24) it does not keep recovery
  // copies (the no-recovery-copies rule overrides Keep files; when they go differs by group, section 9.3).
  keep:{kind:'keep',label:'Keep files',pending:'Keeping…',note:'Keeping these files…',ready:"Keep this book's originals and folder as they are, and stop flagging it. It does not keep recovery copies.",endpoint:'/api/audiobook/keep',refused:'Keep files was not accepted. Check the status above.'},
  // Start over (follow-ups 2-4): in the Retry slot of a "review changed" row. The combined press and the release discard
  // a saved review, so they confirm first. Nothing else on the row moves.
  startover:{kind:'startover',label:'Start over',pending:'Starting over…',note:'Setting this job aside…',ready:"Set this failed job aside and send the book back to automatic processing. Starts automatic processing if it isn't running. Nothing is deleted.",endpoint:'/api/audiobook/startover',refused:'Start over was not accepted. Check the status above.'},
  fresh_conversion:{kind:'fresh_conversion',label:'Start new conversion',pending:'Saving request…',note:'Saving the new conversion request…',ready:'Check the original files and start a new conversion. The previous attempt stays on record.',endpoint:'/api/audiobook/start-new-conversion',refused:'The new conversion request was not saved.'},
  combined:{kind:'combined',label:'Start over and let the app handle it',pending:'Starting over…',note:'Setting this job aside and discarding the saved review…',ready:"Set this failed job aside, discard this book's saved review (including any edits you made by hand), and let automatic processing take the book. Starts automatic processing if it isn't running. This can't be undone. The failed job and your audio files are kept.",endpoint:'/api/audiobook/startover',refused:'Start over was not accepted. Nothing was changed.',confirm:true},
  release:{kind:'release',label:'Let the app handle it',pending:'Discarding review…',note:'Discarding the saved review…',ready:"Discard this book's saved review, including any edits you made by hand, and let automatic processing take the book. Starts automatic processing if it isn't running. This can't be undone. Your audio files are not touched.",endpoint:'/api/audiobook/release',refused:"The review wasn't discarded. Select the row to read why.",confirm:true}};
// Сказка (0.21.1 UX spec section 2): Convert… opens the confirmation; Confirm and convert saves it and queues the retry.
rowActions.convert={kind:'convert',label:'Convert…',pending:'Starting…',note:'Saving your confirmation, then checking the book.',ready:'Confirm where this conversion ran, then convert this book. Opens a confirmation first.',endpoint:'/api/audiobook/confirm-convert',refused:'Conversion not started.'};
const ORIGIN_STATEMENTS=['The interrupted conversion ran on this PC.','Since then, Windows and these files were not moved, copied, cloned or restored from a backup.'];
const TAG_REPAIR_HINT='An MP3 file failed its audio check in an earlier app version. Retry checks it again.',AUTO_QUEUED_HINT='Queued by automatic processing. Nothing to do.';
function deletionLine(capability){const d=capability?.disposal,bytes=d?.bytes;return `When the new conversion is verified, the old working files${Number.isSafeInteger(bytes) && bytes>0?` (about ${sizeText(bytes)})`:''} and the ${Number.isInteger(d?.originals) && d.originals>1?'originals':'original'} are deleted.`;}
rowActions.prepare={kind:'prepare',label:'Prepare recovery',pending:'Preparing…',note:"Saving this book's recovery checkpoint. Audio files stay in place.",ready:"Save this job's recovery checkpoint without changing its audio files.",endpoint:'/api/audiobook/prepare-recovery'};
function producerRecoveryOf(row){const value=row?.creation?.job?.attention?.producer_recovery;return value?.schema==='books-producer-recovery-capability-v1' && ['prepare','waiting_restart','ready','isolated_retained','unsupported'].includes(value.state)?value:null;}
function producerRecoveryText(row){
  const capability=producerRecoveryOf(row);if(!capability)return null;
  const key=retryKey(row);
  if(retryResult?.key===key && retryResult.producer && ((retryResult.snapshot && retryResult.snapshot!==JSON.stringify([capability.state,capability.checkpoint_id,capability.cause])) || (retryResult.transport && !recoveryDisconnected) || (retryResult.r2 && capability.can_confirm_origin!==true && capability.state!=='ready')))retryResult=null;
  if(retryPending?.key===key && retryPending.kind==='prepare')return {status:'Preparing recovery…',hint:rowActions.prepare.note};
  if(retryPending?.key===key && retryPending.kind==='convert')return {status:'Starting conversion…',hint:rowActions.convert.note};
  if(readmissionOf(row)?.queued_next===true)return null;  // K4: the existing queued and checking words
  if(retryResult?.key===key && retryResult.producer && (retryResult.warn || retryResult.status))return {status:retryResult.status,hint:retryResult.text,warn:!!retryResult.warn};
  if(capability.cause==='restart_unproven')return {status:'Stopped — restart Windows first',hint:"Windows hasn't restarted since this conversion ran. Restart it, then reopen the app.",warn:true,tip:'The app confirms the old conversion ended by checking that Windows restarted after it. Your confirmation is kept; Retry appears after the restart.'};
  if(['ready','isolated_retained'].includes(capability.state) && capability.can_retry===true && capability.basis==='boot_after_attempt')return {status:'Stopped — ready to retry',hint:deletionLine(capability)};
  if(capability.cause==='origin_unproved' && capability.can_confirm_origin===true)return {status:'Stopped — needs your confirmation',hint:"The app can't tell where this conversion ran."};
  if(capability.state==='prepare')return {status:'Stopped — recovery check needed',hint:"The app cannot confirm that this book's conversion process ended. Prepare recovery to save a checkpoint."};
  if(capability.state==='waiting_restart')return typeof capability.checkpoint_id==='string' && capability.checkpoint_id?{status:'Restart verification needed',hint:'Recovery checkpoint saved. Use Restart in Windows, then reopen Books Arranger and choose Retry so the app can verify the restart. Restarting only the app will not help. A Windows restart may still need another recovery check.'}:{status:'Recovery stays blocked',hint:'The saved recovery checkpoint is unavailable. Files are retained.',warn:true};
  if(capability.state==='ready' || capability.state==='isolated_retained')return {status:capability.can_retry?'Stopped — ready for a new attempt':'Recovery stays blocked',hint:capability.can_retry?'Old working files are kept. Retry starts a new attempt after checking the original sources.':capability.reason,warn:!capability.can_retry};
  if(capability.cause==='origin_unproved')return {status:'Recovery stays blocked',hint:'The saved information cannot establish where this conversion ran. All files are retained.'+(capability.reason?' '+capability.reason:''),warn:true};
  if(capability.cause==='startup_unavailable')return {status:'Recovery check unavailable',hint:"The app can't read when Windows started, so it can't confirm the old conversion ended. Files are kept.",warn:true};
  if(capability.cause==='binding_mismatch')return {status:'Recovery checkpoint does not match',hint:'This book changed or the checkpoint belongs to another computer. Files are retained; recovery stays blocked.'+(capability.reason?' '+capability.reason:''),warn:true};
  return {status:'Recovery stays blocked',hint:capability.reason || 'Files are retained; recovery stays blocked.',warn:true};
}
function updateProducerRecoverySurface(row){
  if(selectedRow?.path!==row.path)return;
  const shown=producerRecoveryText(row);if(!shown)return;
  setText('automatic-result-status',shown.status);setText('automatic-result-hint',shown.hint);$('automatic-result-hint').hidden=false;
}
function renderProducerRetained(row){
  const saved=row?.producer_recovery_retained,valid=saved?.schema==='books-producer-retention-v1' && Array.isArray(saved.attempts);
  const section=$('producer-retained');if(!section)return;
  section.hidden=!valid && producerRecoveryOf(row)?.state!=='isolated_retained';
  const removal=$('producer-retained-removal');if(removal)removal.hidden=!(valid && saved.attempts.some(item=>item?.removed_after_verification===true) || producerRecoveryOf(row)?.basis==='boot_after_attempt');
  setText('producer-retained-paths',valid?saved.attempts.map(item=>[item.path,item.attempt_id?'Attempt: '+item.attempt_id:'',item.reason].filter(value=>typeof value==='string' && value).join('\n')).join('\n\n'):'');
}
async function prepareProducerRecovery(row,origin=null){
  const capability=producerRecoveryOf(row),key=retryKey(row),job=row?.creation?.job;
  if(!key || !job || capability?.state!=='prepare' || capability.can_prepare!==true || retryPending || busy || ended || recoveryDisconnected || recoverySubmitting || automaticRequest!==null || bulkRunning() || releaseRun)return false;
  const focused=document.activeElement===(origin?.button || $('retry-job'));
  retryPending={key,kind:'prepare'};retryResult=null;busy=true;controls();updateProducerRecoverySurface(row);
  let fresh=row,acknowledged=false;
  try{
    const answer=await request('/api/audiobook/prepare-recovery',{job_id:job.job_id},PRESS_TIMEOUT),saved=answer?.producer_recovery;
    if(answer?.job_id!==job.job_id || answer.queued!==false || answer.outputs_changed!==false || saved?.schema!=='books-producer-recovery-capability-v1' || typeof saved.can_prepare!=='boolean' || typeof saved.can_retry!=='boolean' || !['prepare','waiting_restart','ready','isolated_retained','unsupported'].includes(saved.state) || (saved.state==='waiting_restart' && !(typeof saved.checkpoint_id==='string' && saved.checkpoint_id)))throw Object.assign(new Error('The recovery checkpoint response could not be verified.'),{httpStatus:502});
    fresh={...row,creation:{...row.creation,job:{...job,attention:{...job.attention,producer_recovery:saved}}}};
    rows=rows.map(item=>item.path===row.path?fresh:item);const entry=rowRetries.get(row.path);if(entry)entry.row=fresh;
    if(selectedRow?.path===row.path)selectedRow=fresh;
    acknowledged=saved.state==='waiting_restart' && typeof saved.checkpoint_id==='string' && !!saved.checkpoint_id;
    retryResult=acknowledged?{key,producer:true,snapshot:JSON.stringify([saved.state,saved.checkpoint_id,saved.cause]),warn:false,text:'Recovery checkpoint saved. Restart Windows, then choose Retry to verify.'}:null;
  }catch(error){
    retryResult={key,producer:true,snapshot:JSON.stringify([capability.state,capability.checkpoint_id,capability.cause]),transport:!error.httpStatus,warn:true,status:error.httpStatus?'Recovery checkpoint not saved':'Checkpoint status unknown',text:error.httpStatus?(error.message || 'The recovery checkpoint could not be saved.')+' Files are retained.':'Could not confirm the checkpoint. Reconnect to check its saved state.'};
    if(!error.httpStatus)refreshFailed(error);
  }finally{retryPending=null;busy=false;controls();updateProducerRecoverySurface(fresh);}
  if(acknowledged && focused){
    if(origin?.row)focusRowButton(row.path);
    else{$('automatic-result-status').setAttribute('tabindex','-1');$('automatic-result-status').focus?.({preventScroll:true});}
  }
  return acknowledged;
}
const STARTOVER_HELD_TIP="Set this failed job aside. Starts automatic processing if it isn't running. The book has a saved review, so automatic processing will hold it; \"Let the app handle it\" can then release it. Nothing is deleted.";
// Ruling 75b (Judy 0.24.1 section 2): a stopped job whose source file changed on disk. The engine sends attention.source_changed
// {count, names} and, as for "review changed", attention.startover ('automatic' or 'manual_draft') and release_ok.
const STARTOVER_CHANGED_TIP="Set this stopped job aside and send the book back to automatic processing with the files as they are now. Starts automatic processing if it isn't running. Nothing is deleted.";
function sourceChangedOf(attention){
  const changed=attention?.source_changed;
  return changed && typeof changed==='object' && ['automatic','manual_draft'].includes(attention.startover)?changed:null;
}
function sourceChangedText(attention){
  const changed=sourceChangedOf(attention);if(!changed)return null;
  const count=Number.isSafeInteger(changed.count) && changed.count>0?changed.count:1,name=Array.isArray(changed.names) && typeof changed.names[0]==='string'?changed.names[0].trim():'';
  const first=count>1?`${count.toLocaleString()} files are not the ones this job started with.`:name?`${name} is not the file this job started with.`:'A source file is not the one this job started with.';
  const second=attention.startover!=='manual_draft'?'Start over sends the book back to automatic processing.':attention.release_ok===true?
    'One press sets this job aside, discards its saved review, and sends the book to automatic processing.':'Start over sets this job aside, but automatic processing will hold the book.';
  return {status:count>1?'Stopped — source files changed':'Stopped — source file changed',hint:`${first} ${second}`,warn:true};
}
const CLEARS_FIRST={retry:['Clear the leftover working files, then check this book again and queue its audiobook job.','Clearing working files, then checking this book…',' Retry clears leftover working files first.'],
  repair:['Clear the leftover working files, patch the damage found in this book, then queue its audiobook job.','Clearing working files, then repairing this book…',' Repair clears leftover working files first.']};
const KEPT_HINT='Kept at your choice: originals and folder stay as they are.';
function keptGroup(attention){return attention?.group==='changed' || attention?.group==='audiobook';}
function rowAction(row){
  const job=row?.kind==='candidate'?row.creation?.job:null;
  // A held single-M4B book with a saved review and no job: "Let the app handle it" (O7), in every filter it shows in.
  if(!job)return row?.kind==='candidate' && releaseOf(row)?{...rowActions.release,data:{allowed:true,reason:''}}:null;
  const cleanup=cleanupIdentityOf(row);
  if(cleanup)return {...rowActions.cleanup,label:cleanup.running?(cleanup.phase==='Removing originals'?'Removing originals':'Checking cleanup…'):'Retry cleanup',pending:cleanup.phase==='Removing originals'?'Removing originals':'Checking cleanup…',note:cleanup.running?'Checking the audiobook, recovery copies and original files before cleanup.':rowActions.cleanup.note,data:{allowed:cleanup.allowed,reason:cleanup.running?'Checking the audiobook, recovery copies and original files before cleanup.':''}};
  if(attentionOf(row)?.group==='reacquire')return null;
  const savedRequest=readmissionOf(row);
  if(savedRequest?.state==='queued')return {...rowActions.queued,label:queuedNextText(savedRequest),data:{allowed:false,reason:queuedNextText(savedRequest)}};
  const fresh=attentionOf(row)?.retained_restart || attentionOf(row)?.fresh_review;
  if(fresh)return fresh.allowed===true?{...rowActions.fresh_conversion,data:fresh}:null;
  const destination=attentionOf(row)?.destination_review;
  if(destination && readmissionOf(row)?.queued_next===true)return {...rowActions.queued,data:{allowed:false,reason:queuedNextText(readmissionOf(row))}};
  if(destination){
    if(destination.state!=='needs_review' || destination.can_retry!==true || job.retry?.allowed!==true)return null;
    return {...rowActions.retry,ready:'Check the current sources, review and destination; queue a new job only if all checks pass.',note:'Checking the current sources, review and destination…',data:job.retry};
  }
  const recovery=producerRecoveryOf(row);
  if(recovery){
    if(recovery.state==='prepare' && recovery.can_prepare===true)return {...rowActions.prepare,data:{allowed:true,reason:recovery.reason}};
    if(recovery.state==='unsupported' && recovery.can_confirm_origin===true)return {...rowActions.convert,data:{allowed:true,reason:''}};
    if(['ready','isolated_retained'].includes(recovery.state) && recovery.can_retry===true && recovery.basis==='boot_after_attempt' && job.retry?.allowed===true)return {...rowActions.retry,ready:'Start a new conversion. When it is verified, the old working files and the original are deleted.',note:'Checking the original sources for a new attempt…',data:job.retry};
    if(['ready','isolated_retained'].includes(recovery.state) && recovery.can_retry===true && job.retry?.allowed===true)return {...rowActions.retry,ready:'Check the original sources and start a new attempt. Keep the old working files.',note:'Checking the original sources for a new attempt…',data:job.retry};
    return null;
  }
  // A damaged book shows Repair and never Retry (Retry would fail again on the same damage).
  // Once accepted, the request waits for its turn: the button reads "Queued" and cannot be pressed again.
  const queued=readmissionOf(row);
  if(queued?.queued_next===true)return {...rowActions.queued,data:{allowed:false,reason:queuedNextText(queued)}};
  if(!queued && pressedFor(row)?.state==='checking' && retryPending?.key!==retryKey(row))return {...rowActions.queued,label:'Checking…',pending:'Checking…',data:{allowed:false,reason:'Checking whether the press went through…'}};
  // A refusal that only an app update clears offers no control (no disabled ghost); the hint says why. A "review changed"
  // row offers Start over in the Retry slot, or the combined press when the book is known to hold for its saved review.
  const refusal=refusalCurrent(row),attention=attentionOf(row);
  if(refusal && refusalFix(refusal)==='review'){
    if(attention?.startover==='manual_draft' && attention.release_ok===true)return {...rowActions.combined,data:{allowed:true,reason:''}};
    return {...rowActions.startover,ready:attention?.startover==='manual_draft'?STARTOVER_HELD_TIP:rowActions.startover.ready,data:{allowed:true,reason:''}};
  }
  // Ruling 75b: the frozen source no longer matches the file on disk. The same Start over, never Retry (it would fail on the
  // same file); its plain tooltip says the files are taken as they are now (Judy 0.24.1 section 2.2).
  if(sourceChangedOf(attention)){
    if(attention.startover==='manual_draft' && attention.release_ok===true)return {...rowActions.combined,data:{allowed:true,reason:''}};
    return {...rowActions.startover,ready:attention.startover==='manual_draft'?STARTOVER_HELD_TIP:STARTOVER_CHANGED_TIP,data:{allowed:true,reason:''}};
  }
  if(refusal && refusalFix(refusal)==='update')return null;
  if(mediaFailureText(attention) && attention.media_failure.code!=='m4b_part_repair_failed')return null;
  const [kind,data]=keptGroup(attention)?['keep',job.keep]:attention?.group==='repair' || refusal?.kind==='repair'?['repair',job.repair]:['retry',job.retry];
  if(!data || typeof data!=='object' || typeof data.allowed!=='boolean')return null;
  if(kind==='retry' && attention?.remedy?.kind==='tag_repair')return {...rowActions.retry,ready:'Check this MP3 again with this app version and queue its audiobook job.',data};
  // Retry and Repair clear leftover working files first (decisions A and O10): their tooltip and press note say so.
  const clears=workingOf(row)?.state==='cleanable' && data.allowed===true && CLEARS_FIRST[kind];
  return clears?{...rowActions[kind],ready:clears[0],note:clears[1],data}:{...rowActions[kind],data};
}
function releaseOf(row){return row?.release?.allowed===true && !row?.creation?.job;}
function restartOf(row){const value=row?.restart;return value && typeof value==='object' && typeof value.state==='string'?value:null;}
function workingOf(row){if(producerRecoveryOf(row))return null;const value=attentionOf(row)?.working;return value && typeof value==='object' && (value.state==='cleanable' || value.state==='blocked')?value:null;}
function sizeText(bytes){const units=['B','KB','MB','GB','TB'];let index=0;while(index<units.length-1 && bytes>=1024**(index+1))index++;const scaled=bytes/1024**index;return scaled.toLocaleString(undefined,{maximumFractionDigits:scaled<10 && index?1:0})+' '+units[index];}
function clearTooltip(row){const bytes=workingOf(row)?.bytes;return 'Delete the working files an earlier attempt left behind. Originals are not touched.'+(Number.isSafeInteger(bytes) && bytes>0?` Frees about ${sizeText(bytes)}.`:'');}
// The hint text, plus a muted clause (the "clears first" sentence) in its own span; rebuilt only when it changes.
function setHint(element,text,clause='',warn=false,lines=null){
  const extra=Array.isArray(lines)?lines:[],key=JSON.stringify([text || '',clause || '',extra]);
  if(element.dataset?.hint!==key){
    element.replaceChildren?.();element.textContent=text || '';if(clause)element.append(node('span',clause,'hint-clause'));
    // A queued delete's partial outcome (Judy 1.6): each file on its own line, its cause muted below it.
    for(const line of extra)element.append(node('span',line.text,'hint-line'+(line.kind==='path'?' path':line.kind==='muted'?' hint-clause':'')));
    if(element.dataset)element.dataset.hint=key;
  }
  element.classList?.toggle?.('retry-refused',!!warn);
}
// Retry and Repair of an M4B book are accepted at once and run right after the current book (m4b_readmission).
function readmissionOf(row){
  const job=row?.creation?.job,value=job?.readmission || job?.attention?.readmission;
  const tracked=bulkRun()?.progress?.schema==='books-retry-progress-v1'?bulkRun().progress.targets?.find(item=>item.job_id===job?.job_id):null;
  if(tracked && ['waiting','checking'].includes(tracked.state))return {accepted:true,queued_next:true,state:'queued',parent_job_id:job.job_id,child_job_id:null};
  if(value && typeof value==='object')return value;
  const memory=pressedFor(row);
  return memory?.state==='queued'?{accepted:true,queued_next:true,position:memory.position,kind:memory.kind,remembered:true}:null;
}
const QUEUED_HINT='The book is checked again before it runs.';
function pressedFor(row){
  const key=retryKey(row),memory=key?pressed.get(key):null;if(!memory)return null;
  if(Date.now()-memory.at>PRESS_MEMORY){pressed.delete(key);return null;}
  return memory;
}
function remember(key,state,kind,position){if(['retry','repair','fresh_conversion'].includes(kind))pressed.set(key,{state,kind,at:Date.now(),position:Number.isInteger(position) && position>0?position:1});}
function queuedNextText(value){
  if(value?.kind==='fresh_conversion' && value.state==='queued'){
    if(state?.audiobook_jobs?.state!=='Running')return 'Queued — resume audiobook jobs';
    const worker=state.audiobook_jobs.retry_checks?.worker;
    return worker?.state==='checking' && worker.job_id===value.parent_job_id?'Checking originals':'Waiting to check originals';
  }
  if(value?.state==='queued' || value?.child_job_id===null)return state?.audiobook_jobs?.retry_checks?.worker?.state==='checking' && state.audiobook_jobs.retry_checks.worker.job_id===value?.parent_job_id?'Checking retry':'Waiting for retry checks';
  const running=!!state?.audiobook_jobs?.current_job_id,position=Number.isInteger(value?.position) && value.position>0?value.position:1,ahead=(running?1:0)+position-1;
  return ahead===0?'Queued — runs next':ahead===1 && running?'Queued — runs after the current book':`Queued — runs after ${ahead.toLocaleString()} books`;
}
function queuedNext(row,result){
  const job={...row.creation.job,readmission:{accepted:true,queued_next:true,position:result.position,kind:result.kind,state:result.state,child_job_id:result.child_job_id,parent_job_id:result.parent_job_id}};delete job.retry;delete job.repair;
  return {...row,creation:{...row.creation,job}};
}
function bulkRun(){const run=state?.audiobook_jobs?.retry_all;return run && typeof run==='object' && typeof run.id==='string'?run:null;}
function bulkRunning(){return bulkRun()?.state==='running';}
function updateRetry(){
  const block=$('retry-block'),button=$('retry-job'),note=$('retry-note');if(!block || !button || !note)return;
  const row=selectedRow,key=retryKey(row),action=key?rowAction(row):null,retry=action?.data;
  if(retryResult && retryResult.key!==key)retryResult=null;
  if(restartResult && restartResult.id!==row?.id)restartResult=null;
  const qmode=key?retryMode(row):null,queueMode=['sending','queued','running'].includes(qmode);
  const pending=!!key && retryPending?.key===key && retryPending.kind!=='clear',copy=queueMode?retryQueueCopy(row):pending?{...rowActions[retryPending.kind],note:retryPending.note || rowActions[retryPending.kind].note}:action;
  const clear=$('clear-working'),clearing=clearPending(row),cleanable=workingOf(row)?.state==='cleanable';
  if(clear){const gone=!clearing && !cleanable,lostClear=gone && !clear.hidden && document.activeElement===clear;clear.hidden=gone;if(!gone)updateClearButton(clear,row);if(lostClear)$('details-heading').focus?.({preventScroll:true});}
  const producer=producerRecoveryOf(row),shown=pending || queueMode || !!action,noted=!pending && !action && restartResult?restartResult:null;
  const lost=!shown && !button.hidden && document.activeElement===button;
  block.hidden=!shown && !noted && !clearing && !cleanable && !producer;button.hidden=!shown;
  updateQueueCancel($('retry-cancel'),row,['retry','repair','cleanup']);
  if(!shown){
    // The press moved the book on (Started over): its result stays in the note; the button is gone.
    const text=producer?producerRecoveryText(row)?.hint:noted?noted.text:clearing?'Clearing working files…':retryResult?retryResult.text:'';
    if(note.textContent!==text)note.textContent=text;note.hidden=!text;note.classList?.toggle?.('retry-refused',!!(noted?noted.warn:retryResult && retryResult.warn!==false));
    if(lost && !producer)nextRowButton(rowButtons(selectedPath))?.focus?.({preventScroll:true});return;}
  const mode=qmode;
  const reason=typeof retry?.reason==='string' && retry.reason.trim()?retry.reason:copy.label+' is unavailable. Refresh and check again.';
  const held=key?laterFor(key):null;  // ruling 35: held by the page until it is free
  let label=mode==='pending'?copy.pending:mode==='later'?'Queued':copy.label,title={offline:'Local server unavailable.',pending:retryPending?.checking?'Checking…':copy.note,later:held?laterLine(held):'',sibling:QUEUE_SIBLING,blocked:retryBlockedTip(copy),unavailable:reason,ready:copy.ready}[mode];
  let aria=(label==='Convert…'?'Convert':label)+': '+((copy.kind==='prepare'?row.title_clue || row.review?.title:row.review?.title || row.title_clue) || 'Book');
  if(queueMode){const face=retryQueueFace(row,mode);label=face.label;title=face.title;aria=face.aria;}
  const result=mode!=='pending' && !queueMode && !clearing && retryResult,queued=queueMode?queueHint(row) || copy.note:null,later=!queueMode && !result?queueNoteFor(row):null;
  const text=clearing?ladderNote('Clearing working files…',retryPending?.at):queued || (result?retryResult.text:later?later.text:mode==='ready' || mode==='blocked'?'':mode==='pending'?ladderNote(title,retryPending?.at):title);
  if(button.textContent!==label)button.textContent=label;
  if(button.title!==title)button.title=title;
  button.setAttribute('aria-label',aria);
  if(copy.kind==='cleanup')button.setAttribute('aria-describedby','retry-note automatic-result-hint');
  // Pending, queued and running keep keyboard focus: aria-disabled with a disabled look, never the disabled attribute.
  const inert=mode==='pending' || queueMode || mode==='sibling' || mode==='later';
  if(inert)button.setAttribute('aria-disabled','true');else button.removeAttribute('aria-disabled');
  button.disabled=!inert && mode!=='ready' && mode!=='blocked';
  if(note.textContent!==text)note.textContent=text;
  note.hidden=!text;note.classList.toggle('retry-refused',!!result && retryResult.warn!==false || !!later?.warn);
}
// The Retry slot while a press is queued (Judy 1.4): its copy (Retry or Repair) and its faces.
function retryQueueCopy(row){const item=queuedFor(row) || (queueRunning(row)?queueState.running:null) || {action:queuePresses.get(row?.id)?.action};return rowActions[item?.action==='cleanup'?'cleanup':item?.action==='repair'?'repair':'retry'];}
function retryQueueFace(row,mode){
  const copy=retryQueueCopy(row),title=queueTitle(row);
  if(mode==='queued')return {label:`${copy.label} queued`,title:`${copy.label} is queued. ${blockerSentence(queueBlocker(queuedFor(row))).text}`,aria:`${copy.label} queued: ${title}`};
  return {label:copy.pending,title:copy.note,aria:`${copy.pending}: ${title}`};
}
function retryBlockedTip(copy){return `Queue this ${String(copy?.label || 'Retry').toLowerCase()}. ${blockerSentence(pageBlocker()).text}`;}
function keptByChoice(row){const job={...row.creation.job,kept:true};delete job.attention;delete job.keep;return {...row,creation:{...row.creation,job}};}
function queuedByRetry(row){const job={...row.creation.job,state:'Queued',stage:'queued',reason:''};delete job.retry;delete job.repair;delete job.attention;return {...row,status:'Queued',creation:{...row.creation,status:'Queued',job}};}
async function retryFromRow(row,button=null){
  if(rowAction(row)?.kind==='prepare')return prepareProducerRecovery(row,{row:true,path:row.path,button});
  // Select without scrolling, then the same request as the details-panel Retry.
  if(selectedPath!==row.path)select(row,true);
  const index=rows.findIndex(item=>item.path===row.path);
  await retryJob({row:true,path:row.path,index,button});
}
async function clearFromRow(row,button){
  if(selectedPath!==row.path)select(row,true);
  await clearWorking({row:true,path:row.path,index:rows.findIndex(item=>item.path===row.path),button});
}
// Focus never falls to the page after a press moved the book on: the same row's first remaining button (or its Retry).
function focusRowButton(path,preferRetry=false){
  const buttons=rowButtons(path),list=[...(buttons?.children || [])].filter(item=>item.type==='button' && !item.hidden && !item.disabled);
  (preferRetry && list.find(item=>item.classList?.contains?.('row-retry')) || list[0])?.focus?.({preventScroll:true});
}
function retryMode(row){
  const key=retryKey(row),action=key?rowAction(row):null,retry=action?.data;
  if(ended || recoveryDisconnected && !desktopMode())return 'offline';
  if(key && retryPending?.key===key && retryPending.kind!=='clear' || cleanupIdentityOf(row)?.running)return 'pending';
  // Queued Retry and Repair (Judy 1.3, 1.4): on its way, waiting in the engine's queue, or running there.
  if(queuePresses.has(row?.id))return 'sending';
  if(queueRunning(row) && !queueRunning(row,'delete'))return 'running';
  if(queuedFor(row) && !queuedFor(row,'delete'))return 'queued';
  if(deleteQueued(row))return 'sibling';
  const queueable=action?.kind==='retry' || action?.kind==='repair' || action?.kind==='cleanup';
  if(key && laterFor(key))return 'later';  // ruling 35: held by the page until it is free, with Cancel
  if(retry?.allowed!==true)return 'unavailable';
  // Blocked: enabled, and a press is queued (1.1). Only the server's "not allowed" disables Retry and Repair.
  return queueable && pageBlocker()?'blocked':'ready';
}
// Clear working files is never disabled: a press while another request runs is answered in the note.
function clearPending(row){const key=retryKey(row);return !!key && retryPending?.key===key && retryPending.kind==='clear';}
// The status cell's own text, beside its hint: changed in place, so the row is not rebuilt under focus.
function statusInPlace(cell,text){const first=cell?.firstChild;if(first && first.nodeType===3 && first.nodeValue!==text)first.nodeValue=text;}
// Focus never falls to the page: the first remaining button of the same row (RefusedRetry spec section 3).
function nextRowButton(buttons,except){return [...(buttons?.children || [])].find(item=>item!==except && item.type==='button' && !item.hidden && !item.disabled && !item.classList?.contains?.('row-retry')) || null;}
function rowButtons(path){const tr=[...($('inventory').children || [])].find(item=>item.dataset?.path===path),cell=tr?.children?.[tr.children.length-1];return cell?.children?.[0] || null;}
function updateRowRetries(){
  for(const entry of rowRetries.values()){
    const current=entry.row;if(retryResult?.cleanup && retryResult.key===retryKey(current) && (cleanupIdentityOf(current)?.running || current.cleanup?.state==='completed' || current.cleanup?.updated!==retryResult.cleanup_updated))retryResult=null;
    const row=entry.row,shown=rowState(row),key=retryKey(row),mode=entry.button?retryMode(row):null,action=rowAction(row),retry=action?.data;
    const queueMode=['sending','queued','running'].includes(mode);
    const copy=queueMode?retryQueueCopy(row):retryPending?.key===key && retryPending.kind!=='clear'?{...rowActions[retryPending.kind],note:retryPending.note || rowActions[retryPending.kind].note}:action || rowActions.retry;
    let hint=shown?shown.hint:'',warn=!!shown?.warn,clause=shown?.clause || '',lines=null;
    if(mode==='unavailable' && action?.kind!=='queued' && typeof retry?.reason==='string' && retry.reason){hint=retry.reason;clause='';}
    if(mode==='pending'){hint=retryPending?.checking?'Checking…':ladderNote(copy.note,retryPending?.at);clause='';warn=false;}
    if(clearPending(row)){hint=ladderNote('Clearing working files…',retryPending?.at);clause='';warn=false;}
    if(!shown && row.creation?.job?.kept===true && mode!=='pending')hint=KEPT_HINT;
    if(retryResult && retryResult.key===key && !retryResult.panelOnly && mode!=='pending' && !queueMode && !clearPending(row)){hint=retryResult.text;warn=retryResult.warn!==false;clause='';}
    else if(!queueMode){const later=queueNoteFor(row);if(later){hint=later.text;warn=later.warn;clause='';}}  // a queued action's outcome (1.6)
    const deleted=deleteNotes.get(row.id);if(deleted){hint=deleted.text;warn=deleted.warn;clause='';lines=deleted.lines;}  // Delete book's outcome (ruling 23)
    const queued=queueHint(row);if(queued!==null || mode==='sending'){hint=queued ?? ladderNote(copy.note,queuePresses.get(row.id)?.at);warn=false;clause='';lines=null;}  // the queued line replaces the hint (1.3)
    const later=key?laterFor(key):null;if(later){hint=laterLine(later);warn=false;clause='';lines=null;}  // ruling 35: held by the page, with Cancel
    setHint(entry.hint,hint,clause,warn,lines);
    statusInPlace(entry.cell,candidateStatus(row));if(attentionOf(row) && entry.cell && entry.cell.title!==cellTip(row))entry.cell.title=cellTip(row);
    if(deleted?.done){if(entry.button)entry.button.hidden=true;if(entry.clear)entry.clear.hidden=true;continue;}  // deleted: its buttons go
    if(entry.clear)updateClearButton(entry.clear,row);
    updateQueueCancel(entry.cancel,row,['retry','repair','cleanup']);
    if(entry.cancel && later){entry.cancel.hidden=false;const label='Cancel '+lowerFirst(laterWord(later.kind));if(entry.cancel.textContent!==label)entry.cancel.textContent=label;entry.cancel.title=`Take this ${lowerFirst(laterWord(later.kind))} out of the queue. Nothing was started.`;entry.cancel.setAttribute('aria-label',label+': '+queueTitle(row));entry.cancel.removeAttribute('aria-disabled');}
    if(!entry.button)continue;
    const gone=!action && mode!=='pending' && !queueMode,hadFocus=gone && document.activeElement===entry.button;
    entry.button.hidden=gone;if(hadFocus && !producerRecoveryOf(row))nextRowButton(entry.button.parentElement,entry.button)?.focus?.({preventScroll:true});
    if(entry.button.hidden)continue;
    let label=mode==='pending'?copy.pending:mode==='later'?'Queued':copy.label,title={offline:'Local server unavailable.',pending:copy.note,later:later?laterLine(later):'',sibling:QUEUE_SIBLING,blocked:retryBlockedTip(copy),unavailable:retry?.reason || copy.label+' is unavailable. Refresh and check again.',ready:copy.ready}[mode];
    let aria=(label==='Convert…'?'Convert':label)+': '+(row.title_clue || row.review?.title || 'Book');
    if(queueMode){const face=retryQueueFace(row,mode);label=face.label;title=face.title;aria=face.aria;}
    if(entry.button.textContent!==label)entry.button.textContent=label;
    if(entry.button.title!==title)entry.button.title=title;
    entry.button.setAttribute('aria-label',aria);
    if(copy.kind==='cleanup' && entry.hint){entry.hint.id ||= 'cleanup-hint-'+row.id;entry.button.setAttribute('aria-describedby',entry.hint.id);}
    const inert=mode==='pending' || queueMode || mode==='sibling' || mode==='later';
    if(inert)entry.button.setAttribute('aria-disabled','true');else entry.button.removeAttribute('aria-disabled');
    entry.button.disabled=!inert && mode!=='ready' && mode!=='blocked';
  }
}
function updateClearButton(button,row){
  const pending=clearPending(row),gone=!pending && workingOf(row)?.state!=='cleanable',hadFocus=gone && document.activeElement===button;
  button.hidden=gone;if(hadFocus)(nextRowButton(button.parentElement,button) || button.parentElement?.children?.[0])?.focus?.({preventScroll:true});
  if(gone)return;
  const label=pending?'Clearing…':'Clear working files';if(button.textContent!==label)button.textContent=label;
  const title=pending?'Clearing working files…':clearTooltip(row);if(button.title!==title)button.title=title;
  button.setAttribute('aria-label',label+': '+(row.title_clue || row.review?.title || 'Book'));
  if(pending)button.setAttribute('aria-disabled','true');else button.removeAttribute('aria-disabled');
  button.disabled=false;
}
// The 15 s abort is gone (Judy 0.22.1, 4.3): a slow answer is a busy app, not a lost one. A press waits for its answer, its
// pending face and the ladder say so, and only ten minutes without one end it with the "not confirmed" line.
const PRESS_TIMEOUT=600000;
// Futaba's 0.22.0 QA, M-4: Approve checks every file before it answers (probes, hashes, cover, track review): 24.5 s for
// a 77-file book, longer for real files. At PRESS_TIMEOUT the page said "Connection interrupted" while the server went on
// and queued the book, and the re-enabled button invited a second press (409). Approve waits for its answer; its pending
// face and aria-disabled button stay until then, so it cannot be pressed twice. A server gone away still ends the request
// at once (a closed connection), and a request still unanswered after ten minutes ends like a lost connection.
const APPROVE_TIMEOUT=600000;
// After a press with no reply: re-read the book from the server. Returns its queued state (it landed),
// false (the server answered and the book is not queued) or null (still no answer).
async function pressLanded(row,jobId){
  for(let attempt=0;attempt<3 && !ended;attempt++){
    try{
      const page=await request(`/api/inventory?library=Audiobooks&offset=0&search=${encodeURIComponent(row.title_clue || '')}&view=candidates&status=all`);
      const fresh=(page.rows || []).find(item=>item.id===row.id);if(!fresh)return false;
      const job=fresh.creation?.job || {},queued=job.readmission || job.attention?.readmission;
      if(job.kept===true)return {kept:true};
      if(queued?.queued_next===true)return {...queued,queued_next:true};
      if(job.job_id && (job.job_id!==jobId || job.state==='Queued' || job.state==='Creating'))return {queued_next:false,requeued:true};
      return false;
    }catch(error){if(error.httpStatus && error.httpStatus!==503)return false;}
    await new Promise(resolve=>setTimeout(resolve,1500));
  }
  return null;
}
async function retryJob(origin=null){
  const row=selectedRow,key=retryKey(row),job=key?row.creation.job:null,action=key?rowAction(row):null;
  if(!key || !action || ended || action.data.allowed!==true)return;
  // Retry and Repair while another operation runs are queued by the engine (Judy 1.1); the press never waits here.
  const queueable=action.kind==='retry' || action.kind==='repair' || action.kind==='cleanup',mode=retryMode(row);
  if(queueable && (mode==='blocked' || mode==='ready' && pressBusy()))return queuePress(row,action,origin);
  if(mode==='later')return;
  // Ruling 35: another press of this page never refuses this one; it waits for it (pressLater) and runs then.
  if(mode==='ready' && !recoveryDisconnected && pressBusy()){const path=row.path;pressLater(key,action.kind,queueTitle(row),()=>{const fresh=rows.find(item=>item.path===path);if(fresh)return retryFromRow(fresh,origin?.button || null);});return;}
  if(mode!=='ready' || retryPending || busy || recoveryDisconnected || recoverySubmitting || automaticRequest!==null || bulkRunning() || releaseRun || $('retry-job').disabled)return;
  dropQueueNote(row.id);
  if(action.kind==='prepare')return prepareProducerRecovery(row,origin);
  if(action.kind==='convert'){openConvertDialog(row,origin);return false;}
  if(['startover','combined','release'].includes(action.kind)){
    // Discarding a saved review deletes hand edits: one confirmation first (follow-up 3, section 4.4; follow-up 4, 3.3).
    if(action.confirm){openDiscardDialog(action.kind,[row],()=>restartPress(row,action,origin),origin?.button || $('retry-job'));return false;}
    return restartPress(row,action,origin);
  }
  retryPending={key,kind:action.kind,note:action.note,at:Date.now()};retryResult=null;busy=true;remember(key,'checking',action.kind);controls();
  let succeeded=false;
  let answer=null,refreshed=null;
  try{answer=await request(action.endpoint,{library:'Audiobooks',id:row.id,revision:row.revision,job_id:job.job_id,...(action.kind==='cleanup'?{cleanup_id:cleanupIdentityOf(row).cleanup_id}:{}),...(queueable?{queue:true,title:queueTitle(row)}:{})},PRESS_TIMEOUT);succeeded=true;}
  catch(error){
    if(error.httpStatus){pressed.delete(key);refreshed=freshRow(error.body?.row,row);retryResult=error.body?.cause==='origin_unconfirmed'?{key,producer:true,r2:true,status:'Stopped — needs your confirmation',text:'No confirmation is saved for this book.'}:{key:retryKey(refreshed || row),text:error.message || action.refused,warn:true};if(error.httpStatus===409)retryEpoch++;}
    else{
      // No reply in time: the press may still have landed. Check the book's queued state on the server
      // before saying anything; never show a scary error and re-enable a button for a request that worked.
      retryPending={key,kind:action.kind,checking:true};controls();
      const landed=await pressLanded(row,job.job_id);
      if(landed){succeeded=true;answer=landed;}
      else if(landed===false){pressed.delete(key);retryResult={key,text:action.label+' did not go through. Try again.',warn:true};}
      else retryResult={key,text:lostLine(),warn:true};  // stays "Checking…": the press may have landed
    }
  }
  if(succeeded && answer?.queued===true){
    // Something blocked it at the engine (a scan, a retry run): queued; the row says what it waits for (Judy 1.3).
    pressed.delete(key);retryPending=null;busy=false;queueAccepted(row,action.kind,answer);controls();
    const handed=document.activeElement;
    if(!ended){lastKey=null;try{await refresh(true);}catch(error){if(!error.httpStatus)refreshFailed(error);}}
    controls();
    // The row was rebuilt by the list read: focus stays on its face ("Retry queued", aria-disabled keeps it).
    if(origin?.row && (document.activeElement===handed || document.activeElement===document.body || !document.activeElement))rowRetries.get(row.path)?.button?.focus?.({preventScroll:true});
    return true;
  }
  if(succeeded && action.kind==='cleanup'){
    pressed.delete(key);retryPending=null;busy=false;retryEpoch++;retryResult={key,cleanup:true,cleanup_updated:row.cleanup?.updated,text:'Cleanup retry requested. Waiting for the app to respond.',warn:false};controls();
    if(!ended){lastKey=null;try{await refresh(true);}catch(error){if(!error.httpStatus)refreshFailed(error);}}
    controls();return true;
  }
  if(succeeded)remember(key,'queued',action.kind,answer?.position);
  // The book leaves this filter: the strip keeps a line saying what Repair will patch.
  if(succeeded && action.kind==='repair' && filters[view]==='output_attention')stripNote='Repair queued: '+damageHint(attentionOf(row));
  // v0.16.12: a note in place says which book was queued and when it runs.
  else if(succeeded && action.kind==='retry')stripNote=`${row.title_clue || row.review?.title || 'The book'} queued — ${queuedNextText({position:answer?.position}).replace(/^Queued — /,'')}`;
  const focused=document.activeElement===$('retry-job');
  retryPending=null;busy=false;
  // A clear-first that did not finish answers with the book's refreshed row, as Clear does: the panel and the row show
  // the state after the press now, never the Retry and Clear of the state before it.
  if(refreshed)placeRow(row,refreshed,origin);
  if(succeeded){
    // The server requeued the job: show it as queued now, and ignore book lists requested before this answer.
    retryEpoch++;const queued=action.kind==='keep'?keptByChoice(row):answer?.queued_next===true?queuedNext(row,answer):queuedByRetry(row);rows=rows.map(item=>item.path===row.path?queued:item);
    // The book stays where it was, showing Queued, until the list changes: it never vanishes under the pointer.
    if(action.kind!=='keep')heldRow={path:row.path,index:origin?.index ?? rows.findIndex(item=>item.path===row.path),context:listContext(),row:queued,until:Date.now()+PRESS_MEMORY};
    const entry=action.kind==='keep'?rowRetries.get(row.path):null;if(entry)entry.row=queued;
    // The block leaves the page: focus moves to the panel heading, never into the automatic result.
    if(focused && retryKey(selectedRow)===key)$('details-heading').focus?.({preventScroll:true});
    if(selectedRow?.path===row.path)select(queued,false);
  }
  controls();
  if(!recoveryDisconnected && !ended){lastKey=null;try{await refresh(true);}catch(error){if(!error.httpStatus)refreshFailed(error);}}
  controls();
  if(origin?.row && succeeded){
    // Focus stays on the book that was pressed; it never lands on a neighbour's Retry (v0.16.12).
    const rowsNow=$('inventory').children,same=[...rowsNow].find(tr=>tr.dataset?.path===origin.path);
    (same || (!$('attention-groups').hidden && stripNote?$('retry-all-status'):$('filter'))).focus?.({preventScroll:true});
  }
  return succeeded;
}
// A Retry or Repair pressed while the page is busy (Judy 1.1): no global busy, so other presses go on. The engine queues it,
// or runs it at once when nothing blocks it there; either way the row shows the answer.
async function queuePress(row,action,origin){
  const id=row.id,key=retryKey(row);if(queuePresses.has(id) || ended)return false;
  queuePresses.set(id,{action:action.kind,at:Date.now()});dropQueueNote(id);if(retryResult?.key===key)retryResult=null;controls();
  const button=origin?.button || null;
  let answer=null,failure=null;
  try{answer=await request(action.endpoint,{library:'Audiobooks',id,revision:row.revision,job_id:row.creation.job.job_id,...(action.kind==='cleanup'?{cleanup_id:cleanupIdentityOf(row).cleanup_id}:{}),queue:true,title:queueTitle(row)},APPROVE_TIMEOUT);}catch(error){failure=error;}
  queuePresses.delete(id);
  if(answer?.queued===true)queueAccepted(row,action.kind,answer);
  else if(answer)retryLanded(row,action,answer,origin);
  else if(failure?.httpStatus){if(failure.httpStatus===409)retryEpoch++;const fresh=freshRow(failure.body?.row,row);if(fresh)placeRow(row,fresh,origin);retryResult={key:retryKey(fresh || row),text:failure.message || action.refused,warn:true};}
  else retryResult={key,text:lostLine(),warn:true};
  controls();
  const handed=document.activeElement;
  if(!ended){lastKey=null;try{await refresh(true);}catch(error){if(!error.httpStatus)refreshFailed(error);}}
  controls();
  // A row press keeps focus on the row's face after the list read rebuilt it; nothing else moves (1.7).
  // In a browser the rebuilt row's old button is gone and focus falls to the page body: it comes back to the new face.
  const lost=document.activeElement===handed || document.activeElement===document.body || !document.activeElement;
  if(origin?.row && button && handed===button && lost)rowRetries.get(row.path)?.button?.focus?.({preventScroll:true});
  return !!answer;
}
// A queued press that ran at once: the row shows Queued now (v0.16.12) and the strip names the book, as after Retry.
function retryLanded(row,action,answer,origin){
  if(action.kind==='cleanup'){pressed.delete(retryKey(row));retryEpoch++;retryResult={key:retryKey(row),cleanup:true,cleanup_updated:row.cleanup?.updated,text:'Cleanup retry requested. Waiting for the app to respond.',warn:false};return;}
  const key=retryKey(row);remember(key,'queued',action.kind,answer?.position);
  if(action.kind==='repair' && filters[view]==='output_attention')stripNote='Repair queued: '+damageHint(attentionOf(row));
  else stripNote=`${row.title_clue || row.review?.title || 'The book'} queued — ${queuedNextText({position:answer?.position}).replace(/^Queued — /,'')}`;
  retryEpoch++;const queued=answer?.queued_next===true?queuedNext(row,answer):queuedByRetry(row);rows=rows.map(item=>item.path===row.path?queued:item);
  heldRow={path:row.path,index:origin?.index ?? rows.findIndex(item=>item.path===row.path),context:listContext(),row:queued,until:Date.now()+PRESS_MEMORY};
  const entry=rowRetries.get(row.path);if(entry)entry.row=queued;
  if(selectedRow?.path===row.path)select(queued,false);
}
const PASS_PENDING={conversion:'Audiobook conversion is running, so automatic processing will start by itself when it finishes or is paused.',
  scan:'A library scan is running, so automatic processing will start by itself when the scan ends or is stopped.',
  stopping:'Automatic processing is stopping, so it will start again by itself once it has stopped.'};
// The panel note after Start over, the combined press or the release (follow-up 3, sections 1.3 and 4.5; follow-up 4,
// sections 1.2 and 3.4). The server's pass answer chooses the sentence.
function restartNote(kind,answer){
  const lead={startover:'Started over.',release:'Review discarded.',combined:'Started over. Review discarded.'}[kind],pass=answer?.pass,find=' Find it under Status: Started over.';
  // The button is promised only when the server expects it (follow-up 4, section 2: a single M4B, a saved review, no
  // editing lease); a multi-file or leased book never gets it, so the sentence ends at "…because it has a saved review."
  const release=answer?.row?.restart?.release_expected===true;
  const held=kind==='startover' && answer?.outcome==='manual_draft'?' Automatic processing will then hold this book because it has a saved review'+(release?'; Let the app handle it appears once it is held.':'.'):'';
  if(pass?.action==='blocked')return {text:`${kind==='release'?'Review discarded':kind==='combined'?'Started over. Review discarded':'Started over'}, but automatic processing did not start.${pass.reason?' '+pass.reason:''}`,warn:true};
  if(pass?.action==='running' && pass.visit==='next_run')return {text:`${lead} Automatic processing is running but has already passed this book. Press Start automatic processing above after it finishes.`+(kind==='release'?'':held+find),warn:true};
  const middle=pass?.action==='started'?'Automatic processing has started. It scans the library first, so this may take a while.':pass?.action==='continued'?'Automatic processing continued where it paused.':
    pass?.action==='running'?'Automatic processing is running and will reach this book.':pass?.action==='pending' && PASS_PENDING[pass.pending_kind]?PASS_PENDING[pass.pending_kind]:'The book goes back to automatic processing.';
  return {text:`${lead} ${middle}${held}${find}`,warn:!!held};
}
// The rest of ruling 35 (ruling 37): busy is held and sent again (never "try again in a moment"); a file held open is tried
// again a few times, then its sentence says what to do; a file the app can't prove it made says why and where (S10).
const CLEAR_FAILURE={busy:'Clear working files queued. It runs when the app is free.',changed:"This book's status changed. Check the updated status above.",
  not_safe:"Some working files weren't cleared. The app keeps any file it can't confirm is safe to delete.",file_problem:"Some working files weren't cleared: another program, often an antivirus scan, still has a file open. Wait a minute or close that program, then press Clear working files again.",
  unknown:"Working files weren't cleared. Select the row to read why."};
const CLEAR_TRIES=6;  // a file held open: tried again every 10 s for a minute before its sentence shows
// S5: each Start over and release cause in its own words; closing is the real refusal, busy is held and sent again.
// Judy 14.6: two sentences at most; the closing refusal names the press and when to press it again.
const RESTART_CLOSING={startover:'Books Arranger is closing. Start over after it restarts.',combined:'Books Arranger is closing. Start over after it restarts.',
  release:'Books Arranger is closing. Let the app handle it after it restarts.'};
// The words for a refused press come from its typed cause, never from the server's English.
function refusedText(kind,error){
  const cause=error?.body?.cause,changed="This book's status changed. Check the updated status above.",editing='This book is being edited. Finish editing, then try again.';
  const said=typeof error?.body?.error==='string' && error.body.error.trim()?error.body.error.trim():'';
  if(kind==='clear')return cause==='not_safe' && said?said:CLEAR_FAILURE[cause] || said || CLEAR_FAILURE.unknown;  // S10: the server names why and where
  if(cause==='changed')return changed;
  if(cause==='editing')return editing;
  if(cause==='closing')return RESTART_CLOSING[kind] || RESTART_CLOSING.startover;
  if(cause==='busy')return `${laterWord(kind)} queued. It runs when the app is free.`;  // held and sent again (restartPress); Judy 14.6
  return said || (kind==='release'?"The review wasn't discarded. Select the row to read why.":'Start over did not finish. Select the row to read why.');
}
function freshRow(value,row){return value && typeof value==='object' && typeof value.id==='string'?{...value,path:value.id,kind:'candidate',library:row.library || 'Audiobooks'}:null;}
function placeRow(row,fresh,origin){
  rows=rows.map(item=>item.path===row.path?fresh:item);
  // The book stays where it was until the list changes; it never vanishes under the pointer.
  heldRow={path:row.path,index:origin?.index ?? rows.findIndex(item=>item.path===row.path),context:listContext(),row:fresh,until:Date.now()+PRESS_MEMORY};
  const entry=rowRetries.get(row.path);if(entry)entry.row=fresh;
  if(selectedRow?.path===row.path)select(fresh,false);
}
async function restartPress(row,action,origin){
  const key=retryKey(row);if(ended || recoveryDisconnected)return false;
  if(retryPending || busy){const path=row.path;pressLater(key,action.kind,queueTitle(row),()=>{const fresh=rows.find(item=>item.path===path);if(fresh)return restartPress(fresh,action,origin);});return false;}
  const body=action.kind==='release'?{library:'Audiobooks',id:row.id,revision:row.revision}:{library:'Audiobooks',id:row.id,revision:row.revision,job_id:row.creation.job.job_id,...(action.kind==='combined'?{discard_review:true}:{})};
  retryPending={key,kind:action.kind,at:Date.now()};retryResult=null;restartResult=null;busy=true;controls();
  let answer=null,failure=null;
  try{answer=await request(action.endpoint,body,PRESS_TIMEOUT);}catch(error){failure=error;}
  const focused=document.activeElement===$('retry-job') || document.activeElement===origin?.button;
  retryPending=null;busy=false;
  if(failure?.httpStatus===409 && failure.body?.cause==='busy'){
    // The rest of ruling 35 (ruling 37): the catalog was still busy after the engine's own 30 s of tries. Never "try again in a
    // moment": the press is held and sent again in 5 s, every check again then; the row shows it queued, with Cancel.
    const path=row.path;holdAgain(key,action.kind,queueTitle(row),()=>{const fresh=rows.find(item=>item.path===path);if(fresh)return restartPress(fresh,action,origin);},'catalog',5);
    controls();return false;
  }
  if(answer){
    retryEpoch++;
    // The fresh pass state from the answer, as after Start: the top line and the hints do not wait for the next poll.
    if(answer.automatic_processing && state)state={...state,automatic_processing:answer.automatic_processing};
    const fresh=freshRow(answer.row,row) || {...row,release:undefined,restart:{state:'waiting',kind:action.kind==='release'?'release':'start_over'},creation:{...row.creation,job:null}};
    restartResult={id:row.id,...restartNote(action.kind,answer)};placeRow(row,fresh,origin);renderAutomatic();
  }else if(failure?.httpStatus){
    if(failure.httpStatus===409)retryEpoch++;
    const fresh=freshRow(failure.body?.row,row);if(fresh)placeRow(row,fresh,origin);
    retryResult={key:retryKey(fresh || row),text:refusedText(action.kind,failure),warn:true};
    if(!retryKey(fresh || row) || retryKey(fresh || row)!==key)restartResult={id:row.id,text:retryResult.text,warn:true};
  }else{retryResult={key,text:lostLine(action.kind==='release' || action.kind==='combined'?'discard':'press'),warn:true};refreshFailed(failure);}
  controls();
  if(!recoveryDisconnected && !ended){lastKey=null;try{await refresh(true);}catch(error){if(!error.httpStatus)refreshFailed(error);}}
  controls();
  if(answer && focused){if(origin?.row)focusRowButton(row.path);else $('details-heading').focus?.({preventScroll:true});}
  return !!answer;
}
// Clear working files (decision B). No confirmation: the files are the app's own copies and the server deletes only what
// its verified disposal proves. A press while another request runs is answered in the note; the button never disables.
async function clearWorking(origin=null,target=null){
  const row=target || selectedRow,key=retryKey(row),job=row?.creation?.job;
  if(!key || !job || workingOf(row)?.state!=='cleanable' || clearPending(row))return false;
  if(ended || recoveryDisconnected){retryResult={key,text:'Local server unavailable.',warn:true};controls();return false;}
  if(retryPending || busy || recoverySubmitting || automaticRequest!==null || bulkRunning() || releaseRun){
    // Ruling 35: never "Another operation is in progress"; it waits for the current press and runs then.
    const path=row.path;pressLater(key,'clear',queueTitle(row),()=>{const fresh=rows.find(item=>item.path===path);if(fresh)return clearFromRow(fresh,origin?.button || null);});return false;
  }
  retryPending={key,kind:'clear',at:Date.now()};retryResult=null;busy=true;controls();
  let answer=null,failure=null;
  try{answer=await request('/api/audiobook/clear-working',{library:'Audiobooks',id:row.id,revision:row.revision,job_id:job.job_id},PRESS_TIMEOUT);}catch(error){failure=error;}
  if(failure && !failure.httpStatus){
    // No reply in time: a large folder can take longer than the press bound. The row keeps "Clearing…" and is re-read.
    for(let attempt=0;attempt<3 && !answer && !ended;attempt++){
      try{const page=await request(`/api/inventory?library=Audiobooks&offset=0&search=${encodeURIComponent(row.title_clue || '')}&view=candidates&status=all`);const found=(page.rows || []).find(item=>item.id===row.id);if(found && !workingOf(freshRow(found,row)))answer={cleared:true,row:found};}catch(error){}
      if(!answer)await new Promise(resolve=>setTimeout(resolve,1500));
    }
  }
  retryPending=null;busy=false;
  const cause=failure?.httpStatus===409?failure.body?.cause:null,tries=Number(origin?.tries) || 0;
  if(cause==='busy' || cause==='file_problem' && tries<CLEAR_TRIES){
    // The rest of ruling 35 (ruling 37): busy (a scan, the catalog) waits and is sent again; a file another program holds
    // open is tried again every 10 s, CLEAR_TRIES times, then its sentence says what to do. Never "try again in a moment".
    const path=row.path,next={...(origin || {}),tries:tries+(cause==='file_problem'?1:0)},run=()=>{const fresh=rows.find(item=>item.path===path);if(fresh)return clearWorking(next,fresh);};
    if(cause==='busy' && scanRunning())pressLater(key,'clear',queueTitle(row),run,scanRunning);
    else holdAgain(key,'clear',queueTitle(row),run,cause==='busy'?'app':'file',cause==='busy'?5:10);
    controls();return false;
  }
  const focused=document.activeElement===$('clear-working') || document.activeElement===origin?.button;
  if(answer){
    retryEpoch++;
    const fresh=freshRow(answer.row,row) || (()=>{const attention={...row.creation.job.attention};delete attention.working;return {...row,creation:{...row.creation,job:{...row.creation.job,attention}}};})();
    placeRow(row,fresh,origin);
    const natural=rowState(fresh),head=answer.already===true?'Working files were already cleared.':Number.isSafeInteger(answer.bytes) && answer.bytes>0?`Cleared ${sizeText(answer.bytes)} of working files.`:'Working files cleared.';
    retryResult={key:retryKey(fresh),text:head+(natural?.hint?' '+natural.hint:''),warn:false};
  }else if(failure?.httpStatus){
    const fresh=freshRow(failure.body?.row,row);if(fresh)placeRow(row,fresh,origin);
    retryResult={key:retryKey(fresh || row),text:refusedText('clear',failure),warn:true};if(failure.httpStatus===409)retryEpoch++;
  }else retryResult={key,text:lostLine(),warn:true};
  controls();
  if(!recoveryDisconnected && !ended){lastKey=null;try{await refresh(true);}catch(error){if(!error.httpStatus)refreshFailed(error);}}
  controls();
  if(focused){if(origin?.row)focusRowButton(row.path,true);else{const retry=$('retry-job');(retry && !retry.hidden && !retry.disabled?retry:$('details-heading')).focus?.({preventScroll:true});}}
  return !!answer;
}
// Confirm where this conversion ran (Сказка): two statements, Cancel first and focused, its own four-stop Tab cycle.
let convertConfirmation=null;
function openConvertDialog(row,origin){
  if(convertConfirmation || discardConfirmation)return;const capability=producerRecoveryOf(row);
  convertConfirmation={path:row.path,key:retryKey(row),snapshot:JSON.stringify(capability),origin,button:origin?.button || $('retry-job')};
  setText('convert-dialog-book',`${row.review?.title || row.title_clue || 'Book'} — ${row.review?.canonical_author || 'Author unavailable'}`);
  $('convert-here').checked=false;$('convert-unmoved').checked=false;setText('convert-dialog-delete',deletionLine(capability));setText('convert-dialog-status','');convertReady();
  $('convert-dialog').showModal?.();$('convert-cancel').focus?.();
}
function convertReady(){const ready=$('convert-here').checked===true && $('convert-unmoved').checked===true,go=$('convert-confirm');go.setAttribute('aria-disabled',String(!ready));go.title=ready?'Save your confirmation and start converting this book.':'Tick both statements first.';if(ready)setText('convert-dialog-status','');return ready;}
function closeConvertDialog(restore=true){if(!convertConfirmation)return;const button=convertConfirmation.button;convertConfirmation=null;$('convert-dialog').close?.();if(restore)button?.focus?.({preventScroll:true});}
function confirmConvert(event){
  // The ruling needs Sergei's own press: a synthetic (untrusted) click does nothing.
  if(!convertConfirmation || event?.isTrusted!==true)return;
  if(!convertReady()){setText('convert-dialog-status','Tick both statements first.');return;}
  const {path,key,snapshot,origin,button}=convertConfirmation;closeConvertDialog(false);button?.focus?.({preventScroll:true});
  const row=rows.find(item=>item.path===path),capability=producerRecoveryOf(row);
  if(!row || retryKey(row)!==key || JSON.stringify(capability)!==snapshot){if(capability)retryResult={key,producer:true,snapshot:JSON.stringify([capability.state,capability.checkpoint_id,capability.cause]),warn:true,status:'Conversion not started',text:'This book changed. Review its details and try again.'};controls();return;}
  convertPress(row,origin);
}
async function convertPress(row,origin=null){
  const key=retryKey(row),job=row?.creation?.job,capability=producerRecoveryOf(row);
  if(!key || !job || capability?.can_confirm_origin!==true || ended || recoveryDisconnected)return false;
  // The rest of ruling 35 (ruling 37): a Convert confirmed while another press runs, or while a scan runs ("Scanning is
  // running. Convert when it stops."), waits and is sent then, every check again; the row shows it queued, with Cancel.
  const path=row.path,again=()=>{const fresh=rows.find(item=>item.path===path);if(fresh)return convertPress(fresh,origin);};
  if(retryPending || busy || recoverySubmitting || automaticRequest!==null || bulkRunning() || releaseRun || scanRunning()){
    pressLater(key,'convert',queueTitle(row),again,scanRunning()?scanRunning:null);controls();return false;
  }
  const snapshot=JSON.stringify([capability.state,capability.checkpoint_id,capability.cause]),focused=document.activeElement===(origin?.button || $('retry-job'));let answer=null;
  retryPending={key,kind:'convert',note:rowActions.convert.note};retryResult=null;busy=true;controls();updateProducerRecoverySurface(row);
  try{answer=await request('/api/audiobook/confirm-convert',{library:'Audiobooks',id:row.id,revision:row.revision,job_id:job.job_id,statements:[...ORIGIN_STATEMENTS]},PRESS_TIMEOUT);}
  catch(error){
    if(error.httpStatus===409 && error.body?.code==='scanning'){retryPending=null;busy=false;pressLater(key,'convert',queueTitle(row),again,scanSeen());controls();updateProducerRecoverySurface(row);return false;}  // a scan began meanwhile
    retryResult={key,producer:true,snapshot,transport:!error.httpStatus,warn:true,status:error.httpStatus?'Conversion not started':'Conversion status unknown',text:!error.httpStatus?(desktopMode()?NOT_CONFIRMED.press:'Could not confirm the request. Reconnect to check its saved state.'):error.body?.cause==='book_changed'?error.message:'Nothing was changed. '+(error.message || '')};
    if(!error.httpStatus)refreshFailed(error);
  }
  retryPending=null;busy=false;let fresh=row;const saved=answer?.producer_recovery;
  if(answer?.job_id===job.job_id && answer.queued_next===true){
    remember(key,'queued','retry',answer.position);retryEpoch++;fresh=queuedNext(row,answer);heldRow={path:row.path,index:rows.findIndex(item=>item.path===row.path),context:listContext(),row:fresh,until:Date.now()+PRESS_MEMORY};
    retryResult={key,text:'Confirmed. Starting conversion.',warn:false,panelOnly:true};
  }else if(answer?.job_id===job.job_id && saved?.schema==='books-producer-recovery-capability-v1')fresh={...row,creation:{...row.creation,job:{...job,attention:{...job.attention,producer_recovery:saved}}}};  // R1a/R1b: the confirmation is kept
  rows=rows.map(item=>item.path===row.path?fresh:item);const entry=rowRetries.get(row.path);if(entry)entry.row=fresh;if(selectedRow?.path===row.path){if(answer?.queued_next===true)select(fresh,false);else selectedRow=fresh;}
  controls();updateProducerRecoverySurface(fresh);
  if(!recoveryDisconnected && !ended){lastKey=null;try{await refresh(true);}catch(error){if(!error.httpStatus)refreshFailed(error);}}
  controls();
  if(focused && answer?.queued_next===true){if(origin?.row)focusRowButton(row.path);else $('details-heading').focus?.({preventScroll:true});}
  return answer?.queued_next===true;
}
$('convert-cancel').addEventListener('click',()=>closeConvertDialog());
$('convert-confirm').addEventListener('click',event=>confirmConvert(event));
for(const id of ['convert-here','convert-unmoved']){$(id).addEventListener('change',()=>convertReady());$(id).addEventListener('keydown',event=>{if(event.key==='Enter')event.preventDefault?.();});}
$('convert-dialog').addEventListener('cancel',event=>{event.preventDefault?.();closeConvertDialog();});
$('convert-dialog').addEventListener('keydown',event=>{if(!convertConfirmation)return;if(event.key==='Escape'){event.preventDefault?.();closeConvertDialog();}else if(event.key==='Tab'){event.preventDefault?.();const order=['convert-cancel','convert-here','convert-unmoved','convert-confirm'].map(id=>$(id)),at=order.indexOf(document.activeElement);order[(at+(event.shiftKey?order.length-1:1)+order.length)%order.length].focus?.();}});
// The confirmation before a saved review is discarded: the native modal dialog, Cancel first and focused.
const DISCARD_COPY={
  release:{title:"Discard this book's saved review?",body:["This deletes the metadata, cover and track choices saved on this book, including any you made by hand. It can't be undone.",'Automatic processing then researches the book again and queues it if the match is safe. It starts if it isn\'t running. Your audio files are not touched.'],go:'Discard review',cancelTip:'Keep the saved review and leave this book held.',goTip:"Delete this book's saved review, then let automatic processing take the book. This can't be undone."},
  combined:{title:"Start over and discard this book's saved review?",body:["This sets the failed job aside, then deletes the metadata, cover and track choices saved on this book, including any you made by hand. The deleted review can't be restored.",'Automatic processing then researches the book again and queues it if the match is safe. It starts if it isn\'t running. The failed job and your audio files are kept.'],go:'Discard review and start over',cancelTip:'Keep everything as it is.',goTip:"Set the failed job aside, delete this book's saved review and let automatic processing take the book. This can't be undone."}};
function openDiscardDialog(kind,books,onConfirm,button,leftOut=0){
  if(discardConfirmation)return;
  const bulk=kind==='bulk' && books.length>1,copy=bulk?{title:`Discard ${books.length.toLocaleString()} saved reviews?`,
    body:[`This deletes the metadata, cover and track choices saved on these ${books.length.toLocaleString()} books, including any you made by hand. It can't be undone.`,'Automatic processing then researches each book again and queues it if the match is safe. It starts if it isn\'t running. Your audio files are not touched.'],
    go:`Discard ${books.length.toLocaleString()} reviews`,cancelTip:'Keep the saved reviews and leave these books held.',goTip:`Delete the saved reviews of these ${books.length.toLocaleString()} books, then let automatic processing take them. This can't be undone.`}:DISCARD_COPY[kind==='bulk'?'release':kind];
  discardConfirmation={onConfirm,button};
  setText('discard-dialog-title',copy.title);
  const book=books[0];setText('discard-dialog-book',bulk?'':book?.review?.title || book?.title_clue || 'Book');$('discard-dialog-book').hidden=bulk;
  setText('discard-dialog-body',copy.body[0]);setText('discard-dialog-body2',copy.body[1]);
  setText('discard-dialog-body3',bulk && leftOut>0?`${leftOut.toLocaleString()} other selected books are not included. They stay selected and unchanged.`:'');$('discard-dialog-body3').hidden=!(bulk && leftOut>0);
  setText('discard-confirm',copy.go);$('discard-confirm').title=copy.goTip;$('discard-cancel').title=copy.cancelTip;
  $('discard-dialog').showModal?.();$('discard-cancel').focus?.();
}
function closeDiscardDialog(restore=true){
  if(!discardConfirmation)return;const button=discardConfirmation.button;discardConfirmation=null;$('discard-dialog').close?.();
  if(restore)button?.focus?.({preventScroll:true});
}
function confirmDiscard(){
  if(!discardConfirmation)return;const {onConfirm,button}=discardConfirmation;closeDiscardDialog(false);
  // The dialog closes at once; the button then shows its pending face and keeps focus.
  button?.focus?.({preventScroll:true});onConfirm();
}
$('discard-cancel').addEventListener('click',()=>closeDiscardDialog());
$('discard-confirm').addEventListener('click',()=>confirmDiscard());
$('discard-dialog').addEventListener('cancel',event=>{event.preventDefault?.();closeDiscardDialog();});
$('discard-dialog').addEventListener('keydown',event=>{if(!discardConfirmation)return;if(event.key==='Escape'){event.preventDefault?.();closeDiscardDialog();}else if(event.key==='Tab'){event.preventDefault?.();const first=$('discard-cancel'),last=$('discard-confirm');(document.activeElement===first?last:first).focus?.();}});
$('clear-working').addEventListener('click',()=>{if($('clear-working').getAttribute?.('aria-disabled')==='true')return;clearWorking();});
// Let the app handle selected (O14): the Held and Started over filters only. One confirmation with the count.
function releaseSelection(){return view==='candidates' && (filters[view]==='held' || filters[view]==='restarted');}
function releaseSelectable(){return rows.filter(row=>row.kind==='candidate' && selectedBooks.has(row.id) && releaseOf(row));}
function renderReleaseSelected(){
  const shown=releaseSelection(),button=$('release-selected'),count=shown?releaseSelectable().length:0;
  button.hidden=!shown;if(!shown)return;
  const label=releaseRun?'Discarding…':`Let the app handle selected (${count.toLocaleString()})`;if(button.textContent!==label)button.textContent=label;
  button.title=count?`Discard the saved reviews of these ${count.toLocaleString()} selected books, including any edits you made by hand, and let automatic processing take them. Starts automatic processing if it isn't running. This can't be undone.`:'Select books held for a saved review.';
  const unavailable=!count || releaseRun || ended || recoveryDisconnected || bulkRunning();
  if(releaseRun || unavailable)button.setAttribute('aria-disabled','true');else button.removeAttribute('aria-disabled');
  button.disabled=unavailable && !releaseRun;
  const help='Only selected books held for a saved review can be handed to the app. The others stay as they are.';
  if(!attentionSelection() && $('batch-help').textContent!==help)$('batch-help').textContent=help;
}
function bulkPassSentence(pass){
  if(!pass)return '';
  if(pass.action==='started')return ' Automatic processing has started. It scans the library first, so this may take a while.';
  if(pass.action==='continued')return ' Automatic processing continued where it paused.';
  if(pass.action==='running')return pass.visit==='next_run'?' Automatic processing is running but has already passed these books. Press Start automatic processing above after it finishes.':' Automatic processing is running and will reach these books.';
  if(pass.action==='pending')return {conversion:' Automatic processing will start by itself when audiobook conversion finishes or is paused.',scan:' Automatic processing will start by itself when the library scan ends or is stopped.',stopping:' Automatic processing will start by itself when it has stopped.'}[pass.pending_kind] || '';
  if(pass.action==='blocked')return ' Automatic processing did not start.'+(pass.reason?' '+pass.reason:'');
  return '';
}
async function startReleaseSelected(items){
  if(releaseRun || ended || recoveryDisconnected || !items.length)return;
  if(busy){pressLater('toolbar:release-selected','release_selected','',()=>startReleaseSelected(items));message(laterLine(laterFor('toolbar:release-selected')));return;}  // ruling 35
  releaseRun=true;busy=true;pageRun={kind:'release_selected',done:null,total:null,started:Date.now()};$('release-selected-status').textContent='';controls();
  let text='',warn=false;
  try{
    const answer=await request('/api/audiobook/release-selected',{library:'Audiobooks',items:items.map(row=>({id:row.id,revision:row.revision}))});
    if(answer.automatic_processing && state)state={...state,automatic_processing:answer.automatic_processing};
    const released=Number(answer.released) || 0,failed=Array.isArray(answer.refused)?answer.refused.length:0,pass=answer.pass;
    warn=failed>0 || pass?.action==='blocked' || pass?.visit==='next_run';
    text=`Discarded ${released.toLocaleString()} of ${items.length.toLocaleString()} saved reviews.${bulkPassSentence(pass)}${pass?.action==='blocked' || pass?.visit==='next_run'?'':' Find them under Status: Started over.'}`+(failed?` ${failed.toLocaleString()} were not changed. Check their status.`:'');
    retryEpoch++;
  }catch(error){text=error.httpStatus?"The reviews weren't discarded. Check the status above.":lostLine('discard');warn=true;if(!error.httpStatus)refreshFailed(error);}
  finally{releaseRun=false;busy=false;pageRun=null;}
  const status=$('release-selected-status');status.textContent=text;status.classList?.toggle?.('retry-refused',warn);renderAutomatic();controls();
  if(!recoveryDisconnected && !ended){lastKey=null;try{await refresh(true);}catch(error){if(!error.httpStatus)refreshFailed(error);}}
  controls();status.focus?.({preventScroll:true});
}
$('release-selected').addEventListener('click',()=>{
  const button=$('release-selected');if(button.disabled || button.getAttribute?.('aria-disabled')==='true')return;
  const items=releaseSelectable(),selected=rows.filter(row=>row.kind==='candidate' && selectedBooks.has(row.id)).length;if(!items.length)return;
  if(items.length===1)openDiscardDialog('release',items,()=>startReleaseSelected(items),button);
  else openDiscardDialog('bulk',items,()=>startReleaseSelected(items),button,selected-items.length);
});
// Retry all (Attention spec section 6): the server's whole Can retry group, not the visible page,
// after an inline confirmation. The server runs one book at a time; its count arrives with each poll.
function openRetryAll(){
  const counts=state?.audiobook_jobs?.attention_counts || {},count=Number.isInteger(counts.retry)?counts.retry:0,queued=state?.audiobook_jobs?.queued;
  if(count<2 || bulkRunning() || busy || ended || recoveryDisconnected)return;
  const cleanable=state?.audiobook_jobs?.working_cleanable;
  retryAllConfirm={count,queued:Number.isInteger(queued) && queued>0?queued:0,cleanable:Number.isInteger(cleanable) && cleanable>0?cleanable:0};stripNote='';renderAttentionGroups();
  $('retry-all-cancel').focus?.({preventScroll:true});
}
function closeRetryAll(){if(!retryAllConfirm)return;retryAllConfirm=null;renderAttentionGroups();$('retry-all').focus?.({preventScroll:true});}
function retryReceiptText(run,includeProgress=true){
  if(!run)return '';
  const n=value=>Number.isInteger(value)&&value>=0?value.toLocaleString():'unavailable';
  if(run.state==='running')return includeProgress?'Requesting retries — '+n(run.done)+' of '+n(run.total)+' processed':'Requesting retries.';
  if(run.accepted===0 && Number.isInteger(run.refused) && run.refused>0)return 'No retry requests accepted. '+n(run.refused)+' refused. No conversion started from this request.';
  let line='Retry requested for '+n(run.accepted)+' of '+n(run.total)+' books.';
  if(run.refused>0)line+=' '+n(run.refused)+' refused.';
  const counts=run.progress?.schema==='books-retry-progress-v1'?run.progress.counts:null;
  if(counts && includeProgress)line+=' '+['waiting','checking','queued','running','completed','stopped'].map(key=>n(counts[key])+' '+key).join(' · ')+'.';
  else if(!counts)line+=' Current retry progress unavailable.';
  else line+=' '+(counts.running?'Conversion is running.':counts.checking?'Retry checks are running.':counts.queued?'Conversion jobs are queued.':counts.waiting?'Waiting for retry checks.':counts.stopped?'Some retry checks stopped.':counts.completed?'Retry checks finished.':'Retry request finished.');
  const stalled=!counts || (counts.waiting>0 && !counts.checking && !counts.queued && !counts.running);
  const blocked=run.receipt_error || (stalled?(run.worker?.reason || run.start_outcome?.reason || run.progress?.targets?.find(item=>item.reason)?.reason):'');
  if(blocked)line+=' '+blocked;
  else if(counts && (counts.waiting || counts.checking) && !counts.queued && !counts.running)line+=' Retry requests are saved; conversion has not started. Check the status above.';
  return line;
}
function acceptBulkResponse(result){
  const run=result?.retry_all;
  if(!run || typeof run.id!=='string')throw Error('Retry request receipt unavailable; check the current status before trying again.');
  retryEpoch++;retryAllRun={id:run.id,ended:false};
  state={...state,audiobook_jobs:{...(state?.audiobook_jobs || {}),retry_all:run}};
  $('retry-selected-status').textContent='';stripNote=retryReceiptText(run,false);
}
async function startRetryAll(){
  if(!retryAllConfirm || bulkRunning() || busy || ended || recoveryDisconnected)return;
  const confirm=retryAllConfirm;
  retryAllConfirm=null;busy=true;stripNote='';retryAllRun={id:bulkRun()?.id,ended:true,suppressReceipt:true};$('retry-selected-status').textContent='';controls();
  try{acceptBulkResponse(await request('/api/audiobook/retry-all',{library:'Audiobooks'}));}
  catch(error){
    // The rest of ruling 35 (ruling 37): a scan that began after the page looked: Retry all waits for it and is sent again.
    if(error.body?.code==='scanning'){retryAllConfirm=confirm;const item=pressLater('toolbar:retry-all-go','retry_all','',()=>startRetryAll(),scanSeen());stripNote=laterLine(item)+' Press it again to cancel.';}
    else stripNote=error.httpStatus?(error.message || 'Retry requests were not accepted. Check the status above.'):lostLine('bulk');if(!error.httpStatus)refreshFailed(error);}
  finally{busy=false;}
  controls();$('retry-all-status').focus?.({preventScroll:true});
}
function finishRetryAll(run){
  retryAllRun.ended=true;stripNote=retryReceiptText(run,false);
  setTimeout(async()=>{if(!recoveryDisconnected && !ended){lastKey=null;try{await refresh(true);}catch(error){if(!error.httpStatus)refreshFailed(error);}}controls();},0);
}
const attentionLabels={all:'All',files_missing:'Missing files',title_author:'Title or author',author_unclear:'Author unclear',same_author:'Same author?',name_taken:'Name taken',part_of_book:'Part of a bigger book',files_unclear:'Files unclear',order_unclear:'Order unclear',retry:'Can retry',repair:'Can repair',reacquire:'Need to reacquire',checking:'Retry checks',changed:'Original changed',audiobook:'Audiobook problem',other:'Other',unsupported:'M4B feature unsupported'};
// All = the sum of these keys = the shortcut = the Jobs line (Judy 2026-10-24, section 2): the "Needs your answer" set first.
const NEEDS_KEYS=['files_missing','title_author','author_unclear','same_author','name_taken','part_of_book','files_unclear','order_unclear'];  // 0.22.0 review (Judy, B3): three hold chips
const attentionKeys=['all',...NEEDS_KEYS,'retry','repair','reacquire','checking','changed','audiobook','other','unsupported'];
function attentionTotal(jobs){
  const counts=jobs?.attention_counts;
  if(!counts || typeof counts!=='object')return jobs?.failed || 0;
  return attentionKeys.slice(1).reduce((sum,key)=>sum+(Number.isInteger(counts[key])?counts[key]:0),0);
}
function renderAttentionGroups(){
  const shown=view==='candidates' && filters[view]==='output_attention',strip=$('attention-groups');strip.hidden=!shown;if(!shown)return;
  const counts=state?.audiobook_jobs?.attention_counts || {},value=key=>Number.isInteger(counts[key])?counts[key]:0,total=attentionTotal({attention_counts:counts});
  const active=globalThis.document?.activeElement;
  if(attentionGroup!=='all' && attentionGroup!=='retry' && counts[attentionGroup]===0){
    // The selected group emptied: back to All, and focus moves there if it was in the strip or lost. Checking empties
    // into Can retry instead: the books Sergei waited for are there (RefusedRetry follow-up, section 2).
    const lost=!active || active===globalThis.document?.body || strip.contains?.(active),next=attentionGroup==='checking'?'retry':'all';
    // 0.22.1 (Futaba m-14): the chip emptied because its last row was settled; the strip line saying what happened (a
    // delete's outcome) stays across this one fall-back. A chip or filter Sergei changes still clears it.
    attentionGroup=next;retryAllConfirm=null;
    setTimeout(()=>{updateList();if(lost)$('group-'+next).focus?.({preventScroll:true});},0);
  }
  for(const key of attentionKeys){
    const button=$('group-'+key),count=key==='all'?total:value(key),text=`${attentionLabels[key]} · ${key==='reacquire' && !Number.isInteger(counts[key])?'unavailable':count.toLocaleString()}`;
    if(button.textContent!==text)button.textContent=text;
    button.setAttribute('aria-pressed',String(attentionGroup===key));
    if(key==='all')button.title=`Show all ${total.toLocaleString()} books that need attention.`;
    if(key==='unsupported')button.title='Show M4B books with a feature the app cannot preserve yet.';
    // A group at zero is hidden, except All and Can retry; it stays while selected or focused.
    button.hidden=key!=='all' && key!=='retry' && !(key==='reacquire' && !Number.isInteger(counts[key])) && value(key)===0 && attentionGroup!==key && active!==button;
  }
  // A set whose chips are all hidden hides its label too (the Stopped set always shows Can retry).
  if($('attention-set-needs'))$('attention-set-needs').hidden=NEEDS_KEYS.every(key=>$('group-'+key).hidden);
  // Books automatic processing has not settled yet are counted, never silently missing (0.22.0 review B5.2).
  const sweep=$('attention-sweep');
  if(sweep){const n=stillChecking(),running=researchChecking();
    const text=!n?'':running?`Still checking ${plural(n,'book','books')}. More may appear here.`:`${plural(n,'book is','books are')} waiting to be checked.`+(state?.automatic_processing?.can_start===true?` ${automaticStartWord()} automatic processing to check ${n===1?'it':'them'}.`:'');
    if(sweep.textContent!==text)sweep.textContent=text;sweep.hidden=!text;}
  const queueLine=$('queue-line');
  if(queueLine){const n=queueState.queued.length,first=queueState.queued[0],said=n && first.blocker?blockerSentence(queueBlocker(first)).text:'';
    // 0.30.0 (Judy's spec 2.3): the queue strip says the same sentence as the book row and the Waiting list. Futaba's QA,
    // slice D item 2: an action nothing blocks (blocker null, about to run) names no wait (it read "It runs when the app is free.").
    const text=!n?'':[n===1?'1 action waiting.':`${n.toLocaleString()} actions waiting, one at a time. First: ${queueWord(first.action)}: ${first.title || 'a book'}.`,said].filter(Boolean).join(' ');
    if(queueLine.textContent!==text)queueLine.textContent=text;queueLine.hidden=!text;}
  const run=bulkRun(),running=run?.state==='running';
  if(retryAllRun && !retryAllRun.ended && run?.id===retryAllRun.id && !running)finishRetryAll(run);
  const all=$('retry-all'),confirm=retryAllConfirm,allLabel=`Retry all (${value('retry').toLocaleString()})`;
  all.hidden=attentionGroup!=='retry' || value('retry')<2 || !!confirm;
  if(all.textContent!==allLabel)all.textContent=allLabel;
  all.title=`Request retries for these ${value('retry').toLocaleString()} books. Each book is checked before a conversion job can be queued.`;
  all.disabled=running || ended || recoveryDisconnected;  // ruling 35: another press of the page never disables it
  // The confirmation keeps the count it opened with; polls never rebuild it.
  $('retry-all-confirm').hidden=!confirm || attentionGroup!=='retry';
  if(confirm){
    const question=`Request retries for ${confirm.count.toLocaleString()} books? Each book is checked before a conversion job can be queued.`+clearsClause(confirm.cleanable),go=`Request ${confirm.count.toLocaleString()} retries`;
    if($('retry-all-question').textContent!==question)$('retry-all-question').textContent=question;
    if($('retry-all-go').textContent!==go)$('retry-all-go').textContent=go;
    $('retry-all-go').disabled=running || ended || recoveryDisconnected;
  }
  // The live region announces only the start and the end; the running count sits outside it.
  const countsForRun=run?.progress?.schema==='books-retry-progress-v1'?run.progress.counts:null;
  const count=running?`${Number(run.done).toLocaleString()} of ${Number(run.total).toLocaleString()} processed`:countsForRun?['waiting','checking','queued','running','completed','stopped'].map(key=>`${Number(countsForRun[key]).toLocaleString()} ${key}`).join(' · '):'';
  if(run && !retryAllRun?.suppressReceipt && (!retryAllRun || run.id===retryAllRun.id))stripNote=retryReceiptText(run,false);
  if($('retry-all-status').textContent!==stripNote)$('retry-all-status').textContent=stripNote;
  if(!stripNote)stripShow=null;renderStripShow();
  if($('retry-all-count').textContent!==count)$('retry-all-count').textContent=count;
  $('retry-all-line').hidden=!stripNote && !count;
}
for(const key of attentionKeys)$('group-'+key).addEventListener('click',()=>{if(attentionGroup===key)return;attentionGroup=key;resetStrip();renderAttentionGroups();return updateList();});
$('retry-all').addEventListener('click',()=>{if($('retry-all').disabled)return;openRetryAll();});
// Retry selected (v0.16.12): in Output needs attention, the selected books that can be retried or repaired, one
// press each through the same queued-next path as Retry, after one confirmation (as Retry all).
function attentionSelection(){return view==='candidates' && filters[view]==='output_attention';}
// The bulk dialogs say how many of the books have leftover working files, cleared first (decisions A and O10).
function clearsClause(count){return count>0?` ${count.toLocaleString()} of them ${count===1?'has':'have'} leftover working files, which are cleared first.`:'';}
function retrySelectable(){
  return rows.filter(row=>row.kind==='candidate' && selectedBooks.has(row.id)).map(row=>({row,action:rowAction(row)}))
    .filter(item=>item.action && (item.action.kind==='retry' || item.action.kind==='repair') && item.action.data?.allowed===true && !queuedFor(item.row) && !queueRunning(item.row));
}
function conditionalRetries(items){return items.filter(item=>!!refusalCurrent(item.row)).length;}
function renderRetrySelected(){
  const shown=attentionSelection(),button=$('retry-selected'),count=shown?retrySelectable().length:0,confirm=retrySelectedConfirm;
  // In the two chips where Approve as is works, Retry selected hides (Judy 2026-10-24, section 5).
  $('queue-books').hidden=shown;button.hidden=!shown || !!confirm || needsChip();
  const label=`Retry selected (${count.toLocaleString()})`;if(button.textContent!==label)button.textContent=label;
  button.title=count?`Request retries for these ${count.toLocaleString()} selected books. Each book is checked before a conversion job can be queued.`:'Select books that can be retried or repaired.';
  button.disabled=!count || ended || recoveryDisconnected || bulkRunning() || retrySelectedRun;
  // A "Needs your answer" chip without bulk Approve has no batch action, so no help line (0.22.0 review B3).
  const help=bulkChip()?'Approve as is uses the names shown on each row. Books that need a different action are left out.':needsChip()?'':shown?(conditionalRetries(retrySelectable())?'Previous attempts were refused. Check each book\'s reason before retrying.':'Only selected books that can be retried or repaired can request new checks.'):'Only ready selected revisions are queued. Candidates needing review remain selected.';
  if($('batch-help').textContent!==help)$('batch-help').textContent=help;$('batch-help').hidden=!help;
  $('retry-selected-confirm').hidden=!shown || !confirm || needsChip();
  if(confirm){
    const question=`Request retries for ${confirm.items.length.toLocaleString()} selected books? Each book is checked before a conversion job can be queued.`+clearsClause(confirm.items.filter(item=>workingOf(item.row)?.state==='cleanable').length),go=`Request ${confirm.items.length.toLocaleString()} retries`;
    if($('retry-selected-question').textContent!==question)$('retry-selected-question').textContent=question;
    if($('retry-selected-go').textContent!==go)$('retry-selected-go').textContent=go;
    $('retry-selected-go').disabled=ended || recoveryDisconnected || retrySelectedRun;
  }
}
function closeRetrySelected(){if(!retrySelectedConfirm)return;retrySelectedConfirm=null;controls();$('retry-selected').focus?.({preventScroll:true});}
async function startRetrySelected(){
  const confirm=retrySelectedConfirm;if(!confirm || retrySelectedRun || bulkRunning() || busy || ended || recoveryDisconnected)return;
  retrySelectedConfirm=null;retrySelectedRun=true;busy=true;stripNote='';retryAllRun={id:bulkRun()?.id,ended:true,suppressReceipt:true};$('retry-selected-status').textContent='';controls();
  try{
    const items=confirm.items.map(({row,action})=>({id:row.id,revision:row.revision,job_id:row.creation.job.job_id,kind:action.kind}));
    acceptBulkResponse(await request('/api/audiobook/retry-all',{library:'Audiobooks',items},PRESS_TIMEOUT));
  }catch(error){
    if(error.body?.code==='scanning'){retrySelectedConfirm=confirm;const item=pressLater('toolbar:retry-selected-go','retry_selected','',()=>startRetrySelected(),scanSeen());stripNote=laterLine(item)+' Press it again to cancel.';}  // ruling 35's rest
    else stripNote=error.httpStatus?(error.message || 'Retry requests were not accepted.'):lostLine('bulk');if(!error.httpStatus)refreshFailed(error);}
  finally{retrySelectedRun=false;busy=false;}
  controls();$('retry-all-status').focus?.({preventScroll:true});
}
$('retry-selected').addEventListener('click',()=>{
  if($('retry-selected').disabled)return;const items=retrySelectable();if(!items.length)return;
  retrySelectedConfirm={items};$('retry-selected-status').textContent='';controls();$('retry-selected-cancel').focus?.({preventScroll:true});
});
$('retry-selected-go').addEventListener('click',later('toolbar:retry-selected-go','retry_selected',()=>{if($('retry-selected-go').disabled)return;return startRetrySelected();}));
$('retry-selected-cancel').addEventListener('click',()=>closeRetrySelected());
$('retry-selected-confirm').addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault?.();closeRetrySelected();}});
$('retry-all-go').addEventListener('click',later('toolbar:retry-all-go','retry_all',()=>{if($('retry-all-go').disabled)return;return startRetryAll();}));
$('retry-all-cancel').addEventListener('click',()=>closeRetryAll());
$('retry-all-confirm').addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault?.();closeRetryAll();}});
$('retry-job').addEventListener('click',()=>{if($('retry-job').getAttribute?.('aria-disabled')==='true' || retryPending)return;retryJob();});
// The details panel's Cancel retry / Cancel repair beside a queued face (Judy 1.3), the same press as the row's.
$('retry-cancel').addEventListener('click',event=>{if(event?.repeat || $('retry-cancel').hidden || !selectedRow)return;const item=queuedFor(selectedRow);if(item && item.action!=='delete')cancelQueued(selectedRow,item.action);else if(!item && withdrawable(selectedRow))withdrawRequest(selectedRow);});
$('recovery-cancel').addEventListener('click',()=>closeRecoveryDialog());
$('recovery-confirm').addEventListener('click',deleteRecoveryCopies);
$('recovery-dialog').addEventListener('cancel',event=>{event.preventDefault();closeRecoveryDialog();});
$('recovery-dialog').addEventListener('keydown',event=>{if(!recoveryConfirmation)return;if(event.key==='Escape'){event.preventDefault();closeRecoveryDialog();}else if(event.key==='Tab'){event.preventDefault();const first=$('recovery-cancel'),last=$('recovery-confirm');(document.activeElement===first?last:first).focus();}});

const automaticStates=new Set(['Idle','Running','Stopping','Paused','Completed','Needs attention']);
function settleAutomaticRequest(flight){
  if(!flight || automaticFlight!==flight)return;
  automaticFlight=null;automaticRequest=null;
  // Q8 (Sergei 2026-11-17): Stop acts at once and leaves busy alone: another press in flight keeps its own. Only a Stop
  // that took over a Start in flight releases the busy that Start set (its own settle is skipped then).
  if(flight.kind!=='stop' || flight.tookOver)busy=false;
}
function reconcileAutomaticRequest(automatic){
  const flight=automaticFlight;if(!flight)return;
  const changed=automatic?.run_id!==flight.run_id || automatic?.state!==flight.state || automatic?.failure?.id!==flight.failure_id;
  const confirmed=flight.kind==='start'?['Running','Needs attention','Completed','Paused'].includes(automatic?.state):
    flight.kind==='stop'?['Stopping','Paused','Completed','Needs attention','Idle'].includes(automatic?.state):!startPending(automatic);
  if(recoveryDisconnected || ended || !automaticStates.has(automatic?.state) || (changed && confirmed))settleAutomaticRequest(flight);
}
function setText(id,value){if($(id).textContent!==value)$(id).textContent=value;}
function automaticPhase(value){return {discovery:'discovery',research:'metadata research',conversion:'audiobook jobs',paused:'saving pending work',completed:'finishing the pass'}[value] || 'pending work';}
// A pending start (O12). 0.30.0 (Judy's spec 1.6 and 5): the Waiting list's line, which names the one conversion row.
function pendingNotice(kind){
  if(kind==='conversion'){const conversions=liveRows(workOf()).filter(row=>row.kind==='conversion' && ['running','pausing'].includes(row.state));return conversions.length===1?`It starts when ${rowName(conversions[0])} finishes or is paused.`:'It starts when audiobook conversion finishes or is paused.';}
  if(kind==='scan')return 'It starts when the library scan ends or is stopped.';
  if(kind==='stopping')return 'It starts when automatic processing has stopped.';
  return '';
}
function startPending(automatic){const kind=automatic?.start_pending?.kind;return ['conversion','scan','stopping'].includes(kind)?kind:null;}
function researchChecking(){return !ended && !recoveryDisconnected && state?.automatic_processing?.state==='Running' && Number.isInteger(state?.automatic_processing?.research?.researching) && state.automatic_processing.research.researching>0;}
function renderAutomaticEligibility(){
  const automatic=state?.automatic_processing;
  const resume=automatic?.state==='Paused',verb=resume?'Resume':'Start';
  setText('start-automatic',verb+' automatic processing');
  $('start-automatic').setAttribute('aria-label',verb+' automatic processing');
  let reason='';
  if(ended)reason=verb+' is unavailable: the local server is stopping or stopped.';
  // 0.31.1 (Futaba's QA, minor 2): loading has finished and the engine answers; only the library status is still missing.
  else if(loadingActive && loadedByShell() && !(state && partReady('jobs')))reason=AUTOMATIC_PREPARING;
  else if(recoveryDisconnected || typeof automatic?.can_start!=='boolean')reason=verb+' availability is unknown. Waiting for the local server.';
  else if(automaticRequest==='start')reason=verb+' requested. Waiting for the app to respond.';
  else if(draftLeaseFailure || (manualDraftLease?.active && !manualDraftLease.confirmed))reason='';
  // A pending start (O12): the notice says what it waits for, in place of the block reason; Start stays disabled.
  else if(startPending(automatic))reason=pendingNotice(startPending(automatic));
  else if(automatic.can_start!==true)reason=automatic.start_block_reason || verb+' availability is unknown. Waiting for the local server.';
  setText('automatic-start-reason',reason);
  $('automatic-start-reason').hidden=$('library').value!=='Audiobooks' || !reason;
  $('start-automatic').title=reason || (resume?'Continue saved discovery, metadata research and pending audiobook jobs.':'Discover audiobooks, research public metadata, and convert confident matches. Uncertain books stay held.');
  $('start-automatic').setAttribute('aria-describedby','automatic-start-reason automatic-status automatic-request');
}
function renderAutomatic(){
  // Futaba's 0.22.1 QA, m-7: every answer re-rendered this, so between the library part and the jobs part the page said
  // "Automatic processing: status unavailable", words 3.5 removed: "unavailable" is for a failure, "loading…" for waiting.
  if(loadingActive && !(state && partReady('jobs')))return loadPlaceholders();
  const automatic=state?.automatic_processing,known=automaticStates.has(automatic?.state),stale=recoveryDisconnected || ended?'Last confirmed — ':'';
  reconcileAutomaticRequest(automatic);
  // Futaba m-4: "Stopping automatic processing…" stayed after the state read Paused. It goes once the Stop has landed and
  // automatic processing is no longer stopping (another line written since is left alone).
  if(automaticRequest!=='stop' && known && automatic.state!=='Stopping' && $('message')?.textContent===STOPPING_LINE)message();
  const shown=automatic?.state==='Needs attention'?'Stopped — needs attention':automatic?.state;
  setText('automatic-status',(!known || stale?'Current processing status unavailable. ':'')+stale+'Automatic processing: '+(known?(stale?automatic.state:shown):'status unavailable'));
  setText('automatic-request',automaticRequest==='start'?(automaticFlight?.state==='Paused'?'Resume':'Start')+' requested. Waiting for the app to respond.':automaticRequest==='stop'?'Requesting automatic stop…':automaticRequest==='cancel-start'?'Cancelling the queued start…':'');
  renderAutomaticEligibility();
  let detail='';
  if(automatic?.state==='Stopping')detail='Stopping automatic processing — '+(automatic.reason || automaticPhase(automatic.phase));
  else if(automatic?.state==='Paused')detail='Automatic processing is paused. Resume automatic processing to continue.'+(automatic.can_start!==true && automatic.start_block_reason?' '+automatic.start_block_reason:'');
  else if(automatic?.state==='Completed'){
    const converted=verifiedCount(state?.audiobook_jobs?.converted_total),approved=verifiedCount(state?.audiobook_jobs?.approved_total),held=verifiedCount(automatic.research?.held);
    detail=converted!==null && approved!==null && approved>=converted && held!==null?'Automatic pass complete — '+converted+' converted · '+held+' held':'Automatic pass complete — result counts unavailable';
    // 0.31.0 (section 6): the line speaks of one pass and read as "all done"; it says what is still left, from the engine's state.
    const left=workOf().state;
    detail+=['working','paused','continues'].includes(left)?' Other jobs are still running or waiting.':left==='background_only'?' Background look-ups continue.':'';
  }else if(automatic?.state==='Running' && automatic.phase==='waiting' && automatic.automatic_retry_enabled===true){
    // 0.31.0 (Judy 5.1): while books wait for an online source the line says so, with the time of the next try when the
    // engine has one. Books that wait for something else only (the library drive, the catalog) keep the 0.30.0 line.
    const before=workOf().before,online=onlineWaits(before)>0;
    if(online)detail='Waiting for an online answer.'+(Number.isFinite(before.next_at) && before.next_at>0?` Next try ${waitingClock(before.next_at)}.`:'');
    else{
      detail='Waiting for metadata sources; saved research retries automatically.';
      const retry=retryDate(automatic.next_retry_at);detail+=retry?' Next automatic retry check: '+retry:' Automatic retry time unavailable';
    }
  }else if(automatic?.state==='Needs attention')detail=(automatic.reason || 'Automatic processing stopped. The app did not report a specific reason.')+
    (automatic.can_start===true?' Start automatic processing to continue.':automatic.start_block_reason?'':' No action is available here yet.');
  else if(automatic?.reason)detail=automatic.reason;
  setText('automatic-detail',detail);$('automatic-detail').hidden=!detail;
  $('stop-automatic').title=!known || stale?'Current processing status unavailable.':automatic.state==='Stopping'?'Automatic processing is stopping.':automatic.can_stop!==true && automatic.state!=='Running'?'Automatic processing is stopped.':'Stop research and pause audiobook jobs. Save pending work; finished books stay in place.';
  $('stop-automatic').setAttribute('aria-describedby','automatic-detail automatic-status automatic-request');
  const research=automatic?.research,counts=research && ['researching','waiting','held'].every(key=>verifiedCount(research[key])!==null);
  setText('research-status',stale+(counts?'Metadata research: '+research.researching+' researching · '+research.waiting+' waiting · '+research.held+' held':'Research status unavailable'));
  const current=automatic?.current;
  const currentText=current && current.title && research?.researching>0?'Current research: '+current.title+' — '+[current.source,current.stage].filter(Boolean).join(' / ')+(research.researching>1?' and '+(research.researching-1)+' more':''):'';
  setText('research-current',currentText);$('research-current').hidden=!currentText;
}
async function automaticAction(kind){
  controls();const button=$({start:'start-automatic',stop:'stop-automatic','cancel-start':'cancel-automatic-start'}[kind]);
  const refused=button.disabled?(button.title || 'it no longer applies'):$('library').value!=='Audiobooks'?'switch to Audiobooks to use it':
    automaticRequest!==null && !(kind==='stop' && automaticRequest!=='stop')?(automaticRequest==='start'?'Start automatic processing is still being sent':'another automatic processing press is still being sent'):'';
  // A queued press the page turns away when its turn comes says why (it used to vanish without a word).
  if(refused){if(drainingPress)message(`${laterWord(drainingPress.kind)} was not sent: ${refused.replace(/\.$/,'')}.`);return;}
  const automatic=state?.automatic_processing,flight={kind,run_id:automatic?.run_id,state:automatic?.state,failure_id:automatic?.failure?.id};
  if(kind==='stop'){
    // Q8: Stop acts at once, never queued behind another press, and never touches busy. A press already in flight may
    // reach the engine after this Stop and start the queue again; once every such press has landed the page pauses
    // audiobook jobs again (stopAfterFlights, drainLater), so the job Stop paused stays paused.
    flight.tookOver=automaticRequest!==null;if(stopFlightsBusy())stopAfterFlights=true;
    for(const queued of [...laterPresses])if(['resume','start_automatic'].includes(queued.kind))cancelLater(queued.key);
    message(STOPPING_LINE);automaticFlight=flight;automaticRequest=kind;renderAutomatic();controls();
  }else{
    if(kind==='start')stopAfterFlights=false;  // Senua S-m2: his Start after Stop is never undone by Stop's late re-pause
    automaticFlight=flight;automaticRequest=kind;busy=true;renderAutomatic();controls();message();}
  let refreshNeeded=false;
  try{
    const result=await request('/api/automatic/'+kind,{},60000);
    if(automaticFlight!==flight)return;
    const acknowledged=result.automatic_processing || result.state?.automatic_processing;
    if(!automaticStates.has(acknowledged?.state) || typeof acknowledged.can_start!=='boolean' || typeof acknowledged.can_stop!=='boolean')throw Error('Current processing status unavailable. Check the current status before trying again.');
    if(state)state={...state,automatic_processing:acknowledged};
    if(kind==='cancel-start' && result.cancelled===true)message('Start cancelled. Pending work is kept.');
    else if(kind==='cancel-start' && result.cancelled===false)message('Too late to cancel: automatic processing has already started.');
    settleAutomaticRequest(flight);renderAutomatic();controls();
    refreshNeeded=true;
  }catch(error){
    if(automaticFlight!==flight)return;
    if(error.automaticProcessing && state)state={...state,automatic_processing:error.automaticProcessing};
    settleAutomaticRequest(flight);renderAutomatic();controls();
    message(error.message);
    if(error.httpStatus)refreshNeeded=true;else refreshFailed(error);
  }finally{settleAutomaticRequest(flight);renderAutomatic();controls();}
  if(refreshNeeded){
    try{lastKey=null;if(await refresh(true))clearConnectionNotice();}
    catch(error){if(error.httpStatus)message(error.message);else refreshFailed(error);}
  }
  // Cancel automatic start: every other toolbar button is disabled, so focus moves to the notice.
  if(kind==='cancel-start' && (!document.activeElement || document.activeElement===button || document.activeElement===document.body)){const notice=$('automatic-start-reason');notice.setAttribute('tabindex','-1');notice.focus?.({preventScroll:true});}
}
$('cancel-automatic-start').addEventListener('click',()=>automaticAction('cancel-start'));
{const start=later('toolbar:start-automatic','start_automatic',()=>automaticAction('start'));$('start-automatic').addEventListener('click',event=>{if(automaticRequest==='start')return;return start(event);});}
// Q8 (Sergei 2026-11-17): Stop automatic processing bypasses the page queue, like Pause audiobook jobs.
$('stop-automatic').addEventListener('click',()=>{if($('stop-automatic').disabled)return;return automaticAction('stop');});
function recordedApproval(row){
  if(row.metadata_approved!==true)return '';
  const approval=row.review_context?.automatic_approval;
  if(approval && typeof approval==='object' && !Array.isArray(approval) && typeof approval.matcher_version==='string' && typeof approval.work_id==='string')return 'Approved automatically';
  if(row.review_context?.metadata_actor==='user')return 'Approved manually';
  return '';
}
function candidateTitle(row){return recordedApproval(row) && row.review?.title?'Canonical title: '+row.review.title:'Title clue: '+(row.title_clue || 'Unknown');}
function memberComponents(member,row){
  const key=member.member_key || member.path;
  const components=Array.isArray(member.components)?member.components:(row.metadata_facts?.collection?.components || []).filter(item=>item.source_keys?.includes(key) || item.source_spans?.some(span=>span.source_key===key));
  return components.filter(item=>typeof item.title==='string' && item.title).map(item=>[item.title,Array.isArray(item.authors) && item.authors.length?'Author: '+item.authors.join('; '):'',Number.isSafeInteger(item.order)?'Recorded component order: '+item.order:''].filter(Boolean).join(' · '));
}
function recordingMarker(row){
  return {possible:'Recording review — possible duplicate recording',related_distinct:'Recording review — distinct recording verified',verified_identical:'Recording review — identical recording verified'}[row.duplicate_review?.state] || '';
}
function provenanceFacts(row){
  const recorded=row.metadata_facts;if(!recorded || typeof recorded!=='object')return {};
  const facts={},language=recorded.original_language;
  if(language && typeof language==='object')facts['Original work language']=language.status==='unknown'?'Unknown':language.value || 'Unknown';
  if(recorded.recording_language?.value)facts['Recording language']=recorded.recording_language.value;
  const title={published_english:'Published English title',verified_original:'Verified original title',source_russian:'Russian source title'}[recorded.title_basis];if(title)facts['Title source']=title;
  if(recorded.author_folder_basis==='verified_full_name')facts['Author folder']='Verified full name';
  if(recorded.series_state==='omitted_unknown')facts.Series='Not established';
  if(recorded.collection?.kind==='fan_assembly'){facts['Collection type']='Fan-made compilation';if(Number.isSafeInteger(recorded.collection.component_count) && recorded.collection.component_count>=0)facts['Verified component works']=recorded.collection.component_count;}
  const cover={embedded:'Embedded artwork',neutral:'Neutral artwork',absent:'No artwork available'}[recorded.cover?.kind];if(cover)facts.Cover=cover;
  return facts;
}
function recordingFacts(row){
  const marker=recordingMarker(row),review=row.duplicate_review;if(!marker)return {};
  const facts={'Recording review':marker.replace('Recording review — ',''),'Recording review result':review.blocking===true?'Blocking':review.blocking===false?'Nonblocking':'Unavailable'};
  if(review.state==='possible' && review.blocking===true)facts['Recording review reason']='Possible duplicate recording — compare the related recordings.';
  const related=Array.isArray(review.related)?review.related.filter(item=>typeof item.title==='string' && item.title):[];
  related.forEach((item,index)=>{facts['Related recording '+(index+1)]=[item.title,item.edition?'Edition: '+item.edition:'',item.narrator?'Narrator: '+item.narrator:'',item.language?'Recording language: '+item.language:''].filter(Boolean).join(' · ');});
  return facts;
}
const attentionCopy={retry:['Stopped — ready to retry','Safe to retry now.'],space:['Stopped — not enough disk space','Free up disk space, then retry.'],repair:['Damaged — can repair',''],
  unsupported:["Can't convert — M4B feature unsupported",'Nothing to do for now.'],other:['Stopped — see details','The conversion stopped. Select the row to read the technical message.'],
  changed:['Original changed since checked','The app left this original in place. Recovery copies are not kept.'],missing:['Audiobook missing','Recovery copies are kept until the audiobook is verified.'],
  unverified:['Audiobook not verified','Recovery copies are kept until the audiobook is verified.']};
// A refused Retry or Repair (RefusedRetry spec, 2026-10-19). The server sends a typed cause and fix; these are the
// words. Behaviour comes from the fix, copy from the cause, never from the server's English reason. A missing or
// unknown cause reads as 'unknown', whose fix is 'update'.
// {Verb} and {verb} follow the refusal's kind: Retry, or Repair for a refused Repair (follow-up, point 3b).
const refusalCopy={unsupported_file:["Can't convert — M4B feature unsupported","the app doesn't support how this M4B is built. Nothing to do for now."],
  working_files:['Stopped — waiting for cleanup','working files from an earlier attempt are still present. {Verb} after they are cleared.'],
  source_changed:['Stopped — review changed',"the book's review or source files changed. Start over sends it back to automatic processing."],
  file_problem:['Stopped — check refused','the previous check stopped. Read the recorded reason before you {verb}.'],
  unknown:['Stopped — {verb} refused','']};
const refusalFixes={unsupported_file:'update',working_files:'wait',source_changed:'review',file_problem:'user',unknown:'update'};
function verbed(text,verb){return text.replaceAll('{Verb}',verb).replaceAll('{verb}',verb.toLowerCase());}
// The read-only dry run before "ready to retry" (RefusedRetry follow-up, section 2): not finished, or could not open
// the source. The checking text is also the disabled Retry's reason (the server sends the same words).
const precheckCopy={pending:['Stopped — checking the M4B','The app is checking this M4B before offering Retry. The row updates itself.'],
  unavailable:["Stopped — can't open the M4B","The app couldn't open this M4B to check it. Check that the library drive is connected, then retry."]};
// A working-files record no longer decides the row (follow-up 2, section 2.2): the live state of the files does. The
// record stays for the Technical detail line (refusalRecord).
function refusalRecord(row){const value=readmissionOf(row);return value?.accepted===false && value.queued_next!==true?value:null;}
function refusalOf(row){const value=refusalRecord(row);return value && value.cause!=='working_files'?value:null;}
// "Review changed": the second wording when the pass will hold the book, the combined wording when one press does both.
const STARTOVER_HINTS={automatic:"the book's review or source files changed. Start over sends it back to automatic processing.",
  manual_draft:"the book's review or source files changed. Start over sets this job aside, but automatic processing will hold the book.",
  combined:"the book's review or source files changed. One press sets this job aside, discards its saved review, and sends the book to automatic processing."};
const BLOCKED_COPY=['Stopped — can\'t clear working files',"Working files from an earlier attempt are still present, and the app can't clear them safely right now.",
  "Working files from an earlier attempt are still present, and the app can't clear them while the original files can't be reached. Check that the library drive is connected."];
function refusalCause(refusal){return Object.hasOwn(refusalCopy,refusal?.cause)?refusal.cause:'unknown';}
function refusalFix(refusal){return ['update','wait','review','user'].includes(refusal?.fix)?refusal.fix:refusalFixes[refusalCause(refusal)];}
// The refusal still decides the row: not stale (the deciding code has not changed since).
function refusalCurrent(row){const refusal=refusalOf(row);return refusal && refusal.stale!==true?refusal:null;}
// A stopped job, or a completed book whose recovery copies the 0.16.8 rule keeps (changed or audiobook).
function attentionOf(row){const job=row?.creation?.job,a=job?.attention;return a && typeof a.group==='string' && (job.state==='Output needs attention' || keptGroup(a))?a:null;}
function mediaFailureText(attention){
  const value=attention?.media_failure;
  if(value?.schema!=='books-media-failure-v1' || !['m4b_feature_unsupported','invalid_m4b_source','source_decode_failed','m4b_part_unrepairable','m4b_part_repair_failed'].includes(value.code) || typeof value.filename!=='string' || !value.filename || typeof value.status!=='string' || typeof value.hint!=='string')return null;
  return {status:value.status,hint:value.hint+(attention.originals_untouched===true?' Original kept.':''),warn:true};
}
function attentionText(row){
  const cleanup=cleanupIdentityText(row);if(cleanup)return cleanup;
  const reacquire=attentionOf(row)?.reacquire;
  if(reacquire?.state==='required')return {status:'Need to reacquire',hint:(reacquire.certainty==='uncertain'?'The app cannot repair this damage without risking missing audio.':'The audio is damaged and cannot be repaired safely.')+' Delete the book, then get a new copy.',warn:true};
  const producer=producerRecoveryText(row);if(producer)return producer;
  const a=attentionOf(row);if(!a)return null;
  if(a.retained_restart || a.fresh_review){
    const saved=readmissionOf(row),fresh=a.retained_restart || a.fresh_review;
    if(saved?.kind==='fresh_conversion' && saved.queued_next===true)
      return {status:queuedNextText(saved),hint:'The current review, destination and original files are checked before a new conversion starts.'};
    const status=a.retained_restart?'Earlier working files kept':'Earlier review used for this attempt';
    const kept=a.retained_restart?'Earlier working files are kept. This attempt can’t be retried or cleared.':'';
    return {status,hint:fresh.refusal || (fresh.allowed?rowActions.fresh_conversion.ready:[kept,fresh.reason].filter(Boolean).join(' ')),warn:true};
  }
  if(a.retryable===true){const next=retryDate(a.retry_at);return {status:'Cleanup waiting',hint:(a.reason || 'Cleanup cannot continue yet.')+' The app will retry automatically.'+(next?' Next retry: '+next:''),warn:true};}
  const destination=a.destination_review;
  if(destination){
    if(destination.state!=='needs_review')return {status:'Destination unavailable — review this book',hint:destination.reason || 'The destination or review changed. Check the current details before retrying.',warn:true};
    const queued=readmissionOf(row);
    if(queued?.queued_next===true)return {status:/paused|stopped|idle/i.test(state?.audiobook_jobs?.state || '')?'Queued — queue paused':queuedNextText(queued),hint:'The saved job is kept. The current sources, review and destination are checked before a new job is created.'};
    return {status:'Queued destination needs review',hint:'This saved job uses a different destination. Retry checks the current book before creating a new job.',warn:true};
  }
  const changed=readmissionOf(row)?.queued_next===true?null:sourceChangedText(a);if(changed)return changed;  // ruling 75b, before the "replace it" line
  const media=mediaFailureText(a);if(media)return media;
  // Futaba 0.30.0 slice D: a file whose damage the app can repair (group repair: a single M4B cut inside its last frame) keeps
  // its "Damaged — can repair" row; the replace-source line names the file's own type (it said "The MP3" for every file).
  if(a.remedy?.kind==='replace_source' && a.remedy.cause==='source_decode_failed' && a.group!=='repair'){
    const type=String(a.remedy.path || '').split('.').pop().toUpperCase(),word={MP3:'The MP3',M4B:'The M4B',M4A:'The M4A'}[type] || (/^[A-Z0-9]{2,5}$/.test(type)?`The ${type} file`:'The audio file');
    return {status:'Source audio needs replacement',hint:`${word} failed its full audio check and can't be repaired by the app. Delete the book, then get a new copy.`,warn:true};
  }
  const kind=a.group==='retry'?(a.cause==='space'?'space':'retry'):a.group==='repair'?'repair':a.group==='unsupported'?'unsupported':a.group==='changed'?'changed':a.group==='audiobook'?(a.cause==='unverified'?'unverified':'missing'):'other',[status,hint]=attentionCopy[kind];
  const readmission=readmissionOf(row);
  if(readmission?.queued_next===true)return {status:queuedNextText(readmission),hint:readmission.kind==='repair'?damageHint(a):readmission.origin==='automatic'?AUTO_QUEUED_HINT:'The book is checked again before it runs.'};
  const refusal=refusalOf(row),verb=refusal?.kind==='repair'?'Repair':'Retry',clause=clearsFirst(row);
  if(refusal && refusal.stale!==true){
    const cause=refusalCause(refusal),[refusedStatus,copy]=refusalCopy[cause],untouched=cause==='unsupported_file' && a.originals_untouched===true?' Originals are untouched.':'';
    const text=cause==='source_changed'?STARTOVER_HINTS[a.startover==='manual_draft'?(a.release_ok===true?'combined':'manual_draft'):'automatic']:copy;
    return {status:verbed(refusedStatus,verb),hint:text?`${verb} was refused: ${verbed(text,verb)}${untouched}`:`${verb} was refused. The app did not report a specific reason.`,warn:true,clause};
  }
  // Leftover working files the app cannot clear stop the row: no control, and nothing Sergei can press fixes it here.
  if(a.working?.state==='blocked' && a.working.stops===true)return {status:BLOCKED_COPY[0],hint:a.working.cause==='originals_unreachable'?BLOCKED_COPY[2]:BLOCKED_COPY[1],warn:true};
  // Precedence after a current refusal: the dry run could not open the source (warning: Sergei can fix it), then it has
  // not finished (muted: it clears by itself), then a stale refusal, then ready.
  if(a.precheck==='unavailable')return {status:precheckCopy.unavailable[0],hint:precheckCopy.unavailable[1],warn:true,clause};
  if(a.precheck==='pending')return {status:precheckCopy.pending[0],hint:precheckCopy.pending[1]};
  // Stale: the app was updated since the refusal; it is information, not an obstacle (muted). A book whose read-only
  // check refuses again under this build is in M4B feature unsupported and reads as that group. A row the dry run covers and
  // passed is ready again and says why; "Stopped — try again" is left for rows the dry run does not cover.
  if(refusal && a.group!=='unsupported'){
    const version=typeof refusal.app_version==='string' && refusal.app_version?refusal.app_version:'';
    if(a.precheck==='passed')return {status:attentionCopy.retry[0],hint:`${verb} was refused${version?' in v'+version:''}. The app was updated, and this M4B now passes its check.`,clause};
    return {status:'Stopped — try again',hint:version?`${verb} was refused in v${version}; the app was updated since. It may work now.`:`${verb} was refused before the app was updated. It may work now.`,clause};
  }
  return {status,hint:kind==='repair'?damageHint(a):kind==='retry' && a.remedy?.kind==='tag_repair'?TAG_REPAIR_HINT:kind==='unsupported' && a.originals_untouched===true?'Nothing to do for now. Originals are untouched.':hint,clause};
}
// " Retry clears leftover working files first." on a cleanable row whose Retry (or Repair) is enabled.
function clearsFirst(row){const action=workingOf(row)?.state==='cleanable'?rowAction(row):null;return action?.data?.allowed===true && CLEARS_FIRST[action.kind]?CLEARS_FIRST[action.kind][2]:'';}
// The Started over marker (follow-up 3, section 2.2; follow-up 4, sections 1.3 and 2): status words and a hint that says
// whether Sergei must act, composed with the live pass state. A null status keeps the existing status chain.
function restartText(row){
  const r=restartOf(row);if(!r || row.creation?.job && r.state!=='queued')return null;
  if(r.state==='queued')return row.creation?.job?{status:null,hint:'Queued by automatic processing after Start over. Nothing to do.'}:null;
  const auto=state?.automatic_processing,known=automaticStates.has(auto?.state) && !recoveryDisconnected && !ended,running=known && auto.state==='Running';
  const held=r.expect==='hold',release=held && r.release_expected===true;
  if(r.state==='held')return heldText(row,r);
  if(r.state==='failed'){
    if(known && !running && auto.can_start!==true && !startPending(auto))return {status:null,hint:`Automatic processing hit an error on this book. It can't start again yet. ${auto.start_block_reason || ''}`.trim(),warn:true};
    return {status:null,hint:`Automatic processing hit an error on this book. Press ${automaticStartWord()} automatic processing above to try again.`,warn:true};
  }
  if(!known)return {status:'Started over — waiting',hint:'Reconnecting to the app. This row updates when it is back.'};
  if(running && r.state==='working')return r.source_wait===true?{status:'Started over — waiting for a source',hint:'Nothing to do. A metadata source is busy. Automatic processing tries again by itself.'}:
    {status:'Started over — researching',hint:'Nothing to do. Automatic processing is looking this book up now. It queues the book if the match is safe.'};
  if(running && r.visit==='next_run')return {status:'Started over — next run',hint:'Automatic processing has already passed this book. Press Start automatic processing above after it finishes.',warn:true};
  if(running)return {status:'Started over — waiting its turn',hint:held?'Nothing to do yet. Automatic processing will hold this book because it has a saved review.'+(release?' Then Let the app handle it appears here.':''):'Nothing to do. Automatic processing will research this book and queue it if the match is safe.'};
  const pending=startPending(auto);
  if(pending){
    const when={conversion:'Automatic processing starts by itself when audiobook conversion finishes or is paused, then',scan:'Automatic processing starts by itself when the library scan ends or is stopped, then',stopping:'Automatic processing starts again by itself once it has stopped, then'}[pending];
    return {status:'Started over — waiting to start',hint:`Nothing to do. ${when} ${held?'holds this book because it has a saved review.'+(release?' Then Let the app handle it appears here.':''):'takes this book.'}`};
  }
  if(auto.can_start===true)return {status:'Started over — waiting for you',hint:held?`Press ${automaticStartWord()} automatic processing above. It will then hold this book because it has a saved review`+(release?', and Let the app handle it appears here.':'.'):`Press ${automaticStartWord()} automatic processing above. It will then research this book and queue it if the match is safe.`,warn:true};
  return {status:'Started over — waiting for you',hint:`Automatic processing can't start yet. ${auto.start_block_reason || ''}`.trim(),warn:true};
}
// Held for a saved review (follow-up 3, sections 2.2 and 4): "saved review kept" when the button can release it.
function heldText(row,marker=null){
  const auto=row.automatic;
  if(auto?.hold==='manual_draft'){
    if(releaseOf(row))return {status:'Held — saved review kept',hint:'A saved review keeps this book held. Let the app handle it clears the preview draft and lets automatic processing take the book. Saved Entered by you evidence is kept.',warn:true};
    if(auto.lease===true)return marker?{status:'Held — Manual draft retained',hint:'You are editing this book. Automatic processing waits until you stop.'}:null;
    return marker?{status:'Held — Manual draft retained',hint:'Automatic processing holds this book because it has a saved review.'}:null;
  }
  if(!marker)return null;
  const retry=retryDate(auto?.retry_at);
  return {status:null,hint:`Nothing to do. Automatic processing couldn't approve this book safely. ${retry?'It tries again after '+retry+', while it is running.':'It tries again later, while it is running.'}`};
}
function releaseText(row){return releaseOf(row)?heldText(row):null;}
function rowState(row){
  const cleanup=cleanupIdentityText(row);if(cleanup)return cleanup;
  const ask=askText(row);if(ask)return ask;
  const attention=attentionText(row);if(attention)return attention;
  const readmission=readmissionOf(row);if(readmission?.queued_next===true)return {status:queuedNextText(readmission),hint:readmission.origin==='automatic'?AUTO_QUEUED_HINT:QUEUED_HINT};
  return restartText(row) || releaseText(row);
}
// The two folded columns, as the second line of the title cell (medium and compact bands).
function titleFacts(row){
  const count=Array.isArray(row.members)?row.members.length:0,files=`${count.toLocaleString()} audio ${count===1?'file':'files'}`,ask=askOf(row);
  // A question row folds its Author and Reader lines here (Judy 0.23.1 section 4.3): the author Approve uses, the reader.
  // Every other row folds the decided author and reader (ruling 74f, Judy 0.24.1 section 3.3); the Clue line never folds.
  const [author,reader]=ask?[bookAuthor(row),typeof ask.reader==='string'?ask.reader.trim():'']:[creditsOf(row).author,creditsOf(row).reader];
  return [author || 'Author not decided yet',reader?'Reader: '+reader:'',files].filter(Boolean).join(' · ');
}
// Ruling 74f (Judy 0.24.1 section 3): the author the app decided, from the engine's row.credits; never row.artists, the raw
// grouping tag, which can be the reader. A row without credits (or not decided) reads as not decided.
const NOT_DECIDED='Not decided yet';
function creditsOf(row){
  const credits=row?.credits && typeof row.credits==='object'?row.credits:{},text=value=>typeof value==='string'?value.trim():'';
  return {author:credits.decided===true?text(credits.author):'',reader:text(credits.reader)};
}
// The Author / reader cell of a row that asks nothing: Author (or "Not decided yet", muted), Reader when one is known, and the
// raw tag as a muted Clue only when it is the only name there is (no author, no reader).
function buildCreditCell(row,td){
  const {author,reader}=creditsOf(row),tag=(Array.isArray(row.artists)?row.artists:[]).join('; ').trim();
  const lines={author:idLine('Author'),reader:idLine('Reader'),clue:idLine('Clue')};
  setValue(lines.author,author || NOT_DECIDED);lines.author.value.className=author?'':'undecided';
  setValue(lines.reader,reader);
  setValue(lines.clue,!author && !reader?tag:'');lines.clue.value.className='undecided';
  td.textContent='';td.append(lines.author,lines.reader,lines.clue);
}
// The Started over summary line (follow-up 3, section 2.3; follow-up 4, section 1.3): global counts, live pass state.
function renderRestartSummary(){
  const line=$('restart-summary');if(!line)return;
  const shown=view==='candidates' && filters[view]==='restarted' && !!restartCounts;line.hidden=!shown;if(!shown){if(line.textContent)line.textContent='';return;}
  const c=restartCounts,n=key=>Number.isInteger(c[key]) && c[key]>0?c[key]:0,total=n('waiting')+n('working')+n('held')+n('failed');
  const parts=[[n('waiting'),'waiting'],[n('working'),'being processed'],[n('held'),'held'],[n('failed'),'stopped on an error']].filter(([count])=>count>0).map(([count,label])=>`${count.toLocaleString()} ${label}`);
  const auto=state?.automatic_processing,running=auto?.state==='Running',pending=startPending(auto),tails=[];
  if(!running && (n('waiting') || n('working') || n('failed'))){
    if(pending)tails.push('Nothing for you to do. Automatic processing starts by itself when '+{conversion:'audiobook conversion finishes or is paused.',scan:'the library scan ends or is stopped.',stopping:'it has stopped.'}[pending]);
    else if(auto?.can_start===true)tails.push(`Press ${automaticStartWord()} automatic processing above.`);
    else if(auto && typeof auto.can_start==='boolean')tails.push(`Automatic processing can't start yet. ${auto.start_block_reason || ''}`.trim());
  }
  if(running && n('next_run'))tails.push('Press Start automatic processing above after this run finishes.');
  if(n('release'))tails.push(`${n('release').toLocaleString()} held for a saved review: press Let the app handle it on a book to release it, or leave it held.`);
  const text=total?`${total.toLocaleString()} ${total===1?'book':'books'} started over: ${parts.join(', ')}. ${tails.length?tails.join(' '):'Nothing for you to do.'}`:'';
  if(line.textContent!==text)line.textContent=text;line.hidden=!text;
}
// What is wrong, then what Repair does; and, once queued or done, what it patched. Keyed by the patch kind.
const damageCopy={
  dangling_chapter_reference:{hint:'The chapter list points to a missing part. Repair removes that pointer.',patch:()=>'Removed a chapter-list pointer to a missing part.'},
  mdat_tail_overrun:{hint:'The file claims a few bytes past its end. Repair adds them; no audio is missing.',patch:item=>Number.isInteger(item.padding) && item.padding>0?`Added ${item.padding.toLocaleString()} missing bytes at the end of the file. No audio was missing.`:'Added the missing bytes at the end of the file. No audio was missing.'},
  truncated_final_frames:{hint:item=>missingSeconds(item)?`The last ${missingSeconds(item)} s of audio is missing. Repair fills it with silence.`:'The end of the audio is missing. Repair fills it with silence.',
    patch:item=>missingSeconds(item)?`Filled the missing last ${missingSeconds(item)} s with silence.`:'Filled the missing end of the audio with silence.'}};
function missingSeconds(item){const ticks=item?.replaced_ticks,scale=item?.timescale;return Number.isInteger(ticks) && Number.isInteger(scale) && ticks>0 && scale>0?(ticks/scale).toLocaleString(undefined,{maximumFractionDigits:2}):'';}
const damageFallback={hint:'The app found damage it can patch. Repair fixes it.',patch:()=>'Patched damage the app found.'};
function damageHint(attention){const items=Array.isArray(attention?.damage)?attention.damage:[];return [...new Set(items.map(item=>{const hint=(damageCopy[item?.kind] || damageFallback).hint;return typeof hint==='function'?hint(item):hint;}))].join(' ') || damageFallback.hint;}
function patchCopy(item){return (damageCopy[item?.kind] || damageFallback).patch(item && typeof item==='object'?item:{});}
function repairedText(repaired){
  const patched=Array.isArray(repaired?.patched)?repaired.patched:[];if(!patched.length)return '';
  return (repaired.applied===true?'Repaired: ':'Repair queued: ')+patchCopy(patched[0])+(patched.length>1?` +${patched.length-1} more`:'');
}
// Futaba's 0.22.0 QA, m-6: the spec's check 3 wins over the last bullet of its section 4.6. The cell tooltip never carries
// the raw reason (a decode wall or a local path); it repeats the row's plain sentence, and raw text is only in the open
// Technical details.
function cellTip(row){const cleanup=cleanupIdentityText(row);if(cleanup)return cleanup.hint;const producer=producerRecoveryText(row)?.tip;if(producer)return producer;const plain=askText(row)?.hint || attentionText(row)?.hint || '';return typeof plain==='string'?plain:'';}
// Futaba's 0.22.0 QA, m-2: a raw operating-system message ("Cannot protect exact file: [WinError 2] The system cannot find
// the file specified.") becomes one plain sentence wherever a reason is printed; the raw text stays in Technical details.
const OS_TEXT=/\[(?:WinError|Errno)\s*-?\d+\]|cannot find the (?:file|path) specified|Access is denied|Cannot protect exact file/i;
const OS_PLAIN="A source file is missing or can't be opened.";
// 0.22.2: a media check past its deadline is transient; a record saved before 0.22.2 never shows the raw text.
const MEDIA_SLOW_PLAIN='The library drive answered slowly while the app checked this book. It tries again automatically.';  // Judy 14.6
function plainReason(reason){return typeof reason==='string' && /^Owned (media operation|decode verification) exceeded its deadline$/.test(reason)?MEDIA_SLOW_PLAIN:typeof reason==='string' && OS_TEXT.test(reason)?OS_PLAIN:reason;}
function rawReasons(row){return (row?.automatic?.reasons || []).filter(reason=>typeof reason==='string' && OS_TEXT.test(reason));}
// 0.31.1 (Judy's stuck-load spec, 8.2): a book found again after a move outside the app, kept until it is found again.
function relinkedDetail(row){
  const found=row?.relinked,at=new Date(found?.at || '');
  if(!found || typeof found.was!=='string' || typeof found.now!=='string' || !found.now || Number.isNaN(at.getTime()))return '';
  const two=n=>String(n).padStart(2,'0'),name=path=>path.split(/[\\/]/).pop().normalize('NFC').toLowerCase();
  // A book renamed by hand (Senua M2) was matched by its file ID, size and hash, not by its name.
  const matched=Array.isArray(found.matched) && !found.matched.includes('file_id')?'name, size and SHA-256':
    name(found.was)===name(found.now)?'name, file ID, size and hash':'file ID, size and hash';
  return `Technical detail: Found again after a move outside the app (${at.getDate()} ${MONTHS[at.getMonth()]}, ${two(at.getHours())}:${two(at.getMinutes())}). Was in ${found.was}. Now in ${found.now}. Matched by ${matched}.`;
}
function technicalText(row){
  const chapter=chapterDiagnostic(row),corrected=row.audiobook_ready===true && Array.isArray(row.chapter_corrections) && row.chapter_corrections.length;
  const chapterDetail=activeChapterCheck(row)?'Checking source audio: '+JSON.stringify(row.chapter_check,null,2):chapter?'Chapter timing: '+JSON.stringify(chapter,null,2):corrected?'Final chapter end corrected in the audiobook. Chapter names and start times are kept.\n'+JSON.stringify(row.chapter_corrections,null,2):'';
  const ask=askOf(row);if(ask)return [chapterDetail,'Technical detail: '+([...(ask.reasons || []),...rawReasons(row)].filter(item=>typeof item==='string' && item).join('; ') || 'Unavailable')].filter(Boolean).join('\n');
  const job=row?.creation?.job || {},attention=attentionOf(row),details=(attention?.damage || []).map(item=>item?.description).filter(text=>typeof text==='string' && text);
  const cleanup=cleanupIdentityOf(row);if(cleanup)details.push(cleanup.diagnostic?JSON.stringify(cleanup.diagnostic):'Windows error not recorded; output file: '+cleanup.output_path);
  if(chapterDetail)details.push(chapterDetail);
  if(typeof job.retry_parent_job_id==='string')details.push('Saved job retained: '+job.retry_parent_job_id);
  const destination=attention?.destination_review;if(destination?.state==='needs_review')details.push('Saved job destination: '+destination.old_destination,'Current proposed destination: '+destination.proposed_destination,'Saved job retained.');
  const producer=producerRecoveryOf(row);if(producer)details.push(['Producer recovery: '+producer.state,producer.cause,producer.reason,producer.checkpoint_id?'Checkpoint: '+producer.checkpoint_id:'',producer.attempt_id?'Attempt: '+producer.attempt_id:'',producer.retained_path].filter(value=>typeof value==='string' && value).join('; '));
  const raw=keptGroup(attention) && typeof attention.reason==='string' && attention.reason?attention.reason:job.reason;
  // A refused Retry/Repair keeps both facts for support: the refusal, then the earlier failure (either alone if single).
  // A dry run that could not open the source puts its own raw text first, in the same format.
  const refusal=refusalRecord(row),refused=typeof refusal?.reason==='string'?refusal.reason:'';
  const unopened=attention?.precheck==='unavailable' && typeof attention.precheck_reason==='string'?attention.precheck_reason:'';
  // Leftover working files: their own reason first (follow-up 2, section 2.3), then the earlier failure and the folder.
  const working=workingOf(row),files=typeof working?.reason==='string'?working.reason:'';
  if(attention?.reacquire){const r=attention.reacquire;return 'Affected source file: '+r.originals.map(s=>s.path).join('; ')+' — Audio problem: '+r.reason+' — Why replacement is needed: '+r.repair_limit+' — The amount of affected audio is not established. Delete book removes these files and the book. If you remove the originals yourself, the book is cleared after a completed scan confirms they are gone.'+(r.source_presence==='unavailable'?' Source unavailable — deletion not confirmed. Connect the source drive and scan again.':r.source_presence==='partially_missing'?' Some original files remain. The book stays listed until all its original source files are confirmed gone.':'');}
  const sourceFile=attention?.remedy?.kind==='replace_source' && typeof attention.remedy.path==='string'?attention.remedy.path:'';
  const first=(sourceFile?'Source to replace: '+sourceFile:'') || files || unopened || refused,facts=first && raw?`${first}; earlier failure: ${raw}`:first || raw;
  // Working files from an earlier attempt: the absolute folder, here only, never in the hint (follow-up, point 3c).
  const folder=(working || refusal && refusal.cause==='working_files' && refusal.stale!==true) && typeof attention?.working_folder==='string' && attention.working_folder?'; working folder: '+attention.working_folder:'';
  return 'Technical detail: '+(facts || rawReasons(row).join('; ') || 'Unavailable')+folder+(details.length?' — '+details.join(' '):'');
}
// 0.29.0 item 3 (Judy section 3, "Never under his cursor"): a row that left the list stays, in place, while Sergei works on it:
// its Edit names editor is open, it has unsaved name edits, or it is the selected row with unsaved panel edits. Its status
// says why it will go; it leaves as soon as he is done (Discard, Save, or the first list read after that).
const leavingRows=new Map();  // id -> the row as it was when the list dropped it
// Unsaved edits on the row (Futaba M-4): a draft value that differs from what the editor proposed, or a value typed in the
// row's own fields. A closed editor whose proposals merely differ from the row's question (namesChanged) is not his work,
// and kept the row on the page after Discard. An author choice counts only when it differs from the one the row preselected
// by rendering (Futaba N-1: every Author unclear row got its default "c0" that way, so every one of them was held).
function namesUnsaved(row){
  const draft=namesState.get(row.id)?.draft || {},d=askDrafts.get(row.id) || {};
  if(Object.entries(draft).some(([field,value])=>NAMES_BOOL.has(field)?value!==namesProposal(row.id,field):String(value ?? '').trim()!==String(namesProposal(row.id,field)).trim()))return true;
  return ['title','author','series','number','other'].some(field=>typeof d[field]==='string') || !!d.choice && d.choice!==d.preselected;
}
function underCursor(row){return !!row && (namesOpen(row.id) || namesUnsaved(row) || selectedRow?.id===row.id && (dirty || trackDirty));}
function keepUnderCursor(next,before){
  const ids=new Set(next.map(row=>row.id));
  for(const id of [...leavingRows.keys()])if(ids.has(id)){leavingRows.delete(id);sourceClearedWaiting.delete(id);}  // back on the list: no strip line
  (before || []).forEach((row,index)=>{
    if(!row || ids.has(row.id) || !(leavingRows.has(row.id) || underCursor(row)))return;
    if(!underCursor(row)){leavingRows.delete(row.id);announceCleared([row.id]);return;}
    // The cause is kept once known (Futaba M-4): a later pass replaces source_check.cleared, and the row then read as
    // "gone", lost its count and kept its old Name taken line.
    const cleared=(state?.source_check?.cleared || []).find(item=>item?.id===row.id);
    const kept={...row,leaving:leavingRows.get(row.id)?.leaving==='name_free' || cleared?.cause==='name_taken'?'name_free':'gone'};leavingRows.set(row.id,kept);
    next.splice(Math.min(index,next.length),0,kept);
  });
  return next;
}
// The row leaves the moment he is done with it (Discard or Save; Futaba M-4: it stayed until a later list read while the
// counts had already dropped). The counts drop with it, focus moves on if it was there, and the strip says why.
function releaseLeaving(id){
  const kept=leavingRows.get(id);if(!kept)return false;
  const at=rows.findIndex(item=>item.id===id);
  if(underCursor(at<0?kept:rows[at]))return false;
  leavingRows.delete(id);
  if(at>=0){
    const focused=globalThis.document?.activeElement?.closest?.('tr')?.dataset?.path===rows[at].path;
    rows=rows.filter(item=>item.id!==id);
    const counts=state?.audiobook_jobs?.attention_counts;if(kept.leaving==='name_free' && Number.isInteger(counts?.name_taken) && counts.name_taken>0)counts.name_taken--;
    askRows.delete(id);renderRows(true);renderAttentionGroups();renderAttentionShortcut();if(partReady('jobs'))renderJobs();
    if(focused)moveFocusAfterLeave(at);
  }
  announceCleared([id]);
  return true;
}
// Judy section 3: a focused row that leaves hands focus to the next row's first control, else the previous row's, else the
// Needs attention shortcut. Focus is never moved by a pass otherwise.
function moveFocusAfterLeave(index){
  const trs=[...($('inventory')?.children || [])],target=trs[Math.min(Math.max(index,0),trs.length-1)];
  const control=target?.querySelector?.('button,input,select,a[href]');
  if(control?.focus)control.focus({preventScroll:true});else $('attention-shortcut')?.focus?.({preventScroll:true});
}
const LEAVING_LINES={name_free:'The name is free now. This row leaves the list when you close this editor.',gone:'This row leaves the list when you close this editor.'};
function candidateStatus(row){
  if(row.leaving && LEAVING_LINES[row.leaving])return LEAVING_LINES[row.leaving];
  const extra=row.creation?.job;if(extra?.task_kind==='duplicate_source_cleanup')return extra.state || 'Checking extra source';
  const identityStatus=cleanupIdentityText(row);if(identityStatus)return identityStatus.status;
  const ask=askText(row);if(ask)return askDone.has(row.id) && ASK_DONE[askDone.get(row.id)]?.[0] || ask.status;
  const attention=attentionText(row);if(attention)return attention.status;
  const readmission=readmissionOf(row);if(readmission?.queued_next===true)return queuedNextText(readmission);
  // Precedence (follow-up 3, section 2.2): attention, a queued-next press, the Started over marker, then the existing chain.
  const shown=restartText(row) || releaseText(row);if(shown?.status)return shown.status;
  const creation=row.creation?.status || '',status=row.status || '',automatic=row.automatic,job=row.creation?.job;
  // A job that needs attention leads with its own reason, so the status names what was blocked.
  const jobReason=job?.state==='Output needs attention' && typeof job.reason==='string'?job.reason:'';
  const cleanup=row.cleanup || {},reason=plainReason(jobReason || (automatic?.reasons || [])[0] || (row.creation?.reasons || [])[0] || cleanup.reason || '');
  const facts=[creation,status,cleanup.state || '',cleanup.temporary_cleanup || ''].join(' ');
  // A stopped job's own text is technical (an ffmpeg wall once reached the screen): it lives in Technical details only.
  if(/failed|attention|error/i.test(facts) || automatic?.state==='Needs attention')return jobReason?'Stopped — see details':'Needs attention'+(reason?' — '+reason:'');
  if(/changed/i.test(status))return 'Candidate changed';
  if(automatic?.state==='Held' && automatic.reasons?.includes('Manual draft retained'))return 'Held — Manual draft retained';
  if(row.duplicate_review?.state==='possible' && row.duplicate_review.blocking===true)return 'Held — Possible duplicate recording';
  if(row.audiobook_ready===true)return 'Audiobook Ready';
  if(/paused|pausing/i.test(facts))return 'Paused';
  if(/queued/i.test(creation) || /queued/i.test(status))return 'Queued';
  if(/creating|converting|encoding|checking|publishing|verifying/i.test(facts) || ['checking','preparing','removing','deleting'].includes(cleanup.state) || automatic?.state==='Researching')return 'Processing';
  // 0.31.0 (Judy 5.1): only a wait for an online source gets the new words; a book that waits for the library drive or
  // for the catalog keeps "Waiting for source" (the engine's waits_for says which).
  if(automatic?.state==='Waiting for source')return automatic.waits_for==='online_answer'?ONLINE_WAIT_STATUS:'Waiting for source';
  if(automatic?.state==='Held')return 'Held'+(reason?' — '+reason:'');
  if(row.audiobook_ready===undefined && /created|completed|converted/i.test(creation+' '+status))return 'Ready status unavailable';
  return 'Pending';
}
// ---- 0.31.0 (Judy's 0.31.0 spec, section 5; R2): a book may wait a few tries for its online answer before it converts.
// The row says so in its hint's place, in its look: not a question, no control. Every number and time is the engine's.
const ONLINE_WAIT_STATUS='Waiting for an online answer';
// What is asked, in the spec's three phrases, from the engine's gap keys (the English title; the series, or the English
// name of a series the files name). An engine that does not say what is asked: "this book".
// Amended 2026-11-23 (gap 2): the English name of a series the files already name is not "its series" (the Place line
// beside it shows the series): it is "the English name of its series", and with the title "its English title and series name".
function lookupAsked(gaps){
  const asked=new Set(Array.isArray(gaps)?gaps:[]),title=asked.has('original_title'),series=asked.has('series'),name=asked.has('series_name');
  if(title)return series?'its English title and series':name?'its English title and series name':'its English title';
  return series?'its series':name?'the English name of its series':'this book';
}
// "Try 2 of 3 at 14:05.": the number of the next try, the tries in all and the time of the next one, as sent. With no time:
// "Try 2 of 3 is next." With no numbers, or numbers that cannot both be true, the sentence is left out.
function lookupTries(lookup){
  const next=lookup?.next_try,limit=lookup?.limit;
  if(!Number.isInteger(next) || !Number.isInteger(limit) || next<1 || next>limit)return '';
  const at=Number.isFinite(lookup.next_at) && lookup.next_at>0?waitingClock(lookup.next_at):'';
  return at?`Try ${next} of ${limit} at ${at}.`:`Try ${next} of ${limit} is next.`;
}
function lookupRecord(row){const own=row?.automatic?.lookup,listed=row?.lookup;return own && typeof own==='object'?own:listed && typeof listed==='object'?listed:null;}
function lookupFields(record,outcome){const fields=record?.fields && typeof record.fields==='object'?record.fields:{};return Object.keys(fields).filter(gap=>fields[gap]===outcome);}
// The tries a look-up had when it ended with no answer: the tries made, else the limit; 0 when the engine sent neither.
function lookupTriesMade(record){for(const value of [record?.tries,record?.limit])if(Number.isInteger(value) && value>0)return value;return 0;}
// The hint of a waiting book (5.1) and the one note of a book that got no answer within the limit (5.2), '' for any other
// row. While the tries go on by themselves: what is asked, the next try, "Nothing to do." With automatic processing stopped
// they do not go on, so the hint names the button that starts them (its face is Resume while it is paused); an engine
// that does not say which is the case gets neither ending. The note shows only while the row is Queued or Processing.
function lookupNote(row){
  if(row?.kind!=='candidate')return '';
  const status=candidateStatus(row),record=lookupRecord(row) || {};
  if(status===ONLINE_WAIT_STATUS){
    const head=`No online answer yet about ${lookupAsked(Array.isArray(record.asking)?record.asking:lookupFields(record,'waiting'))}.`,goes=workOf().before.tries_continue;
    if(goes===false)return `${head} Press ${automaticStartWord()} automatic processing to try again.`;
    return goes===true?[head,lookupTries(record),'Nothing to do.'].filter(Boolean).join(' '):head;
  }
  if(status!=='Queued' && status!=='Processing')return '';
  const unanswered=lookupFields(record,'no_answer'),tries=lookupTriesMade(record);
  return unanswered.length && tries?`No online answer about ${lookupAsked(unanswered)} after ${triesWord(tries)}.`:'';
}
// The note's element on a row that asks nothing and has no hint of its own; it follows the row in place afterwards.
function buildLookupNote(row,td){
  const text=lookupNote(row);if(!text)return;
  const hint=node('p',text,'field-help attention-hint lookup-note');td.append(hint);lookupNotes.set(row.id,{row,hint,cell:td});
}
function updateLookupNotes(){for(const entry of lookupNotes.values()){setLine(entry.hint,lookupNote(entry.row));statusInPlace(entry.cell,candidateStatus(entry.row));}}
// Judy 0.22.2 section 4; 0.31.0 (4.5 and 5.2; R1, R3): the details panel's "English title" fact (it was labelled "Original
// title": for a book written in Chinese the app looks for the English title, which is not the original one). Its values:
// the title a source gave, nothing found (the sources answered), no answer after the limit (they did not; the engine's
// number of tries), entered by him. "No answer" and "nothing found" are never worded alike. A Russian original has none.
function originalTitleFact(row){
  const lookup=row.metadata_facts?.original_title_lookup;if(!lookup || typeof lookup!=='object')return '';
  if(lookup.state==='entered' || row.review_context?.metadata_actor==='user' || (Array.isArray(row.entered) && row.entered.includes('title')))return 'Entered by you.';
  if(lookup.state==='found' && typeof lookup.title==='string' && lookup.title)return lookup.title;
  if(lookup.state==='none')return 'No English title found online. Filed under the Russian title.';
  if(lookup.state==='no_answer'){const tries=lookupTriesMade(lookup);return tries?`No online answer after ${triesWord(tries)}. Filed under the Russian title.`:'';}
  return '';
}
// 5.2: the details panel's Series fact of a book whose series got no answer within the limit ('' for any other book; a
// series nothing was found for, or one dropped as doubtful, gets no line). Read from the facts the book was filed with,
// else from its look-up record.
function seriesNoAnswerFact(row){
  const filed=row?.metadata_facts?.gap_search?.lookup,record=filed && typeof filed==='object'?filed:lookupRecord(row);
  if(!lookupFields(record,'no_answer').includes('series'))return '';
  const tries=lookupTriesMade(record);return tries?`No online answer after ${triesWord(tries)}.`:'';
}
// 0.31.0 (Judy 3.5, amended 2026-11-23, gap 5): the panel's Accepted evidence is the raw record, not a worded line. It
// prints the book's facts whole, a doubtful series that was dropped (gap_search.series_doubt) among them. No worded line
// anywhere reads that entry.
function retryDate(value){if(typeof value!=='number' || !Number.isFinite(value) || value<=0)return '';const date=new Date(value<1e12?value*1000:value);return Number.isFinite(date.getTime())?recoveryDate(date.toISOString()):'';}
function minorDamageText(items){
  return (Array.isArray(items)?items:[]).filter(item=>typeof item?.file==='string' && item.file && Number.isFinite(item.glitch_at_seconds)).map(item=>{
    const lost=Number.isFinite(item.lost_seconds) && item.lost_seconds>0?` (${Math.max(.1,Math.round(item.lost_seconds*10)/10).toLocaleString()} s skipped)`:'';
    return `Minor audio damage: ${item.file} has a short glitch at ${clockText(item.glitch_at_seconds,item.glitch_at_seconds>=3600)}${lost}. It plays through.`;}).join(' ');
}
function renderAutomaticResult(row){
  $('automatic-result').hidden=row.kind!=='candidate';if(row.kind!=='candidate')return;
  renderProducerRetained(row);
  const key=JSON.stringify([state?.work?.lookup_before_review?.tries_continue,row.lookup,state?.automatic_processing?.state,state?.automatic_processing?.automatic_retry_enabled,state?.automatic_processing?.can_start,state?.automatic_processing?.start_pending,row.restart,row.release,row.producer_recovery_retained,row.id,row.revision,row.automatic,row.metadata_approved,row.review,row.review_context,row.selected_cover,row.track_order,row.included,row.members,row.creation?.destination,row.creation?.status,row.creation?.job?.state,row.creation?.job?.reason,row.creation?.job?.attention,row.creation?.job?.repaired,row.creation?.job?.minor_damage,row.creation?.job?.readmission,row.creation?.job?.kept,row.creation?.job?.keep,state?.audiobook_jobs?.current_job_id,row.status,row.audiobook_ready,row.cleanup,row.metadata_facts,row.duplicate_review,row.current_audiobook,row.ask,askDone.get(row.id),row.move,row.admission_error,row.chapter_corrections,row.chapter_check,row.creation?.job?.folder_cleanup]);
  if(key===automaticResultKey)return;
  // Retry is updated in place by updateRetry(), never rebuilt here, so its focus does not freeze the status line.
  if($('automatic-result').contains?.(document.activeElement) && !$('retry-block').contains?.(document.activeElement))return;
  automaticResultKey=key;const automatic=row.automatic;
  setText('automatic-result-status',candidateStatus(row));
  const attention=rowState(row),kept=!attention && row.creation?.job?.kept===true;
  // 0.31.0 (Judy 5.1): the panel shows the same status and hint as the row of a book that waits for its online answer.
  const waitNote=!attention && !kept?lookupNote(row):'';
  setText('automatic-result-hint',attention?attention.hint+(attention.clause || ''):kept?"You chose to keep this book's originals and folder as they are. This does not keep recovery copies.":waitNote);$('automatic-result-hint').hidden=!attention?.hint && !kept && !waitNote;
  $('automatic-result-hint').classList?.toggle?.('retry-refused',!!attention?.warn);
  // After Repair: a permanent line and one bullet per patch; the technical note is the last line.
  const repaired=row.creation?.job?.repaired,patched=Array.isArray(repaired?.patched)?repaired.patched:[];
  // Sergei's ruling (2026-11-20): a file that plays through with only a short glitch was published as a good file; a plain note.
  const minor=minorDamageText(row.creation?.job?.minor_damage);setText('automatic-minor-damage',minor);$('automatic-minor-damage').hidden=!minor;
  setText('automatic-repaired-title',patched.length?(repaired.applied===true?'Repaired':'Repair queued'):'');$('automatic-repaired-list').replaceChildren(...patched.map(item=>node('li',patchCopy(item))));$('automatic-repaired').hidden=!patched.length;
  // A stopped job with no typed cause reads "Stopped — see details": its own text is here, in Technical details.
  const untyped=row.creation?.job?.state==='Output needs attention' && typeof row.creation.job.reason==='string' && row.creation.job.reason;
  // Ruling 73k: a move that waits for a restart keeps its raw error here only.
  const move=moveOf(row),moveDetail=move?.state==='unfinished' && typeof move.detail==='string' && move.detail?'Technical detail: '+move.detail:'';
  const corrected=row.audiobook_ready===true && Array.isArray(row.chapter_corrections) && row.chapter_corrections.length;
  const technical=[(activeChapterCheck(row) || corrected || chapterDiagnostic(row) || attention || untyped || rawReasons(row).length?technicalText(row):patched.length && typeof repaired.detail==='string' && repaired.detail?'Technical detail: '+repaired.detail:'') || moveDetail,relinkedDetail(row)].filter(Boolean).join('\n');
  setText('automatic-technical',technical);$('automatic-technical').hidden=!technical;if($('technical-details'))$('technical-details').hidden=!technical;
  // Names found (section 7): where the title and author came from, for the three name reasons.
  const ask=askOf(row),names=ask && ['title_author','author_unclear','same_author'].includes(askKind(ask))?askNames(ask):[];
  $('names-found-list')?.replaceChildren(...names.map(text=>node('li',text)));if($('names-found'))$('names-found').hidden=!names.length;
  $('automatic-reasons').replaceChildren();for(const reason of new Set((automatic?.reasons || []).map(plainReason)))$('automatic-reasons').append(node('li',reason));$('automatic-reasons').hidden=!automatic?.reasons?.length;
  $('automatic-result-help').hidden=automatic?.state!=='Held';
  setText('automatic-attempt',automatic?.attempted_utc?'Last attempt: '+recoveryDate(automatic.attempted_utc):'No automatic research attempt recorded.');
  const run=state?.automatic_processing,automaticContinuation=run?.state==='Running' && typeof run.automatic_retry_enabled==='boolean';
  const retry=retryDate(automatic?.retry_at);setText('automatic-retry',retry?'Automatic retry after '+retry+(automaticContinuation?'':'; Start to continue'):'');$('automatic-retry').hidden=!retry;
  const wait=automatic?.wait,source=typeof wait?.source==='string'?wait.source:'';
  const waitText=wait?{app_limit:source?'App request limit reached for '+source:'App metadata request limit reached',source_pause:source?source+' requested a pause':'Metadata source requested a pause',source_unavailable:source?source+' unavailable':'Metadata source unavailable'}[wait.kind]:'';
  if(waitText){$('automatic-reasons').append(node('li',waitText));$('automatic-reasons').hidden=false;}
  const facts=$('automatic-facts');facts.replaceChildren();const approval=recordedApproval(row),review=row.review || {},context=row.review_context || {};
  const current=row.current_audiobook,actual=current?.state==='verified'?current.path:current?.state==='none' || !current?'No verified audiobook created yet':'Current audiobook unavailable'+(current.reason?' — '+current.reason:'');
  const values=approval?{'Canonical title':review.title,'Original work language':review.original_language,Author:review.canonical_author,'Reader / narrator':review.narrator,Series:review.series,'Series position':review.number,Cover:row.selected_cover?.source_label || 'Cover details unavailable','Reviewed destination':row.creation?.destination || 'Destination unavailable','Current audiobook':actual}:{'Title clue':row.title_clue || 'Unknown','Reviewed destination':row.creation?.destination || 'No verified destination yet','Current audiobook':actual};
  if(restartOf(row)?.at)values['Started over']=recoveryDate(restartOf(row).at);
  Object.assign(values,provenanceFacts(row),recordingFacts(row));if(row.metadata_facts?.series_state==='omitted_unknown')delete values['Series position'];
  // 0.31.0 (5.2): a series that got no answer within the limit says so, on a book that has no series.
  const seriesFact=!(approval && review.series) && !row.place?.series?seriesNoAnswerFact(row):'';if(seriesFact)values.Series=seriesFact;
  const original=originalTitleFact(row);if(original)values['English title']=original;  // Judy 0.22.2 section 4; 0.31.0 (4.5): the label
  for(const [label,value] of Object.entries(values))if(value!==undefined && value!==null && value!=='')facts.append(node('dt',label),node('dd',value));
  const included=new Set(row.included || row.members?.map(member=>member.member_key || member.path) || []),members=new Map((row.members || []).map(member=>[member.member_key || member.path,member]));
  $('automatic-tracks').replaceChildren();for(const key of row.track_order || members.keys())if(included.has(key) && members.has(key))$('automatic-tracks').append(node('li',[members.get(key).path,...memberComponents(members.get(key),row),members.get(key).missing?'Not found':''].filter(Boolean).join('\n')));
  const sources=$('automatic-sources');sources.replaceChildren();if(automatic?.sources?.length){sources.append(node('h3','Research sources'));for(const source of automatic.sources){const line=node('p');let label=source.provider || source.kind || 'Public source';try{label+=' — '+new URL(source.url).hostname;}catch{}line.append(source.kind==='manual_metadata'?node('span','Entered by you'):sourceLink(source.url,label));const facts=[source.verified_identity===true?'Identity verified':source.verified_identity===false?'Identity unverified':'',typeof source.credit==='object' && source.credit!==null?[source.credit.author,source.credit.title].filter(Boolean).join(' — '):source.credit,source.retrieved_utc?'Retrieved '+recoveryDate(source.retrieved_utc):''].filter(Boolean);if(facts.length)line.append(node('span',' · '+facts.join(' · ')));sources.append(line);}}
  const accepted={metadata:context.metadata_evidence || [],recording:context.track_evidence || '',metadata_provenance:row.metadata_facts || null,recording_review:row.duplicate_review || null};
  $('automatic-accepted-evidence').textContent=plainEvidence(JSON.stringify(accepted,null,2));$('automatic-accepted').hidden=!accepted.metadata.length && !accepted.recording && !accepted.metadata_provenance && !accepted.recording_review;
}
async function ensureCandidateInspector(row){
  const identity=recordIdentity(row),key=JSON.stringify([identity,row.revision,row.creation?.status,row.audiobook_ready,row.cleanup,row.metadata_facts,row.duplicate_review,row.current_audiobook]);
  if(recoveryDisconnected || automaticInspectorKey===key || $('metadata-inspector').contains?.(document.activeElement))return;
  automaticInspectorKey=key;inspectorIdentity=identity;const sequence=++inspectSequence;$('metadata-inspector').hidden=false;
  setText('inspect-status','Reading metadata and artwork…');
  try{const result=await request('/api/inspect',identity);if(sequence!==inspectSequence || selectedPath!==row.path || ended)return;if($('metadata-inspector').contains?.(document.activeElement)){automaticInspectorKey=null;setText('inspect-status','');return;}renderInspector(result.inspector,row,sequence);setText('inspect-status',result.inspector?'':'Metadata inspection unavailable');}
  catch(error){if(sequence===inspectSequence){automaticInspectorKey=null;setText('inspect-status',error.message);}}
}
function draftStatus(){
  const value=draftLeaseFailure?'Manual draft protection unavailable: '+draftLeaseFailure:manualDraftLease?.active?(manualDraftLease.confirmed?'Manual draft retained; automatic processing holds this candidate.':'Saving manual draft protection…'):'';
  setText('draft-protection-status',value);$('draft-protection-status').hidden=!value;controls();
}
function sendDraftLease(scope){
  scope.lastSent=Date.now();scope.confirmed=false;draftStatus();
  draftLeaseQueue=draftLeaseQueue.catch(()=>{}).then(async()=>{
    try{await request('/api/automatic/draft',{id:scope.id,revision:scope.revision,active:scope.active});if(manualDraftLease===scope){scope.confirmed=true;draftLeaseFailure='';if(!scope.active)manualDraftLease=null;}}
    catch(error){if(manualDraftLease===scope){scope.confirmed=false;draftLeaseFailure=error.message || 'The local server could not retain this draft.';}}
    finally{draftStatus();}
  });
}
function syncManualDraft(){
  const active=selectedRow?.kind==='candidate' && ((manualMetadataTouched && dirty) || (manualTrackTouched && trackDirty));
  const row=dirty?(reviewRow || selectedRow):selectedRow;
  const revision=manualTrackTouched && trackDirty?trackDraft?.revision:row?.revision;
  if(manualDraftLease?.id===row?.id && manualDraftLease?.revision===revision && manualDraftLease?.active===active)return;
  const previous=manualDraftLease;draftLeaseFailure='';
  if(active){
    if(previous?.active && previous.id!==row.id)sendDraftLease({...previous,active:false});
    manualDraftLease={id:row.id,revision,active:true,confirmed:false};
  }else manualDraftLease=previous?{...previous,revision:selectedRow?.id===previous.id?selectedRow.revision:previous.revision,active:false,confirmed:false}:null;
  if(manualDraftLease)sendDraftLease(manualDraftLease);else draftStatus();
}
function discardManualDraft(){
  manualMetadataTouched=false;manualTrackTouched=false;
  if(manualDraftLease?.active){manualDraftLease={...manualDraftLease,revision:selectedRow?.id===manualDraftLease.id?selectedRow.revision:manualDraftLease.revision,active:false,confirmed:false};sendDraftLease(manualDraftLease);}
  draftStatus();
}
function renewManualDraft(){if(!recoveryDisconnected && manualDraftLease && Date.now()-manualDraftLease.lastSent>=45000){if(!manualDraftLease.active && selectedRow?.id===manualDraftLease.id)manualDraftLease.revision=selectedRow.revision;sendDraftLease(manualDraftLease);}}

// ---------------------------------------------------------------------------------------------------------------------
// The one to-do list (Judy, BooksArranger_AttentionTodo_UX_2026-10-24; Sergei's rulings 6a, 6b, 10, 11a, 12, 14). A book
// only Sergei can move on carries an "ask" from the server (merge_service.ask_payload): its reason, the names Approve
// would use, where it would be filed, its missing files. Rows update in place; typed text stays in memory per book
// until Approve; Approve sends only what Sergei changed, so nothing typed means "as is". The UI maps kinds to its own
// words and never shows the server's English for them.
const ASK_COPY={title_missing:['Title missing','No title in the tags, file name or folder name.'],author_missing:['Author missing','No author in the tags, file name or folder name.'],
  both_missing:['Title and author missing','No title or author in the tags, file name or folder name.'],garbled:['Tags unreadable',"The tags show garbled text, so they aren't used."],
  two_people:['Author unclear',"Two people are credited. The app can't tell who wrote it."],tag_and_name:['Author unclear','The tags and the folder name give different authors.'],
  names_differ:['Author unclear','The file name and the folder name give different authors.'],reader:['Author unclear',"The only name credited may be the reader. The app can't tell who wrote it."],
  name_taken:['Name taken','A book with this name is already in Audiobooks Sorted.'],other:['Needs you','This book needs your decision.'],
  // Odd names (0.22.1, Q3): the engine asks instead of filing a name that looks wrong; nothing is renamed by itself.
  // One sentence each, saying only what the engine tests (Judy's section 11).
  title_bitrate:['Title unclear','The title ends with a number that looks like a bitrate.'],
  title_latin:['Title unclear','The title looks like Russian written in Latin letters.'],
  author_folder:['Author unclear',"The author's name has underscores and may include more than a name."],
  // Ruling 33 (Sergei 2026-10-26): a Latin name with a Russian first name; one folder per person, by writing language.
  name_language:['Author unclear',"The author's name is in Latin letters. The app can't tell if they write in Russian."],
  // Ruling 39 (Sergei 2026-10-27): a foreign author credited only in Russian letters whose English spelling the lookup
  // didn't find (Judy's 0.22.2 doc, 15.1). The answer is kept for every book of this author.
  english_spelling:['Author unclear',"The app found no English spelling of this author's name online. Type one under Other, or keep this name if the author writes in Russian."]};
const ODD_TITLE=['title_bitrate','title_latin'];
// The three hold rows (Judy 2026-10-24, 0.22.0 review B4): status, then one sentence per typed cause; 'unknown' too.
const HOLD_STATUS={part_of_book:'Part of a bigger book',files_unclear:'Files unclear',order_unclear:'Order unclear'};
function holdSentence(kind,cause,f={}){
  const n=value=>Number.isInteger(value)?value:Number(value) || 0;
  if(kind==='order_unclear')return {no_tracks:'The tags have no track numbers. The file names set the order.',
    some_missing:`${n(f.missing)} of ${n(f.total)} files ${n(f.missing)===1?'has':'have'} no track number.`,tied:'Some files share a track number.',
    gaps:"Track numbers skip or don't start at 1.",
    conflict:'The file names and the track tags number the files differently.',odd_tracks:"Some track tags aren't plain numbers."}[cause] || "The app can't be sure of the playback order.";
  if(kind==='files_unclear')return {track_total:`The tags say ${n(f.tags_say)} tracks, but ${n(f.here)} ${n(f.here)===1?'file is':'files are'} here.`,
    disc_total:`The tags say ${n(f.tags_say)} discs, but ${n(f.here)} ${n(f.here)===1?'is':'are'} here.`,
    one_of_many:f.membership==='checking'?`This file is tagged as track ${n(f.index)} of ${n(f.total)}.`:`This file is tagged as track ${n(f.index)} of ${n(f.total)}. The other tracks aren't here.`,
    folder_books:'This folder may hold more than one book.',
    lack_title:n(f.missing)===1?`1 of ${n(f.total)} files doesn't mention this book's title.`:`${n(f.missing)} of ${n(f.total)} files don't mention this book's title.`,
    mixed:'The files carry different albums or artists. They may be more than one book.',works:'The title tags name more than one book.',
    parts:"The parts of this set don't number cleanly."}[cause] || "The app can't be sure which files belong to this book.";
  if(kind==='part_of_book')return {chapter:'This file is named as one chapter.',numbered_part:'The name marks this as one numbered part.',
    siblings:n(f.beside)===1?'Another file beside it carries the same title.':`${n(f.beside)} other files beside it carry the same title.`,
    part_set:`Part ${n(f.index)} of ${n(f.total)} of "${f.set || ''}".`,unreadable:"The other files in this folder couldn't be checked.",
    // Rulings 19 and 19a: a set of .m4b parts its chapters don't settle (Judy's part-sets copy check, 2026-10-25: the
    // evidence, then what it makes uncertain, in one sentence); the files show the proposed order.
    set_seasons:'Season or episode numbers in the names or chapters suggest separate books.',
    set_book_words:'The names or chapters number the files as books, so they may be separate books.',
    set_long:`Together these ${n(f.parts)} files run ${Math.round((Number(f.hours) || 0)*10)/10} hours, which is long for one book.`,
    set_authors:'The files credit different authors or readers, so they may be separate books.',
    set_unclear:"The chapters don't show whether these files make one book.",
    set_unreadable:"The chapters couldn't be read, so the app can't tell whether these files make one book."}[cause] || "The app can't tell if this is a whole book.";
  return '';
}
const HOLD_APPROVE={order_unclear:['Approve this order','Approve the order shown: convert if needed, rename, move to Audiobooks Sorted.'],
  files_unclear:['Approve these files','Approve the files shown as one book: convert if needed, rename, move to Audiobooks Sorted.'],
  part_of_book:['Approve as one book','File what is shown as one whole book: convert if needed, rename, move to Audiobooks Sorted.']};
const BASIS_LINES={number_rule:'Set name + part number.',file_name:'Title from the file name.',folder_name:'Title from the folder name.'};
const ASK_LABELS={approve:'Approve',separate:'Keep as separate books',scan:'Scan again',convert:"Convert what's there",remove:'Remove from list',order:'Change order',choose:'Choose files',delete:'Delete book',copy:'Remove this copy'};
const ASK_TIPS={approve:'Approve with the values shown: convert if needed, rename, move to Audiobooks Sorted. Ctrl+Enter in a field does the same.',
  // Keep as separate books (Judy 2026-10-25): the other answer to a set row; it records, approves nothing, touches no file.
  separate:'Make each file shown its own book. Nothing is joined. Each book is checked again.',
  scan:"Look for the missing files in this book's folders. Nothing is changed or deleted.",convert:'Convert the files that are present and leave out the missing ones.',
  remove:'Stop listing this book. No files are touched. A scan lists it again if its files return.',
  order:'Change the playback order in the details panel. Save it there, then approve.',choose:'Choose which files belong in the details panel. Save it there, then approve.',
  // Delete book (Judy 2026-10-25): two variants, by the offer's present count.
  delete:{files:"Delete this book's files from disk and remove the book from the app. You confirm first.",none:'Remove this book from the app for good. No files are left to delete. You confirm first.'},
  // Remove this copy (Judy's update spec 3.2, ruling 25); {sorted} is the Sorted folder's name (sortedText).
  copy:"Delete this copy's files from disk. The app shows the audiobook in {sorted} first, and you confirm."};
const HOLD_SCAN_TIP="Check this book's folders again, for example after you rename or add files. Nothing is changed or deleted.";
function holdKind(ask){return Object.hasOwn(HOLD_STATUS,ask?.kind || '')?ask.kind:'';}
// The face and tooltip follow the chip, so the press says what is confirmed (B4 Buttons).
function askLabel(entry,kind){const ask=askOf(entry.row),hold=holdKind(ask);if(kind==='approve' && folderQuestion(ask))return FOLDER_QUESTION.approve[0];if(kind==='approve' && gapRow(ask))return GAP_APPROVE[0];return kind==='approve' && hold?HOLD_APPROVE[hold][0]:ASK_LABELS[kind];}
// A set of .m4b parts (cause set_*): the join always re-encodes once (ruling 19a, method A), so the tooltip says so (N3).
const SET_APPROVE_TIP='Join the files shown, in this order, into one book: re-encode the audio once, rename, move to Audiobooks Sorted.';
function setCause(ask){return holdKind(ask)==='part_of_book' && String(ask?.cause || '').startsWith('set_');}
function askTip(entry,kind){return chosenCopy(entry.row,askTipOf(entry,kind));}
function askTipOf(entry,kind){const ask=askOf(entry.row),hold=holdKind(ask);if(kind==='approve' && setCause(ask))return SET_APPROVE_TIP;if(kind==='approve' && ask?.membership==='checking')return CHECKING_TIP;if(folderQuestion(ask) && (kind==='approve' || kind==='separate'))return kind==='approve'?FOLDER_QUESTION.approve[1]:FOLDER_QUESTION.separate;if(kind==='approve' && gapRow(ask))return GAP_APPROVE[1];return kind==='approve' && hold?HOLD_APPROVE[hold][1]:kind==='scan' && hold?HOLD_SCAN_TIP:kind==='approve' && inlineNames(entry.row)?'Approve this book with the author, title, series and number shown. Queued work waits for Start. Ctrl+Enter in a field does the same.':ASK_TIPS[kind];}
const ASK_PENDING={delete:['Checking...',"Checking this book's files..."],copy:['Checking...','Checking the audiobook in {sorted}...'],approve:['Saving decision…','Saving decision…'],separate:['Keeping...','Keeping these files separate...'],convert:['Saving decision…','Saving decision…'],scan:['Scanning...',"Scanning this book's folders..."],remove:['Removing...','Removing this book from the list...']};
const ASK_DONE={approve:['Queued','Approved. Converts if needed, then renames and moves it to Audiobooks Sorted.'],convert:['Queued','Approved without the missing files. Converts, renames and moves it to Audiobooks Sorted.'],
  found:[null,'Files found. The book is checked again.'],separate:[null,'Kept as separate books. Each is checked again.'],removed:[null,'Removed from the list. No files were touched.'],
  changed:[null,'Changes found. The book is checked again.'],deleted:[null,'Deleted. The book is gone from the app.'],copy_removed:[null,'Removed. The copy is gone from the app.'],later:[null,'Changes found. The next library scan will pick them up.']};
const ASK_REFUSED={delete:'Delete was not accepted. Nothing was deleted.',copy:'Remove was not accepted. Nothing was deleted.',approve:'Approve was not accepted. Nothing was changed.',separate:'Keep as separate books was not accepted. Nothing was changed.',convert:'Convert was not accepted. Nothing was changed.',scan:'Scan did not finish. Nothing was changed.',remove:'Remove from list was not accepted. Nothing was changed.'};
// 0.31.0 (Judy 4.4; Sergei's R22): a book not converted yet no longer asks about a doubtful series. The engine sends neither
// question any more (a title that only looks like a series name and number, ruling 52; the title's number against a
// source's, ruling 74b), and the page has no words, fields or button for them. A row that still carries one from before
// the update, until the engine's re-check takes it, is an ordinary row: its real status, no sentence, no inline fields, no
// Approve. A Missing files row that carried one as its second cause is a plain Missing files row.
const WITHDRAWN_ASKS=['title_series','number_unclear'];
function withdrawnCause(ask){return WITHDRAWN_ASKS.includes(ask?.why);}
function askOf(row){
  const ask=row?.kind==='candidate' && row.manual_conversion!==true?row.ask:null;
  return ask && typeof ask==='object' && typeof ask.kind==='string' && !(ask.kind==='title_author' && withdrawnCause(ask))?ask:null;
}
function askKind(ask){return ask.kind==='files_missing'?(ask.also==='title_author' && withdrawnCause(ask)?'':ask.also || ''):ask.kind;}
function askName(row){return row.title_clue || row.review?.title || 'Book';}
function askDraft(id){if(!askDrafts.has(id))askDrafts.set(id,{seq:0,previewKey:'{}',timer:null});return askDrafts.get(id);}
function askProposal(ask,name){const value=ask?.fields?.[name]?.proposal;return typeof value==='string'?value:'';}
function plural(n,one,many){return `${n.toLocaleString()} ${n===1?one:many}`;}
// Which fields the row shows: Title when it is missing or a guess, Author when it is missing or unclear (section 3).
function inlineNames(row){const ask=askOf(row);return !!ask && (['author_unclear','same_author'].includes(askKind(ask)) || askKind(ask)==='title_author' && !!askFieldPlanOf(ask).author);}
// The names of the online sources, as the Place line and the Title line print them (Judy 4.3).
const NUMBER_SOURCES={fantlab:'FantLab',goodreads:'Goodreads',wikidata:'Wikidata',litres:'Litres'};
function askFieldPlan(ask,row=null){
  const plan=askFieldPlanOf(ask);
  if(row && inlineNames(row))return {...plan,title:true,author:namesOpen(row.id)?plan.author || 'input':plan.author};
  // Edit names open (Judy 1.1, item 2): Title and Author are the editor's, the same inputs and draft as the ask fields.
  if(row && namesOpen(row.id) && !(ask.kind==='files_missing' && !(ask.missing?.present>0)))return {title:true,author:plan.author || 'input'};
  return plan;
}
function askFieldPlanOf(ask){
  if(ask.kind==='files_missing' && !(ask.missing?.present>0))return {title:false,author:null};
  const kind=askKind(ask),guess=Object.hasOwn(BASIS_LINES,ask.fields?.title?.basis),why=ask.why;let plan={title:false,author:null};
  if(kind==='title_author')plan={title:guess || ['title_missing','both_missing','garbled',...ODD_TITLE].includes(why),author:!askProposal(ask,'author') || ['author_missing','both_missing','garbled','author_folder'].includes(why)?'input':null};
  else if(kind==='author_unclear')plan={title:guess,author:'radio'};
  else if(kind==='same_author')plan={title:false,author:'same'};
  else if(kind==='name_taken')plan={title:true,author:'input'};
  // Part of a bigger book always shows Title (the question is "is it a whole book, and what is it called?", B4).
  else if(kind==='part_of_book')plan={title:true,author:!askProposal(ask,'author')?'input':null};
  plan.title=plan.title || !askProposal(ask,'title') || Object.hasOwn(TITLE_FLAGS,ask.fields?.title?.flag || '');
  return plan;
}
// What Approve sends: only what Sergei changed. forPreview turns a same-author choice into the name it files under.
function askValues(row,forPreview=false){
  const ask=askOf(row),d=askDrafts.get(row.id) || {},plan=askFieldPlan(ask,row),values={},title=askProposal(ask,'title'),author=askProposal(ask,'author');
  if(plan.title && typeof d.title==='string' && d.title.trim()!==title)values.title=d.title.trim();
  if(plan.author==='input' && typeof d.author==='string' && d.author.trim()!==author)values.author=d.author.trim();
  if(plan.author==='radio' && d.choice){const name=d.choice==='other'?(d.other || '').trim():ask.candidates?.[Number(d.choice.slice(1))]?.name;if(typeof name==='string' && name!==author)values.author=name;}
  if(plan.author==='same' && d.choice){if(d.choice==='other')values.author=(d.other || '').trim();else if(forPreview)values.author=(d.choice==='same'?ask.same_author?.existing:ask.same_author?.new) || '';else values.choice=d.choice;}
  return values;
}
function askTitleEmpty(row){const ask=askOf(row),d=askDrafts.get(row.id) || {};return askFieldPlan(ask,row).title && typeof d.title==='string'?!d.title.trim():!askProposal(ask,'title');}
function askDestination(row){const d=askDrafts.get(row.id);return d?.preview || askOf(row)?.destination || null;}
// ---- 0.31.0 (Judy's 0.31.0 spec, section 4 as amended by G9): two books, one destination. The engine reports
// destination.shared on every to-do row whose planned name another book also has. The presentation follows the row's own
// question: only a row the engine holds for the clash itself (ask.hold.kind) reads "Same name as another book" (class S);
// every other row keeps its status, sentence and buttons and gains the label, the disabled approve press and Show the
// other book while shared is set in its latest answer (class Q). A name already on disk wins over both (class D, unchanged).
const SAME_NAME_STATUS='Same name as another book',SAME_NAME_FIX=' Change a title, author, series or number so they differ.';
const SAME_NAME_BLOCK='Another book would get this name. Change the title, author, series or number.';
// R17 (Sergei 2026-11-22; Judy 4.2a as amended with his answers): where the pieces of one book would all get one name,
// joining them is the answer and renaming is not, so the reason of the blocked press names both ways out. Only on that
// blocked press of a Part of a bigger book row (every cause). Every other row, the folder question included, keeps the
// plain line; no Join hint anywhere else (his answer 10 of 2026-11-18 stands).
const SAME_NAME_BLOCK_JOIN='Another book would get this name. Join them into one book, or change this title.';
function sameNameBlock(row){return holdKind(askOf(row))==='part_of_book'?SAME_NAME_BLOCK_JOIN:SAME_NAME_BLOCK;}
// Amended after the final build (Judy 4.2, gap 2): the show button lists the other book, by the folder or file name the
// engine sends for it. With several others it lists the first one the engine names.
const SAME_NAME_SHOW={one:['Show the other book','List the other book: sets Status to All and searches for its folder or file name.'],
  several:['Show one of the others','List one of the other books: sets Status to All and searches for its folder or file name.']};
// Amended after the final build (4.1, gap 1): what a class S row reads once its latest answer says the name is free.
const SAME_NAME_FREE='The name is free now. Approve files the book under it.';
function sharedValue(value){return value && typeof value==='object' && Number(value.count)>0?value:null;}
function sameNameRow(ask){return ask?.kind==='name_taken' && ask.hold?.kind==='same_destination';}
// The other books of the row's latest answer (the Goes to preview once he types, else the ask's own): null when the name
// is free, when a file with it is on disk (the name on disk wins), and once the row is settled or leaving.
function sharedOf(row){
  if(!askOf(row) || askDone.has(row.id) || row.leaving==='name_free')return null;
  const dest=askDestination(row);return dest?.taken===true?null:sharedValue(dest?.shared);
}
function sharedBooks(shared){return (Number(shared?.count) || 0)+1;}  // the engine's count of other books, plus this one
function sharedLabel(shared){return sharedBooks(shared)===2?'Both go to':`All ${sharedBooks(shared).toLocaleString()} go to`;}
// The book the show button lists: the first other book the engine names by its own folder or file name, which is part of
// that book's file paths (the list's search matches a book's title clue, its grouping and its file paths, never the title
// the app proposes). null when the engine sends no name: there is nothing to search for, and the button is not shown.
function sharedOther(shared){
  const other=Array.isArray(shared?.others)?shared.others.find(item=>typeof item?.name==='string' && item.name.trim()):null;
  return other?{id:other.book_id,name:other.name.trim()}:null;
}
function sharedShow(shared){return SAME_NAME_SHOW[sharedBooks(shared)===2?'one':'several'];}
// What holds the name, then the fix (4.1). The quoted text is the other book's own folder or file name, never its title.
// Amended after the final build (gap 1): a class S row can stay listed for a while after its clash has ended, so the
// sentence follows the row's latest answer (the Goes to preview once he types, else the ask's own), never the recorded
// hold. A file with the name now on disk reads as the Name taken row does; a name that is free says so; only an answer
// with no name worked out (no path: unknown is not free) keeps the recorded other book.
function sameNameSentence(row){
  const ask=askOf(row),dest=askDestination(row),latest=sharedValue(dest?.shared);
  if(dest?.taken===true)return ASK_COPY.name_taken[1];
  if(!latest && typeof dest?.path==='string' && dest.path)return SAME_NAME_FREE;
  const held=latest || sharedValue(ask?.destination?.shared) || sharedValue(ask?.hold);
  const count=Number(held?.count) || 0,other=count===1 && Array.isArray(held.others)?held.others[0]:null,name=typeof other?.name==='string'?other.name.trim():'';
  if(name)return `${other.kind==='queued'?'A book waiting to convert has this file name':'Another book would get this file name'}: «${name}».`+SAME_NAME_FIX;
  return count>0?`${count.toLocaleString()} other ${count===1?'book':'books'} would get this file name.`+SAME_NAME_FIX:SAME_NAME_FIX.trim();
}
function outputName(){const root=state?.audiobook_output_root;return typeof root==='string' && root.trim()?root.replace(/[\\/]+$/,'').split(/[\\/]/).pop():'Audiobooks Sorted';}
// Why Approve does nothing yet ('' when it works): the press is prevented rather than refused.
function askInert(row){
  if(askTitleEmpty(row))return 'Type a title first.';
  const names=namesFor(row);  // Edit names open (Judy 1.3): Series and Number go together
  if(names?.series && !names.number)return 'Type the number in the series, or clear the series.';
  if(names?.number && !names.series)return 'Type the series name, or clear the number.';
  if(askDestination(row)?.taken===true && row.leaving!=='name_free')return chosenCopy(row,'That name is already in Audiobooks Sorted. Change the title or author.');
  // 0.31.0 (4.2, 4.2a): the engine refuses this press while another book plans the name (same_name), so it is prevented.
  if(sharedOf(row))return sameNameBlock(row);
  return askPanelEdits(row);
}
// Unsaved metadata, order or file edits in the panel for this book (Judy 2026-10-24, 0.22.0 review A5: trackDirty too). The
// only test Keep as separate books takes: the Title field and a taken name belong to the join.
// 0.22.3 (Sergei 2026-10-27, «Крысы», «Крампус»): only edits Sergei made count (manual*Touched, the draft lease's own
// test). Selecting a multi-MP3 book applies the panel's chapter default as trackDirty, which is not his edit, and it locked
// every such row's Save and Approve with nothing to discard.
function askPanelEdits(row){
  if((dirty && manualMetadataTouched && (reviewRow || selectedRow)?.id===row.id) || (trackDirty && manualTrackTouched && (trackDraft?.id ?? selectedRow?.id)===row.id))return panelEditsLine();
  return '';
}
function askText(row){
  const ask=askOf(row);if(!ask)return null;
  if(ask.kind==='files_missing'){
    const total=Number(ask.missing?.total) || 0,present=Number(ask.missing?.present) || 0,gone=Math.max(0,total-present);
    // Parts the track tags say exist but were never here (a part set, N4): where the claim comes from.
    const parts=Array.isArray(ask.missing?.parts)?ask.missing.parts:null;
    // Futaba's 0.24.0 QA, m2: the file names number them (ruling 71m) or the track tags do (a part set); numbers are printed
    // as the numbering writes them, never "part 1,005".
    const said=ask.missing?.source==='names'?'The file names say':'The track tags say',plain=value=>String(Number(value));
    if(parts && parts.length)return {status:'Missing files',hint:parts.length===1?`${said} there are ${plain(total)} parts, but part ${plain(parts[0])} isn't here.`:`${said} there are ${plain(total)} parts, but ${plain(parts.length)} aren't here.`};
    return present>0?{status:'Missing files',hint:`${gone.toLocaleString()} of ${total.toLocaleString()} files ${gone===1?'is':'are'} missing.`}:{status:'All files missing',hint:`All ${total.toLocaleString()} files are missing.`};
  }
  // A verified duplicate with the server's Remove this copy offer: the row says what it is (Judy's update spec 3.1).
  if(copyOffer(row))return {status:ASK_COPY.other[0],hint:sortedText(COPY_HINT)};
  if(ask.kind==='same_author')return {status:'Same author?',hint:`Is "${ask.same_author?.new || ''}" the same author as "${ask.same_author?.existing || ''}"?`};
  if(holdKind(ask))return {status:HOLD_STATUS[ask.kind],hint:holdSentence(ask.kind,ask.cause,{...(ask.facts || {}),membership:ask.membership})};
  if(sameNameRow(ask))return {status:SAME_NAME_STATUS,hint:sameNameSentence(row)};  // 0.31.0 class S; listed under Name taken
  const copy=ASK_COPY[['title_author','author_unclear'].includes(ask.kind)?ask.why:ask.kind] || ASK_COPY[{title_author:'both_missing',author_unclear:'two_people'}[ask.kind] || 'other'];
  return {status:copy[0],hint:copy[1]};
}
// "Also:" takes the first sentence only (0.22.0 review A1a): "Also: the only name credited may be the reader."
function askAlso(ask){
  const text=!ask.also?'':Object.hasOwn(HOLD_STATUS,ask.also)?holdSentence(ask.also,ask.also_cause,ask.also_facts || {}):ASK_COPY[ask.why]?.[1] || '';
  const first=text.split(/(?<=\.)\s/)[0];return first?'Also: '+first[0].toLowerCase()+first.slice(1):'';
}
// Other's catch-all: the app's own short reason, when it is one line of 80 characters or fewer (B3).
function askReason(ask){const reason=typeof ask.reason==='string'?ask.reason.trim():'';return ask.kind==='other' && reason && reason.length<=80 && !/[\r\n]/.test(reason)?'Reason: '+reason:'';}
function sameWhy(ask){
  const why=ask.same_author?.why,books=Number(ask.same_author?.existing_books) || 0;
  if(why==='translation')return 'Same name in another language.';
  if(why==='near')return `Spelled almost like an author you have (${plural(books,'book','books')}).`;
  if(why==='pen_name')return 'May be a pen name of an author you have.';
  return typeof why==='string' && why.length<=70?why:'';
}
// The tag beside an Author unclear choice. Ruling 39's one choice is the credit's Cyrillic spelling (Judy 15.1: "Russian
// spelling", pairing with the hint's "English spelling"); ruling 33's pair keeps "spelling".
function candidateTag(ask,c){return ask?.why==='english_spelling' && c?.source==='spelling'?'Russian spelling':c?.source;}
function askNames(ask){
  const basis={tag:'tag',file_name:'file name',folder_name:'folder name',number_rule:'set name + part number',entered:'entered by you'},lines=[];
  if(askProposal(ask,'title'))lines.push(`Title: ${askProposal(ask,'title')} - ${basis[ask.fields.title.basis] || 'proposed'}`);
  const candidates=Array.isArray(ask.candidates)?ask.candidates:[];
  for(const c of candidates)if(typeof c?.name==='string')lines.push(`Author: ${c.name} - ${candidateTag(ask,c) || 'proposed'}`);
  if(!candidates.length && askProposal(ask,'author'))lines.push(`Author: ${askProposal(ask,'author')} - ${basis[ask.fields.author.basis] || 'proposed'}`);
  if(ask.same_author?.existing)lines.push(`Author you have: ${ask.same_author.existing} (${plural(Number(ask.same_author.existing_books) || 0,'book','books')})`);
  return lines;
}
// Fields, radios and their labels keep clicks and keys from the row (a space typed in a title must not select it).
// Enter refreshes the Goes to line; Ctrl+Enter presses the row's Approve (never Enter alone: approval moves files).
function guardAskControl(entry,element,keys=false){
  element.addEventListener('click',event=>event.stopPropagation());
  if(keys)element.addEventListener('keydown',event=>{event.stopPropagation();if(event.key!=='Enter')return;event.preventDefault?.();if(event.ctrlKey)askPrimary(entry);else askPreview(entry,0);});
}
function askInput(entry,name,label,value,placeholder,tip){
  const wrap=node('label','','ask-field'),input=node('input');input.type='text';input.maxLength=1000;input.setAttribute('maxlength','1000');input.setAttribute('autocomplete','off');input.setAttribute('spellcheck','false');
  input.dataset.name=name;input.value=value;input.title=tip;if(placeholder)input.placeholder=placeholder;input.setAttribute('aria-label',label+': '+askName(entry.row));
  wrap.append(node('span',label),input);guardAskControl(entry,wrap);guardAskControl(entry,input,true);
  input.addEventListener('input',()=>{askDraft(entry.row.id)[name]=input.value;askChanged(entry,500);});
  input.addEventListener('blur',()=>askPreview(entry,0));
  entry.controls.push(input);return wrap;
}
function askRadio(entry,group,value,label,tip,extra=''){
  const wrap=node('label','','ask-radio'),input=node('input'),d=askDraft(entry.row.id);input.type='radio';input.name=group;input.value=value;input.title=tip;input.checked=d.choice===value;
  wrap.append(input,node('span',label));if(extra)wrap.append(node('span',extra,'field-help'));
  guardAskControl(entry,wrap);guardAskControl(entry,input,true);
  input.addEventListener('change',()=>{if(!input.checked)return;d.choice=value;if(value==='other')entry.other?.focus?.({preventScroll:true});askChanged(entry,0);});
  entry.controls.push(input);return wrap;
}
function buildAskFields(entry){
  const row=entry.row,ask=askOf(row),plan=askFieldPlan(ask,row),d=askDraft(row.id),box=entry.fields,inline=inlineNames(row);
  if(plan.title && !inline || plan.author==='input'){
    const grid=node('div','','ask-grid');
    if(plan.title && !inline){const cell=node('div');cell.append(askInput(entry,'title','Title',typeof d.title==='string'?d.title:askProposal(ask,'title'),'','The title this book is filed under.'));const basis=BASIS_LINES[ask.fields?.title?.basis];if(basis)cell.append(node('p',basis,'field-help ask-basis'));grid.append(cell);}
    if(plan.author==='input'){const cell=node('div');cell.append(askInput(entry,'author','Author',typeof d.author==='string'?d.author:askProposal(ask,'author'),'Empty files it under Без автора.','The author this book is filed under. Leave empty to use Без автора.'));if(ask.fields?.author?.basis==='folder_name' && askProposal(ask,'author'))cell.append(node('p','Author from the folder name.','field-help ask-basis'));grid.append(cell);}
    box.append(grid);
  }
  if(plan.author!=='radio' && plan.author!=='same')return;
  // A native radio group: one Tab stop, arrow keys inside. Author unclear preselects the app's best guess (never a
  // reader of other books while another exists, ruling 14); Same author? preselects nothing (ruling 12).
  const set=node('fieldset','','ask-choice'),group='ask-author-'+row.id;set.append(node('legend','Author'));
  if(plan.author==='radio'){
    const author=askProposal(ask,'author'),candidates=(Array.isArray(ask.candidates)?ask.candidates:[]).filter(c=>typeof c?.name==='string');
    if(d.choice===undefined){const index=candidates.findIndex(c=>c.name===author);d.choice=index>=0?'c'+index:null;d.preselected=d.choice;}
    candidates.forEach((c,i)=>{const readers=Number.isInteger(c.reader_count) && c.reader_count>0?`reader on ${plural(c.reader_count,'other book','other books')}`:'';set.append(askRadio(entry,group,'c'+i,c.name,`Use ${c.name} as the author.`,[candidateTag(ask,c),readers].filter(Boolean).join(' · ')));});
  }else{
    const s=ask.same_author || {};
    set.append(askRadio(entry,group,'same',`Same author: use "${s.existing || ''}"`,`Use ${s.existing || ''} as the author.`),askRadio(entry,group,'different',`Different author: keep "${s.new || ''}"`,`Use ${s.new || ''} as the author.`));
  }
  set.append(askRadio(entry,group,'other','Other','Type a different author.'));
  const other=node('input','','ask-other');other.type='text';other.maxLength=1000;other.setAttribute('maxlength','1000');other.setAttribute('autocomplete','off');other.setAttribute('spellcheck','false');
  other.placeholder='Another author';other.value=d.other || '';other.title='Type a different author.';other.setAttribute('aria-label','Other author: '+askName(row));
  guardAskControl(entry,other,true);
  other.addEventListener('input',()=>{d.other=other.value;d.choice='other';const radio=entry.controls.find(c=>c.type==='radio' && c.value==='other');if(radio)radio.checked=true;askChanged(entry,500);});
  other.addEventListener('blur',()=>askPreview(entry,0));
  entry.other=other;entry.controls.push(other);set.append(other);box.append(set);
  // While nothing is chosen, say what Approve alone does (0.22.0 review A2 and A3).
  entry.nochoice=node('p',plan.author==='same'?'No choice files it as written. Nothing is remembered.':'No choice files it under Без автора.','field-help ask-nochoice');box.append(entry.nochoice);
  if(plan.author==='same'){box.append(node('p','A choice is remembered for other books with these names.','field-help'));const count=Number(ask.same_author?.count) || 0;if(count>1)box.append(node('p',`Applies to ${count.toLocaleString()} books.`,'field-help'));}
}
// Missing files: the folder once on an "In" line, then each file name; up to 3 in the row (section 4.4).
function buildAskMissing(entry){
  const missing=askOf(entry.row).missing,files=Array.isArray(missing?.files)?missing.files.filter(f=>typeof f==='string'):[];if(!files.length)return;
  const parent=path=>path.slice(0,Math.max(path.lastIndexOf('\\'),path.lastIndexOf('/'))+1),folders=[...new Set(files.map(parent))];let shown=0;
  for(const folder of folders){if(shown>=3)break;entry.missing.append(node('p','In '+folder,'path'));for(const file of files.filter(f=>parent(f)===folder)){if(shown>=3)break;entry.missing.append(node('p',file.slice(folder.length),'path'));shown++;}}
  // A part set's missing parts are not in the details panel (never catalogued): no pointer there (N5).
  if(files.length>shown)entry.missing.append(node('p',Array.isArray(missing.parts)?`+ ${(files.length-shown).toLocaleString()} more.`:`+ ${(files.length-shown).toLocaleString()} more, listed in the details panel.`,'field-help'));
}
// The files Approve will use (0.22.0 review B4): Order unclear as a numbered "Playback order" list of 5, the others as an
// "In" folder line and 3 names (files without the title first), then "+ n more, listed in the details panel." Mixed
// recordings add the albums, or the artists when only they differ.
function buildHoldList(entry){
  const ask=askOf(entry.row),kind=holdKind(ask);if(!kind)return;
  const files=(Array.isArray(ask.files)?ask.files:[]).filter(f=>typeof f?.name==='string'),count=Number(ask.file_count) || files.length;if(!files.length)return;
  const box=entry.missing,more=shown=>{if(count>shown)box.append(node('p',`+ ${(count-shown).toLocaleString()} more, listed in the details panel.`,'field-help'));};
  if(kind==='order_unclear' || setCause(ask)){
    // A set of parts lists its proposed join order the same way (N2): a wrong order can't be repaired once the sources go.
    box.append(node('p','Playback order','field-help ask-list-label'));
    const list=node('ol','','path ask-order');list.setAttribute('aria-label','Playback order');
    for(const f of files.slice(0,5)){const item=node('li',f.name);item.title=f.folder || '';list.append(item);}
    box.append(list);more(Math.min(5,files.length));return;
  }
  const flagged=ask.cause==='lack_title' && Array.isArray(ask.flagged) && ask.flagged.length?ask.flagged:null,shown=(flagged || files).slice(0,3);
  for(const folder of [...new Set(shown.map(f=>f.folder || ''))]){
    box.append(node('p','In '+folder+(/[\\/]$/.test(folder)?'':'\\'),'path'));
    for(const f of shown.filter(item=>(item.folder || '')===folder))box.append(node('p',f.name,'path'));
  }
  more(shown.length);
  if(ask.cause==='mixed' || ask.cause==='works' || ask.cause==='folder_books')for(const [label,items] of [['Albums',ask.facts?.albums],['Artists',ask.facts?.artists],['Books',ask.facts?.works]])if(Array.isArray(items) && items.length)
    box.append(node('p',`${label}: `+items.slice(0,3).map(item=>`${item.name==='(none)'?(label==='Albums'?'No album':'No artist'):item.name} (${plural(Number(item.files) || 0,'file','files')})`).join(' · ')+(items.length>3?` + ${(items.length-3).toLocaleString()} more`:''),'field-help'));
}
function buildInlineNames(entry){
  const row=entry.row;if(!inlineNames(row))return;
  const block=node('div','','ask-inline-names');
  block.append(askInput(entry,'title','Title',namesValue(row,'title'),'','The title this book is filed under.'));
  const basis=BASIS_LINES[askOf(row).fields?.title?.basis];if(basis)block.append(node('p',basis,'field-help ask-basis'));
  const pair=node('div','','ask-grid');
  for(const field of ['series','number']){const {wrap,input}=namesInput(row,field);entry.controls.push(input);pair.append(wrap);}
  block.append(pair);entry.fields.append(block);
}
function buildAskCell(row,td){
  const entry={row,cell:td,controls:[]};askRows.set(row.id,entry);
  entry.hint=node('p','','field-help attention-hint');entry.hint.id='attention-hint-'+row.id;
  entry.also=node('p','','field-help attention-also');entry.why=node('p','','field-help ask-why');entry.fields=node('div','','ask-fields');entry.missing=node('div','','ask-missing');entry.dest=node('p','','goes-to');
  // Judy 0.23.1 section 5.1: status, sentence, Also, why, fields, Numbers, membership, the file list, source line, Edit
  // names, Goes to with the folder controls.
  entry.numbers=node('p','','field-help ask-numbers');entry.membership=node('p','','field-help ask-membership');
  td.append(entry.hint,entry.also,entry.why,entry.fields,entry.numbers,entry.membership,entry.missing);
  buildAskFields(entry);buildInlineNames(entry);buildAskMissing(entry);buildHoldList(entry);
  buildSourceLine(row,td);entry.destEntry=buildDestination(row,td,entry.dest);entry.destBox=entry.destEntry.box;
  if(recordingMarker(row))td.append(node('p',recordingMarker(row),'field-help'));
  updateAskRow(entry);
}
// The row's buttons, primary first: Missing files: Scan again + Convert what's there or Remove from list; a hold row:
// its Approve face + Change order (Order unclear) or Choose files (Files unclear) + Scan again; else Approve.
function buildAskActions(row,buttons){
  const entry=askRows.get(row.id),ask=askOf(row);if(!entry)return;
  const hold=holdKind(ask),wide=hold || ask.kind==='files_missing'?' ask-convert':'';
  // A duplicate-recording row has no Approve (Futaba's 0.22.0 QA, m-3: it was inert there, its tooltip saying the name is
  // taken); a verified one gets Remove this copy in the Delete book slot. ask.duplicate is the server's, never read from copy.
  const kinds=ask.duplicate?[]:ask.kind==='files_missing'?['scan',ask.missing?.present>0?'convert':'remove']:setCause(ask) || folderQuestion(ask)?['approve','separate','scan']:hold?['approve',...({order_unclear:['order'],files_unclear:['choose']}[hold] || []),'scan']:['approve'];
  entry.buttons=kinds.map(kind=>{const button=node('button',askLabel(entry,kind),'quiet row-retry'+(kind==='convert'?' ask-convert':wide));button.type='button';button.setAttribute('aria-describedby',entry.hint.id);
    button.addEventListener('click',event=>{event.stopPropagation();askPress(entry,kind);});button.addEventListener('keydown',event=>event.stopPropagation());buttons.append(button);return {kind,button};});
  entry.primaryKind=kinds[0];entry.primary=entry.buttons[0]?.button;entry.secondKind=kinds[1];entry.second=entry.buttons[1]?.button;
  if(sameNameRow(ask))buildShowOther(row,buttons);  // 0.31.0 (4.2, class S): in the row's action order after Approve
  // Ruling 35: a queued press on this row has its own Cancel beside the buttons (Judy 0.22.1 1.1).
  if(kinds.some(kind=>ASK_QUEUE[kind])){entry.cancel=queueCancelButton(row,ASK_QUEUE[kinds.find(kind=>ASK_QUEUE[kind])]);buttons.append(entry.cancel);}
  updateAskRow(entry);
}
// Show the other book (0.31.0, Judy 4.2 and 4.2a as amended after the final build, gap 2; a quiet button, never disabled):
// a press that another book blocks must show him that book. Shown while the row's latest answer names another book by its
// folder or file name (sharedOf, sharedOther); with several others its face says it lists one of them.
function buildShowOther(row,buttons){
  const entry=askRows.get(row.id);if(!entry || entry.showOther)return;
  const button=node('button',SAME_NAME_SHOW.one[0],'quiet row-retry');button.type='button';button.title=SAME_NAME_SHOW.one[1];button.hidden=true;
  button.addEventListener('click',event=>{event.stopPropagation();return showOtherBook(entry.row);});button.addEventListener('keydown',event=>event.stopPropagation());
  buttons.append(button);entry.showOther=button;updateShowOther(entry);
}
function updateShowOther(entry){
  const button=entry.showOther;if(!button)return;
  const shared=sharedOf(entry.row),other=sharedOther(shared),hadFocus=!other && document.activeElement===button;
  button.hidden=!other;if(hadFocus)entry.primary?.focus?.({preventScroll:true});if(!other)return;
  const [label,tip]=sharedShow(shared);if(button.textContent!==label)button.textContent=label;if(button.title!==tip)button.title=tip;
  button.setAttribute('aria-label',label+': '+other.name);
}
// Sets Status to All, searches for the other book's own folder or file name and goes to its row by its id (showInList: the
// book list's own search). The way back is the same button on that row: its sentence names this book.
function showOtherBook(row){
  const other=sharedOther(sharedOf(row));if(!other)return;
  return showInList({id:other.id,title:other.name});
}
// 0.31.0 (Judy 4.2): Approve was refused for a clash the row had not shown (same_name). With nothing typed no Goes to
// preview is asked (askPreview), so the row's own line is read again here; its label, its prevented press and Show the
// other book then follow the engine's answer. The next list read replaces it.
async function askSharedRefresh(id){
  const entry=askRows.get(id),row=entry?.row;if(!row || !askOf(row))return;
  const names=namesFor(row);if(JSON.stringify({...askValues(row,true),...(names?{names}:{})})!=='{}')return;  // typed values: askPreview asked with them
  try{
    const preview=(await request('/api/candidate/approve-preview',{library:'Audiobooks',id,revision:row.revision}))?.preview,fresh=askRows.get(id);
    if(!fresh || !askOf(fresh.row) || fresh.row.revision!==row.revision || typeof preview?.path!=='string')return;
    fresh.row.ask.destination={...(fresh.row.ask.destination || {}),path:preview.path,absolute:preview.absolute || '',taken:preview.taken===true,reason:preview.reason || '',shared:sharedValue(preview.shared)};
    updateAskRow(fresh);batchCounts();
  }catch(error){}  // the list read brings the engine's line
}
function askMode(row,kind){
  if(ended || recoveryDisconnected)return 'offline';
  if(askDone.has(row.id))return 'done';
  if(kind==='order' || kind==='choose')return 'ready';  // they only open the details panel
  if(deleteQueued(row))return 'queued';  // a delete is queued for this book (Judy 1.3)
  const own=ASK_QUEUE[kind];
  if(own && queueRunning(row,own))return 'pending';  // ruling 35: its queued press runs now
  if(own && queuedFor(row,own))return 'waiting';    // queued behind what is happening, with Cancel
  const mine=askPendings.get(row.id);
  if(mine)return mine.kind===kind?'pending':'sibling';
  if(queuedFor(row) || queueRunning(row))return 'sibling';  // one queued action per row (Judy 0.22.1 1.1)
  // Ruling 35 (Sergei 2026-10-26): nothing else holds a press back; the engine queues it if it must wait.
  if((kind==='approve' || kind==='convert') && askInert(row))return 'inert';
  if(kind==='separate' && askPanelEdits(row))return 'inert';
  return 'ready';
}
function updateAskButton(entry,button,kind){
  if(!button)return;const row=entry.row,mode=askMode(row,kind),done=askDone.get(row.id),queued=done==='approve' || done==='convert';
  const gone=mode==='done' && button!==entry.primary,hadFocus=gone && document.activeElement===button;button.hidden=gone;
  if(hadFocus)entry.primary?.focus?.({preventScroll:true});if(gone)return;
  const label=mode==='done' && queued?'Queued':mode==='waiting'?'Queued':mode==='pending'?(askPendings.get(row.id)?.checking?(askPendings.get(row.id).unconfirmed?'Approval unconfirmed':'Checking approval…'):queueRunning(row,ASK_QUEUE[kind])?'Checking book…':ASK_PENDING[kind][0]):askLabel(entry,kind);
  const sibling=queuedFor(row) || (queueState.running?.book_id===row.id?queueState.running:null),siblingTip=sibling?`${queueWord(sibling.action)} is queued for this book. Cancel it to use this.`:(ASK_PENDING[askPendings.get(row.id)?.kind]?.[1] || '');
  const title={done:chosenCopy(row,ASK_DONE[done]?.[1] || ''),offline:'Local server unavailable.',sibling:siblingTip,queued:QUEUE_SIBLING,waiting:queueHint(row) || '',inert:kind==='separate'?askPanelEdits(row):askInert(row),pending:['approve','convert'].includes(kind)?'Recording this book\'s decision…':ASK_PENDING[kind]?.[1] || '',ready:askTip(entry,kind)}[mode];
  if(button.textContent!==label)button.textContent=label;if(button.title!==title)button.title=title;
  button.setAttribute('aria-label',label.replace(/\.\.\.$/,'')+': '+askName(row));
  // Pending and a not-yet-possible Approve keep keyboard focus: aria-disabled, never the disabled attribute.
  if(['pending','inert','queued','waiting','sibling'].includes(mode))button.setAttribute('aria-disabled','true');else button.removeAttribute('aria-disabled');
  button.disabled=!['ready','pending','inert','queued','waiting','sibling'].includes(mode);
}
// Every row's Goes to line is the destination block (Judy 0.23.1 section 15.1, destPlan): a Stopped row shows its job's own
// destination (Judy's to-do spec 1.6; Futaba's m-3); a set row or a raised folder question says "As one book" (the path is
// true only for that answer).
function renderGoesTo(entry){const dest=destRows.get(entry.row.id);if(dest){dest.row=entry.row;updateDestination(dest);}}
function updateAskRow(entry){
  const row=entry.row,ask=askOf(row);if(!ask)return;
  const text=askText(row),done=askDone.get(row.id),result=askResults.get(row.id),pending=askPendings.get(row.id)?.kind || null;
  let status=text.status,hint=text.hint,clause='',warn=false,lines=null;
  if(done){status=ASK_DONE[done]?.[0] || status;hint=chosenCopy(row,ASK_DONE[done]?.[1] || hint);}
  else if(pending)hint=['approve','convert'].includes(pending)?askPendings.get(row.id)?.text || 'Saving decision…':clockNote(ASK_PENDING[pending][1],askPendings.get(row.id)?.at);
  else if(result){hint=result.text;warn=result.warn!==false;}
  else if(askChecked.has(row.id))clause=' Checked '+askChecked.get(row.id)+(holdKind(ask)?'. No change.':'. Not found.');
  else if(!pending){const later=queueNoteFor(row);if(later){hint=later.text;warn=later.warn;clause='';}}  // a queued delete's outcome (1.6)
  const deleted=deleteNotes.get(row.id);if(deleted && !done){hint=deleted.text;warn=deleted.warn;clause='';lines=deleted.lines;}  // Delete book's outcome (ruling 23)
  const queued=done?null:queueHint(row);if(queued!==null){hint=queued;warn=false;clause='';lines=null;}  // the queued line replaces the hint (1.3)
  if(!done && row.leaving && LEAVING_LINES[row.leaving]){hint=LEAVING_LINES[row.leaving];warn=false;clause='';lines=null;}  // 0.29.0 item 3
  else if(!done && activeChapterCheck(row)){status='Checking source audio';hint='Checking the complete audio before correcting the final chapter end.';warn=false;clause='';lines=null;}
  else if(!done && !pending && !result && chapterDiagnostic(row)){hint=chapterRefusal(chapterDiagnostic(row),row);warn=true;clause='';}
  statusInPlace(entry.cell,status);setHint(entry.hint,hint,clause,warn,lines);
  const also=done?'':askAlso(ask),why=done?'':ask.kind==='same_author'?sameWhy(ask):askReason(ask);
  if(entry.also.textContent!==also)entry.also.textContent=also;entry.also.hidden=!also;
  if(entry.why.textContent!==why)entry.why.textContent=why;entry.why.hidden=!why;
  entry.fields.hidden=!!done;entry.missing.hidden=!!done;
  if(entry.nochoice)entry.nochoice.hidden=!!askDraft(row.id).choice;
  // Judy 0.23.1 section 5: what the numbers do and what is known about which files belong (facts only, from the engine).
  if(entry.numbers)setLine(entry.numbers,done?'':numbersLine(ask));if(entry.membership)setLine(entry.membership,done?'':membershipLine(row));
  updateBookCell(row);const cell=bookCells.get(row.id);if(cell?.facts){const facts=titleFacts(row);if(cell.facts.textContent!==facts)cell.facts.textContent=facts;}
  const folders=folderRows.get(row.id);if(folders){folders.row=row;updateFolderRow(folders);}
  renderGoesTo(entry);
  for(const {kind,button} of entry.buttons || [])updateAskButton(entry,button,kind);
  updateShowOther(entry);
  if(entry.cancel)updateQueueCancel(entry.cancel,row,ASK_QUEUE_ACTIONS);
  if(entry.block){const mode=entry.primary?askMode(row,entry.primaryKind):'';let block=result?.code==='draft'?{text:'',fix:'panel'}:mode==='inert' && (entry.primaryKind==='approve' || entry.primaryKind==='convert')?approveBlock(row):{text:'',fix:null};
    // 0.31.0 (4.2a): the row's own approve press is not always its first button (Missing files: Scan again, then Convert
    // what's there); the reason another book gives stands under the buttons there too.
    if(!block.text && !block.fix && sharedOf(row) && (entry.buttons || []).some(({kind})=>(kind==='approve' || kind==='convert') && askMode(row,kind)==='inert'))block=approveBlock(row);
    renderBlock(entry.block,block,row,!namesOpen(row.id) || block.fix==='panel' || result?.code==='draft',entry.primary);if(entry.primary){const ids=[entry.hint.id,block.text || block.fix?entry.block.id:''].filter(Boolean).join(' ');if(entry.primary.getAttribute('aria-describedby')!==ids)entry.primary.setAttribute('aria-describedby',ids);}}
  const tip=cellTip(row);if(entry.cell.title!==tip)entry.cell.title=tip;
}
function updateAskRows(){for(const entry of askRows.values())updateAskRow(entry);}
function askChanged(entry,delay){askResults.delete(entry.row.id);askPreview(entry,delay);updateAskRow(entry);batchCounts();}
// The Goes to line follows what is shown: on blur, on Enter, and 500 ms after typing stops. Stale replies are ignored and
// the last good path stays meanwhile (no flicker, no "Loading").
function askPreview(entry,delay){
  const row=entry.row,id=row.id,d=askDraft(id),names=namesFor(row),values={...askValues(row,true),...(names?{names}:{})},key=JSON.stringify(values);
  if(d.timer!==null){clearTimeout(d.timer);d.timer=null;}
  if(key===d.previewKey)return;
  if(key==='{}'){d.previewKey=key;d.preview=null;d.shownTitle=undefined;++d.seq;updateAskRow(entry);return;}
  if(values.title!==undefined && !values.title)return;  // an empty title: Approve is inert; the last good path stays
  if(names && (names.series && !names.number || names.number && !names.series))return;  // Series and Number go together (Judy 1.3)
  const send=async()=>{
    d.timer=null;d.previewKey=key;const seq=++d.seq;
    try{const result=await request('/api/candidate/approve-preview',{library:'Audiobooks',id,revision:row.revision,...values});const p=result?.preview;if(seq===d.seq && typeof p?.path==='string'){d.preview={path:p.path,absolute:p.absolute || '',taken:p.taken===true,reason:p.reason || '',shared:sharedValue(p.shared)};d.shownTitle=typeof values.title==='string'?values.title:undefined;}
      const state=namesState.get(id);if(seq===d.seq && names && state && p)state.preview={...(state.preview || {}),place:p.place,series:p.series,applies:p.applies,path:p.path,absolute:p.absolute};}
    catch(error){if(seq===d.seq)d.previewKey=null;}
    finally{const fresh=askRows.get(id);if(fresh && seq===d.seq)updateAskRow(fresh);batchCounts();}
  };
  if(delay>0)d.timer=setTimeout(send,delay);else return send();
}
// Ruling 76a: his Approve and Save carry the files the row showed (the book's fingerprint), so his own saved edits, or an
// approval automatic processing made meanwhile, never cancel them; a book whose files changed is still refused.
function seen(row){return typeof row?.fingerprint==='string' && /^[0-9a-f]{64}$/.test(row.fingerprint)?{fingerprint:row.fingerprint}:{};}
function askPrimary(entry){const kind=entry.primaryKind==='scan'?(entry.secondKind==='convert'?'convert':null):entry.primaryKind;if(kind)return askPress(entry,kind);}
// Each Approve gate's code (web_server.approve_code): the real reason and the next step. Provisional copy, sent to Judy
// (0.22.2 spec, Ender's notes); a code with no line here shows the engine's own sentence, never the bare refusal.
const APPROVE_REFUSALS={name_taken:'An audiobook with this name is already in Audiobooks Sorted. Change the title or author, then approve.',
  // 0.31.0 (Judy 4.2): the clash appeared only at the press (the engine's same_name refusal, on a row of any class).
  same_name:'Another book would get this name. Change the title, author, series or number, then approve.',
  title:'Type a title first.',job_exists:'This book already has an audiobook job. Find it under Queued / creating.',
  profiles:'The files are different recordings (their audio differs). Choose the files that belong in the details panel, then approve.',
  chapters:'The parts carry chapters of their own. Approve them as one book on the set row, or keep them as separate books.',
  cover:"The cover couldn't be checked. Choose a cover in the details panel, then approve.",
  sources:"A file of this book can't be read. Check that its drive is connected, then approve again.",
  draft:'Edits in the details panel hold this book. Save or discard them, then approve.',
  binding:'The collection files changed since they were checked. Scan again, then approve.',
  closing:'Books Arranger is closing. Approve again after it restarts.'};
function serverSentence(error,fallback){const text=typeof error?.body?.error==='string'?error.body.error.trim():'';return text?(/Nothing was (changed|deleted)\.$/.test(text)?text:text.replace(/\.?$/,'.')+' Nothing was changed.'):fallback;}
function chapterDiagnostic(value){const d=value?.admission_error?.chapter_diagnostic;return d && typeof d==='object' && typeof d.predicate==='string'?d:null;}
function activeChapterCheck(row){return row?.chapter_check?.phase==='Checking source audio' && row.chapter_check.reason==='terminal_chapter_end';}
function chapterTime(value){
  if(typeof value!=='number' || !Number.isFinite(value))return String(value ?? 'unavailable');
  const ms=Math.round(Math.abs(value)*1000),hours=Math.floor(ms/3600000),minutes=Math.floor(ms%3600000/60000),seconds=Math.floor(ms%60000/1000),fraction=ms%1000;
  return (value<0?'-':'')+hours+':'+String(minutes).padStart(2,'0')+':'+String(seconds).padStart(2,'0')+'.'+String(fraction).padStart(3,'0');
}
function chapterRefusal(d,row){
  const file=d.file || d.path || 'Source file',chapter=d.chapter_title?`chapter “${d.chapter_title}”`:`chapter ${d.chapter_id ?? 'with no ID'}`;
  const fact={start_before_audio:'starts before the audio',end_not_after_start:'has an end before its start',overlap:d.previous_chapter_title?`overlaps chapter “${d.previous_chapter_title}”`:'overlaps the previous chapter',start_beyond_audio:'starts beyond the audio',unreadable_time:'has an unreadable time',invalid_title:'has an unreadable title',source_changed:'could not be verified because the source file changed'}[d.predicate];
  let detail=d.predicate==='end_exceeds_audio'?`ends at ${chapterTime(d.end)}; the audio ends at ${chapterTime(d.duration)}`:fact || 'could not be verified';
  if(d.predicate==='complete_audio_unverified')detail='the complete audio could not be verified'+(d.reason?': '+String(d.reason).replace(/\s+/g,' ').replace(/[.!?]+\s+/g,'; ').replace(/[.!?]+$/,''):'');
  const action=row?rowAction(row):null,ask=askOf(row),scan=ask && (ask.kind==='files_missing' || setCause(ask) || folderQuestion(ask) || holdKind(ask));
  const next=['startover','combined'].includes(action?.kind)&&action.data?.allowed===true?'Replace this source file, then Start over.':scan?'Replace this source file, then Scan again.':'View metadata for the source details.';
  return `Approve not accepted: ${file}, ${chapter}, ${detail}. ${next}`;
}
function askErrorText(error,kind,row=null){
  if(!error.httpStatus)return lostLine();
  const chapter=chapterDiagnostic(error.body);if(chapter)return chapterRefusal(chapter,row);
  if(error.body?.code==='book_converting'){
    const names={automatic:' with the automatic names',user:' with your approved names'}[error.body.job_origin] || '';
    return `This book is already converting${names}. Your new names were not applied.`;
  }
  if(error.body?.code==='changed')return 'This book changed. Review its details and try again.';
  if(error.body?.code==='moved')return 'The destination changed. Check the Goes to line and try again.';  // N7
  // A safety gate is named (0.22.0 review B5.4).
  if(error.body?.code==='format')return "The audio format needs a decision the app can't make yet. Select the row to read why.";
  if((kind==='approve' || kind==='convert') && Object.hasOwn(APPROVE_REFUSALS,error.body?.code))return APPROVE_REFUSALS[error.body.code];
  // «Спящие красавицы» (2026-10-26): the engine's own sentence, never the bare "… was not accepted. Nothing was changed."
  if((kind==='approve' || kind==='convert') && typeof error.body?.error==='string')return error.body.error.trim().replace(/\s*Nothing was changed\.$/,'');
  return serverSentence(error,ASK_REFUSED[kind]);
}
function askClock(date){return String(date.getHours()).padStart(2,'0')+':'+String(date.getMinutes()).padStart(2,'0');}
// The strip line (a polite live region): stays until the chip or filter changes; Retry receipts do not overwrite it.
function askNote(text){dropQueueStrip();stripNote=text;retryAllRun={id:bulkRun()?.id,ended:true,suppressReceipt:true};renderAttentionGroups();}
// After a press settled a book, focus goes to the next row's first working control, else the Status filter.
// After a forced re-read (Delete book): the first working control of row id if it is still listed, else the Status filter.
function leaveTo(id){
  const next=id?rows.find(row=>row.id===id):null,other=next?askRows.get(next.id):null;
  const target=!next?null:other?(other.controls.find(c=>!c.disabled && !c.hidden) || other.primary):[...(rowButtons(next.path)?.children || [])].find(b=>b.type==='button' && !b.hidden && !b.disabled);
  (target || $('filter')).focus?.({preventScroll:true});
}
function askLeave(entry){
  const index=rows.findIndex(item=>item.id===entry.row.id);
  for(const next of rows.slice(index+1)){
    if(askDone.has(next.id))continue;const other=askRows.get(next.id);
    const target=other?(other.controls.find(c=>!c.disabled && !c.hidden) || other.primary):[...(rowButtons(next.path)?.children || [])].find(b=>b.type==='button' && !b.hidden && !b.disabled);
    if(target){target.focus?.({preventScroll:true});return;}
  }
  $('filter').focus?.({preventScroll:true});
}
// ---------------------------------------------------------------- 0.23.1 review rows (Judy 2026-10-29; rulings 68-71)
// Open source folder on every row, the "In" source line, the Book and Author / reader columns of a question row, the
// Numbers and membership lines, Includes, the raised folder question, and the destination block: Choose folder…, Use
// computed folder and the move of a finished book (rulings 69 and 70). Every line hides when the engine sends no data for
// it; the page never infers a role, a flag, a number or a folder state from text.
const folderRows=new Map(),folderOpen=new Set(),bookCells=new Map(),destRows=new Map(),destNotes=new Map(),destPending=new Map(),destConfirm=new Set(),moveSeen=new Map();
let lastChosenFolder='',pickerFlight=null;
const FOLDER_TIPS={one:"Open this book's source folder in File Explorer.",closed:"This book's files are in {n} folders. Show them and open any one.",open:'Hide the list of source folders.',
  none:'This book has no source files to open a folder for.',item:'Open this folder in File Explorer.',book:'The original files are gone. Open the folder that holds the converted audiobook.'};
const CLUE_ROLES={narrator:'narrator credit',garbled:'garbled',author_and_title:'author and title together',uploader:'uploader tag',generic:'generic name'};
const TITLE_FLAGS={narrator:'Check this title: it looks like a narrator credit.',garbled:'Check this title: it looks garbled.',author_in_title:"Check this title: it starts with the author's name."};
const AUTHOR_FLAGS={garbled:'Check this author: it looks garbled.'};
const CHECKING_TIP='Approve only the files shown as one book. Other files are not included.';
const GAP_APPROVE=['Approve these files','Approve the files shown as one book, gaps included: convert if needed, rename, move to Audiobooks Sorted.'];
const FOLDER_QUESTION={approve:['Approve as one book','File everything in this folder as one book: convert if needed, rename, move to Audiobooks Sorted.'],
  separate:'Keep each book on the Books line as its own book. Nothing is joined. Each is checked again.'};
const DEST_TIPS={choose:'Choose the folder this book is filed in. Your choice replaces the folder the app computed. The file goes straight into it.',
  chooseDone:'Choose a new folder for this audiobook. The file is moved there. Nothing is converted again.',picking:'Waiting for the folder picker.',
  pickingOther:'A folder picker is already open. Finish or cancel it first.',saving:'Saving the chosen folder.',
  moving:'Moving the audiobook. Choose another folder when it finishes.',nobridge:'Choosing a folder works in the desktop app.',
  reset:'Stop using your folder. The book goes to the folder the app computes.',resetDone:'Move the audiobook back to the folder the app computes. Nothing is converted again. You confirm first.',
  move:'Move the audiobook to the folder shown now. Nothing is converted again.',keep:'Leave the audiobook where it is and keep your folder.',
  unfinished:'Close and reopen Books Arranger to finish the move. Then you can choose another folder.'};  // ruling 73k (Judy)
// Ruling 73k (Judy): a move whose retries ran out waits for a restart, both files kept. 'copy': the app couldn't open the
// copy it placed in {folder}; 'catalog': it couldn't save its progress. The raw error is in Technical details only.
const MOVE_UNFINISHED={copy:"Move not finished. The app couldn't open the copy in {folder}, so both files are kept. Close and reopen Books Arranger to finish it.",
  catalog:"Move not finished. The app couldn't save its progress. Close and reopen Books Arranger to finish it.",
  queue:'{title}: move not finished. Both files are kept. Close and reopen Books Arranger to finish it.',
  // Senua D1r3 (Judy): a same-volume rename the app couldn't check: one file, already in the new folder.
  renamed:"Move not finished. The audiobook is in {folder}, but the app couldn't open it to confirm the move. Close and reopen Books Arranger to finish it.",
  queueRenamed:'{title}: move not finished. The audiobook is in the new folder. Close and reopen Books Arranger to finish it.'};
// unsafe: the engine words it (Judy 2026-10-30: the source folder it is inside, the app's own folder, or a link or
// junction) and moveFailure shows that sentence as sent; with none, the refused sentence.
const MOVE_FAILURES={target_exists:'A file named {name} is already in {folder}. Nothing was moved.',unavailable:"{folder} isn't available. Connect the drive or choose another folder. Nothing was moved.",
  not_writable:"The app can't write to {folder}. Choose another folder. Nothing was moved.",no_space:"There isn't enough free space on that drive. Nothing was moved.",
  in_use:'The audiobook is open in another program. Close it and try again. Nothing was moved.',source_missing:"The audiobook isn't where the app expects it. Nothing was moved.",
  unsafe:'',partial:"Moved to {folder}. The old file in {old folder} couldn't be removed. Delete it yourself.",
  changed:'This book changed. Review its details and try again.',refused:'Move was not accepted. Nothing was moved.',closing:'Books Arranger is closing. Nothing was moved.',
  unfinished:DEST_TIPS.unfinished};  // a choice refused beside a move that waits for a restart (ruling 73k)
function isAbsolutePath(path){return /^[A-Za-z]:[\\/]|^\\\\/.test(String(path || ''));}
// A destination as the row prints it: relative paths sit under Audiobooks Sorted (as today); a chosen folder is in full.
function shownPath(path){return !path?'':isAbsolutePath(path)?String(path):outputName()+'\\'+path;}
function folderOf(path){const text=String(path || '');return text.slice(0,Math.max(text.lastIndexOf('\\'),text.lastIndexOf('/'))+1);}
function baseName(path){const text=String(path || '');return text.slice(Math.max(text.lastIndexOf('\\'),text.lastIndexOf('/'))+1);}
// The planner's own paths may be absolute: inside Audiobooks Sorted they read as every other Goes to line; a folder Sergei
// chose is printed in full (Judy 15.1).
function sortedPath(raw,row){
  const root=typeof state?.audiobook_output_root==='string'?state.audiobook_output_root.replace(/[\\/]+$/,''):'';
  const inside=!overrideOf(row) && root && isAbsolutePath(raw) && String(raw).toLowerCase().startsWith(root.toLowerCase()+'\\');
  return inside?shownPath(String(raw).slice(root.length+1)):shownPath(raw);
}
function shownFolder(path){const text=shownPath(path);return text && !/[\\/]$/.test(text)?text+'\\':text;}
// The desktop shell's folder picker (main window bridge), read at the press: the browser launch has none.
function pickerBridge(){const api=globalThis.window?.booksDesktop || shellApi;return typeof api?.chooseFolder==='function'?api:null;}
function rowFinished(row){return row?.kind==='candidate' && row.audiobook_ready===true;}
function overrideOf(row){const value=row?.destination_override;return value && typeof value==='object' && typeof value.folder==='string' && value.folder?value:null;}
// 0.31.0 (R26): the rename or move of this book is the app's own (queued by its rules), by the engine's origin on the
// book's move and on its queued action. In place: the new name is in the folder the file is in now (a rename).
function appMove(row){return moveOf(row)?.origin==='rules' || queuedFor(row,'move')?.origin==='rules';}
function moveInPlace(row){
  const target=moveOf(row)?.target,now=row?.output?.absolute || row?.output?.path,same=path=>folderOf(path).replace(/[\\/]+$/,'').toLowerCase();
  return !!target && !!now && same(target)===same(now);
}
const DEST_OWN={move:'The app is about to move this audiobook. Choose another folder when it has moved.',rename:'The app is about to rename this audiobook. Choose a folder when it is done.'};
function moveOf(row){const value=row?.move;return value && typeof value==='object' && ['queued','moving','unfinished','moved','failed'].includes(value.state)?value:null;}
function unfinishedLine(move){
  const folder=shownFolder(move?.folder || folderOf(move?.target)),named=folder.replace(/[\\/]$/,'') || folder;
  if(['copy','renamed'].includes(move?.cause) && folder)return MOVE_UNFINISHED[move.cause].replace('{folder}',named);
  return MOVE_UNFINISHED.catalog;
}
// Rulings 19.2: while a folder is chosen, copy that promises Audiobooks Sorted names the chosen folder instead.
function chosenCopy(row,text){
  if(!overrideOf(row) || typeof text!=='string')return text;
  return text.replace('move to Audiobooks Sorted.','move to the folder you chose.').replace('moves it to Audiobooks Sorted.','moves it to the folder you chose.')
    .replace('That name is already in Audiobooks Sorted. Change the title or author.','That name is already in the folder you chose. Change the title, the author or the folder.');
}
// ---- Open source folder (section 3) and Open book folder (section 17)
function rowFolders(row){
  const listed=Array.isArray(row?.source_directories)?row.source_directories.filter(item=>item && typeof item.path==='string' && item.path):null;
  if(listed && listed.length){const count=Number.isInteger(row.source_directory_count) && row.source_directory_count>=listed.length?row.source_directory_count:listed.length;return {list:listed,count};}
  // An engine that sends no list: the members' folders (one folder opens without an id).
  const members=Array.isArray(row?.members)?row.members:[],parent=path=>path.slice(0,Math.max(path.lastIndexOf('\\'),path.lastIndexOf('/')));
  const paths=[...new Set(members.map(m=>typeof m?.path==='string'?parent(m.path):'').filter(Boolean))].sort((a,b)=>a.localeCompare(b));
  return {list:paths.map(path=>({id:null,path,files:members.filter(m=>typeof m?.path==='string' && parent(m.path)===path).length})),count:paths.length};
}
function bookFolderMode(row){return rowFinished(row) && row.source_state==='gone' && !!row.output;}
function missingFolders(row){const folders=askOf(row)?.missing?.folders;return Array.isArray(folders)?folders.filter(f=>typeof f==='string' && f):[];}
// The row's own list already prints an "In {folder}" line (Missing files, Files unclear and part lists): no second one.
function rowPrintsIn(row){
  const ask=askOf(row);if(!ask)return false;
  if(Array.isArray(ask.missing?.files) && ask.missing.files.some(f=>typeof f==='string'))return true;
  const kind=holdKind(ask),files=(Array.isArray(ask.files)?ask.files:[]).filter(f=>typeof f?.name==='string');
  return !!kind && files.length>0 && kind!=='order_unclear' && !setCause(ask);
}
// One builder for a folder in the row's list and in the details panel (checklist 3).
function folderLine(row,directory,index,count,onEscape=null){
  const line=node('div','','source-directory');line.append(node('p',directory.path,'path'));
  if(Number.isInteger(directory.files) && directory.files>0)line.append(node('span',plural(directory.files,'file','files'),'field-help'));
  const button=node('button','Open folder','quiet'),status=node('span','','folder-message');button.type='button';button.title=FOLDER_TIPS.item;
  button.setAttribute('aria-label',`Open folder ${index} of ${count}: ${directory.path}`);button.setAttribute('aria-describedby','folder-help');status.setAttribute('role','status');
  const id=directory.id || null;folderState(row,button,status,'source',id);
  button.addEventListener('click',event=>{event?.stopPropagation?.();return openFolder(row,button,status,'source',id);});
  button.addEventListener('keydown',event=>{event?.stopPropagation?.();if(event?.key==='Escape' && onEscape){event.preventDefault?.();onEscape();}});
  line.append(button,status);return {line,button,status};
}
// The source line above Goes to and, with several folders, the in-flow folder list under it (3.3, 3.4).
function buildSourceLine(row,td){
  const entry=folderRows.get(row.id) || {row};entry.row=row;folderRows.set(row.id,entry);
  const box=node('div','','source-box'),line=node('p','','goes-to source-line'),list=node('div','','folder-list-box');
  list.id='source-list-'+row.id;list.setAttribute('role','group');list.setAttribute('aria-label','Source folders');list.tabIndex=0;list.hidden=true;
  list.addEventListener('click',event=>event?.stopPropagation?.());
  list.addEventListener('keydown',event=>{event?.stopPropagation?.();if(event?.key==='Escape'){event.preventDefault?.();closeFolderList(row.id);}});
  const {list:folders,count}=rowFolders(row);entry.items=[];
  if(count>1)folders.forEach((directory,i)=>{const item=folderLine(row,directory,i+1,count,()=>closeFolderList(row.id));entry.items.push({...item,directory});list.append(item.line);});
  box.append(line,list);entry.box=box;entry.line=line;entry.list=list;td.append(box);updateFolderRow(entry);
}
function buildFolderButton(row,buttons){
  const entry=folderRows.get(row.id) || {row};entry.row=row;folderRows.set(row.id,entry);
  const button=node('button','Open source folder','quiet'),status=node('span','','folder-message');button.type='button';button.setAttribute('aria-describedby','folder-help');status.setAttribute('role','status');
  button.addEventListener('click',event=>{event?.stopPropagation?.();return folderPress(row.id);});
  button.addEventListener('keydown',event=>event?.stopPropagation?.());
  entry.button=button;entry.status=status;buttons.append(button,status);updateFolderRow(entry);
}
function updateFolderRow(entry){
  const row=entry.row,book=bookFolderMode(row),{list,count}=rowFolders(row),many=!book && count>1,open=many && folderOpen.has(row.id);
  if(entry.line){
    // On a finished book whose originals are gone the "Now in" line replaces it (section 17); a row's own list wins (3.4).
    const shown=!book && count>0 && !rowPrintsIn(row),key=JSON.stringify([shown,count,list[0]?.path]);
    if(entry.line.dataset.key!==key){entry.line.replaceChildren();if(shown){entry.line.append(node('span','In','goes-label'));if(count===1)entry.line.append(node('span',list[0].path,'path'));else entry.line.append(node('span',`${count.toLocaleString()} folders`));}entry.line.dataset.key=key;}
    entry.line.hidden=!shown;entry.line.title=shown && count===1?list[0].path:'';
  }
  if(entry.list){entry.list.hidden=!open;for(const item of entry.items || [])folderState(row,item.button,item.status,'source',item.directory.id || null);}
  const button=entry.button;if(!button)return;
  const none=!book && !count && !missingFolders(row).length,face=book?'Open book folder':'Open source folder';
  if(button.textContent!==face)button.textContent=face;button.setAttribute('aria-label',`${face}: ${askName(row)}`);
  const tip=book?FOLDER_TIPS.book:none?FOLDER_TIPS.none:many?(open?FOLDER_TIPS.open:FOLDER_TIPS.closed.replace('{n}',count.toLocaleString())):FOLDER_TIPS.one;if(button.title!==tip)button.title=tip;
  if(none)button.setAttribute('aria-disabled','true');else button.removeAttribute('aria-disabled');
  if(many){button.setAttribute('aria-expanded',String(open));button.setAttribute('aria-controls','source-list-'+row.id);}else{button.removeAttribute('aria-expanded');button.removeAttribute('aria-controls');}
  if(many){button.disabled=ended || !recordIdentity(row).id;entry.status.textContent='';}
  else folderState(row,button,entry.status,book?'output':'source',book?null:list[0]?.id || null);
}
function updateFolderRows(){for(const entry of folderRows.values())updateFolderRow(entry);}
// One folder: open it (no scroll, no panel, no selection, focus stays). Several: show or hide the list. Book folder: the
// folder that holds the converted audiobook (ruling 70).
function folderPress(id){
  const entry=folderRows.get(id),row=entry?.row,button=entry?.button;
  if(!row || !button || button.getAttribute('aria-disabled')==='true')return;
  if(bookFolderMode(row))return openFolder(row,button,entry.status,'output');
  const {list,count}=rowFolders(row);
  if(count>1){
    if(folderOpen.has(id)){closeFolderList(id);return;}
    folderOpen.add(id);updateFolderRow(entry);entry.items?.[0]?.button?.focus?.({preventScroll:true});return;
  }
  return openFolder(row,button,entry.status,'source',list[0]?.id || null);
}
function closeFolderList(id){folderOpen.delete(id);const entry=folderRows.get(id);if(!entry)return;updateFolderRow(entry);entry.button?.focus?.({preventScroll:true});}
// ---- Book identity on a question row (section 4)
function bookTitleText(row){
  const ask=askOf(row);if(recordedApproval(row) && row.review?.title)return 'Canonical title: '+row.review.title;
  const d=askDrafts.get(row.id),shown=typeof d?.shownTitle==='string' && d.shownTitle.trim()?d.shownTitle.trim():'';
  return shown || askProposal(ask,'title') || candidateTitle(row);
}
function clueText(clue,fallback){const text=typeof clue?.text==='string'?clue.text:typeof fallback==='string'?fallback:'';const role=CLUE_ROLES[clue?.role];return {text:text.trim(),role:role || ''};}
function seriesLine(row){
  const ask=askOf(row),series=ask?.series;
  if(series && typeof series.name==='string' && series.name.trim()){
    const place=row.place && typeof row.place==='object'?row.place:{},text=placeBase({universe:place.universe,collection:place.collection,series:series.name.trim(),number:String(series.number ?? '').trim()}) || `Series: ${series.name.trim()}`;
    // The Place line in the status cell already says it: once is enough (0.31.0: compared without its origin suffix).
    return text===placeBase(row.place)?'':text;
  }
  // Amended 2026-11-23 (gap 9; R22): never on a book whose series was dropped as doubtful (the engine's series_dropped):
  // the app treats that series as not found, and this line would name it.
  const clue=typeof ask?.series_clue==='string' && !(Array.isArray(row.series_dropped) && row.series_dropped.length)?ask.series_clue.trim():'';
  return clue?`The title mentions a series: ${clue}. Not used in the file name.`:'';
}
function includesLines(ask){
  const stories=(Array.isArray(ask?.contents?.stories)?ask.contents.stories:[]).filter(story=>typeof story?.title==='string' && story.title.trim());if(!stories.length)return ['',''];
  const k=stories.length,more=k>3?` + ${(k-3).toLocaleString()} more`:'',m=Number(ask.contents.other_authors) || 0;
  return [`Includes ${plural(k,'story','stories')}: ${stories.slice(0,3).map(story=>story.title.trim()).join(', ')}${more}.`,m>0?(m===1?'1 of them credits another author.':`${m.toLocaleString()} of them credit another author.`):''];
}
function buildBookCell(row,td){
  const cell={row,title:node('p','','book-title activity-label'),flag:node('p','','field-help attention-hint retry-refused book-flag'),series:node('p','','field-help book-series'),
    clue:node('p','','field-help book-clue'),includes:node('p','','field-help book-includes'),others:node('p','','field-help book-includes'),
    // Column 2 is never hidden, so in the narrow bands it carries the author flag too (4.2; shown only where column 3 folds).
    narrowFlag:node('p','','field-help title-facts attention-hint retry-refused author-flag-folded')};
  td.textContent='';td.append(cell.title,cell.flag,cell.series,cell.clue,cell.includes,cell.others);bookCells.set(row.id,cell);
}
function idLine(label){const line=node('p','','goes-to id-line'),value=node('span');line.append(node('span',label,'goes-label'),value);line.value=value;return line;}
function buildAuthorCell(row,td){
  const cell=bookCells.get(row.id);if(!cell)return;
  cell.author=idLine('Author');cell.authorFlag=node('p','','field-help attention-hint retry-refused author-flag');cell.reader=idLine('Reader');cell.authorClue=idLine('Clue');
  td.textContent='';td.append(cell.author,cell.authorFlag,cell.reader,cell.authorClue);
}
function setLine(element,text){if(!element)return;if(element.textContent!==text)element.textContent=text;element.hidden=!text;}
function setValue(line,text){if(!line)return;if(line.value.textContent!==text)line.value.textContent=text;line.hidden=!text;}
function bookAuthor(row){const ask=askOf(row),d=askDrafts.get(row.id),chosen=d?askValues(row,true).author:undefined;return typeof chosen==='string'?chosen.trim():askProposal(ask,'author');}
function updateBookCell(row){
  const cell=bookCells.get(row.id),ask=askOf(row);if(!cell || !ask)return;cell.row=row;
  const title=bookTitleText(row),flag=TITLE_FLAGS[ask.fields?.title?.flag] || '',clue=clueText(ask.fields?.title?.clue,row.title_clue);
  setLine(cell.title,title);setLine(cell.flag,flag);setLine(cell.series,seriesLine(row));
  const raw=clue.text && clue.text!==title.trim() && 'Title clue: '+clue.text!==title.trim()?`Title clue: ${clue.text}`+(clue.role?` · ${clue.role}`:''):'';setLine(cell.clue,raw);
  const [includes,others]=includesLines(ask);setLine(cell.includes,includes);setLine(cell.others,others);
  const author=bookAuthor(row) || NOT_DECIDED,reader=typeof ask.reader==='string'?ask.reader.trim():'',credit=clueText(ask.fields?.author?.clue,(row.artists || []).join('; '));
  setValue(cell.author,author);cell.author.value.className=author===NOT_DECIDED?'undecided':'';setLine(cell.authorFlag,AUTHOR_FLAGS[ask.fields?.author?.flag] || '');setLine(cell.narrowFlag,AUTHOR_FLAGS[ask.fields?.author?.flag] || '');setValue(cell.reader,reader);
  setValue(cell.authorClue,credit.text && credit.text!==author && credit.text!==reader?credit.text+(credit.role?` · ${credit.role}`:''):'');
}
// ---- Numbers and membership (section 5)
function firstNumber(token){const match=String(token ?? '').match(/\d+/);return match?Number(match[0]):null;}
function numbersLine(ask){
  const n=ask?.numbers,given=value=>value!==undefined && value!==null && String(value)!=='';if(!n || typeof n!=='object' || !given(n.first) || !given(n.last))return '';
  const skipped=(Array.isArray(n.skipped)?n.skipped:[]).filter(token=>token!==null && token!==undefined && String(token)!=='').map(String),first=firstNumber(n.first);
  if(!skipped.length && (first===0 || first===1))return '';  // contiguous from 1: no line
  const head=`${n.source==='tags'?'Tags':'File names'} run from ${n.first} to ${n.last}.`;if(!skipped.length)return head;
  const total=Math.max(skipped.length,Number(n.skipped_total) || 0);
  return `${head} Skipped: ${skipped.slice(0,6).join(', ')}${total>6?` + ${(total-6).toLocaleString()} more`:''}.`;
}
function numbersStartLate(ask){const first=firstNumber(ask?.numbers?.first);return Number.isInteger(first) && first>1;}
// The face follows the cause, not the chip: "this order" is never pressed on an incomplete set (R16).
function gapRow(ask){return holdKind(ask)==='order_unclear' && (ask.cause==='gaps' || numbersStartLate(ask) || Array.isArray(ask.numbers?.skipped) && ask.numbers.skipped.length>0);}
function folderQuestion(ask){return holdKind(ask)==='files_unclear' && ask?.cause==='folder_books';}
function membershipLine(row){
  const ask=askOf(row),state=ask?.membership;
  if(ask?.membership_checking===true)return 'Checking which other files belong to this book.';
  if(state==='checking')return ask.membership_reason==='incomplete_scan'?'The source folder has not been fully checked.':'Other files in this folder may belong to this book.';
  if(state!=='established')return '';
  const n=Array.isArray(row.members) && row.members.length?row.members.length:Number(ask.file_count) || 0;if(n<1)return '';
  return rowFolders(row).count>1?`The source folders hold only these ${n.toLocaleString()} files.`:`The source folder holds only these ${n.toLocaleString()} files.`;
}
// ---- The destination block (sections 14-18): Goes to / Now in, the chosen folder, Choose folder…, a move's states.
function destPlan(row){
  const recorded=row.kind==='candidate' && row.recorded_audiobook_location?.path?row.recorded_audiobook_location:null;
  const finished=rowFinished(row) || !!recorded,move=moveOf(row),output=finished && typeof row.output?.path==='string' && row.output.path?row.output:null;
  if(finished){
    // Senua D1r3 (Judy): a renamed move waiting for a restart: its one file is already in the new place ('copy' keeps the old).
    if(move?.state==='unfinished' && move.cause==='renamed' && move.target)return {label:'Now in',path:sortedPath(move.target,row),absolute:move.target,finished:true};
    if(move?.state==='queued' && move.target)return {label:'Moves to',path:sortedPath(move.target,null),absolute:move.target,finished:true};
    if(move?.state==='moving' && move.target)return {label:'Moving to',path:sortedPath(move.target,null),absolute:move.target,finished:true};
    if(!output)return recorded?{label:'Recorded location',path:sortedPath(recorded.path,row),absolute:recorded.absolute,finished:true,recorded:true}:null;
    return {label:'Now in',path:sortedPath(output.path,row),absolute:output.absolute || (isAbsolutePath(output.path)?output.path:shownPath(output.path)),finished:true};
  }
  const ask=askOf(row),members=Array.isArray(row.members)?row.members:[];
  if(ask?.kind==='files_missing' && !(Number(ask.missing?.present)>0))return null;  // nothing will be written and nothing exists to move
  if(members.length && members.every(member=>member?.missing))return null;
  let dest=null,label='Goes to',taken=false,shared=null;const job=row.creation?.job;
  // 0.31.0 (4.1, 4.2a): while another book plans this name the label says so, in the warning style Already there uses,
  // in place of Goes to or As one book; the path is unchanged. A file with the name on disk wins (sharedOf).
  if(ask){dest=askDestination(row);taken=dest?.taken===true && !askDone.has(row.id) && row.leaving!=='name_free';shared=sharedOf(row);label=taken?'Already there':shared?sharedLabel(shared):setCause(ask) || folderQuestion(ask)?'As one book':'Goes to';}
  else if(namesOpen(row.id) && (namesState.get(row.id)?.preview || namesData(row.id)?.destination))dest=namesState.get(row.id)?.preview || namesData(row.id)?.destination;
  else if(job && typeof job==='object')dest=job.state==='Output needs attention'?job.destination:null;
  else if(typeof row.preview?.path==='string' && row.preview.path)dest=row.preview;
  const raw=typeof dest?.path==='string'?dest.path:'',path=raw?sortedPath(raw,row):'';
  // A book with a job whose destination the engine did not send: no line (the job's own destination is the engine's).
  if(!path && !ask && job && typeof job==='object')return null;
  // Futaba's 0.24.0 QA, m1: no computed destination yet (no title), but a folder Sergei chose: the book goes straight into
  // that folder (Judy 15.1: the chosen folder plus the computed file name, which comes with the title).
  const chosen=path?null:overrideOf(row);
  if(chosen)return {label,path:shownFolder(chosen.folder),absolute:chosen.folder,taken,finished:false,undecided:false};
  return {label,path,absolute:dest?.absolute || (isAbsolutePath(raw)?raw:path),taken:taken || !!shared,finished:false,undecided:!path};
}
function buildDestination(row,td,line=null){
  const entry={row,box:node('div','','goes-to-block'),line:line || node('p','','goes-to'),chosen:node('p','','field-help dest-chosen'),controls:node('div','','row-actions dest-controls'),
    confirm:node('div','','dest-confirm'),state:node('p','','field-help attention-hint dest-state')};
  destRows.set(row.id,entry);
  const choose=node('button','Choose folder…','quiet row-retry'),reset=node('button','Use computed folder','quiet row-retry'),edit=node('button','Correct audiobook details…','quiet row-retry');
  choose.type='button';reset.type='button';edit.type='button';edit.title='Preview corrected title, series and number for this finished audiobook.';
  for(const [button,press] of [[choose,()=>chooseFolderPress(row.id)],[reset,()=>resetFolderPress(row.id)],[edit,()=>openFinishedCorrection(row.id)]]){
    button.addEventListener('click',event=>{event?.stopPropagation?.();return press();});button.addEventListener('keydown',event=>event?.stopPropagation?.());
  }
  entry.choose=choose;entry.reset=reset;entry.edit=edit;entry.cancel=queueCancelButton(row,'move');entry.controls.append(choose,edit,reset,entry.cancel);
  const ask=node('p','','field-help dest-confirm-text'),confirmButtons=node('div','','row-actions'),moveButton=node('button','Move book','quiet row-retry'),keep=node('button','Keep it here','quiet row-retry');
  moveButton.type='button';keep.type='button';moveButton.title=DEST_TIPS.move;keep.title=DEST_TIPS.keep;
  moveButton.addEventListener('click',event=>{event?.stopPropagation?.();return confirmMoveBack(row.id);});keep.addEventListener('click',event=>{event?.stopPropagation?.();keepHere(row.id);});
  for(const button of [moveButton,keep])button.addEventListener('keydown',event=>{event?.stopPropagation?.();if(event?.key==='Escape'){event.preventDefault?.();keepHere(row.id);}});
  confirmButtons.append(moveButton,keep);entry.confirm.append(ask,confirmButtons);entry.confirm.hidden=true;entry.confirmText=ask;entry.moveButton=moveButton;entry.keep=keep;
  entry.state.id='dest-state-'+row.id;entry.state.hidden=true;choose.setAttribute('aria-describedby',entry.state.id);
  entry.box.append(entry.line,entry.chosen,entry.controls,entry.confirm,entry.state);
  // A row with neither a destination nor a converted file has no block (Judy section 14); a question row keeps its line.
  if(line || destPlan(row))td.append(entry.box);
  updateDestination(entry);return entry;
}
function chooseMode(row){
  if(ended || recoveryDisconnected)return 'offline';
  const move=moveOf(row);
  if(destPending.has(row.id))return destPending.get(row.id).kind==='pick'?'picking':'saving';
  if(move?.state==='unfinished')return 'unfinished';  // ruling 73k: waits for a restart, ahead of moving
  if(move?.state==='moving' || queueRunning(row,'move') || queueRunning(row,'destination'))return 'moving';
  if(move?.state==='queued' || queuedFor(row,'move') || queuedFor(row,'destination'))return 'queued';
  if(pickerFlight)return 'pickingOther';
  return pickerBridge()?'ready':'nobridge';
}
function moveFailure(row,move,cause){
  const said=cause==='unsafe' && typeof move?.message==='string'?move.message.trim():'';if(said)return said;
  const output=row.output || {},text=MOVE_FAILURES[cause] || MOVE_FAILURES.refused,folder=shownFolder(move?.folder || folderOf(move?.target)),old=shownFolder(move?.old_folder || folderOf(output.absolute || output.path));
  return text.replace('{name}',move?.name || baseName(move?.target || output.path)).replace('{folder}',folder.replace(/[\\/]$/,'') || folder).replace('{old folder}',old.replace(/[\\/]$/,'') || old);
}
// The line under the controls: the latest of this page's own answer and the engine's move state (lines stay until the next press).
function destStateLine(row){
  const note=destNotes.get(row.id),move=moveOf(row),seen=moveSeen.get(row.id);
  if(destPending.get(row.id)?.kind==='pick')return {text:'Opening the folder picker…',warn:false,polite:true};
  if(destPending.get(row.id)?.kind==='send')return {text:'Saving the chosen folder…',warn:false,polite:true};
  if(row.recorded_audiobook_location && (queuedFor(row,'destination') || queueRunning(row,'destination')))
    return {text:'Checking the audiobook’s current location…',warn:false,polite:true};
  if(row.finished_correction?.state==='held' && row.finished_correction.reason)
    return {text:row.finished_correction.reason,warn:true,alert:true};
  if(chooseMode(row)==='pickingOther')return {text:DEST_TIPS.pickingOther,warn:false,polite:true};
  const fromMove=()=>{
    if(!move || !rowFinished(row))return null;
    if(move.state==='queued')return {text:'Move queued. It runs when the app is free.',warn:false};
    if(move.state==='unfinished')return {text:unfinishedLine(move),warn:true,polite:true};  // ruling 73k: no clock, role status
    if(move.state==='moving'){const progress=Number.isFinite(Number(move.progress)) && move.progress!==null && move.progress!==''?` · ${Math.round(Number(move.progress))}%`:'',base='Moving the audiobook…',since=seen?.state==='moving'?seen.at:NaN;
      const text=clockNote(base,since);return {text:progress?text.replace(/^(Moving the audiobook…(?: \d+:\d\d)?)/,'$1'+progress):text,warn:false};}
    if(move.state==='moved')return {text:`Moved. The audiobook is now in ${shownFolder(move.folder || folderOf(move.target || row.output?.path)).replace(/[\\/]$/,'')}.`,warn:false};
    return {text:moveFailure(row,move,move.cause),warn:true,alert:true};
  };
  if(note && (!seen || note.at>=seen.at))return note;
  return fromMove() || note || null;
}
function updateDestination(entry){
  const row=entry.row,plan=destPlan(row);entry.box.hidden=!plan;entry.line.hidden=!plan;if(!plan)return;
  const move=moveOf(row),seen=moveSeen.get(row.id);
  if(move && (!seen || seen.state!==move.state))moveSeen.set(row.id,{state:move.state,at:Date.now()});else if(!move && seen)moveSeen.delete(row.id);
  const path=plan.undecided?'Not decided yet.':plan.path,key=JSON.stringify([plan.label,path,!!plan.undecided]);
  if(entry.line.dataset.key!==key){entry.line.replaceChildren();entry.line.append(node('span',plan.label,'goes-label'),node('span',path,plan.undecided?'':'path'));entry.line.dataset.key=key;}
  entry.line.hidden=false;entry.line.title=plan.undecided?'':plan.absolute || path;entry.line.classList?.toggle?.('taken',!!plan.taken);
  const override=overrideOf(row),computed=override?sortedPath(override.computed_folder || folderOf(override.computed_path),null).replace(/([^\\/])$/,'$1\\'):'';
  setLine(entry.chosen,override?'Folder chosen by you.'+(computed?` The app would use ${computed}`:''):'');  // m1: nothing computed yet, no empty "would use"
  const mode=chooseMode(row),finished=plan.finished,confirming=finished && !!override && destConfirm.has(row.id),name=askName(row);
  if(!override || !finished)destConfirm.delete(row.id);
  entry.controls.hidden=confirming;entry.confirm.hidden=!confirming;
  const checking=plan.recorded && (queuedFor(row,'destination') || queueRunning(row,'destination'));
  const face=checking?'Checking…':({picking:'Choosing…',saving:'Saving…',queued:'Queued',unfinished:'Needs restart',moving:'Moving…'}[mode] || 'Choose folder…');
  const tip=checking?'Checking the audiobook’s current location…':({picking:DEST_TIPS.picking,pickingOther:DEST_TIPS.pickingOther,saving:DEST_TIPS.saving,queued:appMove(row)?(moveInPlace(row)?DEST_OWN.rename:DEST_OWN.move):`${queueWord('move')} is queued for this book. Cancel it to use this.`,unfinished:DEST_TIPS.unfinished,moving:DEST_TIPS.moving,nobridge:DEST_TIPS.nobridge,offline:'Local server unavailable.'}[mode] || (plan.recorded?'Verify the audiobook’s location before moving it.':finished?DEST_TIPS.chooseDone:DEST_TIPS.choose));
  if(entry.choose.textContent!==face)entry.choose.textContent=face;if(entry.choose.title!==tip)entry.choose.title=tip;entry.choose.setAttribute('aria-label','Choose folder: '+name);
  if(mode==='ready')entry.choose.removeAttribute('aria-disabled');else entry.choose.setAttribute('aria-disabled','true');
  entry.edit.hidden=!finished || !row.finished_correction;
  entry.edit.disabled=!['ready','nobridge'].includes(mode) || !!row.finished_correction?.state;
  entry.edit.setAttribute('aria-label','Correct audiobook details: '+name);
  entry.reset.hidden=!override;const resetTip=mode==='unfinished'?DEST_TIPS.unfinished:finished?DEST_TIPS.resetDone:DEST_TIPS.reset;if(entry.reset.title!==resetTip)entry.reset.title=resetTip;entry.reset.setAttribute('aria-label','Use computed folder: '+name);
  if(['ready','nobridge'].includes(mode))entry.reset.removeAttribute('aria-disabled');else entry.reset.setAttribute('aria-disabled','true');
  updateQueueCancel(entry.cancel,row,['move','destination']);
  if(confirming){const text=`Move the audiobook back to ${sortedPath(override.computed_path || override.computed_folder,null)}? Nothing is converted again.`;if(entry.confirmText.textContent!==text)entry.confirmText.textContent=text;
    entry.moveButton.setAttribute('aria-label','Move book: '+name);entry.keep.setAttribute('aria-label','Keep it here: '+name);}
  const line=destStateLine(row);setLine(entry.state,line?.text || '');entry.state.classList?.toggle?.('retry-refused',!!line?.warn);
  if(line?.alert || line?.warn && !line?.polite)entry.state.setAttribute('role','alert');else entry.state.setAttribute('role','status');
}
function updateDestinations(){for(const entry of destRows.values())updateDestination(entry);}
function destTitle(row){const ask=askOf(row);return askProposal(ask,'title') || row.review?.title || row.title_clue || 'this book';}

const FINISHED_FIELDS=['title','series','number'];
let finishedCorrection=null;
function correctionInput(field){return $('finished-correction-'+field);}
function correctionValues(){return Object.fromEntries(FINISHED_FIELDS.map(field=>[field,correctionInput(field).value.trim()]));}
function correctionKey(values){return JSON.stringify(FINISHED_FIELDS.map(field=>values[field]));}
function correctionMessage(text,error=false){
  const status=$('finished-correction-message');status.textContent=text;status.setAttribute('role',error?'alert':'status');
}
function correctionControls(){
  const session=finishedCorrection;if(!session)return;
  const verifying=session.pending==='preview',applying=session.pending==='apply',key=correctionKey(correctionValues());
  $('finished-correction-cancel').disabled=applying;
  $('finished-correction-preview').disabled=!!session.pending;
  $('finished-correction-apply').disabled=!!session.pending || session.plan?.key!==key;
  $('finished-correction-preview').textContent=verifying?'Checking…':'Preview correction';
  $('finished-correction-apply').textContent=applying?'Applying…':'Apply correction';
  for(const field of FINISHED_FIELDS)correctionInput(field).disabled=applying;
}
function showCorrectionPlan(plan){
  const section=$('finished-correction-plan'),values=$('finished-correction-values');
  section.hidden=!plan;values.replaceChildren();if(!plan)return;
  const tags=plan.tags || {},details=[['Title',plan.title],['Series',plan.series],['Number',plan.number],
    ['Album',tags.album],['Grouping',tags.grouping],['Track',tags.track],['Sort title',tags.sort_name],['Sort album',tags.sort_album],
    ['Current file',plan.from],['Destination',plan.to]];
  for(const [label,value] of details){if(typeof value==='string' && value)values.append(node('dt',label),node('dd',value,label==='Current file' || label==='Destination'?'path':''));}
}
function openFinishedCorrection(id){
  const entry=destRows.get(id),row=entry?.row,fields=row?.finished_correction;
  if(finishedCorrection || !fields || entry.edit.disabled || entry.edit.hidden)return;
  finishedCorrection={id,revision:row.revision,button:entry.edit,plan:null,pending:null,generation:0};
  for(const field of FINISHED_FIELDS)correctionInput(field).value=fields[field] || '';
  $('finished-correction-book').textContent=[fields.title || destTitle(row),fields.author].filter(Boolean).join(' — ');
  showCorrectionPlan(null);correctionMessage('');correctionControls();
  $('finished-correction-dialog').showModal?.();$('finished-correction-cancel').focus?.({preventScroll:true});
}
function closeFinishedCorrection(){
  const session=finishedCorrection;if(!session || session.pending==='apply')return;
  finishedCorrection=null;$('finished-correction-dialog').close?.();
  const entry=destRows.get(session.id),button=entry?.edit || session.button;
  (button.disabled || button.hidden?entry?.choose:button)?.focus?.({preventScroll:true});
}
function finishedCorrectionChanged(){
  const session=finishedCorrection;if(!session || session.pending==='apply')return;
  session.generation++;session.plan=null;session.pending=null;
  showCorrectionPlan(null);correctionMessage('');correctionControls();
}
async function previewFinishedCorrection(){
  const session=finishedCorrection;if(!session || session.pending)return;
  const values=correctionValues(),key=correctionKey(values),generation=++session.generation;
  session.plan=null;showCorrectionPlan(null);session.pending='preview';correctionMessage('Checking the proposed correction…');correctionControls();
  try{
    const answer=await request('/api/audiobook/finished-metadata/preview',{library:'Audiobooks',id:session.id,revision:session.revision,...values},PRESS_TIMEOUT);
    if(finishedCorrection!==session || session.generation!==generation || correctionKey(correctionValues())!==key)return;
    if(answer?.candidate_id!==session.id || answer.revision!==session.revision || correctionKey(answer)!==key ||
      !/^[a-f0-9]{64}$/.test(answer.digest || '') || typeof answer.job_id!=='string' || !answer.from || !answer.to){
      correctionMessage('The correction preview changed. Check the details and preview again.',true);return;
    }
    session.plan={key,answer};showCorrectionPlan(answer);correctionMessage('');
  }catch(error){
    if(finishedCorrection===session && session.generation===generation)correctionMessage(error.body?.error || 'The correction could not be previewed. Try again.',true);
  }finally{
    if(finishedCorrection===session && session.generation===generation){session.pending=null;correctionControls();}
  }
}
async function applyFinishedCorrection(){
  const session=finishedCorrection,values=correctionValues();
  if(!session || session.pending || session.plan?.key!==correctionKey(values))return;
  const row=destRows.get(session.id)?.row;
  if(row?.revision!==session.revision){
    session.plan=null;showCorrectionPlan(null);correctionMessage('This book changed. Close this dialog and open the current book.',true);correctionControls();return;
  }
  const {job_id,digest}=session.plan.answer;
  session.pending='apply';correctionMessage('Sending the approved correction…');correctionControls();
  try{
    const answer=await request('/api/audiobook/finished-metadata/apply',{library:'Audiobooks',id:session.id,revision:session.revision,...values,job_id,digest},PRESS_TIMEOUT);
    if(finishedCorrection!==session)return;
    if(answer?.job_id!==job_id || !['pending','deferred','writing','written','renamed','cataloged','done'].includes(answer.state)){
      correctionMessage(answer?.reason || 'The correction was not accepted. Check this book and preview again.',true);return;
    }
    destNotes.set(session.id,{text:answer.state==='done'?'Correction verified.':'Correction queued. The app verifies the audiobook before updating it.',warn:false,polite:true,at:Date.now()});
    session.pending=null;closeFinishedCorrection();lastKey=null;updateDestinations();
  }catch(error){
    if(finishedCorrection===session)correctionMessage(error.body?.error || 'The app did not confirm this correction. Check the book before repeating it.',true);
  }finally{
    if(finishedCorrection===session){session.pending=null;correctionControls();}
  }
}
for(const field of FINISHED_FIELDS)correctionInput(field)?.addEventListener('input',finishedCorrectionChanged);
$('finished-correction-preview')?.addEventListener('click',previewFinishedCorrection);
$('finished-correction-apply')?.addEventListener('click',applyFinishedCorrection);
$('finished-correction-cancel')?.addEventListener('click',closeFinishedCorrection);
$('finished-correction-dialog')?.addEventListener('cancel',event=>{event.preventDefault();closeFinishedCorrection();});

function pickerStart(row){
  const override=overrideOf(row);if(override?.folder)return override.folder;if(lastChosenFolder)return lastChosenFolder;
  const plan=destPlan(row),absolute=plan?.absolute;if(absolute && !plan.recorded && isAbsolutePath(absolute))return folderOf(absolute).replace(/[\\/]$/,'');
  const root=state?.audiobook_output_root;return typeof root==='string'?root:'';
}
function hasApprove(row){const entry=askRows.get(row.id);return !!entry?.buttons?.some(item=>item.kind==='approve');}
async function chooseFolderPress(id){
  const entry=destRows.get(id),row=entry?.row,button=entry?.choose;
  if(!row || !button || pickerFlight || button.getAttribute('aria-disabled')==='true')return;
  const api=pickerBridge();if(!api)return;
  const finished=destPlan(row)?.finished===true;
  const flight={id};pickerFlight=flight;
  destPending.set(id,{kind:'pick',at:Date.now()});destNotes.delete(id);updateDestinations();
  let folder=null,failed=false;
  try{folder=await api.chooseFolder({title:`Choose a folder for ${destTitle(row)}`,defaultPath:pickerStart(row),buttonLabel:finished?'Move here':'Select folder'});}catch{failed=true;}
  finally{if(pickerFlight===flight)pickerFlight=null;destPending.delete(id);}
  if(failed)destNotes.set(id,{text:'The folder picker could not open. Try Choose folder again.',warn:true,alert:true,at:Date.now()});
  updateDestinations();
  if(typeof folder!=='string' || !folder.trim()){
    const fresh=destRows.get(id) || entry,active=document.activeElement;
    if(!active || active===button || active===document.body)fresh.choose?.focus?.({preventScroll:true});
    return;
  }
  lastChosenFolder=folder;await sendDestination(id,folder);
}
async function sendDestination(id,folder){
  const entry=destRows.get(id),row=entry?.row;if(!row)return;
  const finished=destPlan(row)?.finished===true,hadFocus=!!entry.box?.contains?.(document.activeElement);
  destPending.set(id,{kind:'send',at:Date.now()});destNotes.delete(id);updateDestination(entry);
  try{
    const answer=await request('/api/candidate/destination',{library:'Audiobooks',id,revision:row.revision,folder},PRESS_TIMEOUT);
    if(answer?.queued===true && typeof answer.id==='string')queueAccepted(row,'destination',answer);
    else applyDestination(row,answer,folder);
  }catch(error){
    const cause=error.body?.cause || error.body?.code,known=Object.hasOwn(MOVE_FAILURES,cause || '');
    const text=!error.httpStatus?lostLine():known?moveFailure(row,{folder:error.body?.folder || folder,name:error.body?.name || baseName(destPlan(row)?.path),target:folder,message:error.body?.error},cause):
      finished?serverSentence(error,MOVE_FAILURES.refused):serverSentence(error,MOVE_FAILURES.refused);
    destNotes.set(id,{text,warn:true,alert:true,at:Date.now()});if(!error.httpStatus)refreshFailed(error);
  }finally{destPending.delete(id);}
  lastKey=null;
  const fresh=destRows.get(id) || entry;fresh.row=rows.find(item=>item.id===id) || fresh.row;updateDestination(fresh);
  if(askRows.get(id))updateAskRow(askRows.get(id));
  if(hadFocus || document.activeElement===null)fresh.choose?.focus?.({preventScroll:true});
}
function applyDestination(row,answer,folder){
  const id=row.id,outcome=answer?.outcome,preview=answer?.preview && typeof answer.preview==='object'?answer.preview:null;
  if(Object.hasOwn(answer || {},'destination_override'))row.destination_override=answer.destination_override || null;
  if(preview && typeof preview.path==='string'){
    row.preview={...(row.preview || {}),path:preview.path,absolute:preview.absolute || ''};
    // 0.31.0: another folder is another name, so the other books of the old one go with it (the next read brings the engine's).
    if(askOf(row)){row.ask.destination={...(row.ask.destination || {}),path:preview.path,absolute:preview.absolute || '',taken:preview.taken===true,reason:'',shared:sharedValue(preview.shared)};const d=askDrafts.get(id);if(d){d.preview=null;d.previewKey=null;const entry=askRows.get(id);if(entry)askPreview(entry,0);}}
  }
  if(answer?.move && typeof answer.move==='object')row.move=answer.move;
  // m1: a book with no file name yet goes to the chosen folder itself (destPlan); a sentence never ends in an empty path.
  const path=shownPath(preview?.path || destPlan(row)?.path || '').replace(/[\\/]$/,'');
  if(outcome==='saved')destNotes.set(id,{text:hasApprove(row)?'Folder saved. Approve converts the book and files it there.':path?`Folder saved. This book goes to ${path}.`:'Folder saved.',warn:false,at:Date.now()});
  else if(outcome==='cleared')destNotes.set(id,{text:path?`Folder reset. This book goes to ${path}.`:'Folder reset.',warn:false,at:Date.now()});
  else if(outcome==='move_queued'){if(!moveOf(row))row.move={state:'queued',target:answer?.move?.target || (folder?folder.replace(/[\\/]+$/,'')+'\\'+baseName(row.output?.path):''),folder:folder || ''};}
}
function resetFolderPress(id){
  const entry=destRows.get(id),row=entry?.row;if(!row || entry.reset.hidden || entry.reset.getAttribute('aria-disabled')==='true')return;
  if(rowFinished(row)){destConfirm.add(id);updateDestination(entry);entry.keep?.focus?.({preventScroll:true});return;}  // it moves the file back: confirmed in flow first
  return sendDestination(id,null).then(()=>{const fresh=destRows.get(id);fresh?.choose?.focus?.({preventScroll:true});});
}
function keepHere(id){destConfirm.delete(id);const entry=destRows.get(id);if(!entry)return;updateDestination(entry);(entry.reset && !entry.reset.hidden?entry.reset:entry.choose)?.focus?.({preventScroll:true});}
function confirmMoveBack(id){destConfirm.delete(id);const entry=destRows.get(id);if(!entry)return;updateDestination(entry);entry.choose?.focus?.({preventScroll:true});return sendDestination(id,null);}
// ---------------------------------------------------------------- Edit names (Sergei 2026-10-26; Judy 0.22.2 section 1)
// "Edit names" on every book row opens an editor in the row: Title, Author (the ask fields when the row asks), Series,
// Number, Universe and Collection. Save records his values (lasting, "Entered by you") and touches no file; Approve records
// and approves. Values load when the editor opens (one read for one row). The draft lives in memory per book and survives
// polls, paging and chip changes. Ruling 35: Save is accepted whatever is happening and queued when it must wait (the book
// converting, loading); the row shows it with Cancel.
const NAMES_FIELDS=['title','author','series','number','universe','collection','light_novel'];
const NAMES_BOOL=new Set(['collection','light_novel']);  // yes/no fields (0.29.0: Light novel beside Collection of stories)
const NAMES_LABELS={title:'Title',author:'Author',series:'Series',number:'Number',universe:'Universe',collection:'Collection of stories',light_novel:'Light novel'};
const NAMES_TIPS={series:'The series this book belongs to. Leave empty for a standalone book.',number:'The book\'s number in its series. Needed when a series is set.',
  universe:'The shared universe this book belongs to, such as Warhammer 40,000. Leave empty if none.',collection:'File this book under Сборники. Use it for story collections by several authors.',
  light_novel:'File this book under Light Novels, then by author and series as usual. Use it for light novels.',
  title:'The title this book is filed under.',author:'The author this book is filed under. Leave empty to use Без автора.'};
const NAMES_EDIT_TIP='Correct this book\'s title, author, series or universe. Nothing is converted or moved.';
const NAMES_SAVE_TIP='Save these values and remember them for other scans of these files. Nothing is converted or moved.';
const NAMES_SCOPE='Saved values are remembered, so a new scan of these files uses them.';
const namesState=new Map(),namesNotes=new Map(),namesRows=new Map();
function namesOpen(id){return !!namesState.get(id)?.open;}
function namesAny(){for(const value of namesState.values())if(value.open)return true;return false;}
function namesDropped(id){namesState.delete(id);namesRows.delete(id);}
function namesData(id){return namesState.get(id)?.data || null;}
function namesProposal(id,field){const row=rows.find(row=>row.id===id),value=namesData(id)?.fields?.[field]?.proposal ?? (['series','number'].includes(field)?(askOf(row)?.fields?.[field]?.proposal ?? row?.place?.[field]):undefined);return NAMES_BOOL.has(field)?value===true:typeof value==='string'?value:'';}
// The values shown: the draft over what the editor read; Title and Author of a question row are its ask draft (one draft).
function namesValue(row,field){
  const state=namesState.get(row.id),draft=state?.draft || {};
  if((field==='title' || field==='author') && askOf(row)){const d=askDrafts.get(row.id) || {};if(field==='author'){const chosen=askValues(row,true).author;if(typeof chosen==='string')return chosen;}if(typeof d[field]==='string')return d[field];const saved=decisionBooks.get(row.id),proposal=(saved && saved.fingerprint===row.fingerprint?saved.names?.[field]:undefined) ?? askProposal(askOf(row),field);return proposal || namesProposal(row.id,field);}
  if(inlineNames(row) && ['series','number'].includes(field)){const value=askDrafts.get(row.id)?.[field];if(typeof value==='string')return value;}
  if(Object.hasOwn(draft,field))return draft[field];
  return namesProposal(row.id,field);
}
function namesValues(row){const values={};for(const field of NAMES_FIELDS)values[field]=NAMES_BOOL.has(field)?namesValue(row,field)===true:String(namesValue(row,field) ?? '').trim();return values;}
// What Save, Approve and the Goes to line send (0.29.0, Futaba M-6): Light novel only when the box differs from what the
// editor proposed, so an untouched box never stores an explicit No over the folder's pre-tick (the engine then reads his
// saved value, else the folder, which is the proposal).
function namesSent(row){const v=namesValues(row);if(v.light_novel===namesProposal(row.id,'light_novel'))delete v.light_novel;return v;}
// What Approve and its preview carry while the editor is open (the four fields beside Title and Author).
function namesFor(row){
  if(!row)return null;
  if(inlineNames(row) && (!namesOpen(row.id) || !namesData(row.id))){
    const d=askDrafts.get(row.id) || {},series=String(namesValue(row,'series') || '').trim(),number=String(namesValue(row,'number') || '').trim();
    return series || number || typeof d.series==='string' || typeof d.number==='string'?{series,number}:null;
  }
  if(!namesOpen(row.id) || !namesData(row.id))return null;
  const v=namesSent(row);return {series:v.series,number:v.number,universe:v.universe,collection:v.collection,...(Object.hasOwn(v,'light_novel')?{light_novel:v.light_novel}:{})};
}
function namesChanged(row){if(!namesData(row.id))return false;const v=namesValues(row);return NAMES_FIELDS.some(field=>NAMES_BOOL.has(field)?v[field]!==namesProposal(row.id,field):v[field]!==String(namesProposal(row.id,field)).trim());}
// Why Save does nothing yet ('' when it works), Judy 1.6.
function namesInert(row){return saveBlock(row).text;}  // 0.22.3: the cause the line under Save shows (Judy 3)
// The Place line (Judy 2): a collection in a series, or a universe book; parts in order and only when set.
// 0.31.0 (Judy's 0.31.0 spec 4.3, amended; rulings R4 and R15): the line ends with where the series and number came from,
// by the origin key the engine sends. An unknown origin has no suffix; a source with no name the page knows is "online".
const SERIES_SOURCES={...NUMBER_SOURCES,publisher:"the publisher's site"};
function seriesOriginText(place){
  if(!place || typeof place!=='object' || !(place.series && place.number))return '';
  if(place.origin==='tags')return " · from the file's tags";
  // R15 (amended with Sergei's answers): by where the series was really read. The series tags are the file's tags; the
  // text of the title tag alone is the title tag; a series before the number in the file name is the file name.
  if(place.origin==='title_tag')return ' · from the title tag';
  if(place.origin==='file_name')return ' · from the file name';
  // Amended after the final build (gap 5): the brackets rule reads the album tag, the title tag or the folder's name and
  // the record does not keep which, so these words are true for all three. Never "from the file's tags" for it.
  if(place.origin==='brackets')return ' · from the brackets in its name';
  if(place.origin==='folders')return ' · from the folder names';
  if(place.origin==='entered')return ' · entered by you';
  if(place.origin==='source'){const name=SERIES_SOURCES[String(place.provider || '').toLowerCase()];return name?` · found on ${name}`:' · found online';}
  return '';
}
// 0.31.0 (Judy 4.5; R1): the series of a translated book is named in English. Where that name came from another source
// than the origin already said (the engine's name_from: the files' own series named in English from Wikidata; FantLab's
// series with Wikidata's English name), the line says so, because it would otherwise name a source the name is not from.
// Never after a series he typed, never when the name's source is the origin itself.
function englishNameText(place){
  if(!place || typeof place!=='object' || !(place.series && place.number) || place.origin==='entered' || typeof place.name_from!=='string' || !place.name_from.trim())return '';
  const key=place.name_from.trim().toLowerCase();if(place.origin==='source' && key===String(place.provider || '').toLowerCase())return '';
  return SERIES_SOURCES[key]?` · English name from ${SERIES_SOURCES[key]}`:' · English name found online';
}
function placeText(place){const base=placeBase(place);return base?base+seriesOriginText(place)+englishNameText(place):'';}
// An open editor's Place line follows the engine's preview, whose place carries the origin but not the English name's
// source: that is on the preview's series. Before anything is typed the editor shows the row's own series, so its source.
function editorPlace(row,state){
  const preview=state?.preview,place=preview?.place || namesData(row.id)?.place;
  if(!place || typeof place!=='object' || place.name_from)return place;
  const own=row.place && typeof row.place==='object'?row.place:{},same=String(place.series || '')===String(own.series || '') && String(place.number || '')===String(own.number || '');
  const from=preview?.place?preview.series?.name_from:same?own.name_from:'';
  return typeof from==='string' && from?{...place,name_from:from}:place;
}
// 0.31.0 (Judy 4.5; R1, R3): the Title line. A translated book is filed under the English title a source gave, in place
// of the files' own, and its row says once where that title came from: one line directly above the Place line, in its
// look. Not a control and never a question. No line for the files' own title, for a book no English title was found for
// or that got no answer (R3: the row says nothing), or for a title he typed ("Entered by you: title." says that).
function titleTyped(row){
  if(askOf(row))return Object.hasOwn(askValues(row),'title');
  const draft=namesState.get(row.id);
  return !!(draft?.open && draft.draft && Object.hasOwn(draft.draft,'title') && String(draft.draft.title ?? '').trim()!==namesProposal(row.id,'title').trim());
}
// A row that asks something else has no record of its own yet (no original_title_lookup): its question carries the
// engine's fact instead (ask.title_origin: origin 'source' with rule 'english' = the English title a source gave replaced
// the files' own). A row with its own record is read from that record alone, as before.
function englishTitleLine(row){
  if(row?.kind!=='candidate' || titleTyped(row))return '';
  const lookup=row.metadata_facts?.original_title_lookup,asked=askOf(row)?.title_origin;let provider='';
  if(lookup && typeof lookup==='object'){
    if(lookup.state!=='found' || !lookup.title || originalTitleFact(row)!==lookup.title)return '';
    provider=lookup.provider || row.title_origin?.provider;
  }else{
    if(!asked || typeof asked!=='object' || asked.origin!=='source' || asked.rule!=='english')return '';
    provider=asked.provider;
  }
  const name=SERIES_SOURCES[String(provider || '').toLowerCase()];
  return name?`English title found on ${name}.`:'English title found online.';
}
// Its element is made the first time the row has the line (so a row without one keeps the cell it had), directly above
// the Place line, and follows the row in place afterwards.
function updateTitleLine(row,entry){
  const text=englishTitleLine(row);
  if(!entry.titled){
    if(!text || !entry.place?.parentElement)return;
    entry.titled=node('p','','field-help book-english-title');entry.place.parentElement.insertBefore(entry.titled,entry.place);
  }
  setLine(entry.titled,text);
}
function placeBase(place){
  if(!place || typeof place!=='object')return '';
  const series=place.series && place.number?[`Series: ${place.series}`,`No. ${place.number}`]:[];
  if(place.light_novel===true)return ['Light novel',...(place.universe?[`Universe: ${place.universe}`]:[]),...series].join(' · ');  // 0.29.0 item 4
  if(place.universe)return [`Universe: ${place.universe}`,...series].join(' · ');
  if(place.collection===true && series.length)return ['Collection',...series].join(' · ');
  return series.join(' · ');  // Judy 0.23.1 section 4.2, line 3: a plain series prints too
}
function enteredText(fields){const list=(Array.isArray(fields)?fields:[]).filter(field=>Object.hasOwn(NAMES_LABELS,field));return list.length?`Entered by you: ${list.map(field=>field==='light_novel'?'light novel':field).join(', ')}.`:'';}
// Edit names on the row (Judy 1.6): inert only while a retry, repair or delete is queued for it (one queued action per
// row) and when no file is left. Ruling 35: a converting book is no reason (its Save waits for the conversion).
function namesButtonInert(row){
  const queued=queuedFor(row) || (queueState.running?.book_id===row.id?queueState.running:null);
  if(queued && ['retry','repair','delete','copy'].includes(queued.action))return {retry:'A retry is queued for this book. Cancel it to use this.',repair:'A repair is queued for this book. Cancel it to use this.',delete:QUEUE_SIBLING,copy:QUEUE_SIBLING}[queued.action];
  if(Array.isArray(row.members) && row.members.length && row.members.every(member=>member.missing))return 'No files are left for this book.';
  return '';
}
function buildNamesButton(row,buttons){
  const button=node('button','Edit names','quiet row-retry names-edit');button.type='button';
  button.setAttribute('aria-controls','names-editor-'+row.id);
  button.addEventListener('click',event=>{event.stopPropagation();if(button.getAttribute('aria-disabled')==='true')return;namesToggle(row.id);});
  button.addEventListener('keydown',event=>event.stopPropagation());buttons.append(button);
  const entry=namesRows.get(row.id) || {};entry.button=button;entry.row=row;namesRows.set(row.id,entry);
  updateNamesButton(row);
}
function updateNamesButton(row){
  const entry=namesRows.get(row.id),button=entry?.button;if(!button)return;
  const inert=namesButtonInert(row),title=inert || NAMES_EDIT_TIP;
  if(button.title!==title)button.title=title;button.setAttribute('aria-label','Edit names: '+askName(row));
  button.setAttribute('aria-expanded',String(namesOpen(row.id)));
  if(inert)button.setAttribute('aria-disabled','true');else button.removeAttribute('aria-disabled');
}
async function namesToggle(id){
  const row=rows.find(item=>item.id===id);if(!row)return;
  if(namesOpen(id)){namesRows.get(id)?.inputs?.title?.focus?.({preventScroll:true});return;}  // open: focus moves to Title (1.7)
  const state=namesState.get(id) || {draft:{},seq:0,previewKey:''};state.open=true;namesState.set(id,state);
  state.openDraft={names:{...state.draft},ask:askDrafts.has(id)?{...askDrafts.get(id)}:null};
  state.data=null;  // Reopening always reads the latest durable choices; the unsaved draft stays separate.
  renderRows(true);focusNames(id);
  if(!state.data){
    const ticket=(state.loadSeq || 0)+1;state.loadSeq=ticket;
    const revision=row.revision,fingerprint=row.fingerprint;
    const current=()=>namesState.get(id)===state && state.open && state.loadSeq===ticket;
    try{
      // This only loads editable names. Use the existing finite read bound, not the long destructive-press bound.
      const [answer,accepted]=await Promise.all([request('/api/candidate/names',{library:'Audiobooks',id,revision},STATE_TIMEOUT),durableNamesOverlay(row)]);
      if(!current())return;
      const fresh=rows.find(item=>item.id===id),editor=answer?.editor;
      const texts=['title','author','series','number','universe'];
      if(!fresh || fresh.revision!==revision || fresh.fingerprint!==fingerprint || !editor ||
          !texts.every(field=>typeof editor.fields?.[field]?.proposal==='string') || typeof editor.fields?.collection?.proposal!=='boolean')throw Error('Names response is stale or incomplete');
      decisionBooks.set(id,{fingerprint,names:accepted});
      state.data={...editor,series:Array.isArray(editor.series)?editor.series:[],universes:Array.isArray(editor.universes)?editor.universes:[]};
      for(const [field,value] of Object.entries(accepted))state.data.fields[field]={...state.data.fields[field],proposal:value};
      state.loadedRevision=revision;state.loadedFingerprint=fingerprint;
      namesNotes.delete(id);
    }catch(error){
      if(!current())return;
      namesNotes.set(id,{text:"Couldn't load this book's names. Press Edit names to try again.",warn:true});state.open=false;
    }
    if(namesState.get(id)!==state || state.loadSeq!==ticket)return;
    renderRows(true);focusNames(id);if(state.open && state.data)namesPreview(id,0);
  }
}
function focusNames(id){const entry=namesRows.get(id),title=entry?.inputs?.title;(title || entry?.button)?.focus?.({preventScroll:true});}
function namesClose(id,keep=false){
  const state=namesState.get(id);if(!state)return;state.open=false;state.loadSeq=(state.loadSeq || 0)+1;
  if(!keep){state.draft={...(state.openDraft?.names || {})};if(state.openDraft?.ask)askDrafts.set(id,{...state.openDraft.ask});else askDrafts.delete(id);state.preview=null;state.previewKey='';}
  renderRows(true);namesRows.get(id)?.button?.focus?.({preventScroll:true});
  releaseLeaving(id);  // 0.29.0 item 3: a row that left the list while he worked on it goes now
}
// Fields stop clicks and keys reaching the row; Esc closes only an unchanged editor; Ctrl+Enter presses the row's Approve,
// else Save (Judy 1.3, 1.7); Enter alone refreshes the Goes to line.
function namesGuard(row,element){
  element.addEventListener('click',event=>event.stopPropagation());
  element.addEventListener('keydown',event=>{event.stopPropagation();
    if(event.key==='Escape'){if(!namesChanged(row))namesClose(row.id);return;}
    if(event.key!=='Enter')return;event.preventDefault?.();
    if(event.ctrlKey){const entry=askRows.get(row.id);if(entry && entry.primaryKind==='approve')askPrimary(entry);else namesSave(row.id);}
    else namesPreview(row.id,0);});
}
function namesChangedField(row,field,value){
  if(askOf(row) && (field==='title' || field==='author' || inlineNames(row) && ['series','number'].includes(field))){askDraft(row.id)[field]=value;const entry=askRows.get(row.id);if(entry){askChanged(entry,500);}}
  else{const state=namesState.get(row.id);state.draft[field]=value;namesPreview(row.id,500);}
  namesNotes.delete(row.id);updateNamesRows();
}
function namesInput(row,field,list){
  const wrap=node('label','','ask-field'),input=node('input');input.type='text';input.maxLength=1000;input.setAttribute('maxlength','1000');input.setAttribute('autocomplete','off');input.setAttribute('spellcheck','false');
  input.dataset.name=field;input.value=String(namesValue(row,field) ?? '');input.title=NAMES_TIPS[field];input.setAttribute('aria-label',NAMES_LABELS[field]+': '+askName(row));
  if(field==='series' || field==='universe')input.placeholder='None';
  if(list){input.setAttribute('list',list);}
  wrap.append(node('span',NAMES_LABELS[field]),input);namesGuard(row,wrap);namesGuard(row,input);
  input.addEventListener('input',()=>namesChangedField(row,field,input.value));input.addEventListener('blur',()=>namesPreview(row.id,0));
  return {wrap,input};
}
function namesList(id,name,values){const list=node('datalist');list.id=`names-${name}-${id}`;for(const value of values || []){const option=node('option');option.value=value;list.append(option);}return list;}
// The lines under Series and Universe (1.6): a new name, or the basis of a guess.
function namesFieldLine(row,field){
  const data=namesData(row.id),value=String(namesValue(row,field) || '').trim(),proposal=String(namesProposal(row.id,field) || '').trim();
  const known=field==='series'?data?.series:field==='universe'?data?.universes:null;
  if(known && value && value!==proposal && !known.includes(value))return field==='series'?'New series: nothing is filed there yet.':'New universe: nothing is filed there yet.';
  const basis=data?.fields?.[field]?.basis;
  if(value && value===proposal && basis==='folder_name')return field==='series'?'Series from the folder name.':'Universe from the folder name.';
  if(value && value===proposal && basis==='file_name' && field==='universe')return 'Universe from the file name.';
  return '';
}
// The editor's parts in the status cell. A question row keeps its own fields (Title, Author or the radio group) and its own
// Goes to line; the editor adds the rest around them. Any other row gets the whole editor.
function buildNamesBlock(row,td){
  const id=row.id,open=namesOpen(id),entry=namesRows.get(id) || {};entry.row=row;entry.inputs={};namesRows.set(id,entry);
  // 0.23.1: the destination block (with its folder controls) follows the names; the Place line stays in the status cell,
  // directly above the source line (Judy's checklist 10, fallback).
  const ask=askRows.get(id),before=ask?.destBox || [...(td.children || [])].find(child=>String(child.className || '').includes('goes-to')) || null;
  const above=[...(td.children || [])].find(child=>child.className==='source-box') || before;
  const place=node('p','','field-help book-place'),entered=node('p','','field-help names-entered');entry.place=place;entry.entered=entered;entry.titled=null;
  const insert=(element,at=before)=>{if(at && at.parentElement===td)td.insertBefore(element,at);else td.append(element);};
  if(!open){insert(place,above);insert(entered);updateNamesRow(row);return;}
  const box=node('div','','names-editor');box.id='names-editor-'+id;entry.box=box;
  if(!namesData(id)){box.append(node('p','Loading these names…','field-help'));insert(box);updateNamesRow(row);return;}
  const grid=node('div','','ask-grid'),data=namesData(id);
  if(inlineNames(row)){
    for(const field of ['series','number'])entry.inputs[field]=ask.controls.find(control=>control.dataset.name===field);
    entry.inputs.series?.setAttribute('list',`names-series-${id}`);
  }
  if(!ask){
    for(const field of ['title','author']){const {wrap,input}=namesInput(row,field);entry.inputs[field]=input;const cell=node('div');cell.append(wrap);grid.append(cell);}
  }else entry.inputs.title=ask.controls.find(control=>control.dataset.name==='title') || null;
  for(const field of (inlineNames(row)?['universe']:['series','number','universe'])){
    const list=field==='number'?null:`names-${field==='series'?'series':'universes'}-${id}`;
    const {wrap,input}=namesInput(row,field,list);entry.inputs[field]=input;const cell=node('div');cell.append(wrap);
    if(field!=='number'){const line=node('p','','field-help ask-basis');entry[field+'Line']=line;cell.append(line);}
    grid.append(cell);
  }
  const check=node('label','','check ask-radio'),box2=node('input');box2.type='checkbox';box2.checked=namesValue(row,'collection')===true;box2.title=NAMES_TIPS.collection;box2.setAttribute('aria-label',NAMES_LABELS.collection+': '+askName(row));
  check.append(box2,node('span',NAMES_LABELS.collection));namesGuard(row,check);namesGuard(row,box2);entry.inputs.collection=box2;
  // 0.29.0 item 4 (Sergei: same logic as Short Stories, one or the other): Light novel, directly after Collection of stories.
  const light=node('label','','check ask-radio'),box3=node('input');box3.type='checkbox';box3.checked=namesValue(row,'light_novel')===true;box3.title=NAMES_TIPS.light_novel;box3.setAttribute('aria-label',NAMES_LABELS.light_novel+': '+askName(row));
  light.append(box3,node('span',NAMES_LABELS.light_novel));namesGuard(row,light);namesGuard(row,box3);entry.inputs.light_novel=box3;
  const lightHelp=node('p','','field-help');lightHelp.hidden=!(box3.checked && data.fields?.light_novel?.basis==='folder_name');lightHelp.textContent='Light novel from the folder name.';
  box2.addEventListener('change',()=>{if(box2.checked && box3.checked){box3.checked=false;namesChangedField(row,'light_novel',false);}namesChangedField(row,'collection',box2.checked);});
  box3.addEventListener('change',()=>{if(box3.checked && box2.checked){box2.checked=false;namesChangedField(row,'collection',false);}lightHelp.hidden=true;namesChangedField(row,'light_novel',box3.checked);});
  grid.append(check,light,lightHelp);
  box.append(grid,namesList(id,'series',data.series),namesList(id,'universes',data.universes));
  entry.scope=node('p','','field-help names-scope');box.append(entry.scope,place,entered);
  insert(box);
  // After the Goes to line: Save and Discard, then what is remembered (Judy 1.2).
  const after=node('div','','names-after'),actions=node('div','','row-actions');
  const save=node('button','Save','quiet row-retry');save.type='button';save.addEventListener('click',event=>{event.stopPropagation();namesSave(id);});save.addEventListener('keydown',event=>event.stopPropagation());
  const discard=node('button','Discard','quiet row-retry');discard.type='button';discard.title='Throw away these changes. Nothing is saved.';discard.setAttribute('aria-label','Discard: '+askName(row));
  discard.addEventListener('click',event=>{event.stopPropagation();namesClose(id);});discard.addEventListener('keydown',event=>event.stopPropagation());
  actions.append(save,discard);after.append(actions);entry.save=save;entry.discard=discard;
  entry.status=node('p','','field-help names-status');entry.status.id='names-status-'+id;entry.status.hidden=true;entry.why=node('p','','field-help block-why');entry.why.id='names-why-'+id;entry.why.hidden=true;
  save.setAttribute('aria-describedby',entry.why.id+' '+entry.status.id);after.append(entry.status,entry.why);
  const remembered=Array.isArray(data.remembered)?data.remembered:[];
  if(remembered.length){
    after.append(node('p','Remembered for this book','field-help ask-list-label'));
    for(const item of remembered){
      const line=node('p','','field-help names-remembered'),label=NAMES_LABELS[item.field] || item.field,to=NAMES_BOOL.has(item.field)?(item.to==='true'?'Yes':'No'):item.to;
      line.append(node('span',item.from?`${label}: «${item.from}» → «${to}»`:`${label}: «${to}»`));
      const forget=node('button','Forget','quiet row-retry');forget.type='button';forget.title='Take this correction back. Nothing is renamed or moved.';forget.setAttribute('aria-label',`Forget: ${label}: ${askName(row)}`);
      forget.addEventListener('click',event=>{event.stopPropagation();namesForget(id,item.id);});forget.addEventListener('keydown',event=>event.stopPropagation());
      line.append(forget);after.append(line);(entry.forgets=entry.forgets || []).push(forget);
    }
  }
  if(ask?.destBox?.nextSibling)td.insertBefore(after,ask.destBox.nextSibling);else td.append(after);
  updateNamesRow(row);
}
function updateNamesRow(row){
  const entry=namesRows.get(row.id);if(!entry)return;const state=namesState.get(row.id),open=namesOpen(row.id);
  const place=open?editorPlace(row,state):row.place,placeLine=placeText(place);
  if(entry.place){if(entry.place.textContent!==placeLine)entry.place.textContent=placeLine;entry.place.hidden=!placeLine;}
  updateTitleLine(row,entry);  // 0.31.0 (Judy 4.5): the Title line, directly above the Place line
  const entered=enteredText(open?namesData(row.id)?.entered:row.entered);
  if(entry.entered){if(entry.entered.textContent!==entered)entry.entered.textContent=entered;entry.entered.hidden=!entered;}
  if(open && entry.scope){const n=Number(state?.preview?.applies || namesData(row.id)?.applies) || 1,text=NAMES_SCOPE+(n>1?` Applies to ${n.toLocaleString()} books.`:'');if(entry.scope.textContent!==text)entry.scope.textContent=text;}
  for(const field of ['series','universe']){const line=entry[field+'Line'];if(line){const text=namesFieldLine(row,field);if(line.textContent!==text)line.textContent=text;line.hidden=!text;}}
  // The editor's Goes to is the row's destination block (Judy 0.23.1 checklist 18): it follows the draft's preview.
  if(!askOf(row)){const dest=destRows.get(row.id);if(dest){dest.row=row;updateDestination(dest);}}
  if(entry.save){
    const pending=state?.pending,queued=false,inert=pending?'':namesInert(row);
    const face=pending?'Saving…':'Save',tip=pending?'Recording this book\'s decision…':inert || NAMES_SAVE_TIP;
    if(entry.save.textContent!==face)entry.save.textContent=face;if(entry.save.title!==tip)entry.save.title=tip;entry.save.setAttribute('aria-label',face.replace(/…$/,'')+': '+askName(row));
    if(pending || queued || inert)entry.save.setAttribute('aria-disabled','true');else entry.save.removeAttribute('aria-disabled');
    // 0.22.3: the clock while it waits, a failure in its place (the editor stays open, the typing is kept), else the cause.
    const note=namesNotes.get(row.id),forgetting=state?.forgetting;
    const text=pending?pending.text || 'Saving…':forgetting?clockNote('Taking this correction back…',forgetting.at,SAVE_TAIL):open?note?.text || '':'';
    if(entry.status){if(entry.status.textContent!==text)entry.status.textContent=text;entry.status.hidden=!text;entry.status.classList?.toggle?.('warn',!pending && !forgetting && !!text);
      if(!pending && !forgetting && text)entry.status.setAttribute('role','alert');else entry.status.removeAttribute('role');}
    renderBlock(entry.why,pending || queued?{text:'',fix:null}:saveBlock(row),row,true,entry.save);
  }
  const note=namesNotes.get(row.id),inEditor=!!(note?.warn && open && entry.status),reloading=listWait?.id===row.id && listWait.shown;
  if(note && !inEditor){const text=note.text+(reloading?' Updating the list…':'');const ask=askRows.get(row.id);if(ask)setHint(ask.hint,text,'',note.warn);else{const retry=rowRetries.get(row.path);if(retry)setHint(retry.hint,text,'',note.warn);else{if(!entry.note){entry.note=node('p','','field-help attention-hint');(entry.place?.parentElement || null)?.insertBefore?.(entry.note,entry.place);}if(entry.note){entry.note.textContent=text;entry.note.classList?.toggle?.('retry-refused',!!note.warn);}}}}
  updateNamesButton(row);
}
function updateNamesRows(){for(const entry of namesRows.values()){const fresh=rows.find(row=>row.id===entry.row?.id);if(fresh){entry.row=fresh;updateNamesRow(fresh);}}}
// The Goes to line, the Place line and "Applies to" follow the draft: 500 ms after typing stops, on blur, on Enter.
function namesPreview(id,delay){
  const row=rows.find(item=>item.id===id),state=namesState.get(id);if(!row)return;
  if(askOf(row) && (inlineNames(row) || state?.open && state.data)){const entry=askRows.get(id);if(entry){askDraft(id).previewKey=null;return askPreview(entry,delay);}return;}
  if(!state?.open || !state.data)return;
  const v=namesValues(row),key=JSON.stringify(v);if(state.timer){clearTimeout(state.timer);state.timer=null;}
  if(key===state.previewKey || !v.title || (v.series && !v.number) || (v.number && !v.series))return;
  const send=async()=>{state.timer=null;state.previewKey=key;const seq=++state.seq;
    const sent=namesSent(row);  // Futaba B-1: the Goes to line follows the Light novel box too
    try{const answer=await request('/api/candidate/approve-preview',{library:'Audiobooks',id,revision:row.revision,title:v.title,author:v.author,names:{series:v.series,number:v.number,universe:v.universe,collection:v.collection,...(Object.hasOwn(sent,'light_novel')?{light_novel:sent.light_novel}:{})}});
      if(seq===state.seq && answer?.preview)state.preview=answer.preview;}
    catch(error){if(seq===state.seq)state.previewKey='';}
    finally{if(seq===state.seq)updateNamesRows();}};
  if(delay>0)state.timer=setTimeout(send,delay);else return send();
}
// The row line after a press (Judy 1.6), by the row's family and the engine's outcome.
function namesSavedText(row,answer){
  if(answer?.outcome==='replanned')return 'Names saved. Approve to queue this book with these names.';
  if(answer?.outcome==='ready_only')return 'Saved. The finished audiobook in Audiobooks Sorted keeps its name.';
  if(answer?.outcome==='unchanged')return 'Nothing changed. Nothing was saved.';
  const ask=askOf(row);
  if(ask)return 'Saved. Approve uses these names.';
  const action=rowAction(row);
  if(action?.kind==='retry')return 'Saved. Retry uses these names.';
  if(action?.kind==='repair')return 'Saved. Repair uses these names.';
  if(row.creation?.job?.state==='Output needs attention')return 'Saved. The next attempt uses these names.';
  return 'Saved. These names are used when it converts.';
}
// Futaba O-r2-1: after a Save the Goes to line keeps the path its preview showed for the saved names until the next list
// read brings the engine's own; clearing the draft fell back to the row's old path for a poll or two. Only a preview of
// exactly the values on screen is kept.
function keepShownDestination(id){
  const row=rows.find(item=>item.id===id),d=askDrafts.get(id);if(!row || !askOf(row) || typeof d?.preview?.path!=='string')return;
  const names=namesFor(row);if(d.previewKey!==JSON.stringify({...askValues(row,true),...(names?{names}:{})}))return;
  row.ask={...row.ask,destination:{...(row.ask.destination || {}),path:d.preview.path,absolute:d.preview.absolute || '',taken:d.preview.taken===true,reason:d.preview.reason || '',shared:sharedValue(d.preview.shared)}};
}
async function namesSave(id){
  const row=rows.find(item=>item.id===id),state=namesState.get(id),entry=namesRows.get(id);if(!row || !state || state.pending)return;
  if(entry?.save?.getAttribute('aria-disabled')==='true')return;
  const values=namesSent(row);state.pending={at:Date.now()};namesNotes.delete(id);updateNamesRows();
  let answer=null,failure=null;
  try{answer=await bookDecision(row,'names',{names:values});}catch(error){failure=error;}
  state.pending=null;
  if(answer?.durable){
    if(namesState.get(id)!==state || rows.find(item=>item.id===id)?.fingerprint!==row.fingerprint){namesNotes.set(id,{text:decisionLine({body:{action:'names'},title:decisionName(row)},answer.decision)+' The source changed; review the current book before using these names.',warn:true});updateNamesRows();return;}
    const unchanged=decisionPacked(namesSent(row))===decisionPacked(values);
    if(unchanged)keepShownDestination(id);  // before the proposals take the saved values (its preview key is of the draft)
    for(const [field,value] of Object.entries(values))if(state.data?.fields?.[field])state.data.fields[field]={...state.data.fields[field],proposal:value};
    decisionBooks.set(id,{fingerprint:row.fingerprint,names:{...(decisionBooks.get(id)?.names || {}),...values}});
    state.openDraft={names:{},ask:null};
    if(unchanged){state.draft={};askDrafts.delete(id);state.previewKey='';}
    namesNotes.set(id,{text:decisionLine({body:{action:'names'},title:decisionName(row)},answer.decision)+(unchanged?'':' Your newer edits are not saved yet.'),warn:answer.decision.state==='needs_review'});updateNamesRows();return;
  }
  const code=failure?.body?.code;
  namesNotes.set(id,{text:failure?.decisionUnknown?failure.message:'Names not saved: '+(failure?.message || 'Check this book and try again.'),warn:true});
  if(code==='changed'){lastKey=null;refresh(true).catch(()=>{});}  // the next press carries the new revision
  updateNamesRows();
}
function namesDone(row,answer,forget=false){
  const id=row.id,n=Number(answer?.applies) || 1;
  namesNotes.set(id,{text:forget?'Forgotten. Nothing is renamed or moved.':namesSavedText(row,answer),warn:false});
  if(Array.isArray(answer?.entered))row.entered=answer.entered;
  if(!forget){const line=namesSavedStrip(row,answer);askNote(line);watchLeaving(row,line,answer);}else watchLeaving(row,`Took back a correction for ${askName(row)}.`,answer);
  if(!forget)keepShownDestination(id);
  const state=namesState.get(id);if(state){state.open=false;state.data=null;state.draft={};state.preview=null;state.previewKey='';}
  askDrafts.delete(id);renderRows(true);namesRows.get(id)?.button?.focus?.({preventScroll:true});releaseLeaving(id);
  namesFacts.key='';if(selectedRow?.id===id)loadNamesFacts(selectedRow);  // the panel's facts read the saved names
  const wait={id,at:Date.now()};listWait=wait;lastKey=null;
  refresh(true).then(()=>{if(listWait===wait){listWait=null;updateNamesRows();}}).catch(()=>{if(listWait===wait)listWait=null;if(!forget){namesNotes.set(id,{text:'Saved. The list could not be refreshed. It updates by itself.',warn:false});updateNamesRows();}});  // the list follows; its failure is not the save's
}
async function namesForget(id,entry){
  const row=rows.find(item=>item.id===id),state=namesState.get(id);if(!row || state?.forgetting)return;
  if(state){state.forgetting={at:Date.now()};namesNotes.delete(id);updateNamesRows();}
  let answer=null,failure=null;
  try{answer=await request('/api/candidate/names-forget',{library:'Audiobooks',id,revision:row.revision,entry_id:entry,queue:true,title:askName(row)},PRESS_TIMEOUT);}catch(error){failure=error;}
  if(state)state.forgetting=null;
  if(answer?.queued===true){queueAccepted(row,'names_forget',answer);updateNamesRows();return;}
  if(answer){namesDone(row,answer,true);return;}
  namesNotes.set(id,{text:!failure?.httpStatus?lostLine():serverSentence(failure,'Forget was not accepted. Nothing was changed.'),warn:true});updateNamesRows();
}
// A queued Save or Forget ended (ruling 35).
function namesQueued(outcome){
  const row=rows.find(item=>item.id===outcome.book_id);queueAck(outcome.id);
  if(!row){askNote(`${outcome.title || 'Book'}: ${queueWord(outcome.action)} ${outcome.result==='done'?'done':'cancelled'}.`);return;}
  if(outcome.result==='done'){namesDone(row,outcome.answer || {},outcome.action==='names_forget');return;}
  namesNotes.set(row.id,{text:`${queueWord(outcome.action)} cancelled: ${lowerFirst(serverSentence({body:{error:outcome.error}},'it was not accepted. Nothing was changed.'))}`,warn:true});updateNamesRows();
}
// ---------------------------------------------------------------- 0.22.3 (Judy's Docs/BooksArranger_0.22.3_UX_2026-10-27.md)
// 2.1: a pending press always shows text that counts: the note, then m:ss from 2 s, the ladder sentence from 3 s, and from
// 60 s "Still waiting (n min)" plus the press's own tail ("It may still go through. Don't press Save again.").
const SAVE_TAIL="It may still go through. Don't press Save again.";
function clockNote(note,since,tail='',now=ladderClock ?? Date.now()){
  if(!note || !Number.isFinite(since))return note;const age=Math.max(0,now-since);
  if(age<2000)return note;
  const clock=`${Math.floor(age/60000)}:${String(Math.floor(age/1000)%60).padStart(2,'0')}`;
  if(age>=60000)return `${note} ${clock} Still waiting (${Math.floor(age/60000)} min). The app is busy with background work.`+(tail?' '+tail:'');
  if(age>=3000)return `${note} ${clock} The app is busy with background work, so this takes longer.`;
  return `${note} ${clock}`;
}
// What still waits for an answer and shows a clock (pressTick re-renders while any of these is 2 s old or more).
function clockSince(){
  const since=[];for(const state of namesState.values()){if(state.pending)since.push(state.pending.at);if(state.forgetting)since.push(state.forgetting.at);}
  for(const pending of [trackSave,choiceSave])if(pending)since.push(pending.at);
  for(const rule of rulesView.pending.values())since.push(rule.at);
  for(const seen of moveSeen.values())if(seen.state==='moving')since.push(seen.at);
  return since;
}
// ---- Section 3: a blocked Save or Approve says why, under the control, with a one-click fix where one exists.
const PANEL_FIELD_LABELS={original_language:'Original work language',canonical_author:'Author for Artist tag',narrator:'Reader / narrator',genre:'Ebook main genre',topic:'Nonfiction topic',multi_author:'Cycle has multiple authors'};
// The panel fields Sergei changed for this book, by their labels, and the track order or files; '' if none can be named.
function panelEditsWhat(){
  const what=[],row=reviewRow || selectedRow;
  if(dirty && manualMetadataTouched && row){
    for(const [field,label] of Object.entries(PANEL_FIELD_LABELS)){
      const control=form.elements.namedItem(field);if(!control)continue;
      const now=field==='multi_author'?!!control.checked:String(control.value ?? '').trim(),was=field==='multi_author'?!!row.review?.multi_author:String(row.review?.[field] || (field==='original_language'?'Unknown':'')).trim();
      if(now!==was)what.push(label);
    }
    if(coverId!==(row.review_context?.cover_id || row.selected_cover?.id || null))what.push('the cover');
  }
  if(trackDirty && manualTrackTouched)what.push('the track order or included files');
  return what.join(', ');
}
function panelEditsLine(){const what=panelEditsWhat();return `The details panel has unsaved edits for this book: ${what || 'edits'}. Save them there, or discard them.`;}
let panelDiscarded=null;  // {id}: "Discarded the unsaved edits in the details panel." until the next change
// Discard panel edits (3): the metadata and track drafts for this book go, at once, no dialog; nothing is saved.
function discardPanelEdits(id,focusTarget){
  if(selectedRow?.id!==id)return;
  discardManualDraft();dirty=false;trackDirty=false;manualMetadataTouched=false;manualTrackTouched=false;
  select(selectedRow,true);panelDiscarded={id};controls();
  if(focusTarget && document.activeElement!==focusTarget)focusTarget.focus?.({preventScroll:true});
}
// The fix a cause has: [label, tooltip, action(row)] or null.
const BLOCK_FIXES={
  title:['Restore title',"Put the app's proposed title back.",row=>namesSetField(row,'title',namesProposal(row.id,'title') || askProposal(askOf(row),'title'))],
  series:['Clear series','Empty the Series field.',row=>namesSetField(row,'series','')],
  number:['Clear number','Empty the Number field.',row=>namesSetField(row,'number','')],
  panel:['Discard panel edits','Throw away the unsaved edits in the details panel for this book. Nothing is saved.',null]};
// One cause at a time, in the spec's order. {text, fix} ('' text: not blocked).
function saveBlock(row){
  if(!namesData(row.id))return {text:'Loading these names…',fix:null};
  const v=namesValues(row);
  if(!v.title)return {text:'Type a title first.',fix:(namesProposal(row.id,'title') || askProposal(askOf(row),'title'))?'title':null};
  if(v.series && !v.number)return {text:'Type the number in the series, or clear the series.',fix:'series'};
  if(v.number && !v.series)return {text:'Type the series name, or clear the number.',fix:'number'};
  // Unsaved panel edits never hold Save: since ruling 40 a book's panel saves no names (names_row_only, Senua's 0.22.3
  // review M3), so nothing it writes conflicts with the row's names (Judy 1, 3).
  if(!namesChanged(row))return {text:'Nothing to save: these are the names the app already has.',fix:null};
  return {text:'',fix:null};
}
function approveBlock(row){
  const ask=askOf(row);if(!ask)return {text:'',fix:null};
  if(askTitleEmpty(row))return {text:'Type a title first.',fix:askProposal(ask,'title')?'title':null};
  const names=namesFor(row);
  if(names?.series && !names.number)return {text:'Type the number in the series, or clear the series.',fix:'series'};
  if(names?.number && !names.series)return {text:'Type the series name, or clear the number.',fix:'number'};
  if(askDestination(row)?.taken===true && row.leaving!=='name_free')return {text:'That name is already in Audiobooks Sorted. Change the title or author.',fix:null};
  if(sharedOf(row))return {text:sameNameBlock(row),fix:null};  // 0.31.0 (4.2, 4.2a): the reason on the line under the buttons
  if(askPanelEdits(row))return {text:panelEditsLine(),fix:'panel'};
  return {text:'',fix:null};
}
// Sets one names field as if typed (Restore title, Clear series, Clear number), then the line re-renders.
function namesSetField(row,field,value){
  const entry=namesRows.get(row.id),ask=askRows.get(row.id),input=askOf(row)?ask?.controls?.find(control=>control.dataset.name===field) || entry?.inputs?.[field]:entry?.inputs?.[field];
  if(field!=='title' && !namesState.get(row.id) && !inlineNames(row))return;
  if(input)input.value=value;
  namesChangedField(row,field,value);namesPreview(row.id,0);controls();
  (input || entry?.save)?.focus?.({preventScroll:true});
}
// Renders one block line: the sentence, and the fix button when it belongs here. element: the p.block-why.
function renderBlock(element,block,row,withFix,button){
  if(!element)return;
  if(!block.text && !block.fix && panelDiscarded?.id===row.id)block={text:'Discarded the unsaved edits in the details panel.',fix:null};
  const fix=withFix && block.fix?BLOCK_FIXES[block.fix]:null,key=JSON.stringify([block.text,fix?.[0] || '']);
  element.hidden=!block.text && !fix;
  if(element.dataset.key!==key){
    element.dataset.key=key;element.replaceChildren(node('span',block.text));
    if(fix){
      const press=node('button',fix[0],'quiet block-fix');press.type='button';press.title=fix[1];press.setAttribute('aria-label',fix[0]+': '+askName(row));
      press.addEventListener('click',event=>{event.stopPropagation();if(block.fix==='panel')discardPanelEdits(row.id,button);else fix[2](row);});
      press.addEventListener('keydown',event=>event.stopPropagation());element.append(press);
    }
  }
}
// ---- Section 2.2 and 2.3: the strip says what a Save did and, when the list reload takes the book away, where it went.
const leavers=new Map();  // id -> {at, base, row, title}
let stripShow=null,listWait=null;  // stripShow: {id, title} for "Show it"; listWait: {id, at} while a Save's list reload runs
function savedPath(answer){const path=answer?.destination?.path;return typeof path==='string' && path?shownPath(path):'';}
function namesSavedStrip(row,answer){
  const title=askName(row),n=Number(answer?.applies) || 1,applies=n>1?` Applies to ${n.toLocaleString()} books.`:'';
  if(answer?.outcome==='ready_only')return `Saved names for ${title}. The finished audiobook in Audiobooks Sorted keeps its name.`;
  const path=savedPath(answer);
  return `Saved names for ${title}.`+(path?` Goes to ${path}.`:'')+applies;
}
function watchLeaving(row,base,answer){if(row?.id)leavers.set(row.id,{at:Date.now(),base,row:answer?.list_row || null,title:askName(row)});}
function leftStatus(entry){
  if(!entry.row)return '';
  try{return candidateStatus({...entry.row,path:entry.row.id,kind:'candidate'}) || '';}catch(error){return '';}
}
// The first list answer requested after the press: a book it omits left this list (never a delete or a removal).
function noteLeavers(sentAt){
  for(const [id,entry] of [...leavers]){
    if(entry.at>sentAt)continue;
    leavers.delete(id);
    if(rows.some(row=>row.id===id) || deleteNotes.has(id) || ['deleted','removed','copy_removed'].includes(askDone.get(id)))continue;
    const status=leftStatus(entry);
    askNote(entry.base+(status?` It left this list: ${status}.`:' It left this list. Find it under All.'));
    stripShow={id,title:entry.title};renderStripShow();
  }
}
function renderStripShow(){
  const button=$('strip-show');if(!button)return;
  const shown=!!stripShow && !!stripNote;button.hidden=!shown;
  if(shown){button.setAttribute('aria-label','Show it: '+stripShow.title);button.title='List this book: sets Status to All and searches for its title.';}
}
async function showLeaver(){return showInList(stripShow);}
async function showInList(target){
  if(!target || !target.title)return;
  $('search').value=target.title;filters[view]='all';attentionGroup='all';resetStrip();viewControls();
  await updateList();
  const row=rows.find(item=>item.id===target.id);
  if(row){select(row,true);const tr=[...$('inventory').children].find(item=>item.dataset?.path===row.path);tr?.scrollIntoView?.({block:'center',behavior:'auto'});tr?.focus?.({preventScroll:true});}
}
// ---- Section 2.5: the panel's own saves, each with its line beside the button.
let trackSave=null,choiceSave=null;  // {at} while Save track review / Save choices wait
let metaSaveResult=null;  // {text, warn} for #review-note after Save preview metadata
// 0.30.0 (Judy's spec 7; Sergei 2026-11-18, answer 6 = leave): an Author unclear book saved with its author still blank leaves
// Needs attention, as before; the Save line says so, so he is not surprised.
function leftAttentionLine(before,after){
  const was=askOf(before);if(!was || askKind(was)!=='author_unclear' || !after)return '';
  const ask=askOf(after);if(ask && askKind(ask)==='author_unclear')return '';
  const blank=!['author','canonical_author'].some(field=>String(after.review?.[field] ?? '').trim());
  return blank?` «${String(after.review?.title || '').trim() || askName(before)}» left Needs attention. Its author is still blank.`:'';
}
function savedFieldsLine(before,review){
  const labels={original_language:'Original work language',canonical_author:'Author for Artist tag',narrator:'Reader / narrator',genre:'Ebook main genre',topic:'Nonfiction topic',multi_author:'Cycle has multiple authors',
    title:'Canonical title',author:'Author folder name',universe:'Universe',series:'Series / cycle',number:'Number in series',anthology:'Short-story collection'};
  const changed=Object.keys(labels).filter(field=>field in review && (typeof review[field]==='boolean'?!!before?.[field]!==review[field]:String(before?.[field] || (field==='original_language'?'Unknown':'')).trim()!==String(review[field] ?? '').trim()));
  return changed.length?`Saved: ${changed.map(field=>labels[field]).join(', ')}.`:'Saved.';
}
// ---- Section 1: View metadata shows a book's names as facts; the row's Edit names box is the one editor (ruling 40).
const namesFacts={key:'',seq:0,data:null,failed:false};
function namesLocked(){return selectedRow?.kind==='candidate';}
const NAME_INPUTS=['title','author','universe','series','number','anthology'];
function renderNamesInputs(){
  const locked=namesLocked();
  for(const field of NAME_INPUTS){
    const input=form.elements.namedItem(field);if(!input)continue;input.disabled=locked;
    // Its label (the collection box: the block around its label) hides with it; the Files view keeps all six.
    let holder=input.parentElement;for(let up=0;holder && up<3 && !String(holder.className || '').split(' ').includes('names-input');up++)holder=holder.parentElement;
    if(holder && String(holder.className || '').split(' ').includes('names-input'))holder.hidden=locked;
  }
  const facts=$('names-facts');if(facts)facts.hidden=!locked;
}
function factText(field,data){
  const value=data?.fields?.[field]?.proposal;
  if(NAMES_BOOL.has(field))return value===true?'Yes':'No';
  if(field==='series'){const series=String(value || '').trim(),number=String(data?.fields?.number?.proposal || '').trim();return series?series+(number?` · No. ${number}`:''):'None';}
  if(field==='universe')return String(value || '').trim() || 'None';
  return String(value || '').trim();
}
async function loadNamesFacts(row){
  const key=JSON.stringify([row.id,row.revision]);if(namesFacts.key===key && (namesFacts.data || namesFacts.failed))return renderNamesFacts();
  namesFacts.key=key;namesFacts.data=null;namesFacts.failed=false;const seq=++namesFacts.seq;renderNamesFacts();
  try{const answer=await request('/api/candidate/names',{library:'Audiobooks',id:row.id,revision:row.revision},PRESS_TIMEOUT);if(seq===namesFacts.seq)namesFacts.data=answer?.editor || null;if(seq===namesFacts.seq && !namesFacts.data)namesFacts.failed=true;}
  catch(error){if(seq===namesFacts.seq)namesFacts.failed=true;}
  finally{if(seq===namesFacts.seq)renderNamesFacts();}
}
function namesFactsInert(row){
  if(!row)return '';
  if(!rows.some(item=>item.id===row.id))return "This book isn't on the current page. Clear the filters or find it in the list, then press Edit names.";
  return namesButtonInert(row);
}
function renderNamesFacts(){
  const row=selectedRow;if(!$('names-facts') || !namesLocked() || !row)return;
  const list=$('names-facts-list'),help=$('names-facts-help'),data=namesFacts.data;
  list.hidden=namesFacts.failed;
  for(const field of ['title','author','series','universe','collection'])setText('names-fact-'+field,data?factText(field,data):namesFacts.failed?'':'Loading names…');
  setText('names-facts-help',namesFacts.failed?'Names unavailable. Press Edit names to see them in the list.':"Names are edited on the book's row in the list.");help.hidden=false;
  const inert=namesFactsInert(row),button=$('names-facts-edit'),why=$('names-facts-why');
  button.title=inert || "Open this book's Edit names box in the list.";button.setAttribute('aria-label','Edit names: '+askName(row));
  if(inert)button.setAttribute('aria-disabled','true');else button.removeAttribute('aria-disabled');
  if(why){if(why.textContent!==inert)why.textContent=inert;why.hidden=!inert;}
}
// Edit names (panel, and the Automatic result's names hold): the list scrolls the book's row to the middle and its editor opens.
function panelEditNames(){
  const row=selectedRow;if(!row || ended || namesFactsInert(row))return;
  const live=rows.find(item=>item.id===row.id),tr=[...$('inventory').children].find(item=>item.dataset?.path===live.path);
  tr?.scrollIntoView?.({block:'center',behavior:'auto'});
  if(namesOpen(row.id))return focusNames(row.id);
  return namesToggle(row.id);
}
// A hold's fields name the book's identity: title and canonical_author (the author), series, number, universe (manual_metadata.holds).
const NAME_HOLD_FIELDS=new Set(['title','author','canonical_author','series','number','universe','collection','anthology']);
function namesHold(row){const fields=(row?.metadata_holds || []).flatMap(item=>item.fields || []);return fields.length>0 && fields.every(field=>NAME_HOLD_FIELDS.has(field));}
// ---- Section 4: author rules learned online, with Take back.
const rulesView={state:'loading',rules:[],total:0,confirm:null,pending:new Map(),errors:new Map(),retryTimer:null,find:''};
const RULES_SHOWN=200;
function ruleHost(source){try{const url=new URL(source);return /^https?:$/.test(url.protocol)?url.host:'';}catch(error){return '';}}
function ruleCredit(rule){return String(rule.credit || '').trim();}
function ruleLine(rule){return rule.kind==='keep'?`${ruleCredit(rule)} stays as written. The author writes in Russian.`:`${ruleCredit(rule)} → ${rule.target}`;}
function ruleConfirmText(rule){return rule.kind==='keep'?`Take back this rule? The app stops treating ${ruleCredit(rule)} as a Russian-writing author and asks about this name again. Books already filed keep their folders.`
  :`Take back this rule? The app stops filing ${ruleCredit(rule)} as ${rule.target} and asks about this name again. Books already filed keep their folders.`;}
async function loadAuthorRules(){
  if(ended)return;if(rulesView.retryTimer){clearTimeout(rulesView.retryTimer);rulesView.retryTimer=null;}
  try{const answer=await request('/api/author-rules',{});rulesView.rules=Array.isArray(answer?.rules)?answer.rules:[];rulesView.total=Number(answer?.total) || rulesView.rules.length;rulesView.state='ready';}
  catch(error){if(rulesView.state!=='ready')rulesView.state='failed';if(typeof setTimeout==='function')rulesView.retryTimer=setTimeout(loadAuthorRules,30000);}
  renderAuthorRules();
}
function renderAuthorRules(){
  const summary=$('author-rules-summary'),list=$('author-rules-list');if(!summary || !list)return;
  const text=rulesView.state==='loading'?'Author rules learned online · loading…':rulesView.state==='failed'?'Author rules learned online · unavailable':`Author rules learned online · ${rulesView.rules.length.toLocaleString()}`;
  if(summary.textContent!==text)summary.textContent=text;
  const note=$('author-rules-note'),find=rulesView.find.trim().toLocaleLowerCase();
  if(rulesView.state==='failed' && !rulesView.rules.length){note.textContent="The list couldn't be read. It tries again by itself.";note.hidden=false;list.replaceChildren();return;}
  const matching=find?rulesView.rules.filter(rule=>(ruleCredit(rule)+' '+(rule.target || '')).toLocaleLowerCase().includes(find)):rulesView.rules;
  const shown=find?matching:matching.slice(0,RULES_SHOWN);
  const noteText=rulesView.state!=='ready'?'':!rulesView.rules.length?"No author rules learned yet. When research finds a foreign author's English name online, it is listed here."
    :find && !matching.length?`No rule matches «${rulesView.find.trim()}».`:!find && rulesView.rules.length>RULES_SHOWN?`Showing the newest ${RULES_SHOWN} of ${rulesView.rules.length.toLocaleString()}. Find author searches all of them.`:'';
  if(note.textContent!==noteText)note.textContent=noteText;note.hidden=!noteText;
  const focused=document.activeElement,keep=focused?.dataset?.rule ? focused.dataset.rule+'|'+focused.dataset.role : '';
  list.replaceChildren(...shown.map(rule=>ruleEntry(rule)));
  if(keep){const again=walkFind(list,element=>element.dataset?.rule+'|'+element.dataset?.role===keep);again?.focus?.({preventScroll:true});}
}
function walkFind(element,test){for(const child of element.children || []){if(test(child))return child;const found=walkFind(child,test);if(found)return found;}return null;}
function ruleButton(label,tip,rule,role,action){
  const button=node('button',label,'quiet');button.type='button';button.title=tip;button.setAttribute('aria-label',`${label}: ${ruleCredit(rule)}`);button.dataset.rule=rule.rule_id;button.dataset.role=role;
  button.addEventListener('click',event=>{event?.stopPropagation?.();action();});return button;
}
function ruleEntry(rule){
  const box=node('div','','author-rule'),text=node('div','','author-rule-text'),pending=rulesView.pending.get(rule.rule_id),error=rulesView.errors.get(rule.rule_id);
  box.dataset.rule=rule.rule_id;text.append(node('p',ruleLine(rule)));
  const line=node('p','','field-help'),host=ruleHost(rule.source);
  if(host){const link=node('a',`Found on ${host}`);link.href=rule.source;link.target='_blank';link.rel='noopener noreferrer';link.title='Open this source in your browser.';line.append(link);}
  else line.append(node('span',`Source: ${rule.source || 'public research'}`));
  const learned=String(rule.saved_utc || '').slice(0,10),first=String(rule.question || '').trim();
  line.append(node('span',(learned?` · Learned ${learned}`:'')+(first?` · First seen on «${first}»`:'')));text.append(line);box.append(text);
  const confirming=rulesView.confirm===rule.rule_id && !pending;
  if(!confirming){
    const take=ruleButton(pending?'Taking back…':'Take back',pending?'Taking this rule back…':'Stop using this rule. Nothing is renamed or moved.',rule,'take',()=>{if(rulesView.pending.has(rule.rule_id))return;openRuleConfirm(rule);});
    if(pending)take.setAttribute('aria-disabled','true');box.append(take);
  }
  if(pending)box.append(node('p',clockNote('Taking this rule back…',pending.at),'field-help'));
  if(confirming){
    const confirm=node('div','','author-rule-confirm');confirm.append(node('p',ruleConfirmText(rule)));
    const go=ruleButton('Take back rule','Take this rule back now. Nothing is renamed or moved.',rule,'go',()=>takeBackRule(rule));
    const keep=ruleButton('Keep rule','Keep this rule and close this question.',rule,'keep',()=>closeRuleConfirm(rule));
    confirm.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault?.();closeRuleConfirm(rule);}});
    confirm.append(go,keep);box.append(confirm);
  }
  if(error){const alert=node('p',error,'rule-error');alert.setAttribute('role','alert');box.append(alert);}
  return box;
}
function ruleFocus(rule,role){const element=walkFind($('author-rules-list'),child=>child.dataset?.rule===rule.rule_id && child.dataset?.role===role);element?.focus?.({preventScroll:true});}
function openRuleConfirm(rule){rulesView.confirm=rule.rule_id;rulesView.errors.delete(rule.rule_id);renderAuthorRules();ruleFocus(rule,'keep');}
function closeRuleConfirm(rule){rulesView.confirm=null;renderAuthorRules();ruleFocus(rule,'take');}
async function takeBackRule(rule){
  if(rulesView.pending.has(rule.rule_id))return;
  const index=rulesView.rules.findIndex(item=>item.rule_id===rule.rule_id);
  rulesView.confirm=null;rulesView.pending.set(rule.rule_id,{at:Date.now()});rulesView.errors.delete(rule.rule_id);renderAuthorRules();ruleFocus(rule,'take');
  let answer=null,failure=null;
  try{answer=await request('/api/author-rule/retract',{rule_id:rule.rule_id},PRESS_TIMEOUT);}catch(error){failure=error;}
  rulesView.pending.delete(rule.rule_id);
  if(answer){
    rulesView.rules=rulesView.rules.filter(item=>item.rule_id!==rule.rule_id);
    const n=Number(answer.requeued) || 0;
    const done=n?`Took back the rule for ${ruleCredit(rule)}. ${n===1?'1 waiting book is':`${n.toLocaleString()} waiting books are`} checked again.`:`Took back the rule for ${ruleCredit(rule)}. The app asks about this name the next time it meets it.`;
    // The strip (in the to-do list) and the list's own line, which is on screen in every view.
    askNote(done);setText('author-rules-status',done);
    renderAuthorRules();
    // Focus: the next rule's Take back, else the previous one's, else Find author, else the summary (4.4).
    const list=rulesView.find.trim()?rulesView.rules.filter(item=>(ruleCredit(item)+' '+(item.target || '')).toLocaleLowerCase().includes(rulesView.find.trim().toLocaleLowerCase())):rulesView.rules;
    const next=list[Math.min(Math.max(index,0),list.length-1)];
    if(next)ruleFocus(next,'take');else ($('author-rules-find') || $('author-rules-summary'))?.focus?.({preventScroll:true});
    lastKey=null;refresh(true).catch(()=>{});
    return;
  }
  const replaced=failure?.httpStatus && /already replaced or taken back/.test(String(failure?.body?.error || ''));
  rulesView.errors.set(rule.rule_id,!failure?.httpStatus?"This hasn't been confirmed yet. The app is busy with background work, so it may still go through. Check the list in a moment.":serverSentence(failure,'Take back was not accepted. Nothing was changed.'));
  renderAuthorRules();ruleFocus(rule,'take');
  if(replaced)loadAuthorRules();
}

// ---------------------------------------------------------------- Queued Retry, Repair and Delete book (0.22.1)
// Judy's 0.22.1 spec, section 1 (backlog 2 and 3): a press while another operation runs is accepted and queued by the
// engine (action_queue.py), never refused as busy. One queue, first in first out, one action at a time, held in the
// engine's memory, so a reload, a filter change or a second look read the same state from /api/state. The row says what
// it waits for and has its own Cancel; a queued action never opens a dialog, moves focus or makes a sound when it runs;
// its outcome lands in the row, the strip line and a polite announcement. Every check runs again when it runs.
// 0.30.0 (Judy's spec 2.1): what a queued press waits for is said by one builder (blockerSentence), never a word table.
// The word of each queued action (ruling 35), for its queued line, Cancel and outcome.
const QUEUE_ACTION_WORDS={join:'Join into one book',cleanup:'Retry cleanup',retry:'Retry',repair:'Repair',delete:'Delete',approve:'Approve',convert:"Convert what's there",separate:'Keep as separate books',
  scan_again:'Scan again',dismiss:'Remove from list',move:'Move',destination:'Move',copy:'Remove this copy',names:'Save',names_forget:'Forget',scan_start:'Start scanning',scan_resume:'Resume scanning'};
function queueWord(action){return QUEUE_ACTION_WORDS[action] || 'An action';}
// The kind's words (1.2). An unknown kind reads as operation; the bulk approval runs in this page, so the page names it.
function queueTitle(row){return row?.title_clue || row?.review?.title || 'Book';}
function queuedFor(row,action){const item=row?queueState.queued.find(entry=>entry.book_id===row.id):null;return item && (!action || item.action===action)?item:null;}
function queueRunning(row,action){const r=queueState.running;return !!row && r?.book_id===row.id && (!action || r.action===action);}
function queueAhead(item){const position=Number(item?.position);return Number.isInteger(position) && position>1?position-1:0;}
// The blocker object of a queued action ({kind, cause, title, book_id, count}); an unnamed press of this page held by the
// bulk approval is that run (the page owns its row).
function queueBlocker(item){const b=item?.blocker;if(!b || typeof b!=='object')return {kind:'operation',cause:'operation'};return (b.cause || b.kind)==='operation' && askBulk?{...b,cause:'approve_run'}:b;}
function deleteQueued(row){return !!(queuedFor(row,'delete') || queueRunning(row,'delete'));}
const QUEUE_SIBLING='A delete is queued for this book. Cancel it to use this.';
// Its mirror on Delete book (Judy's implementation check, N1): a queued Retry or Repair on the row.
const QUEUE_SIBLING_RETRY='A retry is queued for this book. Cancel it to use this.',QUEUE_SIBLING_REPAIR='A repair is queued for this book. Cancel it to use this.';
// The page's own "busy" before 0.22.1: one press at a time, plus the bulk runs. Other presses keep it (offer 1).
function pressBusy(){return busy || recoverySubmitting || automaticRequest!==null || !!retryPending || bulkRunning() || releaseRun || [...askPendings.values()].some(press=>!press.unconfirmed) || askBulk;}
// Ruling 35 (Sergei 2026-10-26): a press the page itself would have held back ("Another operation is in progress.") is
// accepted and waits here, first in first out, then runs when the page is free, every check made again then (the press
// runs as if pressed then). The row or button shows it queued, with Cancel. Kept in this page's memory, like a draft.
const laterPresses=[];let laterSeq=0,laterRunning=false;
const LATER_WORDS={cleanup:'Retry cleanup',startover:'Start over',combined:'Start over',release:'Let the app handle it',clear:'Clear working files',convert:'Convert',keep:'Keep files',prepare:'Prepare recovery',
  retry:'Retry',repair:'Repair',scan_start:'Start scanning',scan_resume:'Resume scanning',scan_stop:'Stop scanning',pause:'Pause audiobook jobs',resume:'Resume audiobook jobs',
  start_automatic:'Start automatic processing',stop_automatic:'Stop automatic processing',create:'Create audiobook',queue_books:'Queue selected',find_metadata:'Find metadata',
  find_covers:'Find local covers',save_tracks:'Save track review',check_metadata:'Check metadata',approve_candidate:'Approve candidate metadata',retry_all:'Retry all',retry_selected:'Retry selected',save_choices:'Save choices',release_selected:'Let the app handle selected'};
function laterWord(kind){return LATER_WORDS[kind] || 'This press';}
function laterFor(key){return laterPresses.find(item=>item.key===key) || null;}
// Provisional copy (ruling 35, sent to Judy).
// The rest of ruling 35 (ruling 37): a press the engine answered "busy" waits here too and is sent again, with why.
// Judy 14.6: every queued line says "the app is free" ("the catalog" is where the data lives, not a busy state).
const LATER_WHY={catalog:'It runs when the app is free.',app:'It runs when the app is free.',file:'It tries again every 10 s.'};
// 0.29.0 (Judy section 7): a queued line names what it waits for; a blocker the page cannot name is "the app is free",
// never "the current action". busyPress is the press of this page that holds busy, when the page knows its name.
let busyPress='',drainingPress=null,stopAfterFlights=false,stopRepausing=false;
// The presses Stop automatic processing waits out before it pauses audiobook jobs again: every press pressBusy counts, and a
// Resume audiobook jobs press in flight (Senua S-m2: it was outside the guarantee).
function stopFlightsBusy(){return pressBusy() || jobControlFlights.has('resume');}
function pressBlocker(){
  if(automaticRequest==='start')return 'Start automatic processing';
  if(automaticRequest==='cancel-start')return 'Cancel automatic start';
  if(retryPending)return 'Retry';
  if(bulkRunning())return 'Retry all';
  if(releaseRun)return 'Let the app handle selected';
  if(askBulk)return 'Approve selected';
  if(recoverySubmitting)return 'Delete recovery copies';
  if(busy && busyPress)return busyPress;
  return '';
}
function laterLine(item){
  if(!loadingActive && item.why==='file')return `${laterWord(item.kind)} queued: a file is open in another program. ${LATER_WHY.file}`;
  if(!loadingActive && item.why && LATER_WHY[item.why])return `${laterWord(item.kind)} queued. ${LATER_WHY[item.why]}`;
  // 0.30.0 (Judy's spec 2.3): the one blocker sentence; a press of this page that holds it is named as before.
  const name=loadingActive || item.waitFor?.()?'':pressBlocker();
  const blocker=loadingActive?{kind:'loading',cause:'loading'}:item.waitFor?.()?{kind:'scan',cause:'scan'}:name==='Approve selected'?{kind:'approve_run',cause:'approve_run'}
    :name==='Retry all'?retryRunBlocker():name?{kind:'page',cause:'page',title:name}:null;
  return `${laterWord(item.kind)} queued. ${blocker?blockerSentence(blocker).text:'It runs when the app is free.'}`;
}
function retryRunBlocker(){const run=bulkRun(),left=Number.isInteger(run?.total) && Number.isInteger(run?.done)?Math.max(0,run.total-run.done):null;return {kind:'retry_run',cause:'retry_run',count:left};}
function pageHeld(waitFor){return pressBusy() || !!LS && loadingActive || !!waitFor?.();}
function pressLater(key,kind,title,run,waitFor=null,why=''){
  if(laterFor(key))return laterFor(key);
  const item={id:'later-'+(++laterSeq),key,kind,title:title || '',run,at:Date.now(),waitFor,why};laterPresses.push(item);
  queueAnnounce(`${laterWord(kind)} queued${item.title?': '+item.title:''}.`);controls();return item;
}
// A press the engine answered "busy" (a catalog still busy after its own 30 s of tries, a file another program holds open):
// held and sent again after a pause, every check again then (ruling 35); the row shows it queued, with Cancel.
function holdAgain(key,kind,title,run,why,seconds){const until=Date.now()+seconds*1000;return pressLater(key,kind,title,run,()=>Date.now()<until,why);}
function cancelLater(key){
  const index=laterPresses.findIndex(item=>item.key===key);if(index<0)return false;
  const [item]=laterPresses.splice(index,1);queueAnnounce(`${laterWord(item.kind)} cancelled${item.title?': '+item.title:''}.`);
  // The "queued … Press it again to cancel." line it left is replaced, never left standing (the stuck-Stop read, 2026-11-17).
  const line=$('message')?.textContent || '';if(line.startsWith(laterWord(item.kind)+' queued'))message(`${laterWord(item.kind)} cancelled. Nothing was sent.`);
  controls();return true;
}
// The toolbar and panel buttons (ruling 35): a press made while another press of this page runs, or while loading, waits
// (pressLater) and runs then, as if pressed then; the same button pressed again takes it back. Provisional copy, for Judy.
// The presses the engine still refuses while a library scan runs (Create audiobook, Queue selected, Resume audiobook jobs):
// the page holds them until the scan ends.
// The rest of ruling 35 (ruling 37): Retry all and Retry selected too ("Scanning is running. Retry when it stops.").
const SCAN_HELD=['create','queue_books','resume','retry_all','retry_selected'];
function scanRunning(){return !!state?.active_library;}
// After the engine said a scan runs (409 code scanning): wait for it, and at least 3 s, until the page has read the scan too.
function scanSeen(){const until=Date.now()+3000;return ()=>scanRunning() || Date.now()<until;}
function later(key,kind,handler){
  return (...args)=>{
    if(laterFor(key)){cancelLater(key);return;}
    const waitFor=SCAN_HELD.includes(kind)?scanRunning:null;
    if(!ended && pageHeld(waitFor)){const item=pressLater(key,kind,'',()=>handler(...args),waitFor);message(laterLine(item)+' Press it again to cancel.');return;}
    return handler(...args);
  };
}
const laterDecorated=new Set();
function renderLaterButtons(){
  const now=new Set();
  for(const item of laterPresses){
    if(!item.key.startsWith('toolbar:'))continue;const id=item.key.slice(8),button=$(id);if(!button?.setAttribute)continue;now.add(id);
    if(!laterDecorated.has(id)){button.dataset.laterTitle=button.title || '';laterDecorated.add(id);}
    const tip=laterLine(item)+' Press it again to cancel.';if(button.title!==tip)button.title=tip;button.setAttribute('aria-disabled','true');button.disabled=false;
  }
  for(const id of [...laterDecorated])if(!now.has(id)){const button=$(id);laterDecorated.delete(id);if(button?.setAttribute){button.title=button.dataset?.laterTitle || '';button.removeAttribute('aria-disabled');}}
}
function drainLater(){
  // Stop pressed while another press was in flight: once every such press has landed, audiobook jobs are paused again.
  // A press queued after Stop runs only once that pause has landed (Senua S-m2: sent in the same tick, the engine could take
  // his Start first and the pause then stopped it).
  if(stopAfterFlights && !stopFlightsBusy() && !ended){stopAfterFlights=false;stopRepausing=true;
    Promise.resolve(jobControlAction('/api/audiobook/pause',{})).catch(()=>{}).finally(()=>{stopRepausing=false;controls();});}
  if(stopRepausing || laterRunning || !laterPresses.length || pageHeld(laterPresses[0].waitFor))return;
  const item=laterPresses.shift();laterRunning=true;
  Promise.resolve().then(()=>{drainingPress=item;try{return item.run();}finally{drainingPress=null;}}).catch(()=>{}).finally(()=>{laterRunning=false;controls();});
}
// What a Retry or Delete pressed now would wait for, as far as the page knows. The engine's answer decides.
// 0.30.0: the blocker object a press made now would get ({kind, cause, …}, as the engine's), or null.
function pageBlocker(){
  if(state?.active_library)return {kind:'scan',cause:'scan'};
  if(bulkRunning() || retrySelectedRun)return retryRunBlocker();
  if(askBulk)return {kind:'approve_run',cause:'approve_run'};
  if(queueState.queued.length)return queueBlocker(queueState.queued[0]);
  if(queueState.running)return {kind:'operation',cause:'action',title:queueState.running.title || '',book_id:queueState.running.book_id};
  if(pressBusy() || deletePending)return {kind:'operation',cause:'operation'};
  return null;
}
function queueAnnounce(text){const p=$('queue-announce');if(!p)return;if(p.textContent===text)p.textContent='';p.textContent=text;}
function queueAck(id){if(typeof id==='string')request('/api/queue/ack',{ids:[id]}).catch(()=>{});}
function dropQueueNote(bookId){const note=queueNotes.get(bookId);if(!note)return;queueNotes.delete(bookId);queueAck(note.outcome);}
function dropQueueStrip(){if(queueStripOutcome){queueAck(queueStripOutcome);queueStripOutcome=null;}}
// /api/state's queue (absent while loading). Each outcome is applied once; it is acknowledged when its line is dismissed.
function syncQueue(answer){
  if(!Array.isArray(answer?.queued_actions))return;
  const running=answer.queue_running && typeof answer.queue_running==='object' && typeof answer.queue_running.book_id==='string'?answer.queue_running:null;
  queueState={queued:answer.queued_actions.filter(item=>item && typeof item.id==='string' && typeof item.book_id==='string'),running};
  for(const id of [...queueLate.keys()])if(!queueState.queued.some(item=>item.id===id) && running?.id!==id)queueLate.delete(id);
  const outcomes=(Array.isArray(answer.queue_outcomes)?answer.queue_outcomes:[]).filter(item=>item && typeof item.id==='string' && typeof item.book_id==='string');
  const fresh=outcomes.filter(item=>!queueSeen.has(item.id));
  for(const outcome of fresh){queueSeen.add(outcome.id);applyQueueOutcome(outcome);}
  if(fresh.length)lastKey=null;
}
// The press was queued (202 queued): the row shows it at once, before the next poll.
function queueAccepted(row,action,answer){
  if(answer.outcome){
    if(!queueSeen.has(answer.id)){queueSeen.add(answer.id);applyQueueOutcome(answer.outcome);}
    return;
  }
  if(answer.running){
    queueState={queued:queueState.queued.filter(item=>item.book_id!==row.id),running:{id:answer.id,action,book_id:row.id,title:queueTitle(row)}};
    return;
  }
  const item={id:answer.id,action,book_id:row.id,title:queueTitle(row),position:Number(answer.position) || queueState.queued.length+1,blocker:answer.blocker,...(action==='delete'?{n:answer.n}:{})};
  queueState={...queueState,queued:[...queueState.queued.filter(entry=>entry.id!==item.id && entry.book_id!==row.id),item].sort((a,b)=>(Number(a.position) || 0)-(Number(b.position) || 0))};
  queueAnnounce(`${queueWord(action)} queued: ${item.title}.`);
}
function lowerFirst(text){return text?text[0].toLowerCase()+text.slice(1):text;}
// A refused queued Retry or Repair (1.6), from its typed code; the server's own sentence for the others.
function queueRetryText(outcome){
  const word=outcome.action==='repair'?'Repair':'Retry';
  if(outcome.code==='changed')return `${word} cancelled: this book needs another look. Check its status above.`;
  const said=typeof outcome.error==='string' && outcome.error.trim()?outcome.error.trim().replace(/^(Retry|Repair) was not accepted: /,''):'';
  return said?`${word} cancelled: ${lowerFirst(said)}`:`${word} cancelled: it was not accepted. Check the status above.`;
}
function queueDeleteText(outcome){
  const files=Array.isArray(outcome.files)?outcome.files:[];
  const line={changed:"this book doesn't match what you confirmed. Nothing was deleted. Open its details and try again.",
    files_changed:"the files don't match the list you confirmed. Nothing was deleted. Press Delete book to see the current list.",
    shared:files.length>1?`${files.length.toLocaleString()} files also belong to other books. Nothing was deleted.`:'a file also belongs to another book. Nothing was deleted.',
    sorted:`a finished audiobook of this book is in ${outputName()}. Nothing was deleted.`,
    offline:`can't reach ${typeof outcome.root==='string' && outcome.root?outcome.root:'the source drive'}. Nothing was deleted.`}[outcome.code];
  const said=typeof outcome.message==='string' && outcome.message.trim()?lowerFirst(outcome.message.trim()):'';  // S6: its own cause
  return 'Delete cancelled: '+(line || said || 'it was not accepted. Nothing was deleted.');
}
// A partial queued delete (1.6): the counts, up to three files with their causes, then what to do.
function queuePartial(outcome){
  const failed=Array.isArray(outcome.failed)?outcome.failed:[],k=Number(outcome.deleted) || 0,n=Number(outcome.n) || k+failed.length,f=failed.length;
  const lines=failed.slice(0,3).flatMap(item=>[{text:String(item.path || ''),kind:'path'},{text:DELETE_CAUSE[item.cause] || DELETE_CAUSE.other,kind:'muted'}]);
  if(f>3)lines.push({text:`+ ${(f-3).toLocaleString()} more.`});
  lines.push({text:'The book stays listed. Press Delete book to try again.'});
  return {text:`Deleted ${k.toLocaleString()} of ${n.toLocaleString()} files. ${f===1?'1 is':f.toLocaleString()} still on disk.`,lines,
    strip:`Deleted ${k.toLocaleString()} of ${n.toLocaleString()} files. The book stays listed with the ${f.toLocaleString()} that could not be deleted.`};
}
const QUEUE_DELETE_UNKNOWN="The delete may not have finished. The app hasn't confirmed it. Check the list before trying again.";
function applyQueueOutcome(outcome){
  // A row line's status is taken from the first list read after the outcome (the rows on screen predate the run).
  if(outcome.action==='join'){joinOutcome(outcome);return;}  // 0.30.0 item D: the bulk bar's status line (Judy 8.6)
  const id=outcome.book_id,row=rows.find(item=>item.id===id),title=outcome.title || queueTitle(row),status=null,gen=listGeneration;
  queueLate.delete(outcome.id);
  if(outcome.action==='copy' && outcome.result==='done'){
    deleteNotes.set(id,{text:ASK_DONE.copy_removed[1],warn:false,done:true});if(askRows.has(id))askDone.set(id,'copy_removed');
    askNote(`Queued removal finished: ${title}. ${ASK_DONE.copy_removed[1]}`);queueStripOutcome=outcome.id;if(row)forgetDeleted(row);queueAnnounce(`${title}: ${ASK_DONE.copy_removed[1]}`);return;
  }
  if(outcome.action==='copy'){const text=`Remove this copy cancelled: ${lowerFirst(serverSentence({body:{error:outcome.error}},'it was not accepted. Nothing was deleted.'))}`;queueNotes.set(id,{text,warn:true,outcome:outcome.id,status,gen});queueAnnounce(`${title}: ${text}`);return;}
  if(outcome.action==='delete'){
    if(outcome.result==='done'){
      deleteNotes.set(id,{text:ASK_DONE.deleted[1],warn:false,done:true});if(askRows.has(id))askDone.set(id,'deleted');
      askNote(`Queued delete finished: ${title}. ${deleteStrip('delete',Number(outcome.deleted) || 0,Number(outcome.bytes) || 0,outcome.folders)}`);queueStripOutcome=outcome.id;
      if(row)forgetDeleted(row);  // Judy 0.22.2 section 5: a queued delete's row leaves at its outcome too
      queueAnnounce(`${title}: ${ASK_DONE.deleted[1]}`);return;
    }
    if(outcome.result==='refused' && outcome.code==='not_listed'){
      askNote(`Delete cancelled for ${title}: the book isn't listed. Nothing was deleted.`);queueStripOutcome=outcome.id;queueAnnounce(`Delete cancelled for ${title}: the book isn't listed. Nothing was deleted.`);return;
    }
    if(outcome.result==='partial'){
      const shown=queuePartial(outcome);deleteNotes.set(id,{text:shown.text,warn:true,lines:shown.lines,outcome:outcome.id});askNote(shown.strip);queueStripOutcome=outcome.id;
      queueAnnounce(`${title}: ${shown.text}`);return;
    }
    const text=outcome.result==='refused'?queueDeleteText(outcome):QUEUE_DELETE_UNKNOWN;
    queueNotes.set(id,{text,warn:true,outcome:outcome.id,status,gen});queueAnnounce(`${title}: ${text}`);return;
  }
  const asked=Object.keys(ASK_QUEUE).find(kind=>ASK_QUEUE[kind]===outcome.action);
  if(asked){
    // Ruling 35: a queued Approve, Keep, Scan again or Remove from list ended; the row shows it as its press would have.
    const entry=askRows.get(id) || {id,row,title};
    if(outcome.result==='saved' && outcome.code==='series_needed' && outcome.answer?.saved===true && outcome.answer?.code==='series_needed'){askSettled(entry,asked,outcome.answer,null);queueAck(outcome.id);return;}
    if(outcome.result==='done'){askSettled(entry,asked,outcome.answer || {},null);queueStripOutcome=outcome.id;queueAnnounce(`${title}: ${queueWord(outcome.action)} done.`);return;}
    // Ruling 75a ("Life Signs", 2026-10-31): a refusal because the book changed meanwhile (there, automatic processing had
    // approved and queued it while the row on screen was old) asks for the list at once, past the busy pause, so the row
    // shows what the book is now.
    if(outcome.code==='changed')lastKey=null;
    const text=queueAskText(outcome,asked);askResults.set(id,{text});queueAnnounce(`${title}: ${text}`);queueAck(outcome.id);return;
  }
  if(outcome.action==='names' || outcome.action==='names_forget'){namesQueued(outcome);return;}
  if(outcome.action==='move' || outcome.action==='destination'){
    // Judy 0.23.1 section 18: a queued folder choice or move ended. The row takes the engine's own move state at the next
    // list read; a refusal says why on the row (18.2) and leaves the audiobook where it was.
    if(outcome.result==='done'){if(row && outcome.answer && typeof outcome.answer==='object')applyDestination(row,outcome.answer,outcome.answer.folder ?? null);queueAnnounce(`${title}: ${queueWord(outcome.action)} done.`);}
    else if(outcome.action==='move' && outcome.cause==='unfinished'){
      // Ruling 73k: its retries ran out. The row takes the engine's move line now (the next list read sends the same).
      if(row)row.move=outcome.move && typeof outcome.move==='object'?outcome.move:{...(row.move || {}),state:'unfinished',cause:'catalog',folder:outcome.folder || row.move?.folder || ''};
      queueAnnounce((outcome.move?.cause==='renamed'?MOVE_UNFINISHED.queueRenamed:MOVE_UNFINISHED.queue).replace('{title}',title));
    }
    else{const cause=outcome.cause || outcome.code,text=Object.hasOwn(MOVE_FAILURES,cause || '')?moveFailure(row || {},{folder:outcome.folder,name:outcome.name,target:outcome.target,old_folder:outcome.old_folder,message:outcome.error},cause):serverSentence({body:{error:outcome.error}},MOVE_FAILURES.refused);
      destNotes.set(id,{text,warn:true,alert:true,at:Date.now()});queueAnnounce(`${title}: ${text}`);}
    queueAck(outcome.id);const entry=destRows.get(id);if(entry)updateDestination(entry);return;
  }
  if(outcome.result==='done'){
    // The press ran as today (1.6): the row shows the server's queued state; the existing strip line names the book.
    const key=row?retryKey(row):null;if(key)remember(key,'queued',outcome.action,outcome.answer?.position);
    const next=queuedNextText({position:outcome.answer?.position}),line=`${title} queued — ${next.replace(/^Queued — /,'')}`;
    askNote(line);queueStripOutcome=outcome.id;queueAnnounce(`${title}: ${next}`);return;
  }
  const text=queueRetryText(outcome);queueNotes.set(id,{text,warn:true,outcome:outcome.id,status,gen});queueAnnounce(`${title}: ${text}`);
}
// A refused queued press (ruling 35): its gate's own words, else the engine's sentence; never the bare refusal.
function queueAskText(outcome,kind){
  const error={httpStatus:409,body:{code:outcome.code,error:outcome.error,admission_error:outcome.admission_error,job_origin:outcome.job_origin}},row=rows.find(item=>item.id===outcome.book_id);
  if(chapterDiagnostic(error.body) || ['book_converting','approval_busy','approval_source_timeout'].includes(error.body.code))return askErrorText(error,kind,row);
  return `${queueWord(outcome.action)} cancelled: ${lowerFirst(askErrorText(error,kind,row))}`;
}
// The row line of a queued or running action (1.4), or null.
function queueHint(row){
  const late=[...queueLate.values()].find(item=>item.book_id===row.id);if(late && (queuedFor(row) || queueRunning(row)))return late.text;
  const item=queuedFor(row);
  if(item){
    // 0.30.0 (Judy's spec 2.3): one form for every action, the same sentence as the Waiting list and the queue strip.
    // QA D1: an action nothing blocks (blocker null) is about to run; its line names no wait.
    const n=queueAhead(item),ahead=n?`${n.toLocaleString()} ahead. `:'',said=item.blocker || n?blockerSentence(queueBlocker(item)).text:'';
    if(item.action==='names')return ['Save names queued.',ahead.trim(),said,'These edits are waiting in memory, not saved yet.'].filter(Boolean).join(' ');
    return [`${queueWord(item.action)} queued.`,ahead.trim(),said].filter(Boolean).join(' ');
  }
  const running=queueState.running;if(!queueRunning(row))return null;
  if(running.action==='delete' || running.action==='copy'){const n=Number(running.n) || 0;return n===0?'Removing this book…':n===1?'Deleting 1 file…':`Deleting ${n.toLocaleString()} files…`;}
  if(approvalAction(running.action)){
    if(approvalWaiting(running.step))return queueWord(running.action)+' queued. It runs when the app is free.';
    return approvalStep(running.step)+'…';
  }
  const asked=Object.keys(ASK_QUEUE).find(kind=>ASK_QUEUE[kind]===running.action);
  if(asked)return ASK_PENDING[asked][1];
  if(running.action==='names' || running.action==='names_forget')return 'Saving these names…';
  return rowActions[running.action==='repair'?'repair':'retry'].note;
}
// A queued line ends when its status changes (the existing retryResult lifetime, 1.6).
function queueNoteFor(row){
  const note=queueNotes.get(row.id);if(!note)return null;
  const status=candidateStatus(row);if(note.status===null || note.status===undefined){if(listGeneration>(note.gen ?? -1))note.status=status;return note;}
  if(note.status!==status){dropQueueNote(row.id);return null;}
  return note;
}
// Every list read checks each queued line against its book's status, shown or not (a Queued row has no line slot).
function pruneQueueNotes(){for(const id of [...queueNotes.keys()]){const row=rows.find(item=>item.id===id);if(row)queueNoteFor(row);}}
async function cancelQueued(row,action){
  const item=queuedFor(row,action);if(!item || queueCancels.has(item.id) || queueLate.has(item.id))return false;
  const buttons=rowButtons(row.path),word=action==='delete'?'delete':action;
  const inRow=!!buttons?.contains?.(document.activeElement) || document.activeElement===$('retry-cancel') || document.activeElement===$('retry-job');
  queueCancels.add(item.id);controls();
  let answer=null,failure=null;
  try{answer=await request('/api/queue/cancel',{id:item.id},APPROVE_TIMEOUT);}catch(error){failure=error;}
  queueCancels.delete(item.id);
  if(answer?.cancelled===true){
    queueState={...queueState,queued:queueState.queued.filter(entry=>entry.id!==item.id).map(entry=>({...entry,position:Number(entry.position)>Number(item.position)?Number(entry.position)-1:entry.position}))};
    queueAnnounce(`${queueWord(item.action)} cancelled: ${item.title || queueTitle(row)}.`);
    if(item.action==='names'){namesNotes.set(row.id,{text:'Save cancelled. These edits were not saved.',warn:false});updateNamesRows();}
  }else if(failure?.httpStatus===409 && failure.body?.code==='started')queueLate.set(item.id,{book_id:row.id,text:`Too late to cancel: the ${word} has already started.`});
  // Focus goes to the row's restored Retry or Delete book button, else the Status filter (1.7); again after the list is
  // read, which rebuilds the row.
  const restore=()=>{if(answer?.cancelled!==true || !inRow)return;const target=action==='delete'?deleteButtons.get(row.id)?.button:(rowRetries.get(row.path)?.button || (selectedRow?.id===row.id?$('retry-job'):null));
    (target && !target.hidden && !target.disabled?target:$('filter')).focus?.({preventScroll:true});};
  controls();restore();
  if(!ended){lastKey=null;try{await refresh(true);}catch(error){if(!error.httpStatus)refreshFailed(error);}}
  controls();restore();
  return answer?.cancelled===true;
}
// The Cancel button of a queued action: a native button beside the face, never the same target (1.1).
function queueCancelButton(row,action){
  const button=node('button','Cancel '+lowerFirst(queueWord(action)),'quiet row-cancel');button.type='button';button.hidden=true;
  button.addEventListener('click',event=>{event?.stopPropagation?.();if(event?.repeat || button.hidden)return;const item=queuedFor(row);if(item){cancelQueued(row,item.action);return;}const fresh=rows.find(entry=>entry.id===row.id) || row;if(withdrawable(fresh)){withdrawRequest(fresh);return;}const key=retryKey(row);if(key && laterFor(key))cancelLater(key);});
  button.addEventListener('keydown',event=>event?.stopPropagation?.());
  return button;
}
function updateQueueCancel(button,row,kinds){
  // 0.31.0 (Judy 3.3; R26): a move the app queued by its rules has no Cancel: he approves and refuses none (R18), and the
  // rules would queue a cancelled move again. A move he queued himself with Choose folder… keeps it.
  if(!button)return;const item=queuedFor(row),shown=!!item && kinds.includes(item.action) && !queueLate.has(item.id) && !(item.action==='move' && appMove(row));
  const request=!shown && kinds.includes('repair')?withdrawable(row):null;  // Sergei's answer 9: an accepted Retry or Repair, not started
  const lost=!shown && !request && !button.hidden && document.activeElement===button;
  button.hidden=!shown && !request;
  if(request){
    // The queued press's own Cancel, worded the same (0.30.0): Cancel repair, "Take this repair out of the queue. Nothing was started."
    const word=request.kind==='fresh_conversion'?'conversion request':request.kind==='retry'?'retry':'repair',label='Cancel '+word;
    if(button.textContent!==label)button.textContent=label;
    const tip=`Take this ${word} out of the queue. Nothing was started.`;if(button.title!==tip)button.title=tip;
    button.setAttribute('aria-label',`${label}: ${queueTitle(row)}`);
    if(withdrawing.has(row.id))button.setAttribute('aria-disabled','true');else button.removeAttribute('aria-disabled');
  }
  if(shown){
    const word=lowerFirst(queueWord(item.action)),label='Cancel '+word;
    if(button.textContent!==label)button.textContent=label;
    const tip=['delete','copy'].includes(item.action)?`Take this ${word} out of the queue. Nothing was deleted.`:`Take this ${word} out of the queue. Nothing was started.`;if(button.title!==tip)button.title=tip;
    button.setAttribute('aria-label',`${label}: ${item.title || queueTitle(row)}`);
    if(queueCancels.has(item.id))button.setAttribute('aria-disabled','true');else button.removeAttribute('aria-disabled');
  }
  // The action started or ended under focus: the row's next working control, else the Status filter (1.7).
  if(lost)(nextRowButton(button.parentElement,button) || $('filter')).focus?.({preventScroll:true});
}
// ---------------------------------------------------------------- Delete book and Remove this copy
// Ruling 23 (Sergei 2026-10-25): a book with missing parts or broken audio the app cannot repair is deleted from disk and
// from the app, so a reacquired copy is a new book; rulings 24 and 26: its other files, the app's working files for it and
// the folders left empty go too. Ruling 25: Remove this copy, for an exact copy of an audiobook already in Sorted. Judy's
// "Delete book - spec" and "Delete book update and Remove this copy - spec" (Docs/BooksArranger_AttentionTodo_UX_
// 2026-10-24.md). The server alone offers either (ask.delete on Missing files rows, attention.delete on Need to reacquire
// and Source audio needs replacement, ask.copy on a verified duplicate); the page never guesses. One dialog serves both: it
// always asks first; Cancel is the default and Enter in the dialog confirms nothing; "Nothing was deleted" is said only for
// a typed refusal issued before the first file.
const DELETE_CAUSE={in_use:'In use by another program.',denied:'Access denied.',unreachable:"Can't reach the drive.",other:"Couldn't delete it."};
const DELETE_REFUSAL={busy:'This book is being processed. Nothing was deleted.',changed:'This book changed, so nothing was deleted. Review its details and try again.',
  files_changed:"The folder doesn't match the list, so nothing was deleted. Press Delete book to see the current list.",refused:'Delete was not accepted. Nothing was deleted.'};
const DELETE_LOST='Connection interrupted, so the delete may have gone through. Check the list before trying again.';
const DELETE_UNKNOWN='Delete did not finish. Check the list before trying again.';
// {sorted} is the Sorted folder's own name (outputName()).
function sortedText(text){return String(text).replaceAll('{sorted}',outputName());}
const COPY_HINT='This recording is already in {sorted}. The audio files here are exact copies of the files it was arranged from.';
// The two modes' own strings (Judy's update spec 3.3 and 3.4); everything else in the dialog is shared.
function deleteText(mode){
  if(mode!=='copy')return {titles:{confirm:'Delete this book?',deleting:'Delete this book?',refused:"Can't delete this book",partial:'Not everything was deleted',unknown:'Delete may not have finished'},
    forget:sortedText("The app forgets this book. If you get it again, it's found as a new book. Nothing in {sorted} is touched."),
    confirm:n=>n===0?'Delete book':`Delete book and ${deleteCount(n)}`,  // Judy 0.22.1, 5.2
    tip:n=>n===0?'Remove this book from the app. No files are touched.':n===1?"Delete this book and its file. The app can't undo this.":`Delete this book and its ${n.toLocaleString()} files. The app can't undo this.`,
    partial:'The book stays listed. Press Delete book to try these again.',
    partialStrip:(k,n,f)=>`Deleted ${k.toLocaleString()} of ${n.toLocaleString()} files. The book stays listed with the ${f.toLocaleString()} that could not be deleted.`,
    lost:desktopMode()?NOT_CONFIRMED.delete:DELETE_LOST,unknown:DELETE_UNKNOWN,refusal:DELETE_REFUSAL,done:'deleted'};
  return {titles:{confirm:'Remove this copy?',deleting:'Remove this copy?',refused:"Can't remove this copy",partial:'Not everything was deleted',unknown:'Removal may not have finished'},
    forget:sortedText("The app forgets this copy. If the same files turn up again, they're found as a new book. Nothing in {sorted} is touched."),
    confirm:n=>n===1?'Remove this copy and 1 file':`Remove this copy and ${n.toLocaleString()} files`,
    tip:n=>sortedText(n===1?"Delete this copy's file. The audiobook in {sorted} stays. The app can't undo this.":`Delete this copy's ${n.toLocaleString()} files. The audiobook in {sorted} stays. The app can't undo this.`),
    partial:'The copy stays listed. The row offers to delete what is left.',
    partialStrip:(k,n,f)=>`Deleted ${k.toLocaleString()} of ${n.toLocaleString()} files. The copy stays listed with the ${f.toLocaleString()} that could not be deleted.`,
    lost:desktopMode()?NOT_CONFIRMED.copy:'Connection interrupted, so the removal may have gone through. Check the list before trying again.',unknown:'Removal did not finish. Check the list before trying again.',
    refusal:{...DELETE_REFUSAL,files_changed:"The folder doesn't match the list, so nothing was deleted. Press Remove this copy to see the current list.",refused:ASK_REFUSED.copy,
      sorted_missing:sortedText('The audiobook is not where the app put it in {sorted}. Nothing was deleted.'),sorted_changed:sortedText('The audiobook in {sorted} has changed since the app arranged it. Nothing was deleted.'),
      not_identical:'These files no longer match the ones the audiobook was arranged from. Nothing was deleted.'},done:'copy_removed'};
}
function deleteOffer(row){
  const ask=askOf(row);if(ask)return ask.delete && typeof ask.delete==='object'?ask.delete:null;
  const a=attentionOf(row);return a?.delete && typeof a.delete==='object' && row.creation?.job?.state==='Output needs attention'?a.delete:null;
}
// Remove this copy (ruling 25): only the server's typed proof offer; never with Delete book (a copy has no missing file).
function copyOffer(row){const ask=askOf(row);return ask?.copy && typeof ask.copy==='object' && ask.copy.kind==='verified_duplicate'?ask.copy:null;}
function deleteTip(offer,mode){return mode==='copy'?sortedText(ASK_TIPS.copy):Number(offer?.present)>0?ASK_TIPS.delete.files:ASK_TIPS.delete.none;}
function deleteRefusalText(refusal,mode='delete'){
  const code=refusal?.code,files=Array.isArray(refusal?.files)?refusal.files:[];
  if(code==='shared')return files.length===1?`"${files[0].path}" also belongs to "${files[0].other}". Nothing was deleted.`:`${files.length.toLocaleString()} of this book's files also belong to other books. Nothing was deleted.`;
  if(code==='sorted')return `A finished audiobook of this book is in ${outputName()}. Nothing was deleted.`;
  if(code==='offline')return `Can't reach ${typeof refusal.root==='string' && refusal.root?refusal.root:'the source drive'}. Nothing was deleted.`;
  // S6 (ruling 35's refusal texts): a cause with no line here is said in the engine's own words, never the bare refusal.
  return deleteText(mode).refusal[code] || (typeof refusal?.message==='string' && refusal.message.trim()) || ASK_REFUSED[mode==='copy'?'copy':'delete'];
}
// The row's own sentence, verbatim (Judy, section 4): a Missing files hint, or the first sentence of a Stopped hint; the
// copy's row hint (update spec 3.1).
function deleteReason(row,mode){
  if(mode==='copy')return sortedText(COPY_HINT);
  const text=askText(row)?.hint || attentionText(row)?.hint || '';return String(text).replace(/ Delete the book, then get a new copy\.$/,'');
}
function buildDeleteButton(row,buttons,mode='delete'){
  // Last in the row, after View metadata and the folder buttons, on a line of its own (Judy, section 3; update spec 3.2).
  const gap=node('span','','row-break');gap.setAttribute('aria-hidden','true');
  const button=node('button',ASK_LABELS[mode],'quiet row-retry danger');button.type='button';
  button.setAttribute('aria-label',ASK_LABELS[mode]+': '+(row.title_clue || row.review?.title || 'Book'));
  button.addEventListener('click',event=>{event?.stopPropagation?.();if(event?.repeat || button.getAttribute?.('aria-disabled')==='true' || button.disabled)return;deletePress(row.id);});
  button.addEventListener('keydown',event=>{event?.stopPropagation?.();if(event?.repeat)event.preventDefault?.();});  // a held Enter opens it once
  const cancel=mode==='delete'?queueCancelButton(row,'delete'):null;  // Cancel delete beside a queued face (Judy 1.3)
  buttons.append(gap,button,...(cancel?[cancel]:[]));deleteButtons.set(row.id,{row,button,gap,mode,cancel});updateDeleteButton(row.id);
}
function deleteMode(row,kind='delete'){
  if(ended || recoveryDisconnected && !desktopMode())return 'offline';
  if(deleteNotes.get(row.id)?.done || ['approve','convert','deleted','copy_removed'].includes(askDone.get(row.id)))return 'done';
  if(deletePending?.id===row.id)return 'pending';
  if(queueRunning(row,kind))return 'running';
  if(queuedFor(row,kind))return 'queued';
  // One dialog at a time: a press while another book's files are being checked opens its dialog right after (ruling 35).
  if(deleteNext===row.id)return 'next';
  if(deletePending || deleteDialog)return 'ready';
  if(queuedFor(row))return 'sibling';  // a Retry or Repair queued on this row: one queued action per row (N1)
  // Ruling 35: nothing else holds it; the confirm queues the delete behind what is happening (Judy 1.5).
  return pageBlocker() || queueRunning(row) || queuePresses.has(row.id)?'blocked':'ready';
}
function updateDeleteButton(id){
  const entry=deleteButtons.get(id);if(!entry)return;const {row,button,gap,mode}=entry,offer=mode==='copy'?copyOffer(row):deleteOffer(row),state=deleteMode(row,mode);
  const hidden=state==='done' || !offer && !['queued','running'].includes(state);
  const lost=hidden && !button.hidden && document.activeElement===button;button.hidden=hidden;gap.hidden=hidden;
  updateQueueCancel(entry.cancel,row,['delete','copy']);
  if(lost)(nextRowButton(button.parentElement,button) || $('filter')).focus?.({preventScroll:true});
  if(hidden)return;
  const item=queuedFor(row,mode),blocker=state==='blocked'?pageBlocker() || {kind:'operation',cause:'operation'}:null,word=mode==='copy'?'Remove this copy':'Delete';
  const label=state==='pending'?ASK_PENDING[mode][0]:state==='queued'?`${word} queued`:state==='running'?'Deleting…':state==='next'?ASK_PENDING[mode][0]:ASK_LABELS[mode];
  const title={offline:'Local server unavailable.',next:"Checking another book's files. This book's opens right after.",pending:sortedText(ASK_PENDING[mode][1]),ready:deleteTip(offer,mode),
    queued:`${word} is queued. Nothing is deleted until it runs. ${blockerSentence(queueBlocker(item)).text}`,running:"Deleting can't be stopped.",
    blocked:mode==='copy'?`Remove this copy. ${blocker?blockerSentence(blocker).running:''}, so the removal is queued after you confirm.`:`Delete this book. ${blocker?blockerSentence(blocker).running:''}, so the delete is queued after you confirm.`,
    sibling:queuedFor(row)?.action==='repair'?QUEUE_SIBLING_REPAIR:QUEUE_SIBLING_RETRY}[state];
  if(button.textContent!==label)button.textContent=label;if(button.title!==title)button.title=title;
  button.setAttribute('aria-label',(state==='queued'?'Delete queued':state==='running'?'Deleting':ASK_LABELS[mode])+': '+queueTitle(row));
  if(state==='ready' || state==='blocked')button.removeAttribute('aria-disabled');else button.setAttribute('aria-disabled','true');
}
function updateDeleteButtons(){for(const id of deleteButtons.keys())updateDeleteButton(id);}
async function deletePress(id){
  const entry=deleteButtons.get(id);if(!entry || !['ready','blocked'].includes(deleteMode(entry.row,entry.mode)))return;
  if(deletePending || deleteDialog){deleteNext=id;controls();return;}  // ruling 35: never dropped; it opens after the current one
  const row=entry.row,mode=entry.mode;deletePending={id};deleteNotes.delete(id);askResults.delete(id);dropQueueNote(id);controls();
  let preview=null;
  // Delete book asks with queue: true, so a blocker comes back as 'blocked' with the list, not as a busy refusal (Judy 1.5).
  // Remove this copy proves the copy and the audiobook now (both hashed in full): it waits as long as Approve (N19).
  try{preview=await request('/api/candidate/delete-preview',{library:'Audiobooks',id,revision:row.revision,...(mode==='copy'?{mode:'copy'}:{queue:true})},mode==='copy'?APPROVE_TIMEOUT:PRESS_TIMEOUT);}
  catch(error){deleteNotes.set(id,{text:error.httpStatus?serverSentence(error,ASK_REFUSED[mode]).replace(/Nothing was changed\.$/,'Nothing was deleted.'):lostLine(),warn:true});if(!error.httpStatus)refreshFailed(error);}
  finally{deletePending=null;}
  if(preview)openDeleteDialog(row,preview,mode);
  controls();
  if(!deleteDialog)deleteNextPress();
}
function deleteCount(n){return n===1?'1 file':n.toLocaleString()+' files';}
function deleteLines(list,lines){$('delete-dialog-list').replaceChildren(...lines);$('delete-dialog-list').hidden=!lines.length;}
// The list (update spec 2.2): audio, other files, working files, then folders, each under its subhead and sorted by path;
// with audio files only it is exactly as before (no subheads).
function deleteListing(d){
  const kindOf=file=>['audio','other','working'].includes(file.kind)?file.kind:'audio';
  const plain=d.files.every(file=>kindOf(file)==='audio') && !d.folders.length,lines=[];
  if(plain)lines.push(...d.paths.map(path=>node('p',path)));
  else{
    for(const [kind,label] of [['audio','Audio files'],['other',"Other files in this book's folder"],['working',"The app's working files"]]){
      const paths=d.files.filter(file=>kindOf(file)===kind).map(file=>file.path).sort();
      if(paths.length)lines.push(node('p',`${label} (${paths.length.toLocaleString()})`,'delete-group'),...paths.map(path=>node('p',path)));
    }
    if(d.folders.length)lines.push(node('p',`Folders left empty are removed (${d.folders.length.toLocaleString()})`,'delete-group'),...[...d.folders].sort().map(path=>node('p',path)));
  }
  $('delete-dialog-list').setAttribute('aria-label',d.folders.length?'Files and folders to delete':'Files to delete');
  deleteLines(null,lines);
}
function showDeleteState(kind,data={}){
  const d=deleteDialog;if(!d)return;d.state=kind;const n=d.n,row=d.row,t=deleteText(d.mode);
  const ask=askOf(row),book=row.review?.title || (ask?askProposal(ask,'title'):'') || row.title_clue || '',author=row.review?.canonical_author || (ask?askProposal(ask,'author'):'') || (row.artists || [])[0] || '';
  setText('delete-dialog-title',t.titles[kind]);
  const confirm=$('delete-confirm'),cancel=$('delete-cancel'),close=$('delete-close');
  const asking=kind==='confirm' || kind==='deleting' || kind==='queuing';
  for(const id of ['delete-dialog-book','delete-dialog-reason','delete-dialog-forget'])$(id).hidden=!asking;
  // The Sorted block only beside a proof made in this preview; the last-copy line only for Delete book; the stay line when k > 0.
  $('delete-dialog-sorted').hidden=!asking || !d.sorted;$('delete-dialog-last').hidden=!asking || !d.last;$('delete-dialog-folder').hidden=!asking || !d.stay;
  confirm.hidden=!asking;cancel.hidden=!asking;close.hidden=asking;
  // The blocked variant (Judy 1.5): what it waits for, "when it runs", and the re-check line; no new control.
  const blocked=asking && d.blocked?d.blocked:null;$('delete-dialog-blocked').hidden=!blocked;$('delete-dialog-recheck').hidden=!blocked;
  if(asking){
    setText('delete-dialog-book',author?`${book} — ${author}`:book);setText('delete-dialog-reason',deleteReason(row,d.mode));
    if(d.sorted){
      const at=new Date(d.sorted.verified_at),clock=askClock(Number.isNaN(at.getTime())?new Date():at);
      setText('delete-dialog-sorted-title',`Stays in ${outputName()}`);setText('delete-dialog-sorted-path',d.sorted.path);
      setText('delete-dialog-sorted-facts',`${sizeText(Number(d.sorted.size) || 0)}. Verified ${clock}: the file is there and unchanged since the app arranged it.`);
    }
    setText('delete-dialog-last',d.last==='all'?"The originals are already gone. The app's working files are the last copy of this book's audio.":"Some originals are already gone. The app's working files hold the last copy of that audio.");
    const when=blocked?' when it runs':'';
    setText('delete-dialog-files',n===0?'No files will be deleted from your disk.':n===1?`This file (${sizeText(d.bytes)}) will be deleted from your disk${when}. The app can't undo this.`:`These ${n.toLocaleString()} files (${sizeText(d.bytes)}) will be deleted from your disk${when}. The app can't undo this.`);
    if(blocked){setText('delete-dialog-blocked',`${blockerSentence(blocked).running}, so this delete waits its turn.`);setText('delete-dialog-recheck',n===0?'The app checks this book again first. If it differs, nothing is deleted.':'The app checks this book and these files again first. If anything differs, nothing is deleted.');}
    setText('delete-dialog-folder',d.stay===1?"1 other item stays where it is. It belongs to another book, or the app can't tell whose it is.":`${d.stay.toLocaleString()} other items stay where they are. They belong to other books, or the app can't tell whose they are.`);
    setText('delete-dialog-forget',t.forget);
    deleteListing(d);
    setText('delete-confirm',kind==='deleting'?'Deleting...':kind==='queuing'?'Queuing…':blocked?(n===0?'Queue delete':`Queue delete of ${deleteCount(n)}`):t.confirm(n));
    confirm.title=blocked?(n===0?'Queue removing this book from the app. No files are touched.':`Queue this delete. ${blockerSentence(blocked).text} The app checks the book and files again first. The app can't undo it.`):t.tip(n);
    if((kind==='deleting' || kind==='queuing') && !Number.isFinite(d.at))d.at=Date.now();
    deleteStatusLine();
    if(kind==='deleting'){confirm.setAttribute('aria-disabled','true');cancel.setAttribute('aria-disabled','true');cancel.title="Deleting can't be stopped.";}
    else if(kind==='queuing'){confirm.setAttribute('aria-disabled','true');cancel.setAttribute('aria-disabled','true');cancel.title="Queuing can't be stopped.";}
    else{confirm.removeAttribute('aria-disabled');cancel.removeAttribute('aria-disabled');cancel.title='Close without deleting anything.';}
    return;
  }
  setText('delete-dialog-status','');$('delete-dialog-list').setAttribute('aria-label','Files to delete');$('delete-dialog-blocked').hidden=true;$('delete-dialog-recheck').hidden=true;
  if(kind==='refused'){
    setText('delete-dialog-files',data.line || ASK_REFUSED[d.mode]);
    const shared=Array.isArray(data.files) && data.files.length>1?data.files:[];
    deleteLines(shared,shared.flatMap(file=>[node('p',file.path),node('p',`Also in "${file.other}"`,'delete-cause')]));
  }else if(kind==='partial'){
    const failed=data.failed || [],k=Number(data.deleted) || 0;
    setText('delete-dialog-files',`Deleted ${k.toLocaleString()} of ${n.toLocaleString()} files. ${failed.length.toLocaleString()} could not be deleted:`);
    deleteLines(failed,failed.flatMap(item=>[node('p',String(item.path || '')),node('p',DELETE_CAUSE[item.cause] || DELETE_CAUSE.other,'delete-cause')]));
    setText('delete-dialog-status',t.partial);
  }else{setText('delete-dialog-files',data.line || t.unknown);deleteLines([],[]);}
}
// The Deleting and Queuing status lines, with the ladder of 4.3 (4.4).
function deleteStatusLine(now=Date.now()){
  const d=deleteDialog;if(!d)return;const n=d.n;
  const base=d.state==='deleting'?(n===0?'Removing this book...':n===1?'Deleting 1 file...':`Deleting ${n.toLocaleString()} files...`):d.state==='queuing'?'Queuing this delete…':'';
  setText('delete-dialog-status',base?ladderNote(base,d.at,now):'');
}
function openDeleteDialog(row,preview,mode='delete'){
  const files=Array.isArray(preview?.files)?preview.files.filter(file=>typeof file?.path==='string'):[];
  const folders=Array.isArray(preview?.folders)?preview.folders.filter(folder=>typeof folder==='string'):[];
  const sorted=preview?.sorted && typeof preview.sorted==='object' && typeof preview.sorted.path==='string'?preview.sorted:null;
  deleteDialog={id:row.id,row,mode,files,paths:files.map(file=>file.path),folders,n:files.length,bytes:Number(preview?.bytes) || 0,
    last:mode==='delete' && ['all','some'].includes(preview?.last_copy)?preview.last_copy:null,stay:Math.max(0,Math.floor(Number(preview?.stay?.items) || 0)),sorted,state:'confirm',
    blocked:mode==='delete' && typeof preview?.blocked?.kind==='string'?preview.blocked:null};  // what a queued delete waits for (Judy 1.5): the blocker object (0.30.0)
  // Remove this copy is offered only beside a proof made now: without one the dialog opens refused, never confirmable.
  const refusal=preview?.refusal || (mode==='copy' && !sorted?{code:'refused'}:null);
  if(refusal){const line=deleteRefusalText(refusal,mode);showDeleteState('refused',{line,files:refusal.files});deleteNotes.set(row.id,{text:line,warn:true});}
  else showDeleteState('confirm');
  $('delete-dialog').showModal?.();
  (refusal?$('delete-close'):$('delete-cancel')).focus?.();  // Cancel has focus: the Enter that opened it confirms nothing
}
function closeDeleteDialog(returnFocus=true){
  if(!deleteDialog)return;const id=deleteDialog.id;deleteDialog=null;$('delete-dialog').close?.();controls();
  if(deleteNext){deleteNextPress();return;}
  if(!returnFocus)return;
  const button=deleteButtons.get(id)?.button;
  if(button && !button.hidden)button.focus?.({preventScroll:true});else $('filter').focus?.({preventScroll:true});
}
// The success strip (update spec 2.3 and 3.4): files, then folders removed, then folders that stayed.
function deleteStrip(mode,k,bytes,folders){
  const size=sizeText(bytes),m=Math.max(0,Number(folders?.removed) || 0),s=Math.max(0,Number(folders?.stayed) || 0);
  const what=mode==='copy'?'Removed 1 copy':'Deleted 1 book',files=k===1?`1 file (${size})`:`${k.toLocaleString()} files (${size})`;
  let line=m?`${what}, ${files} and ${m===1?'1 folder':m.toLocaleString()+' folders'}.`:mode!=='copy' && k===0?'Deleted 1 book. No files were left on disk.':`${what} and ${files}.`;
  if(s)line+=s===1?' 1 folder stayed.':` ${s.toLocaleString()} folders stayed.`;
  return line;
}
async function deleteConfirm(event){
  const d=deleteDialog;
  if(event?.repeat || !d || d.state!=='confirm' || $('delete-confirm').getAttribute?.('aria-disabled')==='true')return;
  const t=deleteText(d.mode);
  showDeleteState(d.blocked?'queuing':'deleting');controls();
  let result=null;
  // Delete book confirms with queue: true: the answer decides (Judy 1.5), the result if it ran, or "queued".
  // Ruling 35: Remove this copy confirms with queue: true too.
  try{result=await request('/api/candidate/delete',{library:'Audiobooks',id:d.id,revision:d.row.revision,paths:d.paths,folders:d.folders,...(d.mode==='copy'?{mode:'copy'}:{}),queue:true,title:queueTitle(d.row)},APPROVE_TIMEOUT);}
  catch(error){
    if(error.httpStatus===409 && typeof error.body?.code==='string'){const line=deleteRefusalText(error.body,d.mode);showDeleteState('refused',{line,files:error.body.files});deleteNotes.set(d.id,{text:line,warn:true});}
    else{const line=error.httpStatus?t.unknown:t.lost;showDeleteState('unknown',{line});deleteNotes.set(d.id,{text:line,warn:true});if(!error.httpStatus)refreshFailed(error);}
    $('delete-close').focus?.();controls();return;
  }
  if(result?.queued===true){
    // Queued: the dialog closes, focus goes to the row's "Delete queued" face, the announcer says so (Judy 1.5).
    const row=d.row;closeDeleteDialog(false);queueAccepted(row,d.mode==='copy'?'copy':'delete',{...result,n:d.n});controls();
    const face=()=>{const button=deleteButtons.get(row.id)?.button;(button && !button.hidden?button:$('filter')).focus?.({preventScroll:true});};
    face();const handed=document.activeElement;
    // The list is read again, which rebuilds the row: focus follows the queued face unless it has moved meanwhile.
    if(!ended){lastKey=null;await refresh(true).catch(()=>{});if(document.activeElement===handed || !document.activeElement || document.activeElement===document.body)face();}
    return;
  }
  const failed=Array.isArray(result?.failed)?result.failed:[],k=Number(result?.deleted) || 0;
  if(result?.forgotten===true && !failed.length){
    deleteNotes.set(d.id,{text:ASK_DONE[t.done][1],warn:false,done:true});if(askRows.has(d.id))askDone.set(d.id,t.done);
    closeDeleteDialog(false);
    askNote(deleteStrip(d.mode,k,Number(result.bytes) || 0,result.folders));
    // Futaba's 0.22.0 QA, m-10: the forced re-read (the row leaves at the answer) replaces every row, the control askLeave
    // had just focused too, so focus fell to the page. After it, the next row is found again (else the Status filter),
    // unless focus has moved meanwhile.
    const index=rows.findIndex(item=>item.id===d.id),next=rows.slice(index+1).find(item=>item.id!==d.id && !askDone.has(item.id))?.id;
    askLeave({row:d.row});controls();const handed=document.activeElement;
    // 0.22.1 (m-10 on Stopped rows, about one press in three): a later re-render, after this hand-off, replaced the focused
    // button again. For a few seconds every rebuild of the list that drops focus hands it on once more (renderRows).
    focusPlan={next,until:Date.now()+5000};
    // Judy 0.22.2 section 5 (Sigma Force 9): the row leaves in this render, with its counts, and no list read before the
    // answer can bring it back.
    forgetDeleted(d.row);
    refresh(true).catch(()=>{}).then(()=>{if(document.activeElement===handed || !document.activeElement || document.activeElement===document.body)leaveTo(next);});return;
  }
  if(failed.length){
    const f=failed.length;showDeleteState('partial',{deleted:k,failed});
    deleteNotes.set(d.id,{text:`Deleted ${k.toLocaleString()} of ${d.n.toLocaleString()} files. ${f===1?'1 is':f.toLocaleString()} still on disk.`,warn:true});
    askNote(t.partialStrip(k,d.n,f));
  }else{showDeleteState('unknown',{line:t.unknown});deleteNotes.set(d.id,{text:t.unknown,warn:true});}
  $('delete-close').focus?.();controls();
}
// Judy 0.22.2 section 5 (Sergei 2026-10-26, Sigma Force 9 "All files missing"): after "Deleted. The book is gone from the
// app." the row was still listed. A list or status answer computed before the delete (a poll already on its way, the
// engine's shared answer) repainted it with its settled line, and the rebuild kept the row while it held focus. The
// deleted book leaves the rows and its chip's count at once, and every list or status answer sent before the delete is
// kept from bringing it back; a list answer sent after it, and without it, ends the guard.
const deletedBooks=new Map();  // id -> {at, chip}
function chipOf(row){const ask=askOf(row);if(ask)return NEEDS_KEYS.includes(ask.kind)?ask.kind:'other';return attentionOf(row)?.group || null;}
function forgetDeleted(row){
  if(!row?.id)return;
  const chip=chipOf(row);deletedBooks.set(row.id,{at:Date.now(),chip});
  const before=rows.length;rows=rows.filter(item=>item.id!==row.id);if(rows.length<before)totalRows=Math.max(0,totalRows-1);
  const counts=state?.audiobook_jobs?.attention_counts;if(counts && chip && Number.isInteger(counts[chip]) && counts[chip]>0)counts[chip]--;
  askRows.delete(row.id);askDone.delete(row.id);deleteButtons.delete(row.id);
  if(selectedPath===row.path){selectedPath=null;selectedRow=null;}
  renderRows(true);renderAttentionGroups();if(partReady('jobs'))renderJobs();
}
// A list answer: rows of deleted books leave it; sentAt is when its request was sent.
function withoutDeleted(list,sentAt){
  let kept=list;
  for(const [id,entry] of deletedBooks){
    if(kept.some(item=>item.id===id)){kept=kept.filter(item=>item.id!==id);totalRows=Math.max(0,totalRows-1);}
    else if(sentAt>=entry.at)deletedBooks.delete(id);
  }
  return kept;
}
// 0.29.0 item 3 (Judy section 3): "Needs attention · N" and the chip drop when the row leaves the page, never before.
function leavingCounts(value){
  const counts=value?.audiobook_jobs?.attention_counts;if(!counts)return;
  for(const row of leavingRows.values())if(row.leaving==='name_free' && Number.isInteger(counts.name_taken))counts.name_taken++;
}
// A status answer sent before a delete still counts the deleted book in its chip.
function deletedCounts(value,sentAt){
  const counts=value?.audiobook_jobs?.attention_counts;if(!counts)return;
  for(const entry of deletedBooks.values())if(sentAt<entry.at && entry.chip && Number.isInteger(counts[entry.chip]) && counts[entry.chip]>0)counts[entry.chip]--;
}
$('delete-confirm').addEventListener('click',deleteConfirm);
$('delete-cancel').addEventListener('click',event=>{if(event?.repeat || deleteDialog?.state==='deleting')return;closeDeleteDialog();});
$('delete-close').addEventListener('click',event=>{if(event?.repeat)return;closeDeleteDialog();});
$('delete-dialog').addEventListener('cancel',event=>{event?.preventDefault?.();if(deleteDialog?.state==='deleting')return;closeDeleteDialog();});
// No form and no default button: Enter in the body or the file list does nothing; only a focused button acts on it.
$('delete-dialog').addEventListener('keydown',event=>{if(event?.key==='Enter' && !['delete-cancel','delete-close','delete-confirm'].includes(event.target?.id))event.preventDefault?.();});
// Change order / Choose files (0.22.0 review B4): select the row, open Manual review and move focus to its included-files
// heading, where Include, Move up / Move down and Save track review already are. Approve then uses what he saved.
function openTrackReview(entry){
  const row=entry.row;select(row,selectedPath!==row.path);
  if($('manual-review'))$('manual-review').open=true;
  const heading=$('member-count');heading?.scrollIntoView?.({block:'start',behavior:'auto'});heading?.focus?.({preventScroll:true});
}
// The queue action each row button sends (ruling 35: every press is accepted, queued when something else is happening).
const ASK_QUEUE={approve:'approve',convert:'convert',separate:'separate',scan:'scan_again',remove:'dismiss'};
const ASK_QUEUE_ACTIONS=Object.values(ASK_QUEUE);
// A press's outcome on its row, whether it ran in its own request or later from the queue (outcome.answer).
function askSettled(entry,kind,result,values,preserveDraft=false){
  const row=entry?.row,id=row?.id ?? entry?.id,ask=row?askOf(row):null;
  if(kind==='approve' || kind==='convert'){
    if(result?.durable){const text=decisionLine({body:{action:'approve'},title:decisionName(row || {title_clue:entry?.title})},result.decision)+(result.code==='series_needed'&&result.message?' '+result.message:'')+(preserveDraft?' Your newer edits are not saved yet.':'');askResults.set(id,{text,warn:result.decision.state==='needs_review'});askNote(text);if(!preserveDraft && result.decision.state==='applied' && (result.job_id || result.approved===true)){askDone.set(id,kind);askDrafts.delete(id);selectedBooks.delete(id);namesDropped(id);}return;}
    if(result?.saved===true && result?.code==='series_needed'){askResults.set(id,{text:result.message,warn:false,code:result.code});queueAnnounce(`${row?askName(row):entry?.title || 'Book'}: ${result.message}`);return;}
    askDone.set(id,kind);askDrafts.delete(id);selectedBooks.delete(id);namesDropped(id);
    if(['Paused','paused'].includes(state?.audiobook_jobs?.state) && !values?.choice){
      askNote('Approved. Press Resume audiobook jobs to start conversion.');
      if(row)watchLeaving(row,'Approved '+askName(row)+'.',result);
      return;
    }
    const settled=Math.max(1,Number(ask?.same_author?.count) || 1);
    askNote(values?.choice?`Remembered. ${plural(settled,'book continues','books continue')}.`:kind==='convert'?'Approved 1 book without its missing files. Track it under Queued / creating.':'Approved 1 book. Track it under Queued / creating.');
    if(row)watchLeaving(row,`Approved ${askName(row)}.`,result);
    return;
  }
  if(kind==='separate'){
    const kept=Number(result?.kept) || (row?.members || []).length;
    askDone.set(id,'separate');askDrafts.delete(id);selectedBooks.delete(id);
    askNote(`Kept as ${kept.toLocaleString()} separate books. Each is checked again.`);return;
  }
  if(kind==='scan' && ask && holdKind(ask)){
    // A hold row: "Checked 14:32. No change." on the row, or the book leaves and is checked again (B4).
    if(result?.changed===true){const later=result.scan_later===true;askDone.set(id,later?'later':'changed');askNote(ASK_DONE[later?'later':'changed'][1]);}
    else if(result?.found===true)askChecked.set(id,askClock(new Date()));
    else askResults.set(id,{text:ASK_REFUSED.scan});
    return;
  }
  // A missing part (QA M-2): a new file beside the book is "changed" (its folder's source is scanned), never "found".
  if(kind==='scan' && result?.found!==true && result?.changed===true){const later=result.scan_later===true;askDone.set(id,later?'later':'changed');askNote(ASK_DONE[later?'later':'changed'][1]);return;}
  if(kind==='scan' && result?.found!==true){askChecked.set(id,askClock(new Date()));return;}
  askDone.set(id,kind==='scan'?'found':'removed');askNote(kind==='scan'?'Files found. The book is checked again.':'Removed 1 book from the list. No files were touched.');
}
async function askPress(entry,kind){
  const row=entry.row,id=row.id,button=(entry.buttons || []).find(item=>item.kind===kind)?.button;
  if(!button || button.disabled || button.getAttribute?.('aria-disabled')==='true' || askDone.has(id))return;
  if(kind==='order' || kind==='choose')return openTrackReview(entry);
  if(askPendings.has(id))return;  // this row's press is on its way; another row's never holds this one (ruling 35)
  const values=kind==='approve' || kind==='convert'?askValues(row):null;
  // Futaba's 0.22.0 QA, m-11: a Delete book note (a partial delete) took the hint over, so a later Scan again showed no
  // result line. A new press on the row replaces it, as it does an earlier refusal.
  const approval=kind==='approve' || kind==='convert';
  const press={id,kind,at:Date.now(),snapshot:approval?decisionPacked({values,names:namesFor(row)}):null};
  askPendings.set(id,press);askResults.delete(id);deleteNotes.delete(id);dropQueueNote(id);controls();
  try{
    let result;
    if(values){
      // The "Goes to" line shown travels with the press: a different destination now is refused (Senua's 0.22.0 review, m1).
      // Acceptance records the exact current choices; later job admission remains separate.
      const shown=askDestination(row)?.path,names=namesFor(row);
      result=await bookDecision(row,'approve',{title:values.title ?? null,author:values.author ?? null,names:names || null,without_missing:kind==='convert',choice:values.choice || null,path:shown || null});
    }else{
      const route=kind==='separate'?'/api/candidate/keep-separate':kind==='scan'?'/api/candidate/scan-again':'/api/candidate/dismiss';
      result=await request(route,{library:'Audiobooks',id,revision:row.revision,queue:true,title:askName(row)},kind==='scan'?120000:PRESS_TIMEOUT);
    }
    if(result?.queued===true)queueAccepted(row,ASK_QUEUE[kind],result);
    else askSettled(entry,kind,result,values,approval && (press.snapshot!==decisionPacked({values:askValues(row),names:namesFor(row)}) || !sameDecisionRow(rows.find(item=>item.id===id),row)));
  }catch(error){
    if(approval)askResults.set(id,{text:error.decisionUnknown?error.message:'Approval not saved: '+(error.httpStatus?askErrorText(error,kind,row):error.message),code:error.body?.code || '',warn:true});
    else askResults.set(id,{text:askErrorText(error,kind,row),code:error.body?.code || ''});
    // A gate refused it (for example Name taken, or the destination moved): the row shows the current Goes to line, with
    // his typed values kept.
    if(['name_taken','same_name','changed','moved'].includes(error.body?.code)){askDraft(id).previewKey=null;askPreview(entry,0);}
    if(error.body?.code==='same_name')askSharedRefresh(id);  // 0.31.0 (4.2): a clash that appeared only at the press
    if(error.body?.code==='changed')lastKey=null;  // ruling 75a: the row on screen is old; the list is read again at once
    if(!error.httpStatus && !approval)refreshFailed(error);
  }finally{if(!press.unconfirmed)askPendings.delete(id);}
  // Read before the buttons update: a focused button that becomes disabled drops focus to the page.
  const inRow=!!entry.cell.parentElement?.contains?.(document.activeElement);
  batchCounts();
  if(askDone.has(id) && inRow)askLeave(entry);
}
// Bulk "Approve as is (N)" (section 5): only in Title or author and Author unclear, selected rows only, never a row with
// typed text, an inert Approve, a reader as the author (ruling 14) or an odd-name question (0.22.1: each is approved on
// its own row, so a bad name is never filed unseen), always confirmed in a dialog.
function bulkChip(){return attentionSelection() && (attentionGroup==='title_author' || attentionGroup==='author_unclear');}
function stillChecking(){const n=state?.audiobook_jobs?.todo_still_checking;return Number.isInteger(n) && n>0?n:0;}
// Every "Needs your answer" chip: Retry selected hides there (0.22.0 review B3); bulk Approve stays only in bulkChip().
function needsChip(){return attentionSelection() && NEEDS_KEYS.includes(attentionGroup);}
// An odd-name question (the engine's odd_name flag: a bitrate, series or Latin letters in the title, underscores or two
// people in the author). Never in Select all or bulk Approve as is (Judy 11.4, item 2; Jane for Sergei 2026-10-26).
function oddName(row){return askOf(row)?.odd_name===true;}
// What Select all takes: every candidate row but an odd-name question.
function pageSelectable(){return rows.filter(row=>row.kind==='candidate' && !oddName(row));}
function readerRisk(row){const ask=askOf(row),author=askProposal(ask,'author');return ask.kind==='author_unclear' && (!author || ask.why==='reader' || (ask.candidates || []).some(c=>c?.name===author && c.reader_count>0));}
function approveSelectable(){
  if(!bulkChip())return {items:[],selected:0};
  const selected=rows.filter(row=>row.kind==='candidate' && selectedBooks.has(row.id));
  const items=selected.filter(row=>{const ask=askOf(row);return ask && ask.kind===attentionGroup && !oddName(row) && !askDone.has(row.id) && !askPendings.has(row.id) && !namesOpen(row.id) && !deleteQueued(row) && !askInert(row) && !Object.keys(askValues(row)).length && !(inlineNames(row) && ['series','number'].some(field=>typeof askDrafts.get(row.id)?.[field]==='string')) && !readerRisk(row) && !!askDestination(row)?.path;});
  return {items,selected:selected.length};
}
function renderApproveSelected(){
  const button=$('approve-selected');if(!button)return;const shown=bulkChip();button.hidden=!shown;if(!shown)return;
  const count=approveSelectable().items.length,label=`Approve as is (${count.toLocaleString()})`;if(button.textContent!==label)button.textContent=label;
  button.title=count?'Approve the selected books with the names shown. Each is converted if needed, renamed and moved to Audiobooks Sorted.':'Select books that can be approved as is.';
  button.disabled=!count || ended || recoveryDisconnected || askBulk || !!approveConfirm;  // ruling 35: other presses never hold it
}
function openApproveDialog(){
  const {items,selected}=approveSelectable();if(!items.length || approveConfirm)return;
  approveConfirm={items,paths:new Map(items.map(row=>[row.id,askDestination(row)?.path]))};const n=items.length,left=selected-n;
  setText('approve-dialog-title',`Approve ${plural(n,'book','books')} as is?`);
  $('approve-dialog-list').replaceChildren(...items.map(row=>{const dest=askDestination(row),line=node('p',shownPath(dest.path));line.title=dest.absolute || '';return line;}));
  setText('approve-dialog-left',left>0?`${plural(left,'selected book is','selected books are')} left out. ${left===1?'It needs':'They need'} a different action.`:'');$('approve-dialog-left').hidden=!(left>0);
  setText('approve-confirm',`Approve ${plural(n,'book','books')}`);$('approve-confirm').title=`Approve these ${plural(n,'book','books')}.`;$('approve-confirm').removeAttribute('aria-disabled');
  $('approve-dialog').showModal?.();$('approve-cancel').focus?.();controls();
}
function closeApproveDialog(){if(!approveConfirm)return;approveConfirm=null;$('approve-dialog').close?.();controls();$('approve-selected').focus?.({preventScroll:true});}
async function runApproveSelected(){
  const confirm=approveConfirm,button=$('approve-confirm');if(!confirm || button.getAttribute?.('aria-disabled')==='true' || askBulk)return;
  button.setAttribute('aria-disabled','true');approveConfirm=null;$('approve-dialog').close?.();
  const items=confirm.items,n=items.length;let approved=0;askBulk=true;askNote(`Approving ${plural(n,'book','books')}.`);
  pageRun={kind:'approve_selected',done:0,total:n,started:Date.now()};controls();  // 0.30.0: its row (A9), counted by this page
  for(const row of items){
    if(ended || recoveryDisconnected)break;
    askPendings.set(row.id,{id:row.id,kind:'approve',at:Date.now()});updateAskRows();
    const draft=decisionPacked({ask:askDrafts.get(row.id) || {},names:namesState.get(row.id)?.draft || {}});
    const shown=confirm.paths?.get(row.id);  // the path the dialog listed (m1)
    // Each book gets its own durable receipt before later work admission.
    try{const answer=await bookDecision(row,'approve',{title:null,author:null,names:null,without_missing:false,choice:null,path:shown || null});
      askSettled(askRows.get(row.id) || {row},'approve',answer,{},draft!==decisionPacked({ask:askDrafts.get(row.id) || {},names:namesState.get(row.id)?.draft || {}}) || !sameDecisionRow(rows.find(item=>item.id===row.id),row));selectedBooks.delete(row.id);approved++;}
    catch(error){askResults.set(row.id,{text:error.decisionUnknown?error.message:'Approval not saved: '+(error.httpStatus?askErrorText(error,'approve',row):error.message),warn:true});const entry=askRows.get(row.id);if(['name_taken','same_name','changed','moved'].includes(error.body?.code) && entry){askDraft(row.id).previewKey=null;askPreview(entry,0);}if(error.body?.code==='same_name')askSharedRefresh(row.id);}
    finally{askPendings.delete(row.id);if(pageRun?.kind==='approve_selected')pageRun.done++;}
  }
  askBulk=false;pageRun=null;
  // Count only acknowledged durable decisions, independently of later jobs.
  askNote(`Approval saved for ${approved.toLocaleString()} of ${n.toLocaleString()} books.`+(approved<n?' Other decisions remain listed with their reasons.':''));
  batchCounts();$('group-'+attentionGroup).focus?.({preventScroll:true});
}
$('approve-selected').addEventListener('click',()=>{if($('approve-selected').disabled)return;openApproveDialog();});
$('approve-cancel').addEventListener('click',()=>closeApproveDialog());
$('approve-confirm').addEventListener('click',()=>runApproveSelected());
$('approve-dialog').addEventListener('cancel',event=>{event.preventDefault?.();closeApproveDialog();});
// ---------------------------------------------------------------- Join into one book (0.30.0 item D; Judy's 0.30.0 spec, section 8)
// Sergei selects the rows of the wrongly split parts («Впусти меня») and records them as one book. The engine settles the
// order, title, author and refusals (POST /api/candidate/join-preview); the join itself is always queued (action 'join'),
// waits for a part that converts now, and does everything in one transaction or nothing. Answer 8: the joined book stays
// a candidate for him to approve. Every sentence here is Judy's (section 8), except the ones her spec has none for.
function joinSelection(){
  // Selection across pages counts (8.1): every ticked book; the ones on this page in their list order first.
  const shown=rows.filter(row=>row.kind==='candidate' && selectedBooks.has(row.id)).map(row=>row.id),ids=[...selectedBooks.keys()];
  return [...shown,...ids.filter(id=>!shown.includes(id))].map(id=>{const row=rows.find(item=>item.kind==='candidate' && item.id===id) || null;return {id,revision:row?row.revision:selectedBooks.get(id),row};});
}
function renderJoinSelected(){
  const button=$('join-selected');if(!button)return;
  const items=view==='candidates'?joinSelection():[],n=items.length;
  button.hidden=!n;if(!n)return;  // shows as soon as one row is selected, so he can find it (8.1)
  const label=`Join into one book (${n.toLocaleString()})`;if(button.textContent!==label)button.textContent=label;
  const finished=items.find(item=>rowFinished(item.row));
  const tip=n<2?'Select at least 2 books to join them.':finished?`«${askName(finished.row)}» is already a finished audiobook. Join books that are not converted yet.`
    :'Join the selected books into one audiobook. You choose the order, title and author first. Nothing is converted yet.';
  if(button.title!==tip)button.title=tip;
  const off=n<2 || !!finished || ended || recoveryDisconnected || !!joinDialog;
  button.disabled=off;if(off)button.setAttribute('aria-disabled','true');else button.removeAttribute('aria-disabled');
}
const JOIN_REFUSALS={finished:t=>`«${t}» is already a finished audiobook. Join books that are not converted yet.`,changed:t=>`«${t}» changed. Select it again.`,
  gone:t=>`«${t}» is no longer listed.`,queued:t=>`«${t}» already has a queued action. Cancel it first.`,manual:t=>`«${t}» is a Manual Conversion draft. It can't be joined.`,
  root:t=>`«${t}» is in another library folder. Join books from one library folder.`};
function joinRefusal(refusal){return (JOIN_REFUSALS[refusal?.cause] || (t=>`«${t}» can't be joined.`))(refusal?.title || 'Book');}
function joinTime(seconds){return clockText(Number(seconds) || 0,true);}
function joinWord(part){return part.has_repair_request?'Repair asked':part.has_failed_job?'Failed':part.has_queued_job?'Queued':part.has_approval?'Approved':'';}
function joinNumbers(list){return list.length===1?`part ${list[0]} is`:`parts ${list.slice(0,-1).join(', ')} and ${list.at(-1)} are`;}
// 8.3: the order basis, strongest first; a move makes it his.
function joinOrderLine(dialog){
  const order=dialog.preview?.order,n=dialog.parts.length;if(!order)return {text:'',warn:false};
  if(dialog.moved)return {text:'Order set by you.',warn:false};
  if(order.basis==='album_tracks'){
    if(Number.isInteger(order.duplicate))return {text:`Two parts claim track ${order.duplicate}. Check the order.`,warn:true};
    if(Array.isArray(order.missing) && order.missing.length)return {text:`Order from the album track numbers. The album has ${order.total} parts; ${joinNumbers(order.missing)} not selected.`,warn:false};
    if(Number.isInteger(order.total))return {text:`Order from the album track numbers: ${order.first}/${order.total} to ${order.last}/${order.total}.`+(order.total===n?` All ${n} parts are here.`:''),warn:false};
    return {text:'Order from the album track numbers.',warn:false};
  }
  if(order.basis==='file_names')return {text:'Order from the file names. Check it.',warn:false};
  return {text:'No order evidence. The parts are in file-name order. Check it.',warn:false};
}
// 8.5: one line per effect whose count is above zero.
function joinEffectLines(dialog){
  const effects=dialog.preview?.effects || {},lines=[],count=key=>Number(effects[key]) || 0;
  if(count('queued'))lines.push(count('queued')===1?'1 queued conversion is taken off the queue.':`${count('queued')} queued conversions are taken off the queue.`);
  if(count('requests')){
    const fresh=dialog.parts.some(part=>part.request_kind==='fresh_conversion');
    const kind=dialog.parts.find(part=>part.has_repair_request)?.request_kind==='retry'?'Retry':'Repair';
    lines.push(fresh?`${plural(count('requests'),'queued conversion request','queued conversion requests')} cancelled.`:
      (count('requests')===1?`1 ${kind} request is cancelled.`:`${count('requests')} Retry or Repair requests are cancelled.`)+' The conversion repairs damaged parts itself.');
  }
  if(count('failed'))lines.push(count('failed')===1?'1 failed attempt is set aside. Its entry leaves Needs attention.':`${count('failed')} failed attempts are set aside. Their entries leave Needs attention.`);
  if(count('approvals'))lines.push('Approvals on these books are removed. Approve the joined book when it looks right.');
  const dropped=dialog.preview?.series?.dropped;
  if(dropped?.name){const numbers=(dropped.numbers || []).map(String).filter(Boolean),ints=numbers.map(Number);
    const range=numbers.length>1 && ints.every(Number.isInteger)?`${Math.min(...ints)}-${Math.max(...ints)}`:numbers.join(', ');
    lines.push(`The series «${dropped.name}» No. ${range} on these rows is dropped. It came from the part names.`);}
  return lines;
}
// Why Join does nothing yet ('' when it works): the press is prevented, its reason the tooltip (8.2).
function joinInert(dialog){
  if(!dialog.preview)return dialog.failure || 'Checking these books…';
  if(dialog.preview.refusals?.length)return joinRefusal(dialog.preview.refusals[0]);
  if(dialog.parts.length<2)return 'Select at least 2 books to join them.';
  if(!String($('join-title').value || '').trim())return 'Type a title first.';
  return '';
}
function renderJoinParts(){
  const dialog=joinDialog,list=$('join-dialog-list');if(!dialog)return;
  list.replaceChildren(...dialog.parts.map((part,index)=>{
    const li=node('li','','join-part'),title=node('span',part.title || 'Book','join-part-title');title.title=part.title || '';
    const files=Number(part.files) || 0,facts=`${plural(files,'file','files')} · ${joinTime(part.seconds ?? (Number(part.hours) || 0)*3600)}`+(Number.isInteger(part.track) && Number.isInteger(part.track_total)?` · track ${part.track} of ${part.track_total}`:'');
    li.append(title,node('span',facts,'join-part-facts'));
    const word=joinWord(part);if(word)li.append(node('span',word,'join-part-word'));
    for(const [key,label,delta,tip] of [['moveUp','Move up',-1,'Move this part earlier in the book.'],['moveDown','Move down',1,'Move this part later in the book.']]){
      const button=node('button',label,'quiet');button.type='button';button.title=tip;button.setAttribute('aria-label',`${label}: ${part.title || 'Book'}`);
      const edge=delta<0?index===0:index===dialog.parts.length-1;if(edge)button.setAttribute('aria-disabled','true');
      button.addEventListener('click',()=>moveJoinPart(part.id,delta,key));li[key]=button;li.append(button);
    }
    return li;
  }));
}
// After a Move, focus stays on the same button of the moved part (the Track order behaviour, 8.3).
function moveJoinPart(id,delta,key){
  const dialog=joinDialog;if(!dialog)return;const index=dialog.parts.findIndex(part=>part.id===id),to=index+delta;
  if(index<0 || to<0 || to>=dialog.parts.length)return;
  [dialog.parts[index],dialog.parts[to]]=[dialog.parts[to],dialog.parts[index]];dialog.moved=true;
  renderJoinParts();renderJoinDialog();scheduleJoinGoes();
  $('join-dialog-list').children[to]?.[key]?.focus?.();
}
function renderJoinDialog(){
  const dialog=joinDialog;if(!dialog)return;const preview=dialog.preview,n=dialog.parts.length || dialog.items.length;
  $('join-dialog-checking').hidden=!!preview && !dialog.failure;setText('join-dialog-checking',dialog.failure || 'Checking these books…');
  const order=joinOrderLine(dialog);setText('join-dialog-order',order.text);$('join-dialog-order').classList?.toggle?.('warn',order.warn);
  const refusals=preview?.refusals || [];$('join-dialog-refusals').replaceChildren(...refusals.map(item=>node('p',joinRefusal(item))));$('join-dialog-refusals').hidden=!refusals.length;
  const author=String($('join-author').value || '').trim(),authors=preview?.authors || [];
  const note=!preview || author?'':authors.length>1?`The parts name different authors: ${authors.join(', ')}. Type the author.`:'No author yet. The book needs one before it can be approved.';
  setText('join-author-note',note);$('join-author-note').hidden=!note;
  const goes=dialog.goes;setText('join-goes',goes?.path?shownPath(goes.path):'');$('join-goes').title=goes?.absolute || '';
  $('join-effects').replaceChildren(...(preview?joinEffectLines(dialog):[]).map(line=>node('li',line)));
  setText('join-dialog-repair','Damaged M4B parts are repaired automatically when the book is converted.');$('join-dialog-repair').hidden=!dialog.parts.some(part=>part.m4b);
  setText('join-dialog-chapters','Each part keeps its title as a chapter name.');
  // A part converting now: the join waits its turn (8.5, the 2.2 sentence) and the button says so.
  const blocked=preview?.blocked,wait=blocked?blockerSentence(blocked).running+', so this join waits its turn.':'';
  setText('join-dialog-wait',wait);$('join-dialog-wait').hidden=!wait;
  const confirm=$('join-confirm'),inert=joinInert(dialog),label=blocked?'Queue the join':'Join into one book';
  if(confirm.textContent!==label)confirm.textContent=label;
  const tip=inert || `Join these ${plural(n,'book','books')} into one book. Nothing is converted yet.`;if(confirm.title!==tip)confirm.title=tip;
  if(inert)confirm.setAttribute('aria-disabled','true');else confirm.removeAttribute('aria-disabled');
}
async function openJoinDialog(){
  if(joinDialog || ended || recoveryDisconnected)return;
  const items=joinSelection().map(({id,revision})=>({id,revision}));if(items.length<2)return;
  const seq=++joinSeq;joinDialog={items,seq,preview:null,parts:[],moved:false,goes:null,failure:'',timer:null,goesSeq:0};
  setText('join-dialog-title',`Join ${plural(items.length,'book','books')} into one book?`);
  $('join-dialog-list').replaceChildren();$('join-title').value='';$('join-author').value='';
  $('join-title').title='The title of the joined book.';$('join-author').title='The author of the joined book, as it is filed.';$('join-cancel').title='Close without joining. Nothing changes.';
  renderJoinDialog();$('join-dialog').showModal?.();$('join-cancel').focus?.();controls();  // it opens at once (8.2)
  let answer=null,failure=null;
  try{answer=await request('/api/candidate/join-preview',{library:'Audiobooks',items},APPROVE_TIMEOUT);}catch(error){failure=error;}
  const dialog=joinDialog;if(!dialog || dialog.seq!==seq)return;
  if(answer && Array.isArray(answer.parts)){
    dialog.preview=answer;dialog.parts=answer.parts.slice();dialog.goes=answer.goes_to || null;
    $('join-title').value=typeof answer.title==='string'?answer.title:'';$('join-author').value=typeof answer.author==='string'?answer.author:'';
    renderJoinParts();
  }else dialog.failure=failure?.httpStatus?serverSentence(failure,'These books could not be checked. Nothing was changed.'):lostLine();
  renderJoinDialog();
}
// Goes to follows the two fields (8.4), from the same preview as the Edit names editor; asked once typing pauses.
function scheduleJoinGoes(){
  const dialog=joinDialog;if(!dialog?.preview)return;if(dialog.timer)clearTimeout(dialog.timer);
  dialog.timer=setTimeout(async()=>{
    dialog.timer=null;const seq=++dialog.goesSeq,title=String($('join-title').value || '').trim();
    if(!title){dialog.goes=null;renderJoinDialog();return;}
    try{const answer=await request('/api/candidate/join-preview',{library:'Audiobooks',items:dialog.parts.map(part=>({id:part.id,revision:part.revision})),title,author:String($('join-author').value || '').trim()});
      if(joinDialog===dialog && dialog.goesSeq===seq){dialog.goes=answer.goes_to || null;renderJoinDialog();}}
    catch(error){}  // the line keeps the last answer; Join re-checks every part anyway
  },300);
}
function closeJoinDialog(){
  const dialog=joinDialog;if(!dialog)return;if(dialog.timer)clearTimeout(dialog.timer);
  joinDialog=null;$('join-dialog').close?.();controls();
  $('select-page').focus?.({preventScroll:true});  // the Join button may be gone by then (8.2)
}
function setJoinStatus(text,warn,show){
  const status=$('join-status');status.textContent=text;status.classList?.toggle?.('retry-refused',!!warn);
  joinShow=show && show.id && show.title?show:null;const button=$('join-show');button.hidden=!joinShow;
  if(joinShow){button.setAttribute('aria-label','Show it: '+joinShow.title);button.title='List this book: sets Status to All and searches for its title.';}
}
function joinDoneText(answer){
  const count=key=>Number(answer?.[key]) || 0,bits=[];
  if(count('queued'))bits.push(count('queued')===1?'1 queued conversion taken off the queue.':`${count('queued')} queued conversions taken off the queue.`);
  if(count('requests'))bits.push(answer.request_kind==='fresh_conversion'?`${plural(count('requests'),'conversion request','conversion requests')} cancelled.`:
    count('requests')===1?`1 ${answer.request_kind==='retry'?'Retry':'Repair'} request cancelled.`:`${count('requests')} Retry or Repair requests cancelled.`);
  if(count('failed'))bits.push(count('failed')===1?'1 failed attempt set aside.':`${count('failed')} failed attempts set aside.`);
  return `Joined ${plural(count('parts'),'book','books')} into «${answer?.title || ''}».`+(bits.length?' '+bits.join(' '):' Approve it when it looks right.');
}
function joinRefusedText(outcome){
  const said=typeof outcome?.error==='string'?outcome.error.trim():'';
  if(said.startsWith('Join cancelled:'))return said;
  if(outcome?.code==='changed' && outcome.part)return `Join cancelled: «${outcome.part}» changed. Nothing was joined.`;
  return said?`Join cancelled: ${lowerFirst(said.replace(/\.?$/,'.'))} Nothing was joined.`:'Join cancelled: it was not accepted. Nothing was joined.';
}
// A queued join ended (the engine's outcome): the bulk bar's status line says what happened, with Show it (8.6).
function joinOutcome(outcome){
  if(outcome.result==='done' && outcome.answer && typeof outcome.answer==='object'){
    const text=joinDoneText(outcome.answer);setJoinStatus(text,false,{id:outcome.answer.book_id,title:outcome.answer.title || outcome.title});queueAnnounce(text);
  }else{const text=joinRefusedText(outcome);setJoinStatus(text,true,null);queueAnnounce(text);}
  queueAck(outcome.id);lastKey=null;
}
async function confirmJoin(event){
  const dialog=joinDialog,button=$('join-confirm');if(event?.repeat || !dialog || button.getAttribute?.('aria-disabled')==='true' || joinInert(dialog))return;
  const items=dialog.parts.map(part=>({id:part.id,revision:part.revision})),title=String($('join-title').value || '').trim(),author=String($('join-author').value || '').trim();
  // 8.6: the dialog closes, the selection clears, focus goes to Select this page.
  closeJoinDialog();selectedBooks.clear();renderRows(true);batchCounts();$('select-page').focus?.({preventScroll:true});setJoinStatus('',false,null);
  let answer=null;
  try{answer=await request('/api/candidate/join',{library:'Audiobooks',items,title,author,queue:true},APPROVE_TIMEOUT);}
  catch(error){setJoinStatus(error.httpStatus?joinRefusedText({code:error.body?.code,part:error.body?.part,error:error.body?.error}):lostLine(),true,null);controls();return;}
  if(answer?.outcome){if(!queueSeen.has(answer.id)){queueSeen.add(answer.id);applyQueueOutcome(answer.outcome);}}
  else if(answer?.queued===true && !queueState.queued.some(item=>item.id===answer.id) && queueState.running?.id!==answer.id){
    const item={id:answer.id,action:'join',book_id:items[0].id,title,parts:items.map(entry=>entry.id),n:items.length,position:Number(answer.position) || queueState.queued.length+1,blocker:answer.blocker};
    if(answer.running)queueState={...queueState,running:item};else queueState={...queueState,queued:[...queueState.queued,item]};
    queueAnnounce(`${queueWord('join')} queued: ${title}.`);
  }
  controls();lastKey=null;try{await refresh(true);}catch(error){if(!error.httpStatus)refreshFailed(error);}
}
// 8.6: a queued join names itself on each part's row, with Cancel (the whole join).
function joinFor(row){
  if(!row)return null;const holds=item=>item?.action==='join' && (Array.isArray(item.parts)?item.parts.includes(row.id):item.book_id===row.id);
  return queueState.queued.find(holds) || (holds(queueState.running)?queueState.running:null);
}
function joinHint(row){
  const item=joinFor(row);if(!item)return joinedSeparable(row) && !askOf(row) && queuedFor(row,'separate')?queueHint(row) || '':keepNotes.get(row.id) || '';
  if(joinLate.has(item.id))return joinLate.get(item.id);
  const n=Array.isArray(item.parts)?item.parts.length:Number(item.n) || 0;
  if(queueState.running?.id===item.id)return `Joining ${plural(n,'book','books')} into one book`;
  if(!item.blocker)return '';  // QA D1: nothing blocks it; it is about to run, so no waiting line
  return `Join queued: «${item.title || ''}», ${plural(n,'book','books')}. ${blockerSentence(queueBlocker(item)).text}`;
}
// A15 (0.30.0): a joined book that is not approved and has no job offers the existing Keep as separate books, which undoes
// the join (the engine's book_join.separate); its existing strings, its press and outcome as on a set row.
function joinedSeparable(row){return row?.kind==='candidate' && !!row.joined && typeof row.joined==='object' && row.manual_conversion!==true && row.metadata_approved!==true && !row.creation?.job && !rowFinished(row);}
function buildJoinedKeep(row,buttons){
  if(!joinedSeparable(row))return;
  const button=node('button',ASK_LABELS.separate,'quiet row-retry');button.type='button';button.title=ASK_TIPS.separate;button.setAttribute('aria-label',`${ASK_LABELS.separate}: ${askName(row)}`);
  button.addEventListener('click',event=>{event?.stopPropagation?.();if(event?.repeat || button.getAttribute?.('aria-disabled')==='true')return;keepJoined(joinRows.get(row.id)?.row || row);});
  button.addEventListener('keydown',event=>event?.stopPropagation?.());buttons.append(button);
  joinRows.set(row.id,{...(joinRows.get(row.id) || {}),row,keep:button});
}
function updateJoinedKeep(entry){
  const row=entry.row,button=entry.keep,pending=keepPending.has(row.id) || queueRunning(row,'separate'),held=!pending && (!!queuedFor(row) || !!joinFor(row) || askDone.has(row.id) || ended || recoveryDisconnected);
  const [label,title]=pending?ASK_PENDING.separate:[ASK_LABELS.separate,queuedFor(row,'separate')?queueHint(row) || ASK_TIPS.separate:ASK_TIPS.separate];
  if(button.textContent!==label)button.textContent=label;if(button.title!==title)button.title=title;
  if(pending || held)button.setAttribute('aria-disabled','true');else button.removeAttribute('aria-disabled');
}
async function keepJoined(row){
  if(!joinedSeparable(row) || keepPending.has(row.id))return;
  keepPending.add(row.id);keepNotes.delete(row.id);controls();
  let answer=null,failure=null;
  try{answer=await request('/api/candidate/keep-separate',{library:'Audiobooks',id:row.id,revision:row.revision,queue:true,title:askName(row)},PRESS_TIMEOUT);}catch(error){failure=error;}
  keepPending.delete(row.id);
  if(answer?.queued===true)queueAccepted(row,'separate',answer);
  else if(answer){askDone.set(row.id,'separate');selectedBooks.delete(row.id);askNote(`Kept as ${(Number(answer.kept) || 0).toLocaleString()} separate books. Each is checked again.`);}
  else keepNotes.set(row.id,failure?.httpStatus?serverSentence(failure,ASK_REFUSED.separate):lostLine());
  controls();if(!ended){lastKey=null;try{await refresh(true);}catch(error){if(!error.httpStatus)refreshFailed(error);}}controls();
}
function buildJoinLine(row,td){const hint=node('p','','field-help attention-hint join-hint');hint.hidden=true;td.append(hint);joinRows.set(row.id,{...(joinRows.get(row.id) || {}),row,hint});}
function buildJoinCancel(row,buttons){
  const button=node('button','Cancel','quiet row-cancel');button.type='button';button.hidden=true;button.title='Cancel the whole join. Nothing is changed.';
  button.addEventListener('click',event=>{event?.stopPropagation?.();if(event?.repeat || button.hidden || button.getAttribute?.('aria-disabled')==='true')return;cancelJoin(joinRows.get(row.id)?.row || row);});
  button.addEventListener('keydown',event=>event?.stopPropagation?.());buttons.append(button);
  joinRows.set(row.id,{...(joinRows.get(row.id) || {}),row,cancel:button});
}
function updateJoinRows(){
  for(const entry of joinRows.values()){
    const item=joinFor(entry.row),text=joinHint(entry.row);
    if(entry.hint){if(entry.hint.textContent!==text)entry.hint.textContent=text;entry.hint.hidden=!text;entry.hint.classList?.toggle?.('retry-refused',!item && keepNotes.has(entry.row.id));}
    if(entry.keep)updateJoinedKeep(entry);
    if(!entry.cancel)continue;
    const shown=!!item && !!item.blocker && queueState.running?.id!==item.id && !joinLate.has(item.id),lost=!shown && !entry.cancel.hidden && document.activeElement===entry.cancel;
    entry.cancel.hidden=!shown;
    if(shown){entry.cancel.setAttribute('aria-label',`Cancel the whole join: ${item.title || ''}`);if(joinCancels.has(item.id))entry.cancel.setAttribute('aria-disabled','true');else entry.cancel.removeAttribute('aria-disabled');}
    if(lost)(nextRowButton(entry.cancel.parentElement,entry.cancel) || $('filter')).focus?.({preventScroll:true});
  }
}
async function cancelJoin(row){
  const item=joinFor(row);if(!item || joinCancels.has(item.id) || queueState.running?.id===item.id)return;
  joinCancels.add(item.id);controls();let answer=null,failure=null;
  try{answer=await request('/api/queue/cancel',{id:item.id},APPROVE_TIMEOUT);}catch(error){failure=error;}
  joinCancels.delete(item.id);
  if(answer?.cancelled===true){
    queueState={...queueState,queued:queueState.queued.filter(entry=>entry.id!==item.id).map(entry=>({...entry,position:Number(entry.position)>Number(item.position)?Number(entry.position)-1:entry.position}))};
    queueAnnounce(`${queueWord('join')} cancelled: ${item.title || queueTitle(row)}.`);$('filter').focus?.({preventScroll:true});
  }else if(failure?.httpStatus===409 && failure.body?.code==='started')joinLate.set(item.id,'Too late to cancel: the join has already started.');
  controls();if(!ended){lastKey=null;try{await refresh(true);}catch(error){if(!error.httpStatus)refreshFailed(error);}}controls();
}
// Sergei's answer 9 (0.30.0): Cancel on a row whose Retry or Repair is accepted and has not started (still waiting for its
// check). The engine withdraws it; the row is as before the press. Worded as a queued press's Cancel.
function withdrawable(row){const value=readmissionOf(row);return value?.queued_next===true && value.state==='queued' && !value.remembered && typeof row?.creation?.job?.job_id==='string'?value:null;}
async function withdrawRequest(row){
  const value=withdrawable(row),key=retryKey(row);if(!value || withdrawing.has(row.id))return;
  if(selectedPath!==row.path)select(row,true);  // as a row's Retry press: its line lives with the selected book
  const word=value.kind==='fresh_conversion'?'conversion request':value.kind==='retry'?'retry':'repair',buttons=rowButtons(row.path),inRow=!!buttons?.contains?.(document.activeElement) || document.activeElement===$('retry-cancel');
  withdrawing.add(row.id);controls();let answer=null,failure=null;
  try{answer=await request('/api/audiobook/retry-cancel',{library:'Audiobooks',id:row.id,revision:row.revision,job_id:row.creation.job.job_id},APPROVE_TIMEOUT);}catch(error){failure=error;}
  withdrawing.delete(row.id);
  if(answer?.withdrawn===true){if(key)pressed.delete(key);queueAnnounce(`${value.kind==='fresh_conversion'?'Conversion request':queueWord(word)} cancelled: ${queueTitle(row)}.`);}
  else if(failure?.httpStatus===409 && failure.body?.code==='started')retryResult={key,text:`Too late to cancel: the ${word} has already started.`,warn:true};
  else if(failure)retryResult={key,text:failure.httpStatus?serverSentence(failure,'Cancel was not accepted. Nothing was changed.'):lostLine(),warn:true};
  controls();
  if(!ended){lastKey=null;try{await refresh(true);}catch(error){if(!error.httpStatus)refreshFailed(error);}}
  controls();
  if(answer?.withdrawn===true && inRow){const target=rowRetries.get(row.path)?.button || (selectedRow?.id===row.id?$('retry-job'):null);(target && !target.hidden && !target.disabled?target:$('filter')).focus?.({preventScroll:true});}
}
$('join-selected')?.addEventListener('click',()=>{const button=$('join-selected');if(button.disabled || button.getAttribute?.('aria-disabled')==='true')return;openJoinDialog();});
$('join-cancel')?.addEventListener('click',()=>closeJoinDialog());
$('join-confirm')?.addEventListener('click',event=>confirmJoin(event));
$('join-dialog')?.addEventListener('cancel',event=>{event.preventDefault?.();closeJoinDialog();});  // Escape cancels
for(const id of ['join-title','join-author']){
  $(id)?.addEventListener('input',()=>{renderJoinDialog();scheduleJoinGoes();});
  $(id)?.addEventListener('keydown',event=>{if(event.key==='Enter')event.preventDefault?.();});  // Enter in a field does not submit; only the button does
}
$('join-show')?.addEventListener('click',()=>{if(joinShow)showInList(joinShow);});
// "Needs attention · N" beside "Read errors · N" (section 8): N is the All total; one click opens the list on All.
function renderAttentionShortcut(){
  const button=$('attention-shortcut');if(!button)return;const total=attentionTotal(state?.audiobook_jobs);
  button.hidden=$('library').value!=='Audiobooks' || !state?.audiobook_jobs || total<=0;
  const text=`Needs attention · ${total.toLocaleString()}`;if(button.textContent!==text)button.textContent=text;
}
function showNeedsAttention(){
  $('search').value='';view='candidates';filters.candidates='output_attention';attentionGroup='all';resetStrip();restartCounts=null;viewControls();
  const done=updateList();$('group-all').focus?.({preventScroll:true});return done;
}
$('attention-shortcut').addEventListener('click',showNeedsAttention);
// Review them (item 8) and "+N more on hold" do what the Needs attention shortcut does.
$('jobs-review')?.addEventListener('click',showNeedsAttention);$('jobs-hold-more')?.addEventListener('click',showNeedsAttention);
$('copy-technical').addEventListener('click',async()=>{
  const text=$('automatic-technical').textContent || '';
  try{await copyDiagnosticText(text);setText('copy-technical-status','Copied.');}
  catch(error){setText('copy-technical-status',"Couldn't copy. Select the text and press Ctrl+C.");}  // 0.22.0 review A1d
});

// Manual conversion owns its editor and the drafts the engine has accepted. Polls update job
// state in place; only an acknowledged draft can reserve or release source tracks.
function setupManualConversion(){
  const panel=$('manual-conversion'),manualTab=$('manual-conversion-tab'),libraryTab=$('library-tab');
  if(!panel || !manualTab || !libraryTab || preEngine)return null;
  const base='/api/manual-conversion', list=$('manual-books');
  const textFields=['title','author','series','number','universe','collection','narrator','genre'];
  const fields=[...textFields,'anthology','light_novel'];
  // 0.29.0 item 4: Light novel pre-ticks from a source folder named Light Novels or Ранобэ below the library root; his
  // untick is kept with the draft and wins on reload. Save As then starts in Audiobooks Sorted\Light Novels.
  function lightFolder(path){const roots=Array.isArray(state?.source_roots)?state.source_roots:[];const text=String(path || ''),root=roots.find(r=>text.toLowerCase().startsWith(String(r).toLowerCase().replace(/[\\/]+$/,'')+'\\'));
    const rest=root?text.slice(String(root).replace(/[\\/]+$/,'').length+1):text.replace(/^[A-Za-z]:[\\/]*/,'');return rest.split(/[\\/]/).slice(0,-1).some(part=>['light novels','ранобэ'].includes(part.toLowerCase()));}
  const saved=new Map(), editors=new Map(), entries=new Map();
  const labels={draft:'Draft',queued:'Queued',running:'Converting',cleanup:'Source cleanup',failed:'Needs attention',converted:'Converted'};
  const timeout=30000;
  let active=null, shown=false, loaded=false, reading=false, readAfter=0, mutation=0, listNote='';

  function basename(path){return String(path || '').split(/[\\/]/).filter(Boolean).pop() || '';}
  function included(draft){return draft?.tracks?.filter(track=>track.included) || [];}
  function title(draft){return draft.metadata?.title || basename(draft.source?.path || included(draft)[0]?.path) || 'New book';}
  function line(id,value){setText(id,value);}
  function editable(editor){return !editor.accepted || editor.accepted.state==='draft';}
  function locked(editor){return !editable(editor) || ['queue','discard'].includes(editor.flight?.action || editor.unknown?.action);}
  function stateLabel(draft){
    if(draft.state==='queued' && /paused|pausing|idle|stopped/i.test(state?.audiobook_jobs?.state || ''))return 'Waiting for audiobook jobs to resume';
    if(draft.state==='running' && conversionSteps[draft.stage])return conversionSteps[draft.stage];
    if(draft.state==='cleanup' && cleanupSteps[draft.stage])return cleanupSteps[draft.stage];
    return labels[draft.state] || 'Draft';
  }
  function copyDraft(draft){
    const copied={id:draft.id,revision:draft.revision,source:draft.source?{...draft.source}:null,
      tracks:(draft.tracks || []).map(track=>({...track})),metadata:{...(draft.metadata || {})},destination:draft.destination || ''};
    if(Array.isArray(draft.metadata_touched))copied.metadata_touched=[...draft.metadata_touched].sort();
    return copied;
  }
  function touchedFields(draft){return new Set(draft?.metadata_touched || Object.keys(draft?.metadata || {}));}
  function makeEditor(draft){
    const data=draft?copyDraft(draft):{id:globalThis.crypto.randomUUID(),revision:0,source:null,tracks:[],metadata:{},destination:''};
    const editor={data,accepted:draft || null,kind:data.source?.kind || '',path:data.source?.path || '',
      touched:touchedFields(draft),edit:0,savedEdit:0,inspect:0,sourceBusy:false,sourceStale:false,
      inspections:[],sourceNote:'',matchNote:'',outputNote:'',note:'',flight:null,unknown:null,picker:false,discard:false,focusExport:false};
    editors.set(data.id,editor);
    return editor;
  }
  function activate(editor,focus=false){
    if(active && !active.accepted && !active.edit && !active.flight)editors.delete(active.data.id);
    active=editor;
    render();
    if(focus)$('manual-editor-title').focus?.();
  }
  function activateTab(manual,focus=true){
    shown=manual;
    panel.hidden=!manual;
    $('library-workspace').hidden=manual;
    for(const [tab,selected] of [[libraryTab,!manual],[manualTab,manual]]){
      tab.setAttribute('aria-selected',String(selected));
      tab.classList.toggle('quiet',!selected);
      tab.tabIndex=selected?0:-1;
    }
    if(focus)(manual?manualTab:libraryTab).focus?.();
    if(manual){
      render();
      readAfter=0;
      void read();
    }
  }
  for(const tab of [libraryTab,manualTab]){
    tab.addEventListener('click',()=>activateTab(tab===manualTab));
    tab.addEventListener('keydown',event=>{
      const next={ArrowLeft:tab===libraryTab?manualTab:libraryTab,ArrowRight:tab===libraryTab?manualTab:libraryTab,Home:libraryTab,End:manualTab}[event.key];
      if(!next)return;
      event.preventDefault();
      for(const choice of [libraryTab,manualTab])choice.tabIndex=choice===next?0:-1;
      next.focus();
    });
  }
  $('workspace-tabs').hidden=false;

  function renderList(){
    const items=new Map([...saved].filter(([id,draft])=>draft.state!=='converted' || active?.data.id===id));
    for(const editor of editors.values()){
      const {data}=editor;
      if(!saved.has(data.id) && (editor===active || editor.edit || editor.flight))items.set(data.id,data);
    }
    for(const [id,entry] of entries){
      if(!items.has(id)){list.removeChild(entry.item);entries.delete(id);}
    }
    for(const [id,draft] of items){
      let entry=entries.get(id);
      if(!entry){
        const item=node('li'),button=node('button','','quiet'),summary=node('p','','field-help'),path=node('p','','path');
        button.type='button';button.title='Open this manual book.';
        button.addEventListener('click',()=>{
          const current=editors.get(id) || (saved.has(id)?makeEditor(saved.get(id)):null);
          if(current)activate(current,true);
        });
        item.append(button,summary,path);list.append(item);
        entry={item,button,summary,path};entries.set(id,entry);
      }
      const count=included(draft).length;
      const summary=[saved.has(id)?stateLabel(draft):'Unsaved draft',`${count} ${count===1?'file':'files'}`].join(' · ');
      const name=title(draft);
      if(entry.button.textContent!==name)entry.button.textContent=name;
      if(entry.summary.textContent!==summary)entry.summary.textContent=summary;
      if(entry.path.textContent!==(draft.destination || ''))entry.path.textContent=draft.destination || '';
      entry.path.hidden=!draft.destination;
      if(active?.data.id===id)entry.button.setAttribute('aria-current','true');
      else entry.button.removeAttribute('aria-current');
    }
  }

  function trackButton(label,tip,press){
    const button=node('button',label,'quiet');
    button.type='button';button.title=tip;
    button.setAttribute('aria-label',tip);
    button.addEventListener('click',press);
    return button;
  }
  function renderTracks(editor,focus=null){
    const trackList=$('manual-track-list'),tracks=editor.data.tracks;
    const readOnly=locked(editor);
    trackList.replaceChildren();
    const counts=new Map();
    for(const {path} of tracks){const name=basename(path);counts.set(name,(counts.get(name)||0)+1);}
    let focusTarget=null;
    tracks.forEach((track,index)=>{
      const name=basename(track.path),row=node('li'),controls=node('div','','toolbar');
      const identity=counts.get(name)>1?track.path:name;
      row.tabIndex=-1;
      row.append(node('span',name,'manual-track-name'));
      if(identity!==name)row.append(node('p',track.path,'path'));
      if(!readOnly){
        const move=delta=>{
          const position=index+delta;
          if(position<0 || position>=tracks.length)return;
          [tracks[index],tracks[position]]=[tracks[position],tracks[index]];
          changed(editor);
          renderTracks(editor,{path:track.path,move:delta});
          renderEditor();
        };
        const up=trackButton('Move up','Move up: '+identity,()=>move(-1)),down=trackButton('Move down','Move down: '+identity,()=>move(1));
        up.disabled=index===0;down.disabled=index===tracks.length-1;
        controls.append(up,down);
        if(editor.data.source?.kind==='folder'){
          const label=node('label','','check'),input=node('input');
          input.type='checkbox';input.checked=track.included;
          input.title='Include '+identity+' in this audiobook.';
          input.setAttribute('aria-label','Include: '+identity);
          input.addEventListener('change',()=>{track.included=input.checked;changed(editor);renderEditor();});
          label.append(input,node('span','Include'));controls.append(label);
        }else{
          controls.append(trackButton('Remove','Remove from this book: '+identity,()=>{
            tracks.splice(index,1);changed(editor);
            renderTracks(editor,{path:tracks[Math.min(index,tracks.length-1)]?.path});
            renderEditor();
            if(!tracks.length)$('manual-files-choose').focus?.();
          }));
        }
        row.append(controls);
        if(track.path===focus?.path){
          const preferred=focus.move===-1?up:down,other=focus.move===-1?down:up;
          focusTarget=focus.move?(!preferred.disabled?preferred:!other.disabled?other:row):row;
        }
      }else if(!track.included)row.append(node('span','Excluded','field-help'));
      trackList.append(row);
    });
    focusTarget?.focus?.({preventScroll:true});
  }

  let tracksKey='';
  function renderEditor(){
    $('manual-editor').hidden=!active;
    if(!active)return;
    const editor=active,{data,accepted}=editor;
    const editing=editable(editor),frozen=locked(editor);
    const count=included(data).length;
    const loadedSelection=!!data.source && data.source.kind===editor.kind && (editor.kind!=='folder' || data.source.path===editor.path.trim());
    const working=!!editor.flight, usable=shown && !ended && !recoveryDisconnected;
    const uncertain=!!editor.unknown;
    const pendingControls=editor.sourceBusy || editor.picker;
    const changed=editor.edit!==editor.savedEdit;
    line('manual-editor-title',title(data));
    $('manual-editable').hidden=!editing;
    $('manual-editable').disabled=frozen;
    $('manual-folder-controls').hidden=editor.kind!=='folder';
    $('manual-files-choose').hidden=editor.kind!=='files';
    $('manual-source-folder').checked=editor.kind==='folder';
    $('manual-source-files').checked=editor.kind==='files';
    if($('manual-folder-path').value!==editor.path)$('manual-folder-path').value=editor.path;
    $('manual-folder-load').disabled=!usable || pendingControls;
    $('manual-folder-browse').disabled=!usable || pendingControls || typeof globalThis.booksDesktop?.chooseFolder!=='function';
    $('manual-files-choose').disabled=!usable || pendingControls || typeof globalThis.booksDesktop?.chooseAudioFiles!=='function';
    const sourceHelp=editor.sourceNote || (editor.sourceBusy?'Reading selected files…':editor.kind==='files' && !globalThis.booksDesktop?.chooseAudioFiles?'Open the desktop app to choose audio files.':'');
    line('manual-source-status',sourceHelp+(editor.sourceStale && data.source?' Choose a new source or confirm the previously loaded files.':''));
    const reuse=$('manual-source-reuse');
    reuse.hidden=!editor.sourceStale || !data.source;
    reuse.disabled=!usable || frozen || pendingControls;
    $('manual-tracks').hidden=!data.tracks.length || (editing && !loadedSelection);
    // 0.30.0 (Judy 9, A17): damage is found while the book converts, so the window only says it will be repaired.
    const repairs=count>1 && included(data).some(track=>/\.m4b$/i.test(String(track.path || '')))?' Damaged M4B parts are repaired automatically when this book is converted.':'';
    line('manual-track-count',`${count} included ${count===1?'file':'files'}. One M4B plays them in the order shown.${repairs}`);
    const key=JSON.stringify([data.id,frozen,data.tracks]);
    if(key!==tracksKey){
      tracksKey=key;
      const focused=$('manual-track-list').contains(document.activeElement);
      if(!focused)renderTracks(editor);
      else if(frozen){renderTracks(editor);$('manual-editor-title').focus?.({preventScroll:true});}
    }
    $('manual-metadata').hidden=!data.source;
    $('manual-metadata').disabled=frozen;
    for(const field of textFields){
      const element=$('manual-meta-'+field),value=String(data.metadata[field] ?? '');
      if(element.value!==value)element.value=value;
    }
    $('manual-meta-anthology').checked=data.metadata.anthology===true;
    // Files mode has no source path: the first chosen file's folders count (Futaba O-r2-3: only Folder mode pre-ticked).
    const lightSource=data.source?.kind==='files'?(included(data)[0]?.path || data.tracks[0]?.path):(editor.path || data.source?.path);
    if(data.source && data.metadata.light_novel===undefined && data.metadata.anthology!==true && lightFolder(lightSource)){data.metadata.light_novel=true;editor.lightFromFolder=true;}
    if($('manual-meta-light_novel'))$('manual-meta-light_novel').checked=data.metadata.light_novel===true;
    if($('manual-light-help'))$('manual-light-help').hidden=!(editor.lightFromFolder && data.metadata.light_novel===true);
    line('manual-match',editor.matchNote);
    $('manual-export').hidden=!data.source;
    $('manual-output-choose').hidden=!editing;
    $('manual-output-choose').disabled=!usable || frozen || editor.picker || typeof globalThis.booksDesktop?.chooseAudiobookOutput!=='function';
    line('manual-output-path',data.destination || 'No export path selected.');
    line('manual-output-status',editor.outputNote || (editing && !globalThis.booksDesktop?.chooseAudiobookOutput?'Open the desktop app to choose the export path.':''));
    $('manual-draft-actions').hidden=!editing || !data.source;
    const canEditSource=count && loadedSelection && !editor.sourceStale;
    $('manual-save').disabled=!usable || pendingControls || (uncertain?editor.unknown.action!=='save':!canEditSource);
    $('manual-queue').disabled=!usable || pendingControls || (uncertain?editor.unknown.action!=='queue':!canEditSource);
    $('manual-discard').disabled=!usable || pendingControls || uncertain && editor.unknown.action!=='discard';
    $('manual-discard-question').hidden=!editor.discard;
    $('manual-discard-confirm').disabled=!usable;
    for(const id of ['manual-save','manual-queue','manual-discard','manual-discard-confirm','manual-discard-cancel','manual-job-retry','manual-job-reopen']){
      if(working)$(id).setAttribute('aria-disabled','true');
      else $(id).removeAttribute('aria-disabled');
    }
    const reserved=accepted?.state==='draft'?included(accepted).length:0;
    $('manual-saved-reservation').hidden=!reserved;
    line('manual-saved-reservation',reserved?`${reserved} saved ${reserved===1?'file is':'files are'} reserved for manual conversion.`:'');
    const note=accepted && !editing?partRepairLine(accepted) || [stateLabel(accepted),accepted.reason].filter(Boolean).join(' · ')+repairedPartsLine(accepted):'';
    line('manual-editor-status', [editor.note,editing && changed?'Unsaved changes.':'',note].filter(Boolean).join(' '));
    const jobs=state?.audiobook_jobs;
    // 0.30.0: its row in work (conversion or cleanup of this job), read at this poll.
    const activity=accepted?.job_id && accepted.job_id===jobs?.current_job_id?
      workOf().rows.find(row=>['conversion','cleanup'].includes(row.kind) && row.job_id===accepted.job_id):null;
    $('manual-job-progress').hidden=!activity;
    if(activity){
      const finishing=measured(activity) && activity.done>=activity.total && ['running','pausing'].includes(activity.state);
      const step=workStep(activity,finishing),detail=workDetail(activity,finishing),bar=$('manual-job-bar');
      line('manual-job-stage',step);line('manual-job-measure',detail);$('manual-job-stage').title=repairTip(activity) || '';
      bar.setAttribute('aria-valuetext',[step,detail].filter(Boolean).join(', '));
      if(detail && activity.done>=0)bar.value=Math.min(99,Math.floor((typeof activity.fraction==='number' && activity.fraction>=0 && activity.fraction<=1?activity.fraction:activity.done/activity.total)*100));
      else bar.removeAttribute('value');
    }
    $('manual-job-actions').hidden=editing;
    for(const action of ['pause','resume']){
      const button=$('manual-job-'+action),original=$(action+'-jobs');
      button.hidden=!['queued','running','cleanup'].includes(accepted?.state);
      button.disabled=!usable || original.disabled;
      button.title=original.title;
      if(original.textContent)button.textContent=original.textContent;
    }
    $('manual-job-retry').hidden=accepted?.retry_allowed!==true;
    $('manual-job-retry').disabled=!usable || uncertain && editor.unknown.action!=='retry';
    // Sergei's ruling (2026-11-19, "just tell me to reacquire"): a part the app can't repair leaves the stop line alone.
    $('manual-job-reopen').hidden=accepted?.reopen_allowed!==true || !!partRepairLine(accepted);
    $('manual-job-reopen').disabled=!usable || uncertain && editor.unknown.action!=='reopen';
    const jobView=$('manual-job-view');
    jobView.hidden=!accepted?.candidate_id || !['failed','cleanup','converted'].includes(accepted.state);
    const finished=accepted?.state==='converted';
    jobView.title=finished?'Show this audiobook in the Converted list.':'Show this book’s job status and available cleanup actions in the library.';
    line('manual-job-view',finished?'View in Converted':'View job in Library');
    if(editor.focusExport && editing){
      editor.focusExport=false;
      const exportButton=$('manual-output-choose');
      (exportButton.disabled?$('manual-discard'):exportButton).focus?.({preventScroll:true});
    }
  }
  function render(){
    if(!shown)return;
    renderList();
    renderEditor();
  }
  function changed(editor){editor.edit++;editor.note='';}

  function matchesEdit(draft,flight){
    const {inspections,...body}=flight.body;
    return decisionPacked(copyDraft(draft))===decisionPacked({...body,revision:draft.revision});
  }
  function acknowledgesQueue(draft,flight){
    return draft.id===flight.body.id && draft.candidate_id===draft.id && typeof draft.job_id==='string' && !!draft.job_id &&
      draft.state!=='draft' && [flight.body.revision,flight.body.revision+1].includes(draft.revision) && matchesEdit(draft,flight);
  }

  function accept(draft){
    if(!draft?.id || !Number.isSafeInteger(draft.revision))throw Error('The app did not confirm this draft.');
    const editor=editors.get(draft.id);
    if(editor?.unknown?.action==='queue' && draft.state!=='draft' && !acknowledgesQueue(draft,editor.unknown))return;
    saved.set(draft.id,draft);
    if(!editor)return;
    const previous=editor.accepted;
    editor.accepted=draft;
    if(editor.unknown){
      const queued=editor.unknown.action==='queue' && acknowledgesQueue(draft,editor.unknown);
      const persisted=editor.unknown.action==='save' && matchesEdit(draft,editor.unknown);
      const retried=editor.unknown.action==='retry' && draft.job_id===previous?.job_id && draft.state!=='failed';
      const reopened=editor.unknown.action==='reopen' && draft.state==='draft' && !draft.job_id && draft.revision>editor.unknown.body.revision;
      if(queued || persisted || retried || reopened)settle(editor,editor.unknown,draft);
    }
    if(draft.state!=='draft' || (previous?.revision!==draft.revision && editor.edit===editor.savedEdit && !editor.flight && !editor.unknown)){
      editor.data=copyDraft(draft);
      editor.kind=editor.data.source?.kind || '';
      editor.path=editor.data.source?.path || '';
      editor.touched=touchedFields(draft);
    }
  }
  async function read(){
    if(!shown || ended || reading || Date.now()<readAfter)return;
    reading=true;
    readAfter=Date.now()+1600;
    const at=mutation;
    try{
      const answer=await request(base,undefined,timeout);
      if(at!==mutation)return;
      if(!Array.isArray(answer.drafts))throw Error('Saved manual books are unavailable.');
      const ids=new Set(answer.drafts.map(draft=>draft.id));
      for(const [id] of saved){
        if(ids.has(id) || editors.get(id)?.flight)continue;
        saved.delete(id);
        const editor=editors.get(id);
        if(editor?.unknown?.action==='discard')finishDiscard(editor);
        else if(editor){
          editor.note='This draft is no longer saved. Start a new book to reserve its files again.';
          editor.accepted=null;
        }
      }
      for(const draft of answer.drafts){if(!editors.get(draft.id)?.flight)accept(draft);}
      loaded=true;
      line('manual-list-status',listNote || (answer.drafts.some(draft=>draft.state!=='converted')?'':'No saved drafts or pending manual jobs.'));
      if(!active){
        const first=answer.drafts.find(draft=>draft.state!=='converted');
        activate(makeEditor(first));
      }else render();
    }catch(error){
      line('manual-list-status',loaded?'Couldn’t refresh saved manual books. Retrying…':error.message || 'Couldn’t load saved manual books. Retrying…');
    }finally{reading=false;}
  }

  async function inspect(editor,selection){
    const sequence=++editor.inspect;
    editor.sourceBusy=true;editor.sourceNote='';editor.matchNote='Looking for matching metadata…';
    render();
    try{
      const result=await request(base+'/inspect',selection,timeout);
      if(sequence!==editor.inspect)return;
      if(!result.source || !Array.isArray(result.tracks))throw Error('The app did not return the selected audio files.');
      if(!result.tracks.length)throw Error('No supported audio files found.');
      if(!Array.isArray(result.inspections) || result.inspections.length!==result.tracks.length ||
        result.inspections.some(proof=>typeof proof!=='string' || !/^[0-9a-f]{64}$/.test(proof))){
        throw Error('Couldn’t verify the selected audio files. Load the folder or choose the files again.');
      }
      editor.inspections=result.inspections;
      const same=result.source.kind===editor.data.source?.kind && result.source.path===editor.data.source?.path;
      const found=new Map(result.tracks.map(track=>[track.path,track]));
      const order=same && result.source.kind==='folder'?editor.data.tracks.filter(track=>found.delete(track.path)):[];
      if(!order.length)editor.data.tracks=result.tracks;
      else editor.data.tracks=[...order,...found.values()];
      editor.data.source=result.source;
      editor.kind=result.source.kind;
      if(result.source.kind==='folder')editor.path=result.source.path;
      editor.sourceStale=false;
      let filled=false;
      for(const field of fields){
        if(editor.touched.has(field))continue;
        if(result.suggestions?.[field]!=null){editor.data.metadata[field]=result.suggestions[field];filled=true;}
        else delete editor.data.metadata[field];
      }
      editor.matchNote=filled && result.match_source?`${result.match_source}. Review the filled fields.`:'';
      changed(editor);
    }catch(error){
      if(sequence===editor.inspect)sourceFailed(editor,error.message || 'Couldn’t read the selected source.');
    }finally{
      if(sequence===editor.inspect){editor.sourceBusy=false;render();}
    }
  }
  function loadFolder(editor){
    if(!editor)return;
    const path=editor.path.trim();
    if(!path){sourceFailed(editor,'Enter or browse to a folder path.');render();return;}
    return inspect(editor,{kind:'folder',path});
  }
  function sourceFailed(editor,message){
    editor.sourceStale=true;
    editor.sourceNote=message;
    editor.matchNote='';
  }
  function suggestedName(editor){
    const stem=title(editor.data).replace(/[<>:"/\\|?*\x00-\x1f]/g,' ').trim().replace(/[. ]+$/g,'').slice(0,160);
    return (stem || 'Audiobook')+'.m4b';
  }
  // Sergei 2026-11-16: Browse… (Folder and Files) and Save As open where they were last used, across restarts. One
  // remembered folder for the source (the chosen folder, or the folder holding the chosen files) and one for the export,
  // kept in this page's localStorage like the decision recovery above. The shell opens one only if it still exists.
  const PICKER_PLACES='books-picker-places-v1';
  function pickerPlace(kind){
    try{const value=JSON.parse(globalThis.localStorage?.getItem(PICKER_PLACES)||'{}');return typeof value?.[kind]==='string'?value[kind]:'';}
    catch{return '';}
  }
  function rememberPickerPlace(kind,folder){
    try{
      if(!globalThis.localStorage || typeof folder!=='string' || !folder || folder.length>1000)return;
      let value={};
      try{value=JSON.parse(globalThis.localStorage.getItem(PICKER_PLACES)||'{}');}catch{}
      if(!value || typeof value!=='object' || Array.isArray(value))value={};
      value[kind]=folder;
      globalThis.localStorage.setItem(PICKER_PLACES,JSON.stringify(value));
    }catch{}
  }
  async function choose(kind,button){
    const editor=active;
    if(!editor || button.disabled || editor.picker)return;
    editor.picker=true;
    render();
    try{
      const desktop=globalThis.booksDesktop;
      if(kind==='output'){
        // 0.29.0 item 4: while Light novel is ticked and no export path is chosen yet, Save As opens in Audiobooks Sorted\Light Novels.
        const outputRoot=state?.audiobook_output_root?String(state.audiobook_output_root).replace(/[\\/]+$/,''):'';
        const lightStart=!editor.data.destination && editor.data.metadata?.light_novel===true && outputRoot?outputRoot+'\\Light Novels\\'+suggestedName(editor):'';
        // Futaba O-r2-4: before his first light novel, Light Novels does not exist yet; Save As then opens in Audiobooks
        // Sorted itself (the shell's fallback folder), never at Windows' own start. Nothing is created here.
        const path=await desktop.chooseAudiobookOutput({defaultPath:editor.data.destination || lightStart,suggestedName:suggestedName(editor),remembered:lightStart?outputRoot:pickerPlace('export')});
        if(path){editor.data.destination=path;editor.outputNote='';rememberPickerPlace('export',folderOf(path));changed(editor);}
      }else if(kind==='folder'){
        const path=await desktop.chooseFolder({title:'Choose a source folder',defaultPath:editor.path,buttonLabel:'Choose folder',remembered:pickerPlace('source')});
        if(path){editor.path=path;rememberPickerPlace('source',path);await loadFolder(editor);}
      }else{
        const paths=await desktop.chooseAudioFiles({remembered:pickerPlace('source')});
        if(paths){rememberPickerPlace('source',folderOf(paths[0]));await inspect(editor,{kind:'files',paths});}
      }
    }catch(error){
      const text=String(error.message || 'Couldn’t open the picker. Try again.').replace(/^Error invoking remote method '[^']+': Error: /,'');
      if(kind==='output')editor.outputNote=text;
      else sourceFailed(editor,text);
    }finally{
      editor.picker=false;
      render();
      if(shown && editor===active)button.focus?.({preventScroll:true});
    }
  }

  function finishDiscard(editor){
    editors.delete(editor.data.id);
    saved.delete(editor.data.id);
    if(active===editor){
      active=null;
      listNote=editor.accepted?'Draft discarded. Its files are available for automatic processing.':'Unsaved draft discarded.';
      line('manual-list-status',listNote);
      if(shown)$('manual-new').focus?.();
    }
    render();
  }
  function settle(editor,flight,draft){
    editor.unknown=null;
    editor.data.revision=draft.revision;
    editor.savedEdit=flight.edit;
    if(editor.edit===flight.edit || draft.state!=='draft'){
      editor.data=copyDraft(draft);
      editor.path=editor.data.source?.path || '';
      editor.kind=editor.data.source?.kind || '';
      editor.touched=touchedFields(draft);
    }
    if(flight.action==='reopen'){
      editor.outputNote='';
      editor.note='Draft reopened. Use Save As to change the export path, or discard the draft to release its files.';
      editor.focusExport=shown && editor===active && document.activeElement===$('manual-job-reopen');
    }else editor.note=flight.action==='save'?'Draft saved.':'';
  }
  async function write(action){
    const editor=active;
    if(!editor || editor.flight || recoveryDisconnected || ended)return;
    const {data}=editor;
    let flight=editor.unknown;
    if(flight && flight.action!==action)return;
    if(!flight){
      if(['save','queue'].includes(action) && editor.sourceStale)return;
      if(action==='queue' && (!String(data.metadata.title || '').trim() || !data.destination)){
        editor.note=!String(data.metadata.title || '').trim()?'Enter a title before queuing.':'Choose the export path with Save As before queuing.';
        render();
        $(!String(data.metadata.title || '').trim()?'manual-meta-title':'manual-output-choose').focus?.();
        return;
      }
      if(action==='reopen' && editor.accepted?.reopen_allowed!==true)return;
      const body=['retry','discard','reopen'].includes(action)?{id:data.id,revision:data.revision}:copyDraft(data);
      if(body.metadata){
        for(const field of textFields)body.metadata[field]=String(body.metadata[field] ?? '').trim();
        body.metadata.anthology=body.metadata.anthology===true;
        if(body.metadata.light_novel!==undefined)body.metadata.light_novel=body.metadata.light_novel===true && !body.metadata.anthology;
        body.metadata_touched=[...editor.touched].sort();
        if(editor.inspections.length)body.inspections=[...editor.inspections];
      }
      flight={action,body,edit:editor.edit};
    }
    if(action==='discard' && !data.revision){finishDiscard(editor);return;}
    editor.flight=flight;
    listNote='';
    editor.note={save:'Saving draft…',queue:'Queuing conversion…',retry:'Requesting a retry…',discard:'Discarding draft…',reopen:'Reopening draft…'}[action];
    ++mutation;
    render();
    try{
      const result=await request(base+'/'+action,flight.body,timeout);
      if(action==='discard'){
        if(result.discarded!==true)throw Error('The app did not confirm that it released these files.');
        finishDiscard(editor);
      }else{
        const draft=result.draft;
        if(draft?.id!==data.id || !Number.isSafeInteger(draft.revision))throw Error('The app did not confirm this book.');
        if(action==='queue' && !acknowledgesQueue(draft,flight))throw Error('The app did not confirm this conversion.');
        if(action==='reopen' && (draft.state!=='draft' || draft.job_id || draft.revision<=flight.body.revision)){
          throw Error('The app did not confirm that this job reopened as a draft.');
        }
        accept(draft);
        settle(editor,flight,draft);
        if(shown && editor===active && draft.state!=='draft' && document.activeElement===$('manual-queue'))$('manual-editor-title').focus?.({preventScroll:true});
      }
    }catch(error){
      if(error.httpStatus && ![502,503,504].includes(error.httpStatus)){
        editor.unknown=null;
        if(action==='queue' && /export|\.m4b|output already exists/i.test(error.message)){
          editor.outputNote=error.message;editor.note='';
        }else editor.note=error.message;
      }else{
        editor.unknown=flight;
        const button={save:'Save draft',queue:'Queue conversion',retry:'Retry',discard:'Discard draft',reopen:'Reopen draft'}[action];
        editor.note=`Waiting for confirmation. If it doesn’t appear, press ${button} again to check the same request.`;
      }
    }finally{
      editor.flight=null;
      ++mutation;readAfter=0;
      render();
      if(action!=='discard' || editors.has(data.id))void read();
    }
  }

  $('manual-new').addEventListener('click',()=>{listNote='';activate(makeEditor(),true);});
  for(const kind of ['folder','files']){
    $('manual-source-'+kind).addEventListener('change',()=>{
      if(!active || !$('manual-source-'+kind).checked)return;
      active.kind=kind;active.sourceNote='';
      if(active.sourceBusy){++active.inspect;active.sourceBusy=false;active.matchNote='';}
      changed(active);render();
    });
  }
  $('manual-folder-path').addEventListener('input',()=>{
    active.path=$('manual-folder-path').value;
    active.sourceNote='';
    if(active.sourceBusy){++active.inspect;active.sourceBusy=false;active.matchNote='';}
    changed(active);renderEditor();
  });
  $('manual-folder-path').addEventListener('keydown',event=>{
    if(event.key==='Enter'){event.preventDefault();$('manual-folder-load').click();}
  });
  $('manual-folder-load').addEventListener('click',()=>loadFolder(active));
  $('manual-source-reuse').addEventListener('click',()=>{
    const editor=active;
    if(!editor?.data.source || !editor.sourceStale || $('manual-source-reuse').disabled)return;
    editor.kind=editor.data.source.kind;
    editor.path=editor.data.source.path || '';
    editor.sourceStale=false;
    editor.sourceNote='Using the previously loaded files.';
    render();
    $(editor.kind==='folder'?'manual-folder-load':'manual-files-choose').focus?.({preventScroll:true});
  });
  for(const [kind,id] of [['folder','manual-folder-browse'],['files','manual-files-choose'],['output','manual-output-choose']]){
    const button=$(id);button.addEventListener('click',()=>choose(kind,button));
  }
  for(const field of fields){
    const element=$('manual-meta-'+field);
    element.addEventListener('input',()=>{
      if(!active)return;
      active.touched.add(field);
      active.data.metadata[field]=['anthology','light_novel'].includes(field)?element.checked:element.value;
      if(field==='light_novel'){active.lightFromFolder=false;if(element.checked){active.data.metadata.anthology=false;active.touched.add('anthology');}}
      if(field==='anthology' && element.checked && active.data.metadata.light_novel===true){active.data.metadata.light_novel=false;active.touched.add('light_novel');}
      changed(active);renderEditor();
    });
  }
  for(const [id,action] of [['manual-save','save'],['manual-queue','queue'],['manual-discard-confirm','discard'],['manual-job-retry','retry'],['manual-job-reopen','reopen']]){
    $(id).addEventListener('click',()=>write(action));
  }
  $('manual-discard').addEventListener('click',()=>{if(!active || active.flight)return;active.discard=true;render();$('manual-discard-cancel').focus?.();});
  $('manual-discard-cancel').addEventListener('click',()=>{if(!active || active.flight)return;active.discard=false;render();$('manual-discard').focus?.();});
  for(const action of ['pause','resume'])$('manual-job-'+action).addEventListener('click',()=>$(action+'-jobs').click());
  $('manual-job-view').addEventListener('click',async()=>{
    const draft=active?.accepted;
    if(!draft?.candidate_id)return;
    activateTab(false);
    $('library').value='Audiobooks';view='candidates';filters.candidates=draft.state==='converted'?'converted':'all';attentionGroup='all';resetStrip();
    const first=included(draft)[0]?.path || '';
    $('search').value=(first.length<=500 && first?first:title(draft)).slice(0,500);
    viewControls();
    await updateList();
    const row=rows.find(item=>item.id===draft.candidate_id);
    if(!row){message('The library did not return this audiobook. Clear the search to refresh the list.');return;}
    select(row,true);
    const tr=[...$('inventory').children].find(item=>item.dataset.path===row.path);
    tr?.scrollIntoView?.({block:'center'});tr?.focus?.({preventScroll:true});
  });
  return {poll(){if(shown){renderEditor();void read();}}};
}

const manualConversion=setupManualConversion();
controls();
viewControls();
if(LS){
  // The strip from the first frame: Step 1 and its clocks from the shell's launch time, ticking once a second.
  shellApi?.startup?.().then(applyStartup).catch(()=>{});shellApi?.onStartup?.(applyStartup);
  if(typeof setInterval==='function')setInterval(loadTick,1000);
  renderLoad();loadPlaceholders();
}
if(typeof setInterval==='function')setInterval(pressTick,1000);  // the busy notice and the press ladder (Judy 0.22.1, section 4)
// 0.22.3 (Judy): Edit names in the book panel, Show it on the strip, the learned author rules.
$('names-facts-edit')?.addEventListener('click',event=>{event?.stopPropagation?.();if($('names-facts-edit').getAttribute('aria-disabled')==='true')return;panelEditNames();});
$('strip-show')?.addEventListener('click',()=>showLeaver());
$('author-rules-find')?.addEventListener('input',()=>{rulesView.find=$('author-rules-find').value || '';renderAuthorRules();});
$('author-rules')?.addEventListener('toggle',()=>{if($('author-rules').open)loadAuthorRules();});
// 0.31.0 (Judy 3.4, 3.4a): the record and the could-not list are read when opened. Find book searches 300 ms after the
// last key, and Escape in it clears the field and does nothing else. Escape on a list or on an entry's button puts the
// focus back on that block's summary and leaves the block open, so 200 buttons need not be tabbed through to get out.
$('filing-record')?.addEventListener('toggle',()=>{if($('filing-record').open)loadFilingRecord();});
$('filing-could-not')?.addEventListener('toggle',()=>{if($('filing-could-not').open)loadFilingCould();});
$('filing-find')?.addEventListener('input',()=>filingFind());
$('filing-find')?.addEventListener('keydown',event=>{
  if(event?.key!=='Escape')return;event.preventDefault?.();event.stopPropagation?.();
  const field=$('filing-find');if(!field.value && !filingRecord.find)return;field.value='';filingFind(true);
});
for(const [list,summary] of [['filing-record-list','filing-record-summary'],['filing-could-not-list','filing-could-not-summary']])
  $(list)?.addEventListener('keydown',event=>{if(event?.key!=='Escape')return;event.preventDefault?.();event.stopPropagation?.();$(summary)?.focus?.({preventScroll:true});});
if(typeof setTimeout==='function' && !preEngine)setTimeout(loadAuthorRules,0);  // after the screen (ruling 28); the first frame from disk has no engine
if(!preEngine)poll();  // the first frame from disk has no engine to ask; the shell swaps in the engine's page
