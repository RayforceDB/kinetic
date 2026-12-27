import type {Coordinator} from './coordinator';
import {draftOfPull,breakingCorrections,eventsOf,migrationFixes,outputOf,revisionAt,type Draft} from './drafts';
import {PatchError} from './patch';
import type {Blocker} from './prs';
import type {ProjectItems} from './project-items';
import type {Rdb} from './rdb';
import {closingDirective,references,scopeStored} from './scope';
import {breakingOf,breakingTrailer,conventional,correctedBreaking,squashMessage,trailer,type MigrationFix} from './squash';

export const pullCommitsMax=250;

// A cumulative revision can include several reports. Carry earlier declarations
// forward: only the last paragraph of the last commit survives as trailers.
export function publishedNotes(db:Rdb,coord:Coordinator,d:Draft,n:number,fixes:ReadonlyMap<string,MigrationFix>=migrationFixes(breakingCorrections(db,d.id))){
 // Lines corrected before the first publication (draft_breaking replaces) read as corrected; every other line as strictly as ever.
 const notes=new Set<string>();
 for(let i=1;i<=n;i++){
  const rev=revisionAt(db,d.id,i),writer=rev&&coord.task(rev.task),output=rev?outputOf(db,rev):undefined;
  if(!writer||output===undefined)throw new PatchError(`Rayforce dev: cannot verify revision ${i}'s migration report`);
  const author=coord.attempt(writer.id,rev!.attempt);
  if(!author?.login||!author.account)throw new PatchError(`Rayforce dev: missing writer credit for revision ${i}`);
  for(const note of correctedBreaking(output,i,fixes))notes.add(note);
 }
 return [...notes];
}

// Rayforce .github/release_notes.py (582d0cd1), unfenced and message_end.
// A fence leaves a paragraph boundary. GitHub may add several credit paragraphs.
function unfenced(body:string){
 const out:string[]=[];
 let fence='';
 for(const line of body.split('\n')){
  const mark=/^[ \t]*(`{3,}|~{3,})/.exec(line)?.[1];
  if(!fence){
   if(mark){fence=mark;out.push('')}
   else out.push(line);
  }else if(mark?.startsWith(fence)&&line.trim()===mark)fence='';
 }
 return out.join('\n');
}
const credit=/^(?:[a-z]+-)+by[ \t]*:/i;
const ends=/^(?:BREAKING[ -]CHANGE[ \t]*:|[A-Z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+[ \t]*:|(?:Fixes|Fixed|Closes|Closed|Resolves|Resolved|Refs|Part of)[ \t]*:?[ \t]+(?:[\w./-]*#\d|https?:\/\/))/;
export function rayFooter(message:string){
 const paragraphs=unfenced(message).trim().split(/\n[ \t]*\n/);
 while(paragraphs.length>1&&paragraphs.at(-1)!.trim().split('\n').every(l=>credit.test(l)||/^-{3,}[ \t]*$/.test(l)))paragraphs.pop();
 const lines=paragraphs.at(-1)!.replace(/^\n+|\n+$/g,'').split('\n');
 // trailers(): continuing prose changes the migration even when its first line
 // looks right. Continuations don't count towards the one-quarter threshold.
 let own=0,closing=0;
 const trailers:{key:string,value:string,breaking:boolean}[]=[];
 let last:typeof trailers[number]|undefined;
 for(const line of lines){
  if(last?.breaking&&!ends.test(line)||/^[ \t]/.test(line)){
   if(last)last.value+=' '+line.trim();
   continue;
  }
  own++;
  const m=/^(BREAKING CHANGE|[a-zA-Z0-9-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
  last=undefined;
  if(m){
   last={key:m[1]!,value:m[2]!.trim(),breaking:/^BREAKING[ -]CHANGE$/i.test(m[1]!)};
   trailers.push(last);
  }else if(/^(?:Fixes|Fixed|Closes|Closed|Resolves|Resolved|Refs|Part of)\b/i.test(line))closing++;
 }
 if(4*(trailers.length+closing)<own)trailers.length=0;
 return {lines,notes:trailers.filter(t=>t.breaking).map(t=>t.value.trim().replace(/\s+/g,' ')).filter(Boolean),
  credits:trailers.filter(t=>t.key==='Co-authored-by').map(t=>'Co-authored-by: '+t.value)};
}

const unknown=(why:string):Blocker[]=>[{kind:'squash-unknown',detail:`Rayforce dev squash unknown: ${why}`}];
const validSha=(sha:unknown):sha is string=>typeof sha==='string'&&/^[a-f0-9]{40}$/.test(sha);
// A count and a matching tip alone can still splice pages from two heads.
// In oldest-first order every earlier commit must be reachable from the tip.
export async function squashHistory(items:Pick<ProjectItems,'call'>,repo:string,number:number,pr:Record<string,any>){
 const total=pr.commits,head=pr.head?.sha;
 if(!Number.isSafeInteger(total)||total<1||total>pullCommitsMax)return {why:`expected 1 to ${pullCommitsMax} commits`};
 if(!head||typeof pr.title!=='string'||typeof pr.body!=='string'&&pr.body!==null)return {why:'missing head, title or description'};
 const messages:string[]=[],parents=new Map<string,string[]>();
 try{
  for(let page=1;messages.length<total;page++){
   const r=await items.call(repo,'GET',`/pulls/${number}/commits?per_page=100&page=${page}`,undefined,8*1024*1024);
   const count=Math.min(100,total-messages.length);
   if(r.status!==200||!Array.isArray(r.body)||r.body.length!==count||r.next&&messages.length+count===total)
    return {why:`incomplete or inconsistent commit page ${page}`};
   for(const c of r.body){
    const text=c?.commit?.message;
    if(!validSha(c?.sha)||parents.has(c.sha)||typeof text!=='string'||!text.trim())
     return {why:'invalid commit, duplicate or missing message'};
    if(!Array.isArray(c.parents)||c.parents.some((p:{sha?:unknown}|null)=>!validSha(p?.sha)))return {why:'invalid commit parent'};
    parents.set(c.sha,c.parents.map((p:{sha:string})=>p.sha));
    messages.push(text);
   }
  }
  const reachable=new Set([head]),seen=new Set<string>();
  for(const [sha,from] of [...parents].reverse()){
   if(!reachable.has(sha))return {why:'commit order or ancestry disagrees with PR head'};
   seen.add(sha);
   for(const p of from){
    if(seen.has(p))return {why:'parent does not precede its child'};
    reachable.add(p);
   }
  }
  const check=await items.call(repo,'GET',`/pulls/${number}`),now=check.body as typeof pr;
  if(check.status!==200||now?.head?.sha!==head||now.base?.ref!=='dev'||now.base.sha!==pr.base.sha||
   now.commits!==total||now.title!==pr.title||now.body!==pr.body||now.state!=='open'||now.draft!==pr.draft)
   return {why:'pull request changed during commit read'};
 }catch{return {why:'could not read commits or confirm head'}}
 return {messages,shas:[...parents.keys()]};
}

export async function liveSquash(db:Rdb,coord:Coordinator,items:ProjectItems,d:Draft,number:number,pr:Record<string,any>){
 const repo=d.repo;
 if(!d.published_rev||!d.pull_task||!d.pushed_sha)return unknown('missing publication evidence');
 const history=await squashHistory(items,repo,number,pr);
 if(history.why!==undefined)return unknown(history.why);
 const {messages,shas}=history;
 const task=coord.task(d.pull_task);
 if(!task||!shas.includes(d.pushed_sha)||draftOfPull(db,repo,number)?.pushed_sha!==d.pushed_sha)return unknown('published commit or task missing');
 const scope=scopeStored(task),link=references(task,scope).body;
 const {subject,message}=squashMessage(pr.title,messages),footer=rayFooter(message);
 const blockers:Blocker[]=[];
 const match=conventional.exec(subject);
 if(!match||/[\r\n]/.test(subject)||subject!==pr.title)blockers.push({kind:'squash-subject',detail:'Rayforce dev needs a conventional squash subject matching the PR title'});
 const text=[pr.title,pr.body,...messages].join('\n');
 if(!pr.body?.startsWith(link)||!footer.lines.includes(link)||(scope.partial?text:text.replaceAll(link,'')).match(closingDirective))
  blockers.push({kind:'squash-scope',detail:`Rayforce dev: expected ${link} in description and final footer, no other closing directive`});
 let notes:Set<string>;
 try{notes=new Set(publishedNotes(db,coord,d,d.published_rev))}
 catch(e){return [...blockers,...unknown(e instanceof PatchError?e.message:'cannot verify published reports')]}
 const people=coord.draftContributors(d.id,0,d.published_rev);
 const prepared=eventsOf(db,{subject:String(task.id),type:'task.proposal_prepared'}).at(-1)?.data?.credited;
 if(Array.isArray(prepared))people.push(...prepared);
 for(const e of eventsOf(db,{subject:`${repo}#${d.number}`,type:'draft.credited'}))
  if(e.data?.draft===d.id&&Array.isArray(e.data.credited))people.push(...e.data.credited);
 for(const e of eventsOf(db,{subject:`${repo}#${d.number}`,type:'draft.breaking'}))
  if(e.data?.draft===d.id&&typeof e.data.text==='string')notes.add(e.data.text);
 const credits=new Set(people.map(trailer));
 let malformed=false;
 for(const prior of messages){
  try{for(const note of breakingOf(unfenced(prior),'history'))notes.add(note)}
  catch(e){if(!(e instanceof PatchError))throw e;malformed=true}
 }
 // Old consolidations can predate the recorded credit list. Read the
 // published footer, excluding separate credit paragraphs added below it.
 const published=messages[shas.indexOf(d.pushed_sha)]!;
 for(const line of rayFooter(published).credits)credits.add(line);
 const missing=[...notes].filter(n=>!footer.lines.includes(breakingTrailer(n))||!footer.notes.includes(n));
 if(malformed||missing.length||match?.[1]&&!footer.notes.length)
  blockers.push({kind:'squash-migration',detail:`Rayforce dev: missing or changed BREAKING CHANGE in final footer: ${missing.join(' | ').slice(0,500)||(malformed?'malformed declaration':'marked breaking without migration')}`});
 const lost=[...credits].filter(c=>!footer.lines.includes(c)||!footer.credits.includes(c));
 if(lost.length||!people.length)blockers.push({kind:'squash-credit',detail:`Rayforce dev: missing final writer or inherited credit: ${lost.join(', ').slice(0,500)}`});
 return blockers;
}
