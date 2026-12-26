import {duplicateReview,matchesReview,mergedReplacement} from './duplicate-review';
import {findingsOf,readsOf,roleExists} from './carried';
import {verdictOf} from '../shared/verdict';
import {draftOfPull,liveDraft} from './drafts';
import {graph} from './graph';
import {workHeld} from './plans';
import type {Coordinator,Task} from './coordinator';
import {resolveContext} from './context';
import type {PullRounds} from './pull-rounds';
import type {Backlog,BacklogReport,MatchedEntry} from './backlog';
import type {ProjectItems} from './project-items';
import {autofills,isPaused} from './registry';
import {ruleOff} from './settings';
import type {Store} from './store';

// Auto-fill (HUB.md, Auto-fill): free agents take the backlog's routine steps by themselves, by the projects'
// shares (share.ts); the lead sets direction and gives the rest. Where it is to choose first (KINETIC_HUB_FILL_WAIT),
// only an entry it left unanswered for that long, or any when no lead is there, is opened by the hub, on the same coalesced checks that tell hub.underused (capacity.ts).
// Kinetic's own pull requests on their way to a merge are no such choice: their steps wait for nobody.
// Only the backlog's routine steps, at most one per free slot:
//   - triage on an issue no Kinetic task ever touched, or worked on only without a triage (before the catalog);
//   - the courtesy review of a person's pull request (people-pr-review's): none yet, or none at its current head,
//     only where that rule is on; delivered on GitHub as the project's review_delivery says;
//   - fix on an issue whose finished triage gave ACCEPT lines, with no writer since, no draft, and no
//     overlap with a live writer (by its triage's PATHS): those entries are skipped, never ordered by
//     guesswork. Open drafts with no live writer do not hold it back (the second to land gets a conflict round);
//   - on Kinetic's own pull requests (a draft's, or one from before drafts): the review the rules want at
//     its head (or, from before drafts, any Kinetic review there), and the rounds that bring it to a merge:
//     from conflict (merge its base in), checks (the failures) or findings (Kinetic's reviews that asked
//     for changes, as context). On a draft the round is a writer on its issue (its next revision; a checks
//     round through draft_round); before drafts, a writer on the pull request whose result is pushed as a correction.
//     Each round follows its built-in rule's switch (roundRule): off for the project or the hub, it is left
//     to the lead (rule-off).
// Never on an item in flight, held, in a paused project, out of rounds or with a question to people
// unanswered (the backlog leaves those out), and never past a slot. Nor on a pull request that is a draft on
// GitHub, also when only the read right before its task opens says so: that is no failure, so one marked
// ready again does not wait retryMs. Everything else (re-looks, rounds from people's change requests)
// stays the lead's: hub.underused lists what auto-fill left and why. Each task it opens has origin hub,
// the backlog line as its why, and an action.autofill event (the board shows it as done by the hub).
//
// action.autofill  subject OWNER/REPO#N, data {repo, number, role, step, task, why, by: {token: 'hub', scope: 'hub'}}

export type NotAutofilled='lead-first'|'autofill-off'|'project-autofill-off'|'lead-decides'|'no-accept'|'overlaps'|'rule-off'|'no-free-slot'|'no-github'|'failed';
// The built-in rule whose switch governs each kind of round: off for the project or the hub, auto-fill does
// not open that round either (the backlog still lists it, for the lead).
export const roundRule={checks:'checks-failed',conflict:'draft-conflict',findings:'draft-changes'} as const;
export type Left=MatchedEntry&{not_autofilled:NotAutofilled,detail?:string};

const hub={token:'hub',scope:'hub'};

export function autofill(store:Store,coord:Pick<Coordinator,'pendWhy'|'dropPendingWhy'|'liveTasks'|'instruct'>,o:{items?:ProjectItems|null,enabled?:boolean,
 // Rounds from GitHub on a draft's pull request (pull-rounds.ts): a checks round goes through it.
 refresh?:(repo:string,number:number,held:()=>boolean)=>Promise<Task|null>,rounds?:()=>Pick<PullRounds,'give'>|null,
 // A step that failed to open is not tried again for this long.
 retryMs?:number,log?:(line:Record<string,unknown>)=>void}={}){
 const kg=graph(store);
 const {db}=store,log=o.log??(()=>{});
 const enabled=o.enabled!==false,retryMs=o.retryMs??10*60_000;
 const failed=new Map<string,{at:number,why:string}>();
 const key=(e:{repo:string,number:number,next_role:string})=>`${e.repo.toLowerCase()}#${e.number}:${e.next_role}`;

 // Whether auto-fill may open this entry's step, and why not.
 function reason(e:MatchedEntry):{not:NotAutofilled,detail?:string}|null{
  if(!enabled)return {not:'autofill-off'};
  if(!autofills(db,e.repo))return {not:'project-autofill-off'};
  const triage=e.kind==='issue'&&e.step==='triage'&&e.next_role==='triage';
  const fix=e.kind==='issue'&&e.step==='fix'&&!e.draft;
  // The courtesy review of a person's pull request (none yet, or none at its head): as people-pr-review gives it.
  const courtesy=e.kind==='pr'&&!!e.courtesy&&!e.kinetic&&(e.step==='triage'||e.step==='review');
  if(courtesy&&ruleOff(db,e.repo,'people-pr-review'))return {not:'rule-off',detail:`the rule people-pr-review is off: the lead decides this review`};
  // Kinetic's own pull requests: the review its head lacks, and the rounds toward a merge (not a person's change request).
  const ours=!!e.kinetic&&(e.step==='review'||(e.step==='round'&&['conflict','checks','findings'].includes(e.round?.from??'')));
  if(!triage&&!fix&&!ours&&!courtesy)return {not:'lead-decides',detail:`${e.step} is the lead's to give`};
  const rule=ours&&e.step==='round'?roundRule[e.round!.from as keyof typeof roundRule]:undefined;
  if(rule&&ruleOff(db,e.repo,rule))return {not:'rule-off',detail:`the rule ${rule} is off ${db.exists('project_setting',{repo:'',key:`rule:${rule}`,value:'off'})?'for the hub':`for ${e.repo}`}: the lead decides this round`};
  if(ours&&e.draft&&e.round?.from==='checks'&&!o.rounds?.())return {not:'lead-decides',detail:'a checks round on a draft is given with draft_round'};
  if(fix&&!(e.accept&&e.accept>0))return {not:'no-accept',detail:'its triage gave no ACCEPT lines'};
  const live=e.overlaps.filter(w=>w.live);
  if(fix&&live.length)return {not:'overlaps',detail:`its PATHS touch work a writer is on now: ${live.map(w=>`#${w.number}`).join(', ')}`};
  if(e.waits_for!==undefined)return {not:'overlaps',detail:`its PATHS touch #${e.waits_for}, placed first`};
  if(!e.assign)return {not:'no-free-slot'};
  if(!o.items)return {not:'no-github'};
  const f=failed.get(key(e));
  if(f&&store.now()-f.at<retryMs)return {not:'failed',detail:f.why};
  return null;
 }

 // Whether auto-fill would ever open this entry's step, a free slot aside.
 const routine=(e:MatchedEntry)=>{const r=reason(e);return !r||r.not==='no-free-slot'||r.not==='overlaps'&&e.waits_for!==undefined&&!e.overlaps.some(w=>w.live)};
 // Finishing what is begun, not choosing what comes next: the steps of Kinetic's own pull requests toward a merge. They wait for no lead.
 const finishing=(e:MatchedEntry)=>!!e.kinetic&&routine(e);
 // Opens what it may of a backlog report matched to free agents. Returns the tasks opened and the
 // entries with a free slot (or a taker) it left, each with why.
 // open: whether an entry still waits for an answer; asked again before each, since what comes before takes time.
 // drafted: whether a pull request is a draft on GitHub now (backlog.ts); asked with it, and again with GitHub's answer for it.
 async function fill(b:Pick<BacklogReport,'entries'>,open:(e:MatchedEntry)=>boolean,drafted:Backlog['drafted']){
  const opened:{repo:string,number:number,role:string,step:string,task:number}[]=[];
  const left:Left[]=[];
  for(const e of b.entries){
   if(!e.takers.length)continue;
   const r=reason(e);
   if(r){left.push({...e,not_autofilled:r.not,...r.detail?{detail:r.detail}:{}});continue}
   // Checked again right before it opens: a give or a rule may have come first.
   const held=(...actual:number[])=>{
    const draft=e.kind==='pr'?draftOfPull(db,e.repo,e.number):liveDraft(db,e.repo,e.number);
    const numbers=[e.number,e.draft?.issue,e.round?.pull,e.kinetic?.pull,draft?.number,Number(draft?.pull_url?.split('/').pop()),...actual];
    return workHeld(db,kg,e.repo,...new Set(numbers.filter((n):n is number=>!!n)));
   };
   const replaced=()=>e.step==='review'&&e.kinetic?.legacy&&e.kinetic.blocker==='missing-role'&&!e.kinetic.tasks?.length&&kg.supersededBy(e.repo,e.number).some(r=>r.state==='merged');
   if(replaced()||held()||isPaused(db,e.repo)||coord.liveTasks(e.repo,e.number).length||(e.draft&&coord.liveTasks(e.repo,e.draft.issue).length)||!open(e)||(e.kind==='pr'&&drafted(e.repo,e.number)))continue;
   let refused=false,unwatch:(()=>void)|undefined;
   const why=`Auto-fill from the backlog: ${e.why}`.slice(0,500);
   try{
    let given:{repo:string,role:string,task:number,created:boolean};
    if(e.step==='round'&&e.draft&&e.round?.from==='checks'){
     // A red pipeline on a draft's pull request: draft_round from checks, with the failed jobs.
     const r=await o.rounds!()!.give(e.repo,e.round.pull,'checks',{why,held,who:{lead:false,operator:false,name:'hub'},by:hub});
     given={repo:r.repo,role:r.role,task:Number(r.task),created:true};
    }else if(e.step==='round'&&e.draft&&e.round?.from==='conflict'){
     // A draft in conflict: the pipeline's own round, on the base as it is now (pipeline.ts, refresh).
     const t=await o.refresh?.(e.repo,e.draft.issue,held);
     if(!t){left.push({...e,not_autofilled:'lead-decides',detail:'the hub gives no round now: its draft is held, a question about it waits, or someone withdrew the last one'});continue}
     given={repo:t.repo,role:t.role,task:t.id,created:true};
    }else{
     // A round on a draft continues its issue (its next revision); before drafts, it is on the pull request.
     const at=e.step==='round'&&e.draft?e.draft.issue:e.number;
     const round=e.kinetic?.legacy&&e.step==='round'?e.round:undefined;
     const findings=round?.from==='findings'?round.tasks:undefined;
     const sources=findings?.map(id=>db.get<Task>('task',{id:Number(id)}));
     const duplicate=sources?.length?duplicateReview(sources):null;
     // Keep the final pull read and handoff synchronous. A webhook during the earlier
     // verification or give invalidates that decision until the next pass.
     let changed=false;
     if(duplicate||round?.from==='checks'||round?.from==='conflict')unwatch=store.listen(({type,data})=>{
      if(type.startsWith('item.')&&data?.repo?.toLowerCase()===e.repo.toLowerCase()&&
       (data.number===e.number||duplicate&&data.number===duplicate.replacement))changed=true;
     });
     if(round?.from==='checks'&&(!round.head||!(await o.items!.gate(e.repo,round.head,round.base??'')).failing.length))continue;
     const merged=duplicate&&await mergedReplacement(o.items!,e.repo,duplicate);
     const context=e.step==='round'&&e.round?.from==='findings'&&e.round.tasks?.length
      ?await resolveContext(db,null,e.round.tasks.map(t=>({kind:'task' as const,task:Number(t),note:'a Kinetic review that asked for changes'})) as any).catch(()=>undefined):undefined;
     coord.pendWhy(e.repo,at,e.next_role,why);
     given=await o.items!.give(e.repo,at,e.next_role,undefined,{origin:'hub',pull:pr=>{
      if(changed||round?.from==='checks'&&(round.head!==pr.head?.sha||round.base!==pr.base?.ref)
       ||round?.from==='conflict'&&pr.mergeable!==false&&pr.mergeable_state?.toLowerCase()!=='dirty'){
       refused=true;throw new Error('The round needs a fresh pull status');
      }
      if(findings&&sources){
       const reads=readsOf(db,e.repo,e.number,pr.head?.sha);
       // Reopening retains the task id but replaces the report in the writer's context.
       if(sources.some(t=>!t||!reads.some(r=>r.t.id===t.id&&r.t.attempts===t.attempts))){
        refused=true;throw new Error('Review attempt changed during dispatch');
       }
       const current=reads.filter(r=>r.atHead).map(r=>r.t);
       const latest=[...new Map(current.map(t=>[t.role,t])).values()].filter(t=>(t.verdict??verdictOf(t.output))==='changes'&&roleExists(db,t.role,e.repo));
       if(latest.some(t=>!findings.includes(String(t.id)))){refused=true;throw new Error('New review findings need fresh context')}
       const now=duplicateReview(latest);
       // If the comparison itself changed during dispatch, let a fresh scan verify it.
       if(now&&matchesReview(now,pr.head?.sha,pr.base?.ref,pr.base?.sha)&&(merged||now.line!==duplicate?.line)){
        const {unresolved,carried}=findingsOf(db,e.repo,reads);
        if(!unresolved.length&&!carried.length){refused=true;throw new Error('Review findings need lead verification')}
       }
      }
      if(e.kind==='pr'&&drafted(e.repo,e.number,pr)){refused=true;throw new Error('A draft on GitHub')}
     },handoff:open=>{
      if(replaced()){refused=true;throw new Error('A replacement merged')}
      if(held())throw new Error('Backlog item now held by dependencies or a plan');
      return open();
     },...context?.length?{context}:{}});
     coord.dropPendingWhy(e.repo,at,e.next_role);
     if(given.created&&e.step==='round'&&e.round){
      const text=roundText(e);
      if(text)try{coord.instruct(given.task,text,{by:hub})}catch(err){log({level:'warn',job:'autofill',task:given.task,instruct:String((err as Error)?.message??err).slice(0,200)})}
     }
    }
    if(!given.created)continue;
    opened.push({repo:given.repo,number:e.number,role:given.role,step:e.step,task:given.task});
    store.write(emit=>emit('action.autofill',`${given.repo}#${e.number}`,{repo:given.repo,number:e.number,kind:e.kind,title:e.title,role:given.role,step:e.step,task:String(given.task),
     why:e.why,by:{token:'hub',scope:'hub'}},false));
   }catch(err){
    coord.dropPendingWhy(e.repo,e.step==='round'&&e.draft?e.draft.issue:e.number,e.next_role);
    if(refused)continue;
    const msg=String((err as Error)?.message??err).slice(0,200);
    failed.set(key(e),{at:store.now(),why:msg});
    log({level:'warn',job:'autofill',repo:e.repo,number:e.number,role:e.next_role,error:msg});
    left.push({...e,not_autofilled:'failed',detail:msg});
   }finally{unwatch?.()}
  }
  return {opened,left};
 }
 // What a round on a Kinetic pull request is for, as its instructions.
 function roundText(e:MatchedEntry):string|null{
  const r=e.round!,pr=`#${r.pull}`,where=e.draft?`the draft of #${e.draft.issue} (its pull request ${pr})`:`pull request ${pr}`;
  const push=e.draft?'Your result is the draft\'s next revision.':'Your result is pushed to the pull request\'s branch as one correction commit.';
  if(r.from==='conflict')return `## Bring it up to its base\n\n${where} conflicts with its base branch${r.base?` ${r.base}`:''}. Merge ${r.base??'the base branch'} as it is now into your checkout, `+
   `resolve the conflicts keeping what the change does, and run the tests. Change nothing else: this round only brings it up to its base. ${push}`;
  if(r.from==='checks')return `## Make its checks pass\n\nThe checks of ${where} fail at its head: ${e.why}. Reproduce the failures, fix what the change broke `+
   `(or say in your report why the failure is not in the code), and run the tests. ${push}`;
  if(r.from==='findings')return `## Address the review findings\n\nKinetic's reviews of ${where} asked for changes that stand at its head${r.tasks?.length?` (tasks ${r.tasks.join(', ')}, in this task's related work)`:''}. `+
   `Address each finding, or say in your report why it does not apply; keep the change's earlier fixes. ${push}`;
  return null;
 }
 return {fill,reason,routine,finishing,enabled};
}
export type Autofill=ReturnType<typeof autofill>;
