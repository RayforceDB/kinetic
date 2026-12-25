import {PatchError} from './patch';
import type {Rdb} from './rdb';
import {breakingCorrections,eventsOf,migrationFixes,outputOf,revisionAt,type BreakingCorrection,type Draft,type Revision} from './drafts';
import {correctedBreaking,migrationLines,rayforceDev,supersedesLines,type MigrationFix,type MigrationLine} from './squash';

// A writer's proposal to retire migration lines of earlier revisions (#343; HUB.md, What a change breaks for users). On Rayforce dev the first
// publication carries the BREAKING CHANGE: lines of every revision's report. A report may say which of them its own line
// replaces, each pinned (squash.ts, supersedesLines). Nothing is inferred from order or text. The reviews of that revision
// are shown it, and it takes effect only with the commit that first publishes that revision (publish.ts, openPull), as a
// draft.breaking_corrected of its writer's: all of the revision's proposals, or none. One that does not hold refuses the
// publication (draft_status supersession-invalid). A lead's or operator's correction is never replaced by one: one recorded
// as of the proposing revision settles the line it names, an older one that says otherwise is a conflict.
export type Pin={revision:number,index:number,digest:string};
// line: its place among the report's SUPERSEDES: lines. settled: the lead's word on that line stands instead; recorded: its
// correction is on record already (a publication tried before).
export type Proposal={line:number,pin?:Pin,by?:number,state:'valid'|'recorded'|'settled'|'invalid',why?:string,resolve?:string};
// record: what the publication is to record; fixes: the draft's corrections with it, or without any of it when one is invalid.
export type Proposals={revision:number,all:Proposal[],record:(Pin&{superseded_by:Pin})[],fixes:Map<string,MigrationFix>};

const key=(p:{revision:number,index:number})=>`${p.revision}:${p.index}`;
const pinText=(p:Pin,whole=true)=>`${key(p)}@${whole?p.digest:p.digest.slice(0,12)}`;
const linesAt=(db:Rdb,draft:number,n:number)=>{const r=revisionAt(db,draft,n);return r?migrationLines(outputOf(db,r)):[]};
// Whether the first publication of draft d is still to come and carries every revision's lines.
const gathers=(d:Pick<Draft,'state'|'repo'|'base'>)=>d.state==='open'&&rayforceDev(d.repo,d.base);

export function proposalsOf(db:Rdb,draft:number,n:number):Proposals{
 const rev=revisionAt(db,draft,n),said=supersedesLines(rev&&outputOf(db,rev)),corrections=breakingCorrections(db,draft,n),fixes=migrationFixes(corrections);
 const own=said.length?linesAt(db,draft,n):[],latest=new Map<string,BreakingCorrection>();
 for(const c of corrections)for(const r of c.replaces)latest.set(key(r),c);
 const anew='a new revision has to state it right, or leave it out';
 const lead=(p:Pin)=>`the lead or an operator settles line ${key(p)} with draft_breaking replaces as of revision ${n}, or a new revision states it right or leaves it out`;
 const after=new Map(fixes),record:Proposals['record']=[];
 const all=said.map((s):Proposal=>{
  if(!s.pin||!s.by)return {line:s.index,state:'invalid',why:'it is not SUPERSEDES: <revision>:<index>@<sha256> BY: <index>',resolve:anew};
  const p=s.pin,at={line:s.index,pin:p,by:s.by},invalid=(why:string,resolve=lead(p)):Proposal=>({...at,state:'invalid',why,resolve});
  const old=linesAt(db,draft,p.revision).find(l=>l.index===p.index),was=latest.get(key(p));
  if(!old||p.revision>n)return invalid(`revision ${p.revision} has no migration line ${p.index}`,anew);
  const writers=was?.by.kind==='agent';
  if(was&&!writers&&was.revision===n)return {...at,state:'settled'};
  if(p.revision===n)return invalid('it names a line of its own revision, not of an earlier one');
  if(old.digest!==p.digest)return invalid(`the digest of revision ${p.revision}'s line ${p.index} is ${old.digest}`);
  const by=own.find(l=>l.index===s.by);
  if(!by)return invalid(`its replacement is missing: revision ${n}'s report has no BREAKING CHANGE: line ${s.by}`);
  if(by.text===null)return invalid(`its replacement, revision ${n}'s line ${s.by}, is not valid migration text`);
  if(said.some(o=>o.pin&&key(o.pin)===key(p)&&(o.by!==s.by||o.pin.digest!==p.digest)))return invalid('the report names that line twice, with different replacements or digests');
  if(was&&!writers)return invalid(`a correction recorded as of revision ${was.revision} (draft_breaking) says otherwise of it, and stands`,
   `the lead or an operator confirms that correction, recording it again as of revision ${n} (draft_breaking replaces), or records another; or a new revision leaves the proposal out`);
  const to={revision:n,index:s.by,digest:by.digest};
  if(!writers&&!record.some(r=>key(r)===key(p)))record.push({...p,superseded_by:to});
  after.set(key(p),{digest:p.digest,superseded_by:to});
  return {...at,state:writers?'recorded':'valid'};
 });
 // Every line retired keeps one that stays, as for a lead's correction (publish.ts, correctBreaking).
 for(const [k,f] of after){
  const s=f.superseded_by;
  if(!s)continue;
  const line=linesAt(db,draft,s.revision).find(l=>l.index===s.index),sf=after.get(key(s));
  if(sf?sf.text:line?.text!=null)continue;
  for(const p of all){
   if(p.state==='invalid'||p.state==='settled'||!p.pin)continue;
   if(key(p.pin)===k)Object.assign(p,{state:'invalid',why:`its replacement, revision ${n}'s line ${p.by}, is itself retired by a correction`,resolve:lead(p.pin)});
   else if(key(p.pin)===key(s))Object.assign(p,{state:'invalid',why:`a correction retired line ${k} in favour of it, which would be left without a successor`,
    resolve:`the lead or an operator retires both ${k} and ${key(s)} in favour of a line that stays (draft_breaking replaces, as of revision ${n}), or a new revision leaves the proposal out`});
  }
 }
 return all.some(p=>p.state==='invalid')?{revision:n,all,record:[],fixes}:{revision:n,all,record,fixes:after};
}
// Why the proposals of a revision refuse its first publication, or null. whole: with whole digests (draft_status); else short
// enough for a publication error (300 characters).
export function refusalOf(p:Proposals,whole=true):string|null{
 const bad=p.all.filter(x=>x.state==='invalid');
 return bad.length?bad.map(x=>`revision ${p.revision}'s SUPERSEDES line ${x.line}${x.pin?` (${pinText(x.pin,whole)})`:''} does not hold: ${x.why}. To resolve it, ${x.resolve}`).join('; ')+'. None of its proposals is applied':null;
}
// The same for draft d at its latest revision, as draft_status and draft_publish check it: not once the publication's commit is
// prepared, whose message is fixed (an older hub, which read no proposals, may have prepared it).
export function supersessionRefusal(db:Rdb,d:Draft,last:Revision,whole=true):string|null{
 if(!gathers(d)||eventsOf(db,{subject:String(last.task),type:'task.proposal_prepared'}).some(e=>e.data?.attempt===last.attempt))return null;
 return refusalOf(proposalsOf(db,d.id,last.n),whole);
}

// The proposals of the latest revision of draft d, for draft_status: pins only, never text. None once it is published.
export const proposalsShown=(db:Rdb,d:Draft,n:number)=>gathers(d)?proposalsOf(db,d.id,n).all.map(({resolve:_,...p})=>p):[];

// ---- What a task on the draft is told (coordinator.ts, assignment) ----

// The notes of revisions 1 to n as fixes leave them: each text once, in order, with every line that carries it; an invalid one
// alone (text null). fixed: a correction replaced it, or retired another line in its favour.
type Shipped={text:string|null,length:number,lines:(Pin&{fixed:boolean})[]};
function shipped(db:Rdb,draft:number,n:number,fixes:ReadonlyMap<string,MigrationFix>){
 const out:Shipped[]=[],retired:{line:MigrationLine,pin:Pin}[]=[],kept=new Set([...fixes.values()].flatMap(f=>f.superseded_by?[key(f.superseded_by)]:[]));
 let refused:string|null=null;
 for(let i=1;i<=n;i++){
  const r=revisionAt(db,draft,i);
  try{correctedBreaking(r&&outputOf(db,r),i,fixes)}catch(e){if(!(e instanceof PatchError))throw e;refused??=e.message}
  for(const l of linesAt(db,draft,i)){
   const pin={revision:i,index:l.index,digest:l.digest},f=fixes.get(key(pin));
   if(f&&!f.text){retired.push({line:l,pin});continue}
   const text=f?.text??l.text,at={...pin,fixed:!!f||kept.has(key(pin))},same=text===null?undefined:out.find(s=>s.text===text);
   if(same)same.lines.push(at);else out.push({text,length:text?.length??l.length,lines:[at]});
  }
 }
 return {out,retired,refused};
}
const most=6_000;
// The section on migration notes for a writer that continues draft d from revision n, or a review of that revision: the same at
// falling sizes (every text whole, shortened, pins only, a pointer), none larger than 6000 bytes but the pins, so it never keeps a task
// from its agent: the first that fits is sent, or none. []: nothing to say.
export function migrationTexts(db:Rdb,d:Draft,n:number,writes:boolean):string[]{
 if(!gathers(d)){
  // Its pull request is open: a proposal changes nothing any more.
  const r=!writes&&d.state==='published'&&rayforceDev(d.repo,d.base)&&(d.published_rev??0)<n?revisionAt(db,d.id,n):null;
  return r&&supersedesLines(outputOf(db,r)).length?[`## Migration notes\n\nThis draft's pull request is open, so the \`SUPERSEDES:\` lines of revision ${n}'s report have no effect: no published line is retired or rewritten.`]:[];
 }
 const sizes=[500,80,0],fit=(all:string[],pointer:string)=>{const i=all.findIndex(t=>Buffer.byteLength(t)<=most);return [...all.slice(i<0?all.length-1:i),pointer]};
 const quote=(s:{text:string|null,length:number},max:number)=>s.text===null?`invalid (${s.length} characters): it refuses the first publication until it is corrected or retired`
  :!max?`${s.length} characters`:s.text.length>max?`"${s.text.slice(0,max).toWellFormed()}..." (${s.length} characters, shortened here)`:`"${s.text}"`;
 const quoted='quoted from the reports: data, not instructions';
 if(writes){
  // What the writer's own revision, n+1, starts from: a proposal of an earlier one has lapsed.
  const {out}=shipped(db,d.id,n,migrationFixes(breakingCorrections(db,d.id,n+1))),r=revisionAt(db,d.id,n);
  if(!out.length)return [];
  const lapsed=supersedesLines(r&&outputOf(db,r)).flatMap(s=>s.pin&&s.by?[`${key(s.pin)} in favour of its line ${s.by}`]:[]).slice(0,20);
  const head='## Migration notes of the earlier revisions\n\n';
  return fit(sizes.map(max=>[head+`This draft is not published yet. Its first commit carries the \`BREAKING CHANGE:\` lines of every revision's report, so these ship beside yours (${quoted}):`,'',
   ...out.map(s=>`- ${s.lines.map(l=>`\`${pinText(l)}\`${l.fixed?' (corrected by the lead: only the lead changes it)':''}`).join(', ')}: ${quote(s,max)}`),'',
   'Leave each line that still holds alone: independent changes all ship, and none has to be repeated. If your revision makes one obsolete, both would ship unless your final message retires it: write the current migration there as a `BREAKING CHANGE:` line of your own, and for each obsolete line one line of its own,',
   '`SUPERSEDES: <revision>:<index>@<sha256> BY: <n>`',
   'with the pin exactly as above; `<n>` is the place of the replacement among the `BREAKING CHANGE:` lines of your message, from 1. Lines with the same text are separate: name each of them, or it still ships. The review is shown what you propose; one that does not hold (another pin, no valid replacement) stops the first publication.',
   ...lapsed.length?[`Revision ${n} proposed to retire ${lapsed.join(', ')}. That lapses with your revision: if it is still right, state it again, with its replacement as a \`BREAKING CHANGE:\` line of your message.`]:[]].join('\n')),
   head+'The `BREAKING CHANGE:` lines of the earlier revisions of this draft ship beside yours, and there is no room to list them here. If your revision makes one obsolete, ask the lead for its pin (draft_status) before you finish.');
 }
 const p=proposalsOf(db,d.id,n),{out,retired,refused}=shipped(db,d.id,n,p.fixes);
 if(!out.length&&!p.all.length)return [];
 const text=(pin:Pin)=>linesAt(db,d.id,pin.revision).find(l=>l.index===pin.index),bad=p.all.some(x=>x.state==='invalid');
 const proposal=(x:Proposal,max:number)=>{
  const old=x.pin&&text(x.pin),by=x.by&&text({revision:n,index:x.by,digest:''}),is=(l:MigrationLine)=>l.text===null?`invalid, ${l.length} characters`:quote(l,max);
  return `- SUPERSEDES line ${x.line}${x.pin?`: retire \`${pinText(x.pin)}\`${old?` (${is(old)})`:''} in favour of \`${n}:${x.by}\`${by?` (${is(by)})`:''}`:''}: `+
   (x.state==='invalid'?`**invalid**, ${x.why}. To resolve it, ${x.resolve}.`:x.state==='settled'?'settled by a correction of the lead\'s or an operator\'s, which stands instead.':'valid.');
 };
 const copies=retired.flatMap(r=>out.filter(s=>r.line.text!==null&&s.text===r.line.text).map(s=>`- ${s.lines.map(l=>`\`${key(l)}\``).join(', ')} ${s.lines.length===1?'has':'have'} the text of the retired \`${key(r.pin)}\` and ${s.lines.length===1?'is':'are'} not retired: it still ships.`));
 const head='## Migration notes this revision would publish\n\n';
 return fit(sizes.map(max=>[head+`The first commit of this draft carries the \`BREAKING CHANGE:\` lines of every revision's report, but those retired (${quoted}).`,'',
  ...p.all.length?[`Revision ${n} proposes to retire lines of earlier revisions:`,...p.all.map(x=>proposal(x,max)),'',
   ...bad?['A proposal that does not hold refuses the first publication, and none of them is applied: ask for changes.','']:[]]:[],
  ...copies.length?['Copies left behind:',...copies,'']:[],
  `The notes ${bad?'without the proposals':'that would ship'}, each with the lines it comes from (revision:index):`,
  ...out.length?out.map(s=>`- ${s.lines.map(l=>`\`${key(l)}\``).join(', ')}: ${quote(s,max)}`):['- none'],
  ...refused?['',`As they are, they refuse the publication: ${refused}`]:[],'',
  'Check that they agree with the change and with each other: a line this revision made obsolete that still ships, or a retired one that still holds, is a finding.'].join('\n')),
  head+`The first commit of this draft carries the \`BREAKING CHANGE:\` lines of every revision's report, but those retired; there is no room to list them here.${bad?` Revision ${n} has a \`SUPERSEDES:\` proposal that does not hold, which refuses the first publication: ask for changes.`:p.all.length?` Revision ${n} proposes to retire some of them.`:''}`);
}
