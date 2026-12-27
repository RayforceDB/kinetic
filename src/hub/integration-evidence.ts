import {eventsOf,type Draft,type Revision} from './drafts';
import type {Rdb} from './rdb';

// Where a review's checks ran (#372, HUB.md, Integration evidence). A draft revision is written and reviewed on its
// assigned parent (the commit its task started from); its base branch may move meanwhile, and a clean merge into the
// new head is no test result: both sides can pass alone and the combination fail. The hub keeps four facts apart:
//
// - the assigned parent: the revision's base_ref, the review task's ref;
// - the observed target: the base branch's head commit, full SHA, as the hub's own base check last read it
//   (pipeline.ts, checkBase), with the revision's paths upstream changed too since the parent (overlap); a read that
//   failed is recorded as such (commit null), and says nothing either way;
// - the tested tree: the Git tree object ID of the scratch integration a reviewer says it ran checks on, beside the
//   exact target commit it integrated into. A tree ID is not a fetchable commit, and the hub never checks it;
// - the outcome: each check a reviewer says it ran, pass or fail, on the parent or on an integration.
//
// Execution and outcomes are what reviewers report, never verified by the hub: a clean merge, a replay, equal files, a
// matching tree or an approval is no test result. A report is read only from these strict RAN lines; anything else
// (an ordinary RAN: or CHECKED: line, a malformed or cut one, a report from before this existed) leaves the
// integration unknown, and changes nothing about the approval the other RAN/CHECKED rules already count.
//
//   RAN: parent ref=<40-hex assigned parent> result=pass|fail check=<command or probe — what was seen>
//   RAN: integration target=<40-hex target commit> tree=<40- or 64-hex tree> result=pass|fail check=<...>
//
// draft.base_observed  subject OWNER/REPO#N, data {repo, number, draft, revision, parent, base, commit|null, overlap, upstream, conflicts|null}
//                      once per draft, revision, commit and overlap (private). upstream: a digest of what the commit has at the
//                      overlap, so a commit that moved only other paths is known to need no other run: checks reported on an
//                      integration into a commit with the same upstream are not asked for again, though they stay stale
//                      for the new commit (never relabelled as a pass there)
// draft.evidence       subject OWNER/REPO#N, data {repo, number, draft, revision, task, attempt, role, parent, runs, rejected,
//                      contradicted?} (private): a review's structured RAN lines, as reported

export type Run={kind:'parent',ref:string,result:'pass'|'fail',check:string}
 |{kind:'integration',target:string,tree:string,result:'pass'|'fail',check:string};
export const maxRuns=10,maxCheck=300,maxOverlap=50;

const runLine=/^[ \t>#*_`-]*RAN[ \t*_`]*:[ \t*_`]*(parent|integration)\b(.*)$/gim;
const sha1=/^[0-9a-f]{40}$/,tree=/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/**
 * The structured RAN lines of a review's final message: those that hold exactly (above), and how many said parent or
 * integration and were not taken (rejected: malformed, cut, a parent other than the one given). At most maxRuns are kept,
 * failed integration checks first (in the order said), and omitted says how many valid ones were not; failed says whether
 * any valid line reported a failed integration check, kept or not (#372: a failure is never dropped for room).
 */
export function runsSaid(output:string|null|undefined,parent:string|null):{runs:Run[],rejected:number,omitted:number,failed:boolean}{
 const all:Run[]=[];
 let rejected=0;
 for(const m of (output??'').matchAll(runLine)){
  const kind=m[1]!.toLowerCase(),rest=m[2]!.replace(/[ \t*_`]+$/,'').trim();
  const f=/^(?:ref=(\S+)|target=(\S+)[ \t]+tree=(\S+))[ \t]+result=(pass|fail)[ \t]+check=(\S.*)$/i.exec(rest);
  const check=f?.[5]?.trim()??'',result=f?.[4]?.toLowerCase() as 'pass'|'fail'|undefined;
  if(!f||!result||check.length>maxCheck){rejected++;continue}
  if(kind==='parent'&&f[1]&&sha1.test(f[1])&&parent!==null&&f[1]===parent)all.push({kind,ref:f[1],result,check});
  else if(kind==='integration'&&f[2]&&f[3]&&sha1.test(f[2])&&tree.test(f[3]))all.push({kind,target:f[2],tree:f[3],result,check});
  else rejected++;
 }
 const failing=all.filter(isFailure),keep=new Set([...failing,...all.filter(r=>!isFailure(r))].slice(0,maxRuns));
 return {runs:all.filter(r=>keep.has(r)),rejected,omitted:all.length-keep.size,failed:failing.length>0};
}
const isFailure=(r:Run)=>r.kind==='integration'&&r.result==='fail';
// A report that says an integration check failed: it asks for changes, whatever its verdict (coordinator.ts).
export const failedIntegration=(runs:readonly Run[])=>runs.some(isFailure);

export type Observation={seq:number,revision:number,parent:string|null,base:string|null,commit:string|null,overlap:string[],more:number,upstream:string,conflicts:number|null};
const subject=(d:Pick<Draft,'repo'|'number'>)=>`${d.repo}#${d.number}`;
const observations=(db:Rdb,d:Pick<Draft,'id'|'repo'|'number'>):Observation[]=>eventsOf(db,{type:'draft.base_observed',subject:subject(d)}).filter(e=>e.data?.draft===d.id)
 .map(({seq,data:x})=>({seq,revision:x.revision,parent:x.parent??null,base:x.base??null,commit:typeof x.commit==='string'?x.commit:null,
  overlap:Array.isArray(x.overlap)?x.overlap:[],more:typeof x.more==='number'?x.more:0,upstream:typeof x.upstream==='string'?x.upstream:'',conflicts:x.conflicts??null}));
/** The hub's latest base observation of a draft, or null: read from what was recorded, never from GitHub. */
export const lastObservation=(db:Rdb,d:Pick<Draft,'id'|'repo'|'number'>):Observation|null=>observations(db,d).at(-1)??null;
/** Whether an observation is new: another revision, commit, overlap or upstream content than the last one recorded. */
export function observed(db:Rdb,d:Pick<Draft,'id'|'repo'|'number'>,o:{revision:number,commit:string|null,overlap:string[],upstream:string}){
 const was=lastObservation(db,d);
 return !was||was.revision!==o.revision||was.commit!==o.commit||was.upstream!==o.upstream||JSON.stringify(was.overlap)!==JSON.stringify(o.overlap);
}
/** The commits of a revision's observations with the same upstream content at the overlap as this one, this one's included. */
export const sameUpstream=(db:Rdb,d:Pick<Draft,'id'|'repo'|'number'>,o:Observation)=>new Set(observations(db,d)
 .filter(x=>x.revision===o.revision&&x.commit!==null&&x.upstream===o.upstream&&JSON.stringify(x.overlap)===JSON.stringify(o.overlap)).map(x=>x.commit!));

export type Reported={task:number,attempt:number,role:string,seq:number,parent:string|null,runs:Run[],rejected:number,omitted:number,contradicted?:boolean};
/** What reviews of a revision reported with structured RAN lines, oldest first. */
export function reportedAt(db:Rdb,d:Pick<Draft,'id'|'repo'|'number'>,revision:number):Reported[]{
 return eventsOf(db,{type:'draft.evidence',subject:subject(d)}).filter(e=>e.data?.draft===d.id&&e.data.revision===revision)
  .map(e=>({task:e.data.task,attempt:e.data.attempt,role:e.data.role,seq:e.seq,parent:e.data.parent??null,runs:Array.isArray(e.data.runs)?e.data.runs:[],rejected:e.data.rejected??0,omitted:e.data.omitted??0,...e.data.contradicted?{contradicted:true}:{}}));
}
/**
 * Whether a review already reported a check on the integration of this revision into the observed commit, or into another with
 * the same content at the overlap (only unrelated paths moved since): asked for no more.
 */
export function integrationReported(db:Rdb,d:Pick<Draft,'id'|'repo'|'number'>,o:Observation){
 if(o.commit===null)return false;
 const same=sameUpstream(db,d,o);
 same.add(o.commit);
 return reportedAt(db,d,o.revision).some(r=>r.runs.some(x=>x.kind==='integration'&&same.has(x.target)));
}

// unknown: no integration evidence, or no observation it can be held against (none yet, or the last read failed).
// parent-only: checks reported on the assigned parent alone. passed / failed: checks reported on the integration into the
// target last observed (failed when any of them failed). stale: integration checks reported for another target only.
export type IntegrationState='unknown'|'parent-only'|'passed'|'failed'|'stale';
export type Integration={state:IntegrationState,parent:string|null,
 observed:{base:string|null,commit:string|null,at:number,overlap:string[],more:number,conflicts:number|null,unavailable?:true}|null,
 // The overlap moved upstream since the parent, merged without a conflict, and no review reported checks on that integration
 // (or on one into a commit with the same content there): the reviewer is asked. A conflict is no clean merge: its own
 // round (draft.conflict) comes first, and no one is asked to test it.
 retest:boolean,
 // At most maxEvidence runs, failed integration checks first; omitted: how many more were reported (kept or not kept).
 evidence:({task:string,attempt:number,role:string,reported_by:'reviewer',current:boolean}&Run)[],omitted:number,rejected:number,contradicted:string[]};
export const maxEvidence=20;
/** The integration evidence of a draft's latest revision, from what was recorded only. Never a blocker by itself. */
export function integrationOf(db:Rdb,d:Pick<Draft,'id'|'repo'|'number'|'base_ref'>,last:Pick<Revision,'n'|'base_ref'>):Integration{
 const parent=last.base_ref??null,o=lastObservation(db,d),obs=o&&o.revision===last.n?o:null;
 const commit=obs?.commit??null,reports=reportedAt(db,d,last.n);
 const listed=reports.flatMap(r=>r.runs.map(x=>({task:String(r.task),attempt:r.attempt,role:r.role,reported_by:'reviewer' as const,...x,
  current:x.kind==='integration'?commit!==null&&x.target===commit:parent!==null&&x.ref===parent})));
 // The newest, with every failed integration check kept first: the evidence that explains a failed state is never dropped.
 const keep=new Set([...listed.filter(isFailure).slice(0,maxEvidence),...listed.filter(x=>!isFailure(x)).reverse()].slice(0,maxEvidence));
 const evidence=listed.filter(x=>keep.has(x)),omitted=listed.length-evidence.length+reports.reduce((n,r)=>n+r.omitted,0);
 const all=reports.flatMap(r=>r.runs),integration=all.filter(x=>x.kind==='integration');
 const now=commit===null?[]:integration.filter(x=>x.target===commit);
 const state:IntegrationState=now.length?now.some(x=>x.result==='fail')?'failed':'passed'
  :integration.length?commit===null?'unknown':'stale'
  :all.length?'parent-only':'unknown';
 const retest=!!obs&&commit!==null&&commit!==parent&&obs.overlap.length>0&&obs.conflicts===0&&!integrationReported(db,d,obs);
 const at=obs?db.get<{ts:number}>('event',{seq:obs.seq},{cols:['ts']})?.ts??0:0;
 return {state,parent,
  observed:obs?{base:obs.base,commit,at,overlap:obs.overlap,more:obs.more,conflicts:obs.conflicts,...commit===null?{unavailable:true as const}:{}}:null,
  retest,evidence,omitted,rejected:reports.reduce((n,r)=>n+r.rejected,0),contradicted:reports.filter(r=>r.contradicted).map(r=>String(r.task))};
}

/** What the reviewer of a revision is asked when upstream changed paths it touches: checks on a scratch integration. */
export function integrationRequest(o:{task:number,revision:number,parent:string,base:string,commit:string,overlap:string[],more?:number}){
 const shown=o.overlap.slice(0,20),rest=o.overlap.length-shown.length+(o.more??0);
 const paths=shown.join(', ')+(rest>0?` and ${rest} more`:'');
 return [`@agent:${o.task} ${o.base} moved since draft revision ${o.revision}'s assigned parent ${o.parent}, and changed paths the revision touches: ${paths}.`,
  `The hub's merge of the draft into ${o.base} at ${o.commit} found no conflict, which is no test result. Besides your checks on the parent, run the checks these paths affect (not the whole suite) on a scratch integration, merged three ways:`,
  `in your checkout the revision is the commit "Kinetic draft revision ${o.revision}" on the parent (DRAFT=$(git rev-parse HEAD) before you commit anything yourself);`,
  `git fetch origin ${o.commit}, git worktree add --detach <scratch dir> ${o.commit}, and there git merge --no-commit --no-ff $DRAFT (not git apply), then run the checks in it.`,
  `Report each on its own line: RAN: integration target=${o.commit} tree=<git write-tree of that merged index> result=pass|fail check=<command or probe — what you saw>,`,
  `and checks on the parent as RAN: parent ref=${o.parent} result=pass|fail check=<...>. A failed integration check means VERDICT: changes.`].join(' ');
}
