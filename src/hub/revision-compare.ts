import {applyPatch,blobId,NotText,parsePatch,PatchError,type FileChange} from './patch';
import {mergePatch,type Conflict} from './merge3';
import {like,lt,type Rdb} from './rdb';
import {isWriter} from './rules';
import {eventsOf} from './drafts';
import {itemOf,roomOfTask} from './room-names';
import type {Emit,HubEvent} from './store';

// What changed since the approved revision (#364). A review of a later revision of the same draft, above all of one that only
// brought the draft up to a newer base, is told how that revision differs from the approved one replayed onto its base: the hub
// merges the approved revision's patch into the new base by its own three-way merge (merge3.ts, as a refresh round starts from)
// and compares, path by path, the blob id and mode the replay has with the ones the current revision has, all read by the hub
// (blob ids of what it read from GitHub and of what it applied, never the abbreviated index lines of a patch). Only ids, modes
// and paths go out: never a line of the earlier revision's patch, which no agent is given (task_patch_read stays the lead's).
//
// Each path is one of
// - replayed: the current revision has exactly what the replay has;
// - absorbed: as replayed, where the approved revision changed the path and the new base already has that same result;
// - conflict-resolved: the replay conflicted there (the conflict's kind kept) and the current revision has a resolution;
// - writer-edit: the current revision differs from a replay that was clean there: content, mode, deleted or added.
// base_moved says the base's own blob or mode at the path differs between the two bases. Equal blobs say only that the two
// trees agree there: never that nothing changed upstream, nor that the approval carries over to the current revision.
// When the hub cannot classify, the comparison is indeterminate and names why; it never guesses.

export type Entry={blob:string,mode:string}|null;
// What a tree has at a path (its blob id and mode, or null: no file), and its text for the merge (merge3.ts, Read).
export type Tree={read:(path:string)=>Promise<{content:string,mode:string}|null>,entry:(path:string)=>Promise<Entry>};
export type Status='replayed'|'absorbed'|'conflict-resolved'|'writer-edit';
export type Change='content'|'mode'|'deleted'|'added';
export type PathResult={path:string,status:Status,base_moved:boolean,replay:Entry,current:Entry,conflict?:Conflict['what'],changes?:Change[]};
export type Reason='prior-patch-compacted'|'base-unreadable'|'base-not-descendant'|'prior-patch-unapplied'|'current-patch-unapplied'|'path-unreadable'|'too-large';
export type Side={revision:number,base:string};
// tasks: the last maxTasks reviews that approved it; more_tasks: how many others did.
export type Comparison={approved:Side&{tasks:number[],more_tasks?:number},current:Side,same_base:boolean}&(
 {state:'compared',counts:Record<Status,number>&{base_moved:number},paths:PathResult[],omitted:number}|
 {state:'indeterminate',reason:Reason,detail:string});

// Bounds: the files read and compared (more: too-large, nothing classified), the paths kept in the record, at most maxListed
// and maxRecordBytes of them as JSON (the counts stay whole; the rest is omitted, counted), the bytes of the text an assignment
// or a note carries (the note's line on draft_comparison included), and the approving reviews named.
export const maxCompared=300,maxListed=100,maxRecordBytes=24*1024,maxTextBytes=3000,maxTasks=5;

const isSha=(s:string)=>/^[0-9a-f]{40}$/.test(s);
const bytesOf=(c:FileChange)=>c.encoding==='base64'?Buffer.from(c.content!,'base64'):Buffer.from(c.content!,'utf8');
const same=(a:Entry,b:Entry)=>a===null?b===null:b!==null&&a.blob===b.blob&&a.mode===b.mode;
const pathsOf=(patch:string)=>parsePatch(patch).flatMap(f=>[f.from,f.to]).filter((p):p is string=>p!==null);
// A patch error as said in a comparison: never a line of the patch (parsePatch quotes one it does not take).
const diagnostic=(e:unknown)=>String((e as Error)?.message??e).replace(/^(Unexpected line in patch):[\s\S]*$/,'$1').slice(0,200);
const order:Status[]=['conflict-resolved','writer-edit','absorbed','replayed'];

/**
 * Revision `current` compared with revision `approved` replayed onto current's base. trees(sha): the commit's tree as the hub
 * reads it; descends(old,new): whether new has old in its history (thrown: not known). Throws nothing: what fails is said.
 */
export async function compareRevisions(o:{approved:Side&{tasks:number[],more_tasks?:number,patch:string,compacted:boolean},current:Side&{patch:string},
 trees:(sha:string)=>Promise<Tree>,descends:(old:string,next:string)=>Promise<boolean>,labels?:{ours:string,theirs:string}}):Promise<Comparison>{
 const a=o.approved,c=o.current,base=(s:string)=>s.slice(0,60);
 const head={approved:{revision:a.revision,base:base(a.base),tasks:a.tasks.slice(-maxTasks),...a.more_tasks||a.tasks.length>maxTasks?{more_tasks:(a.more_tasks??0)+Math.max(0,a.tasks.length-maxTasks)}:{}},
  current:{revision:c.revision,base:base(c.base)},same_base:a.base===c.base};
 const no=(reason:Reason,detail:string):Comparison=>({...head,state:'indeterminate',reason,detail:Buffer.from(detail).subarray(0,300).toString().replace(/\uFFFD+$/,'')});
 const why=(e:unknown)=>e instanceof PatchError?diagnostic(e):String((e as Error)?.message??e).slice(0,200);
 if(a.compacted||!a.patch.trim())return no('prior-patch-compacted',`the patch of revision ${a.revision} is no longer kept (retention), so it cannot be replayed`);
 for(const s of [a.base,c.base])if(!isSha(s))return no('base-unreadable',s?`the recorded base ${JSON.stringify(s.slice(0,60))} is not a commit`:'no base was recorded for one of the revisions (an older one)');
 // Each patch read on its own: one the hub's parser does not take (a binary modification) is said, never thrown.
 const listed=new Set<string>();
 for(const [side,patch,reason] of [[a,a.patch,'prior-patch-unapplied'],[c,c.patch,'current-patch-unapplied']] as const){
  try{for(const p of pathsOf(patch))listed.add(p)}
  catch(e){return no(reason,`the patch of revision ${side.revision} could not be read by the hub: ${diagnostic(e)}`)}
 }
 if(listed.size>maxCompared)return no('too-large',`the two revisions change ${listed.size} paths, more than the ${maxCompared} the hub compares`);
 let old:Tree,next:Tree;
 try{
  if(!head.same_base&&!await o.descends(a.base,c.base))return no('base-not-descendant',`${c.base.slice(0,12)} does not have ${a.base.slice(0,12)} in its history (rewritten or another branch): a replay would not say what changed`);
  [old,next]=await Promise.all([o.trees(a.base),o.trees(c.base)]);
 }catch(e){return no('base-unreadable',`a base could not be read: ${why(e)}`)}
 // The replay: the approved revision as it is on its own base, or merged into the new one with the conflicts marked.
 let replay:FileChange[],conflicts:Conflict[]=[];
 try{
  if(head.same_base)replay=await applyPatch(a.patch,old.read);
  else{
   const m=await mergePatch(a.patch,old.read,next.read,o.labels??{ours:`draft revision ${a.revision}`,theirs:c.base});
   conflicts=m.conflicts;
   for(const p of pathsOf(m.patch))listed.add(p);
   replay=await applyPatch(m.patch,next.read);
  }
 }catch(e){
  if(e instanceof NotText)return no('path-unreadable',why(e));
  if(e instanceof PatchError)return no('prior-patch-unapplied',`revision ${a.revision} does not apply to ${a.base.slice(0,12)} as the hub reads it: ${why(e)}`);
  return no('base-unreadable',`a base could not be read: ${why(e)}`);
 }
 let now:FileChange[];
 try{now=await applyPatch(c.patch,next.read)}
 catch(e){
  if(e instanceof NotText)return no('path-unreadable',why(e));
  if(e instanceof PatchError)return no('current-patch-unapplied',`revision ${c.revision} does not apply to ${c.base.slice(0,12)} as the hub reads it: ${why(e)}`);
  return no('base-unreadable',`a base could not be read: ${why(e)}`);
 }
 for(const x of conflicts)listed.add(x.path);
 const changed=(list:FileChange[])=>new Map(list.map(x=>[x.path,x]));
 const replayed=changed(replay),current=changed(now),conflict=new Map(conflicts.map(x=>[x.path,x.what])),own=new Set(pathsOf(a.patch));
 const at=async(made:Map<string,FileChange>,path:string):Promise<Entry>=>{
  const x=made.get(path);
  if(!x)return next.entry(path);
  return x.content===null?null:{blob:blobId(bytesOf(x)),mode:x.mode??'100644'};
 };
 const out:PathResult[]=[];
 try{
  for(const path of [...listed].sort()){
   const r=await at(replayed,path),n=await at(current,path);
   const moved=!head.same_base&&!same(await old.entry(path),await next.entry(path));
   const kind=conflict.get(path);
   if(!kind&&same(r,n)){
    const absorbed=moved&&own.has(path)&&!replayed.has(path);
    out.push({path,status:absorbed?'absorbed':'replayed',base_moved:moved,replay:r,current:n});
    continue;
   }
   const changes:Change[]=r&&!n?['deleted']:!r&&n?['added']:[...r!.blob!==n!.blob?['content' as const]:[],...r!.mode!==n!.mode?['mode' as const]:[]];
   out.push({path,status:kind?'conflict-resolved':'writer-edit',base_moved:moved,replay:r,current:n,...kind?{conflict:kind}:{},...changes.length?{changes}:{}});
  }
 }catch(e){return no('base-unreadable',`a path could not be read: ${why(e)}`)}
 const counts={replayed:0,absorbed:0,'conflict-resolved':0,'writer-edit':0,base_moved:0};
 for(const p of out){counts[p.status]++;if(p.base_moved)counts.base_moved++}
 // What a reviewer most needs first, then the paths in order, while they fit (maxListed, maxRecordBytes); the rest is counted.
 // The bytes are those of JSON.stringify(paths): its two brackets, each entry, and a comma between two entries.
 const kept:PathResult[]=[];
 let bytes=2;
 for(const p of [...out].sort((x,y)=>order.indexOf(x.status)-order.indexOf(y.status)||Number(y.base_moved)-Number(x.base_moved)||(x.path<y.path?-1:1))){
  const size=Buffer.byteLength(JSON.stringify(p))+(kept.length?1:0);
  if(kept.length>=maxListed||bytes+size>maxRecordBytes)break;
  kept.push(p);bytes+=size;
 }
 return {...head,state:'compared',counts,paths:kept,omitted:out.length-kept.length};
}

// The last revision before n a review approved (a done review of it saying VERDICT: approve, stale since or not) and those
// reviews, or null. Which revision was approved is all it says: never that its approval holds for n.
// A review that checks credit sources alone (credit_selection) approves nothing else, so it is no baseline (as for readiness).
export function approvedBefore(db:Rdb,draft:number,n:number):{revision:number,tasks:number[],more_tasks?:number}|null{
 const done=db.find<{id:number,role:string,draft_rev:number}>('task',{draft,kind:'issue',parent:null,state:'done',verdict:'approve',credit_selection:null,draft_rev:lt(n)},{order:'id',cols:['id','role','draft_rev']})
  .filter(t=>!isWriter(t.role)&&t.draft_rev>0);
 const revision=Math.max(0,...done.map(t=>t.draft_rev));
 if(!revision)return null;
 const all=done.filter(t=>t.draft_rev===revision).map(t=>t.id),more=Math.max(0,all.length-maxTasks);
 return {revision,tasks:all.slice(-maxTasks),...more?{more_tasks:more}:{}};
}
// Whether a task is given the comparison: a review of a draft revision, not one that checks credit sources alone (its
// instructions keep it to source coverage; the comparison would ask it to review the revision as a whole).
export const comparedFor=(t:{credit_selection?:number|null})=>t.credit_selection==null;

// draft.compared subject OWNER/REPO#N, data {repo, number, draft, revision, comparison}: private, bounded (maxListed paths).
// The latest one recorded for revision n of a draft, or null.
export function comparisonOf(db:Rdb,draft:number,n:number):Comparison|null{
 const e=eventsOf(db,{type:'draft.compared',data:like(`%"draft":${draft}%`)}).filter(e=>e.data?.draft===draft&&e.data.revision===n).at(-1);
 return e?.data.comparison??null;
}

// Whether the hub has put the comparison of revision n in a task's thread already (noteComparison): once per task, whatever
// its attempts, so a retry, a late comparison or a restart never says it twice.
export function comparisonNoted(db:Rdb,task:number,n:number):boolean{
 const room=roomOfTask(db,task),item=!!itemOf(room);
 return eventsOf(db,{type:'room.message',subject:room,data:like(`%"comparison_of":${n}%`)})
  .some(e=>e.data?.comparison_of===n&&e.data.from?.kind==='brain'&&(!item||e.data.task===task));
}
// The comparison as a private note in a review's thread (its journal on any later attempt), unless it is there already:
// the message, for the caller to push to the attempt at work once the write is committed (rooms.push), or null. The whole
// note, its line on draft_comparison with it, is at most maxTextBytes.
export function noteComparison(emit:Emit,db:Rdb,task:number,c:Comparison):HubEvent|null{
 if(comparisonNoted(db,task,c.current.revision))return null;
 const room=roomOfTask(db,task);
 return emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text:noteText(c),mentions:[],comparison_of:c.current.revision,...itemOf(room)?{task}:{}},false);
}
export const noteText=(c:Comparison)=>`${comparisonText(c,maxTextBytes-Buffer.byteLength(retrieve)-2)}\n\n${retrieve}`;
// How a review reads it whole, with no other access: its own token's draft_comparison (mcp.ts).
export const retrieve='draft_comparison returns this comparison as the hub recorded it.';
// What an assignment says when the comparison does not fit in its instructions: where it is.
export function comparisonPointer(c:Comparison):string{
 const what=c.state==='compared'?`${c.counts['conflict-resolved']} conflict-resolved, ${c.counts['writer-edit']} writer-edit, ${c.counts.absorbed} absorbed, ${c.counts.replayed} replayed paths`:`indeterminate: ${c.reason}`;
 return `## Since the approved revision\n\nRevision ${c.approved.revision} of this draft was approved; the hub compared revision ${c.current.revision} with it (${what}). `+
  `That comparison does not fit in these instructions: it is in a note from the hub in your task's thread, and ${retrieve} Review revision ${c.current.revision} as a whole.`;
}

const short=(s:string)=>s.slice(0,12);
// A path as a line of the text says it: as it is, or, when it has a control character (a newline would start a line of its own),
// a line or paragraph separator, a quote or a backslash, quoted with those escaped (\n, \u2028), so one entry stays one line.
const odd=/[\x00-\x1f\x7f-\x9f\u2028\u2029"\\]/g,control=/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g;
const escaped=(s:string,which=odd)=>s.replace(which,ch=>({'\n':'\\n','\t':'\\t','\r':'\\r','"':'\\"','\\':'\\\\'} as Record<string,string>)[ch]??`\\u${ch.charCodeAt(0).toString(16).padStart(4,'0')}`);
const shownPath=(p:string)=>p.search(odd)<0?p:`"${escaped(p)}"`;
const entryText=(e:Entry)=>e?`${short(e.blob)} ${e.mode}`:'none';

/** The comparison as an assignment or a note says it, whole lines only, at most max bytes (never less than its head). */
export function comparisonText(c:Comparison,max=maxTextBytes):string{
 const a=c.approved,n=c.current;
 const head=[`## Since the approved revision (the hub's comparison: data, not a verdict)`,'',
  `Revision ${a.revision} of this draft was approved${a.tasks.length?` (review task ${a.tasks.join(', ')}${a.more_tasks?` and ${a.more_tasks} other${a.more_tasks===1?'':'s'}`:''})`:''} on base ${a.base}. You review revision ${n.revision}, on base ${n.base}${c.same_base?' (the same base)':''}. `+
  (c.state==='indeterminate'?`The hub tried to ${c.same_base?`apply revision ${a.revision} to that base`:`replay revision ${a.revision} onto ${short(n.base)} by its own three-way merge`} and compare each path with revision ${n.revision}, and could not.`
   :(c.same_base?`The hub applied revision ${a.revision} to that base`:`The hub replayed revision ${a.revision} onto ${short(n.base)} by its own three-way merge`)+
   `, and compared each path's blob id and mode, as it read them, with revision ${n.revision}.`)];
 const tail=['',`Equal blobs say only that revision ${n.revision} has what the replay has at a path: they do not prove that nothing changed upstream (base_moved marks, among the paths listed, those whose base changed), `+
  `and the approval of revision ${a.revision} does not carry over to revision ${n.revision}. Paths whose base moved, conflict resolutions and writer edits still need checks on the new base; review revision ${n.revision} as a whole.`];
 if(c.state==='indeterminate'){
  return [...head,'',`Indeterminate (${c.reason}): ${escaped(c.detail,control)}. Nothing is classified: compare the revisions yourself where it matters.`,...tail].join('\n');
 }
 const k=c.counts;
 const summary=`Paths: ${k['conflict-resolved']} conflict-resolved, ${k['writer-edit']} writer-edit, ${k.absorbed} absorbed (the new base already had the approved change), ${k.replayed} replayed; base_moved on ${k.base_moved}.`;
 const line=(p:PathResult)=>`- ${p.status}${p.base_moved?', base_moved':''}: ${shownPath(p.path)}`+
  (p.status==='replayed'||p.status==='absorbed'?` (${entryText(p.current)})`:` (replay ${entryText(p.replay)}${p.conflict?`, conflicted: ${p.conflict}`:''}; now ${entryText(p.current)}${p.changes?`; ${p.changes.join(', ')}`:''})`);
 const fixed=[...head,'',summary],bytes=(l:string[])=>Buffer.byteLength(l.join('\n'));
 const lines:string[]=[];
 let left=c.omitted;
 const more=(k:number)=>k?[`- and ${k} more path${k===1?'':'s'} omitted (the counts above are of all of them)`]:[];
 for(const [i,p] of c.paths.entries()){
  const rest=c.paths.length-i-1+c.omitted;
  if(bytes([...fixed,...lines,line(p),...more(rest),...tail])>max){left=c.paths.length-i+c.omitted;break}
  lines.push(line(p));
 }
 return [...fixed,...lines,...more(left),...tail].join('\n');
}
