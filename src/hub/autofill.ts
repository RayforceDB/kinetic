import type {Coordinator} from './coordinator';
import type {BacklogReport,MatchedEntry} from './backlog';
import type {ProjectItems} from './project-items';
import {autofills,isPaused} from './registry';
import type {Store} from './store';

// Auto-fill (HUB.md, Auto-fill): the net under the lead. What to do next is the lead's to choose
// (turns.ts); only an entry the lead left unanswered for its wait (KINETIC_HUB_LEAD_WAIT), or any when no
// lead is there, is opened by the hub, on the same coalesced checks that tell hub.underused (capacity.ts).
// Only the backlog's routine steps, at most one per free slot:
//   - triage on an issue no Kinetic task ever touched;
//   - fix on an issue whose finished triage gave ACCEPT lines, with no writer since, no draft, and no
//     overlap with live work (by its triage's PATHS): overlapping entries are skipped, never ordered by guesswork.
// Never on an item in flight, held, in a paused project, out of rounds or with a question to people
// unanswered (the backlog leaves those out), and never past a slot. Everything else (reviews of drafts,
// rounds from GitHub, re-looks, people's pull requests) stays the lead's: hub.underused lists what
// auto-fill left and why. Each task it opens has origin hub, the backlog line as its why, and an
// action.autofill event (the board shows it as done by the hub).
//
// action.autofill  subject OWNER/REPO#N, data {repo, number, role, step, task, why, by: {token: 'hub', scope: 'hub'}}

export type NotAutofilled='lead-first'|'autofill-off'|'project-autofill-off'|'lead-decides'|'no-accept'|'overlaps'|'no-free-slot'|'no-github'|'failed';
export type Left=MatchedEntry&{not_autofilled:NotAutofilled,detail?:string};

export function autofill(store:Store,coord:Pick<Coordinator,'pendWhy'|'dropPendingWhy'|'liveTasks'>,o:{items?:ProjectItems|null,enabled?:boolean,
 // A step that failed to open is not tried again for this long.
 retryMs?:number,log?:(line:Record<string,unknown>)=>void}={}){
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
  if(!triage&&!fix)return {not:'lead-decides',detail:`${e.step} is the lead's to give`};
  if(fix&&!(e.accept&&e.accept>0))return {not:'no-accept',detail:'its triage gave no ACCEPT lines'};
  if(fix&&e.overlaps.length)return {not:'overlaps',detail:`its PATHS touch live work on ${e.overlaps.map(w=>`#${w.number}`).join(', ')}`};
  if(e.waits_for!==undefined)return {not:'overlaps',detail:`its PATHS touch #${e.waits_for}, placed first`};
  if(!e.assign)return {not:'no-free-slot'};
  if(!o.items)return {not:'no-github'};
  const f=failed.get(key(e));
  if(f&&store.now()-f.at<retryMs)return {not:'failed',detail:f.why};
  return null;
 }

 // Whether auto-fill would ever open this entry's step, a free slot aside.
 const routine=(e:MatchedEntry)=>{const r=reason(e);return !r||r.not==='no-free-slot'||r.not==='overlaps'&&e.waits_for!==undefined&&!e.overlaps.length};
 // Opens what it may of a backlog report matched to free agents. Returns the tasks opened and the
 // entries with a free slot (or a taker) it left, each with why.
 // open: whether an entry still waits for an answer; asked again before each, since what comes before takes time.
 async function fill(b:Pick<BacklogReport,'entries'>,open:(e:MatchedEntry)=>boolean=()=>true){
  const opened:{repo:string,number:number,role:string,step:string,task:number}[]=[];
  const left:Left[]=[];
  for(const e of b.entries){
   if(!e.takers.length)continue;
   const r=reason(e);
   if(r){left.push({...e,not_autofilled:r.not,...r.detail?{detail:r.detail}:{}});continue}
   // Checked again right before it opens: a give or a rule may have come first.
   if(isPaused(db,e.repo)||coord.liveTasks(e.repo,e.number).length||!open(e))continue;
   const why=`Auto-fill from the backlog: ${e.why}`.slice(0,500);
   try{
    coord.pendWhy(e.repo,e.number,e.next_role,why);
    const given=await o.items!.give(e.repo,e.number,e.next_role,undefined,{origin:'hub'});
    coord.dropPendingWhy(e.repo,e.number,e.next_role);
    if(!given.created)continue;
    opened.push({repo:given.repo,number:e.number,role:given.role,step:e.step,task:given.task});
    store.write(emit=>emit('action.autofill',`${given.repo}#${e.number}`,{repo:given.repo,number:e.number,kind:e.kind,title:e.title,role:given.role,step:e.step,task:String(given.task),
     why:e.why,by:{token:'hub',scope:'hub'}},false));
   }catch(err){
    coord.dropPendingWhy(e.repo,e.number,e.next_role);
    const msg=String((err as Error)?.message??err).slice(0,200);
    failed.set(key(e),{at:store.now(),why:msg});
    log({level:'warn',job:'autofill',repo:e.repo,number:e.number,role:e.next_role,error:msg});
    left.push({...e,not_autofilled:'failed',detail:msg});
   }
  }
  return {opened,left};
 }
 return {fill,reason,routine,enabled};
}
export type Autofill=ReturnType<typeof autofill>;
