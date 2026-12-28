import type {Coordinator} from './coordinator';
import {draftOfPull,breakingCorrections,eventsOf,migrationFixes,migrationRetirements,outputOf,revisionAt,type Draft} from './drafts';
import {PatchError} from './patch';
import type {Blocker} from './prs';
import type {ProjectItems} from './project-items';
import type {Rdb} from './rdb';
import {closingDirective,references,scopeStored} from './scope';
import {rayFooter,declarations as historyDeclarations,breakingOf,breakingTrailer,conventional,correctedBreaking,squashMessage,trailer,type MigrationFix} from './squash';

export const pullCommitsMax=250;

// A cumulative revision can include several reports. Carry earlier declarations
// forward: only the last paragraph of the last commit survives as trailers.
export function publishedNotes(db:Rdb,coord:Coordinator,d:Draft,n:number,fixes:ReadonlyMap<string,MigrationFix>=migrationFixes(breakingCorrections(db,d.id))){
 // Lines explicitly corrected (draft_breaking replaces) read as corrected; every other line as strictly as ever.
 const notes=new Set<string>();
 for(let i=1;i<=n;i++){
  const rev=revisionAt(db,d.id,i),writer=rev&&coord.task(rev.task),output=rev?outputOf(db,rev):undefined;
  if(!writer||output===undefined)throw new PatchError(`Rayforce dev: cannot verify revision ${i}'s migration report`);
  const author=coord.attempt(writer.id,rev!.attempt);
  if(!author?.login||!author.account)throw new PatchError(`Rayforce dev: missing writer credit for revision ${i}`);
  for(const note of correctedBreaking(output,i,fixes))notes.add(note);
 }
 // A draft_breaking declaration is independent of any equal report pin.
 for(const e of eventsOf(db,{subject:`${d.repo}#${d.number}`,type:'draft.breaking'}))
  if(e.data?.draft===d.id&&typeof e.data.text==='string')notes.add(breakingOf(breakingTrailer(e.data.text),true)[0]!);
 return [...notes];
}

export {rayFooter,declarations as historyDeclarations} from './squash';

// Preserve destination trailers as text. Only inherited() verifies source accounts.
export function historyCredits(declarations:string){
 const lines:string[]=[];
 for(const line of declarations.split('\n')){
  if(!/^\s*co-authored-by\s*:/i.test(line))continue;
  const match=/^Co-authored-by\s*:\s*([^<>]+)<([^<>\s@]+@[^<>\s@]+)>$/i.exec(line.trim());
  if(!match||!match[1]!.trim())throw new PatchError('Rayforce dev: malformed credit: '+line.trim().slice(0,200));
  lines.push(`Co-authored-by: ${match[1]!.trim()} <${match[2]}>`);
 }
 return lines;
}

const unknown=(why:string):Blocker[]=>[{kind:'squash-unknown',detail:`Rayforce dev squash unknown: ${why}`}];
const validSha=(sha:unknown):sha is string=>typeof sha==='string'&&/^[a-f0-9]{40}$/.test(sha);
// A count and a matching tip alone can still splice pages from two heads.
// In oldest-first order every earlier commit must be reachable from the tip.
export async function squashHistory(items:Pick<ProjectItems,'call'>,repo:string,number:number,pr:Record<string,any>){
 const total=pr.commits,head=pr.head?.sha;
 if(!Number.isSafeInteger(total)||total<1||total>pullCommitsMax)return {why:`expected 1 to ${pullCommitsMax} commits`};
 if(!head||typeof pr.title!=='string'||typeof pr.body!=='string'&&pr.body!==null)return {why:'missing head, title or description'};
 const commits:Record<string,any>[]=[],messages:string[]=[],parents=new Map<string,string[]>();
 try{
  for(let page=1;messages.length<total;page++){
   const r=await items.call(repo,'GET',`/pulls/${number}/commits?per_page=100&page=${page}`,undefined,8*1024*1024);
   const count=Math.min(100,total-messages.length);
   if(r.status===200&&Array.isArray(r.body)&&r.body.length<count)
    return {why:`GitHub listed ${messages.length+r.body.length} of the ${total} commits of ${repo}#${number}: incomplete commit page ${page}`};
   if(r.status!==200||!Array.isArray(r.body)||r.body.length!==count||r.next&&messages.length+count===total)
    return {why:`incomplete or inconsistent commit page ${page}`};
   for(const c of r.body){
    const text=c?.commit?.message;
    if(!validSha(c?.sha)||parents.has(c.sha)||typeof text!=='string'||!text.trim())
     return {why:'invalid commit, duplicate or missing message'};
    if(!Array.isArray(c.parents)||c.parents.some((p:{sha?:unknown}|null)=>!validSha(p?.sha)))return {why:'invalid commit parent'};
    parents.set(c.sha,c.parents.map((p:{sha:string})=>p.sha));
    commits.push(c);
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
  if(check.status===200&&(now?.state==='closed'||now?.merged===true))
   return {why:`https://github.com/${repo}/pull/${number} was ${now.merged?'merged':'closed'} during commit read`};
  if(check.status!==200||now?.head?.sha!==head||now.base?.ref!=='dev'||now.base.sha!==pr.base.sha||
   now.commits!==total||now.title!==pr.title||now.body!==pr.body||now.state!=='open'||now.draft!==pr.draft)
   return {why:'pull request changed during commit read'};
 }catch{return {why:'could not read commits or confirm head'}}
 return {commits,messages,shas:[...parents.keys()]};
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
 let notes:Set<string>,through:Map<string,number>;
 try{
  notes=new Set(publishedNotes(db,coord,d,d.published_rev));
  through=migrationRetirements(db,d,shas);
 }
 catch(e){return [...blockers,...unknown(e instanceof PatchError?e.message:'cannot verify published reports')]}
 const people=coord.draftContributors(d.id,0,d.published_rev);
 const prepared=eventsOf(db,{subject:String(task.id),type:'task.proposal_prepared'}).at(-1)?.data?.credited;
 if(Array.isArray(prepared))people.push(...prepared);
 for(const e of eventsOf(db,{subject:`${repo}#${d.number}`,type:'draft.credited'}))
  if(e.data?.draft===d.id&&Array.isArray(e.data.credited))people.push(...e.data.credited);
 const credits=new Set(people.map(trailer));
 let malformed=false;
 for(const [i,prior] of messages.entries()){
  const declarations=historyDeclarations(prior);
  if(through.size)try{for(const line of historyCredits(declarations))credits.add(line)}
  catch(e){if(!(e instanceof PatchError))throw e;blockers.push({kind:'squash-credit',detail:e.message})}
  try{for(const note of breakingOf(declarations,'history'))if(i>=(through.get(note)??0))notes.add(note)}
  catch(e){if(!(e instanceof PatchError))throw e;malformed=true}
 }
 // Old consolidations can predate the recorded credit list. Read the
 // published footer, excluding separate credit paragraphs added below it.
 const published=messages[shas.indexOf(d.pushed_sha)]!;
 for(const line of rayFooter(published).credits)credits.add(line);
 const missing=[...notes].filter(n=>!footer.lines.includes(breakingTrailer(n))||!footer.notes.includes(n));
 if(through.size&&!missing.length&&footer.notes.length!==notes.size)
  blockers.push({kind:'squash-migration',detail:'Rayforce dev: unexpected or duplicate BREAKING CHANGE in final footer'});
 if(malformed||missing.length||match?.[1]&&!footer.notes.length)
  blockers.push({kind:'squash-migration',detail:`Rayforce dev: missing or changed BREAKING CHANGE in final footer: ${missing.join(' | ').slice(0,500)||(malformed?'malformed declaration':'marked breaking without migration')}`});
 const lost=[...credits].filter(c=>!footer.lines.includes(c)||!footer.credits.includes(c));
 if(through.size&&!lost.length&&footer.credits.length!==credits.size)
  blockers.push({kind:'squash-credit',detail:'Rayforce dev: unexpected or duplicate Co-authored-by credit in final footer'});
 if(lost.length||!people.length)blockers.push({kind:'squash-credit',detail:`Rayforce dev: missing final writer or inherited credit: ${lost.join(', ').slice(0,500)}`});
 return blockers;
}
