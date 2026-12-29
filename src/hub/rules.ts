import {isPaused} from './registry';
import {isRepo,isRequires,isRoleName,LEAD_WIRE,limits,REQUIREMENTS} from '../shared/bus';
import {draftBrief,Refused,roundBudget,writerInstructions,type Coordinator,type Opening,type Task} from './coordinator';
import type {GitHubApp} from './github-app';
import {kindOf} from './catalog';
import type {Emit,Store} from './store';
import {latestRevision,liveDraft,draftOfPull,draftById,roundsClosed,writerStopped,type Draft,type Revision} from './drafts';
import {ruleOff,rulesOffHubWide} from './settings';
import {catalogRule} from './rule-catalog';
import {ci,ne,oneOf} from './rdb';
import {carriedFor,handCarried,type Carried} from './carried';
import {currentPull} from './item-events';
import {createRoom,itemRoom} from './rooms';

// Only a writer can satisfy a rule with its own correction. Whether a role writes is its kind in
// the catalog (catalog.ts), and for roles outside it the names that meant a writer before (revise,
// writer-*). PR prompts ask writers for verdicts too; neither a verdict nor its absence identifies
// the role. Unknown and compound names require a fresh pass.
export const isWriter=(role:string)=>kindOf(role)==='writes';
export const isReview=(role:string)=>!isWriter(role);

// A pending receipt reserves the head across a synchronize/publication race,
// but only a confirmed push earns credit. A retained SHA alone proves neither.
type WriterReceipt=Pick<Task,'role'|'state'|'stale_at'|'correction_sha'|'correction'>;
export function writerAtHead(t:WriterReceipt,head:string|null){
 if(!head||t.correction_sha!==head||t.state!=='done'||t.stale_at!==null||!isWriter(t.role))return null;
 return t.correction==='pending'||t.correction==='pushed'?t.correction:null;
}

// Pipeline rules (HUB.md, Rules): the follow-ups a project always wants, opened by the hub itself
// instead of one assignment at a time. A rule says on which triggers, for which items (when), which
// roles get a task: when a pull request Kinetic opened gets a head, review it and audit it four ways
// at that head. Each task opens on the item at its current head, carrying the rule's requires,
// instructions and priority; the same (repository, number, role, head) never opens twice, so a
// rule that fires again, a chain that comes back round, or a label asking for the same work changes
// nothing. A new head supersedes live tasks of the old one (Coordinator.open), and the results of
// finished ones are marked stale (headMoved). Choosing what else to work on, exceptions and merging
// stay with the lead.
//
// rule.defined | rule.removed   subject the rule's name, data {project?, on, roles, when, version, by?}
// rule.fired                    subject the rule's name, data {rule, project?, on, repo, number, kind, head, url, opened, skipped}
// rule.late_opening             subject OWNER/REPO#N, data {repo, number}: a late `opened` was judged, once (github-events.ts)

// draft.revised: an issue's draft got a revision (drafts.ts), so its reviews run on it inside Kinetic.
// pull_request.kinetic is kept for Kinetic's pull requests from before drafts; a draft's pull request
// fires no pull request triggers (its reviews ran on the draft).
// pull_request.reviewed and checks.failed: people reviewed a draft's pull request, or its checks failed at
// Kinetic's head (pull-rounds.ts); their roles open on the draft's issue, once per revision, carrying the
// review threads or the failed jobs as findings.
// draft.changes: a required review asked for changes on a draft's current revision and none of them runs
// there any more; draft.conflict: a draft (or its pull request) no longer applies to its base's head
// (pipeline.ts). Both open on the draft's issue, once per revision.
export const TRIGGERS=['draft.revised','draft.changes','draft.conflict','pull_request.opened','pull_request.kinetic','pull_request.synchronize','pull_request.reviewed','checks.failed','pull_request.labeled:LABEL','issue.labeled:LABEL','task.done:ROLE'];
export type RuleRole={role:string,requires?:string[],instructions?:string,priority?:number};
export type RuleWhen={draft?:boolean,bots?:boolean,labels?:string[],not_labels?:string[],paths?:string[],base?:string[]};
export type RuleSpec={on:string[],roles:RuleRole[],when:RuleWhen};
// builtin: the rule is Kinetic's (rules/*.json, rule-catalog.ts), as the release that wrote it installed it.
export type Rule=RuleSpec&{name:string,project:string|null,version:number,updated_at:number,builtin?:boolean};
// What a trigger knows about the item it fired for.
// files: the paths a draft revision changes, for when.paths (an issue with a draft); a pull request's are read from GitHub.
export type RuleItem={repo:string,kind:'pr'|'issue',number:number,head:string|null,base:string|null,draft:boolean,bot:boolean,labels:string[],url:string|null,
 opening:Omit<Opening,'role'>,files?:string[],renderRound?:(role:string,budget:number)=>string|null};
// An `opened` webhook, in order or late (github-events.ts). decided: the lead put that role off or decided against it,
// and that stands: it does not open. late: the hub hears of the opening late (missedOpening), so only a role the pull
// request never had, at any head, is missing.
export type Told={decided:(role:string)=>boolean,late?:boolean};

const isTrigger=(v:unknown):v is string=>typeof v==='string'&&v.length<=120&&
 (v==='draft.revised'||v==='draft.changes'||v==='draft.conflict'||v==='pull_request.reviewed'||v==='checks.failed'||/^pull_request\.(opened|kinetic|synchronize)$/.test(v)||/^(issue|pull_request)\.labeled:[^\s].{0,99}$/.test(v)||/^task\.done:[a-z][a-z0-9-]{0,31}$/.test(v));
const strings=(v:unknown,what:string,max=20)=>{
 if(v===undefined)return undefined;
 if(!Array.isArray(v)||v.length>max||!v.every(x=>typeof x==='string'&&x.trim()&&x.length<=200))throw new Refused('invalid',`${what} is a list of at most ${max} names`);
 return v.map(x=>x.trim());
};
// A rule as the hub keeps it, or Refused with what is wrong.
export function ruleSpec(a:{on?:unknown,roles?:unknown,when?:unknown}):RuleSpec{
 const on=typeof a.on==='string'?[a.on]:a.on;
 if(!Array.isArray(on)||!on.length||on.length>8||!on.every(isTrigger))throw new Refused('invalid',`on is a trigger or a list of up to 8: ${TRIGGERS.join(', ')}`);
 if(!Array.isArray(a.roles)||!a.roles.length||a.roles.length>16)throw new Refused('invalid','roles is a list of 1 to 16 {role, requires?, instructions?, priority?}');
 const seen=new Set<string>();
 const roles=a.roles.map((r:any):RuleRole=>{
  if(!r||typeof r!=='object'||!isRoleName(r.role))throw new Refused('invalid','Each of roles names a role: lowercase letters, digits and dashes');
  if(seen.has(r.role))throw new Refused('invalid',`Role ${r.role} is listed twice`);
  seen.add(r.role);
  for(const k of Object.keys(r))if(!['role','requires','instructions','priority'].includes(k))throw new Refused('invalid',`Unknown field ${k} in roles`);
  if(r.requires!==undefined&&!isRequires(r.requires))throw new Refused('invalid',`requires is a list of at most 8 of ${Object.keys(REQUIREMENTS).join(', ')}, or pkg:NAME`);
  if(r.instructions!==undefined&&(typeof r.instructions!=='string'||Buffer.byteLength(r.instructions.trim())>limits.instructions))throw new Refused('invalid',`instructions are at most ${limits.instructions} bytes of text`);
  if(r.priority!==undefined&&(!Number.isSafeInteger(r.priority)||Math.abs(r.priority)>1_000_000))throw new Refused('invalid','priority is a whole number');
  return {role:r.role,...r.requires?.length?{requires:r.requires}:{},...r.instructions?.trim()?{instructions:r.instructions.trim()}:{},...r.priority!==undefined?{priority:r.priority}:{}};
 });
 const w=a.when??{};
 if(!w||typeof w!=='object'||Array.isArray(w))throw new Refused('invalid','when is an object');
 const wr=w as Record<string,unknown>;
 for(const k of Object.keys(wr))if(!['draft','bots','labels','not_labels','paths','base'].includes(k))throw new Refused('invalid',`Unknown filter ${k}: when takes draft, bots, labels, not_labels, paths, base`);
 for(const k of ['draft','bots'])if(wr[k]!==undefined&&typeof wr[k]!=='boolean')throw new Refused('invalid',`when.${k} is true or false`);
 const when:RuleWhen={};
 if(wr.draft!==undefined)when.draft=wr.draft as boolean;
 if(wr.bots!==undefined)when.bots=wr.bots as boolean;
 for(const k of ['labels','not_labels','paths','base'] as const){const v=strings(wr[k],`when.${k}`);if(v?.length)when[k]=v}
 return {on:[...new Set(on as string[])],roles,when};
}

// A glob over a path: ** any directories, * any characters but /, ? one. A pattern without a / matches
// the file's name in any directory.
export function glob(pattern:string){
 const p=pattern.replace(/^\/+/,'');
 let re='';
 for(let i=0;i<p.length;i++){
  const c=p[i]!;
  if(c==='*'&&p[i+1]==='*'){re+=p[i+2]==='/'?'(?:.*/)?':'.*';i+=p[i+2]==='/'?2:1}
  else if(c==='*')re+='[^/]*';
  else if(c==='?')re+='[^/]';
  else re+=c.replace(/[.+^${}()|[\]\\]/g,'\\$&');
 }
 return new RegExp(p.includes('/')?`^${re}$`:`(?:^|/)${re}$`);
}
const anyGlob=(patterns:string[],values:string[])=>{const res=patterns.map(glob);return values.some(v=>res.some(r=>r.test(v)))};

export function rules(store:Store,coord:Coordinator,app:GitHubApp|null,log:(line:Record<string,unknown>)=>void=()=>{},
 // Writer rounds a draft has (drafts.ts): a rule opens no writer on a draft that used them, or was refused more.
 draftRounds:number=3){
 const {db}=store;
 type Row={name:string,project:string,spec:string,version:number,updated_at:number,builtin?:string|null};
 const fromRow=(r:Row):Rule=>{const s=JSON.parse(r.spec) as RuleSpec;return {name:r.name,project:r.project||null,on:s.on,roles:s.roles,when:s.when??{},version:r.version,updated_at:r.updated_at,...r.builtin?{builtin:true}:{}}};
 const one=(name:string,project:string)=>db.get<Row>('rule',{name,project:ci(project)});
 const projectName=(repo:string)=>db.get<{full_name:string}>('projects',{full_name:ci(repo),active:1},{cols:['full_name']})?.full_name??null;
 // Rules by name, a project's own before the hub-wide one (ORDER BY name,project DESC), or (asc) the hub-wide first.
 const sorted=(dir:'asc'|'desc')=>db.find<Row>('rule',{},{order:[['name','asc'],['project',dir]]});
 // The rules that apply in a repository: its own, and the hub-wide ones it has no rule of the same name for.
 function applying(repo:string):Rule[]{
  const rows=sorted('desc').filter(r=>r.project===''||r.project.toLowerCase()===repo.toLowerCase());
  const out=new Map<string,Rule>();
  for(const r of rows)if(!out.has(r.name))out.set(r.name,fromRow(r));
  // A rule turned off for the project or the hub (settings.ts) does not apply there.
  return [...out.values()].filter(r=>!ruleOff(db,repo,r.name));
 }
 // rule_task.rule: NAME, or NAME@owner/repo for a project's rule.
 const key=(r:{name:string,project:string|null})=>`${r.name}${r.project?'@'+r.project.toLowerCase():''}`;
 const stats=(r:{name:string,project:string|null})=>{
  const at=db.find<{created_at:number}>('rule_task',{rule:key(r)},{cols:['created_at']}).map(x=>x.created_at);
  return {fired:at.length,last:at.length?Math.max(...at):null};
 };

 // The files a pull request changes, for when.paths; null when GitHub cannot say.
 async function changedFiles(repo:string,number:number):Promise<string[]|null>{
  if(!app)return null;
  const inst=db.get<{installation_id:number}>('projects',{full_name:ci(repo),active:1},{cols:['installation_id']})?.installation_id;
  if(!inst)return null;
  const out:string[]=[];
  try{
   for(let page=1;page<=3;page++){
    const list=await app.installationJson(inst,`/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`);
    if(!Array.isArray(list))return null;
    for(const f of list)if(typeof f?.filename==='string')out.push(f.filename);
    if(list.length<100)break;
   }
  }catch(e){log({level:'warn',job:'rules',repo,number,error:String((e as Error)?.message??e).slice(0,200)});return null}
  return out;
 }
 // Whether a rule's filters let this item through; files are fetched only when a rule asks for paths.
 async function passes(w:RuleWhen,i:Omit<RuleItem,'opening'>,files:()=>Promise<string[]|null>){
  if(i.kind==='pr'&&i.draft&&w.draft!==true)return false;
  if(w.bots===false&&i.bot)return false;
  const labels=new Set(i.labels.map(l=>l.toLowerCase()));
  if(w.labels&&!w.labels.every(l=>labels.has(l.toLowerCase())))return false;
  if(w.not_labels&&w.not_labels.some(l=>labels.has(l.toLowerCase())))return false;
  if(w.base&&!(i.base&&anyGlob(w.base,[i.base])))return false;
  if(w.paths){
   if(i.kind!=='pr'&&!i.files)return false;
   const f=i.files??await files();
   if(!f||!anyGlob(w.paths,f))return false;
  }
  return true;
 }

 // A task a rule opened gets the rule's priority, requires and instructions, and why: the rule and its trigger.
 function configure(t:{id:number,created:boolean},r:RuleRole,rule:Rule,trigger:string,revision:number|null){
  if(r.priority!==undefined)coord.prioritize(t.id,r.priority);
  if(r.requires)coord.require(t.id,r.requires,{token:`rule ${rule.name}`,scope:'lead'});
  if(r.instructions)coord.instruct(t.id,r.instructions,{by:{token:`rule ${rule.name}`,scope:'lead'}});
  if(t.created)coord.explain(t.id,`rule ${rule.name}${rule.project?` of ${rule.project}`:''} on ${trigger}${revision!==null?` (revision ${revision})`:''}`,{token:`rule ${rule.name}`,scope:'lead'});
 }
 // Hands a task a rule just opened the findings carried to its role. No agent has it before this write commits, so there is
 // no note to push. Refused, it changed nothing: the review opens without them, and they stay unasked (carried.ts).
 function carry(id:number,carried:Carried[]){
  try{handCarried(db,coord,id,carried)}
  catch(e){if(!(e instanceof Refused))throw e;log({level:'warn',job:'rules',task:id,carried:carried.map(c=>c.task),error:e.message.slice(0,300)})}
 }
 // Opens a rule's roles on an item, each once per head (told.late: once per pull request), but none the lead decided against (told.decided). Returns the rule.fired data, or null when it did nothing worth telling.
 function open(emit:Emit,rule:Rule,trigger:string,i:RuleItem,told?:Told){
  const head=i.kind==='pr'?i.head??i.opening.ref:'';
  const opened:string[]=[],skipped:{role:string,reason:string,task?:string}[]=[];
  // One writer on an issue across roles (coord.open refuses another): only that role is skipped, the rule's others open.
  const rival=(role:string)=>{const w=coord.otherWriter({repo:i.repo,number:i.number,kind:i.kind,role});if(w!==null)skipped.push({role,reason:'writer',task:String(w)});return w!==null};
  for(const r of rule.roles){
   if(!coord.role(r.role,i.repo)){skipped.push({role:r.role,reason:'no-role'});continue}
   // A held draft (draft_hold): no writer opens on it by itself until a person releases it.
   if(i.kind==='issue'&&isWriter(r.role)&&db.exists('pr_hold',{repo:i.repo.toLowerCase(),number:i.number})){skipped.push({role:r.role,reason:'held'});continue}
   // A head the pull request has moved past (a late webhook, a slow read): the newer head's work stands.
   const now=i.kind==='pr'?coord.currentHead(i.repo,i.number):null;
   if(now&&now!==head){skipped.push({role:r.role,reason:'older-head'});continue}
   if(told?.late){
    const any=db.get<{id:number}>('task',{repo:ci(i.repo),number:i.number,kind:i.kind,role:r.role,parent:null},{order:[['id','desc']],cols:['id']});
    if(any||db.exists('rule_task',{repo:i.repo.toLowerCase(),number:i.number,role:r.role})){skipped.push({role:r.role,reason:'exists',...any?{task:String(any.id)}:{}});continue}
   }
   // A published draft's pull request: a writer there continues the draft on its issue (coordinator.ts, publishedWriter), so
   // the draft's checks hold there as on the issue: none while it or its pull request is held, while what becomes of the draft
   // after "No more rounds" is open or stands (disposition.ts), or past its rounds (also after a writer given by hand since).
   const of=i.kind==='pr'&&isWriter(r.role)?draftOfPull(db,i.repo,i.number):null;
   if(of){
    const only=i.opening.refresh?.only===true;
    if([of.number,i.number].some(number=>db.exists('pr_hold',{repo:i.repo.toLowerCase(),number}))){skipped.push({role:r.role,reason:'held'});continue}
    if(writerStopped(db,of,only)){skipped.push({role:r.role,reason:'disposition'});continue}
    if(!only&&roundsClosed(db,of,draftRounds)){skipped.push({role:r.role,reason:'rounds'});continue}
   }
   // An issue with a draft: once per revision, the one it is at now (drafts.ts). A writer would
   // continue the draft: never past its rounds or over the question about them, open or refused, also with a larger budget since, unless it
   // only brings the draft up to its base; nor while what becomes of it after "No more rounds" is open or stands (disposition.ts).
   const d=i.kind==='issue'?liveDraft(db,i.repo,i.number):null,rev=d?latestRevision(db,d.id):null;
   // A correction must never fall through to an ordinary issue opening.
   if((i.renderRound||i.opening.round!==undefined)&&(!d||!rev)){skipped.push({role:r.role,reason:'stale'});continue}
   if(d&&rev){
    if(isWriter(r.role)&&writerStopped(db,d,i.opening.refresh?.only===true)){skipped.push({role:r.role,reason:'disposition'});continue}
    if(isWriter(r.role)&&!i.opening.refresh?.only&&roundsClosed(db,d,draftRounds)){skipped.push({role:r.role,reason:'rounds'});continue}
    // Bringing it up to its base is once per attempt, which the pipeline counts (pipeline.ts), not once per revision.
    const refresh=isWriter(r.role)?i.opening.refresh:undefined;
    if(refresh&&coord.liveTasks(i.repo,i.number).some(t=>isWriter(t.role))){skipped.push({role:r.role,reason:'exists'});continue}
    const at=refresh?null:db.get<{id:number}>('task',{credit_selection:null,draft:d.id,draft_rev:rev.n,role:r.role,parent:null,state:oneOf(['open','assigned','waiting','done'])},{order:[['id','desc']],cols:['id']});
    if(at){skipped.push({role:r.role,reason:'exists',task:String(at.id)});continue}
    const key2=`draft:${d.id}:${rev.n}`+(refresh?`:${refresh.ref}:${db.get<{id:number}>('task',{draft:d.id},{order:[['id','desc']],cols:['id']})?.id??0}`:'');
    if(db.exists('rule_task',{repo:i.repo.toLowerCase(),number:i.number,role:r.role,head:key2})){skipped.push({role:r.role,reason:'exists'});continue}
    // Only the writer gets the brief, round and reviews. Check the whole assignment before opening it.
    const {brief:given,round:section,context,...plain}=i.opening;
    let round=section;
    const ours=given!==undefined||round!==undefined||!!i.renderRound;
    const writer=isWriter(r.role),brief=writer?given??draftBrief(db,d.id):undefined;
    if(rival(r.role))continue;
    // GitHub findings are selected per writer. Reserve the framing, brief, rule and separator before selection.
    if(brief&&i.renderRound){
     const rendered=i.renderRound(r.role,roundBudget(brief,r.instructions));
     if(!rendered){skipped.push({role:r.role,reason:'instructions'});continue}
     round=rendered;
    }
    if(brief&&Buffer.byteLength(writerInstructions(brief.text,brief.from,round,r.instructions).instructions)>limits.instructions){skipped.push({role:r.role,reason:'instructions'});continue}
    const t=coord.open(writer?{...plain,role:r.role,brief:brief!,round,ruleInstructions:r.instructions,...context?{context}:{}}
     :{...plain,role:r.role,...!ours&&context?{context}:{}});
    db.insert('rule_task',{repo:i.repo.toLowerCase(),number:i.number,role:r.role,head:key2,task:t.id,rule:key(rule),created_at:store.now()},{or:'ignore'});
    configure(t,writer?{...r,instructions:undefined}:r,rule,trigger,rev.n);
    if(!isWriter(r.role))carry(t.id,carriedFor(db,i.repo,i.number,r.role));
    opened.push(String(t.id));
    continue;
   }
   // Never the same work twice: a task for this item, role and head (for an issue, any live or finished one) is enough.
   // A writer's correction is its own work, but never a review of the resulting head.
   const had=i.kind==='pr'
    ?db.find<WriterReceipt&Pick<Task,'id'|'ref'>>('task',{repo:ci(i.repo),number:i.number,kind:'pr',role:r.role,parent:null},{order:[['id','desc']],cols:['id','role','ref','state','stale_at','correction_sha','correction']})
      .filter(t=>t.ref===head||t.correction_sha===head).find(t=>t.ref===head||writerAtHead(t,head))
    :db.get<{id:number}>('task',{repo:ci(i.repo),number:i.number,role:r.role,parent:null,state:oneOf(['open','assigned','waiting','done'])},{order:[['id','desc']],cols:['id']});
   if(had){skipped.push({role:r.role,reason:'exists',task:String(had.id)});continue}
   if(db.exists('rule_task',{repo:i.repo.toLowerCase(),number:i.number,role:r.role,head})){skipped.push({role:r.role,reason:'exists'});continue}
   if(rival(r.role))continue;
   if(told?.decided(r.role)){skipped.push({role:r.role,reason:'decided'});continue}
   const t=coord.open({...i.opening,role:r.role});
   db.insert('rule_task',{repo:i.repo.toLowerCase(),number:i.number,role:r.role,head,task:t.id,rule:key(rule),created_at:store.now()},{or:'ignore'});
   configure(t,r,rule,trigger,null);
   // A retired role's findings carried to this role (carried.ts): the review that opens at this head answers them.
   if(!isWriter(r.role))carry(t.id,carriedFor(db,i.repo,i.number,r.role,i.kind==='pr'&&head?{head}:undefined));
   opened.push(String(t.id));
  }
  // Another writer at work is told as the work there is: once, when something opens, not again on each delivery.
  if(!opened.length&&!skipped.some(s=>s.reason!=='exists'&&s.reason!=='writer'))return null;
  const rev=i.kind==='issue'?(()=>{const d=liveDraft(db,i.repo,i.number);return d?latestRevision(db,d.id)?.n??null:null})():null;
  const data={rule:rule.name,...rule.project?{project:rule.project}:{},on:trigger,repo:i.repo,number:i.number,kind:i.kind,head:i.kind==='pr'?head:null,...rev!==null?{revision:rev}:{},url:i.url,opened,skipped};
  emit('rule.fired',rule.name,data,false);
  return data;
 }

 const api={
  // off: turned off for the hub, or (with project) for that project.
  list(project?:string|null):(Rule&{fired:number,last_fired_at:number|null,off:boolean})[]{
   const rows=sorted('asc').filter(r=>!project||r.project===''||r.project.toLowerCase()===project.toLowerCase());
   const hubOff=new Set(rulesOffHubWide(db));
   return rows.map(fromRow).map(r=>{const s=stats(r);return {...r,fired:s.fired,last_fired_at:s.last,off:project?ruleOff(db,project,r.name):hubOff.has(r.name)}});
  },
  get:(name:string,project?:string|null)=>{const r=one(name,project??'');return r?fromRow(r):null},
  define(name:string,spec:{on?:unknown,roles?:unknown,when?:unknown},by?:Record<string,unknown>,project?:string|null){
   if(!isRoleName(name))throw new Refused('invalid','Rule names are lowercase letters, digits and dashes, starting with a letter, at most 32');
   const s=ruleSpec(spec);
   let scope='';
   if(project){
    if(!isRepo(project))throw new Refused('invalid','project is a repository, OWNER/NAME');
    scope=projectName(project)??'';
    if(!scope)throw new Refused('invalid',`${project} is not a project on this hub`);
   }
   return store.write(emit=>{
    const version=(one(name,scope)?.version??0)+1;
    // Defined by someone: theirs from now on, also over a built-in rule of the same name (an override the catalog leaves alone).
    const overrides=!scope&&!!one(name,'')?.builtin;
    db.upsert('rule',{name,project:scope,spec:JSON.stringify(s),version,updated_at:store.now(),builtin:null});
    emit('rule.defined',name,{...scope?{project:scope}:{},...s,version,...overrides?{overrides:'builtin'}:{},...by?{by}:{}});
    return api.get(name,scope)!;
   });
  },
  remove(name:string,by?:Record<string,unknown>,project?:string|null){
   return store.write(emit=>{
    const r=one(name,project??'');
    if(!r)return false;
    const c=r.project?null:catalogRule(name);
    if(c&&r.builtin)throw new Refused('invalid',`${name} is a built-in rule: the hub installs it at every start. Turn it off instead, for a project (project_set {repo, rules: {${name}: "off"}}) or for the hub (kinetic-hub rule off ${name}), or define a rule of the same name to override it`);
    if(c){
     // Removing an override brings the built-in rule back.
     db.update('rule',{name,project:''},x=>({spec:JSON.stringify(c.spec),version:x.version+1,updated_at:store.now(),builtin:'restored'}));
     emit('rule.defined',name,{...c.spec,version:r.version+1,builtin:true,...by?{by}:{}});
     return true;
    }
    db.delete('rule',{name:r.name,project:r.project});
    emit('rule.removed',name,{...r.project?{project:r.project}:{},...by?{by}:{}});
    return true;
   });
  },
  // The instructions the rules on these triggers give their writers (the pipeline checks a round's size with them).
  async writerInstructions(i:Omit<RuleItem,'opening'>,triggers:string[]){
   const instructions:string[]=[];
   for(const r of applying(i.repo)){
    if(!r.on.some(t=>triggers.includes(t))||!await passes(r.when,i,()=>changedFiles(i.repo,i.number)))continue;
    for(const x of r.roles)if(isWriter(x.role)&&x.instructions&&coord.role(x.role,i.repo))instructions.push(x.instructions);
   }
   return instructions;
  },
  // Whether any rule of the repository listens for one of these triggers (so a caller fetches what an item needs only then).
  wants:(repo:string,triggers:string[])=>applying(repo).some(r=>r.on.some(t=>triggers.includes(t))),
  // The roles the project's rules want done at a pull request's head before it merges: those of every
  // rule that fires on a pull request's heads (pull_request.kinetic for Kinetic's own, opened and
  // synchronize for any; and the chains task.done:ROLE behind them) and whose filters it passes.
  // A draft's pull request wants nothing here: its reviews ran on the draft before it was published
  // (draft_status). An issue with a draft: the roles of the rules on draft.revised, at its current revision.
  async required(i:Omit<RuleItem,'opening'>&{kinetic:boolean}):Promise<{role:string,rule:string}[]>{
   if(i.kind!=='pr'&&!i.files)return [];
   if(i.kind==='pr'&&draftOfPull(db,i.repo,i.number))return [];
   const rs=applying(i.repo);
   let files:Promise<string[]|null>|null=null;
   const filesOnce=()=>files??=(i.files?Promise.resolve(i.files):changedFiles(i.repo,i.number));
   const out=new Map<string,string>();
   const direct=i.kind==='issue'?['draft.revised']:['pull_request.opened','pull_request.synchronize',...i.kinetic?['pull_request.kinetic']:[]];
   const fired=new Set<string>();
   // A built-in rule on a pull request's heads (people-pr-review) is a courtesy review, never a merge gate: what a
   // pull request must pass is the project's own rules' (and, for a draft, its revision's reviews).
   for(const r of rs)if(!(i.kind==='pr'&&r.builtin)&&r.on.some(t=>direct.includes(t))&&await passes(r.when,i,filesOnce)){fired.add(r.name);for(const x of r.roles)if(!out.has(x.role))out.set(x.role,r.name)}
   // Chains: a rule on task.done:ROLE runs once ROLE is wanted.
   for(let more=true;more;){
    more=false;
    for(const r of rs){
     if(fired.has(r.name)||!r.on.some(t=>t.startsWith('task.done:')&&out.has(t.slice('task.done:'.length))))continue;
     if(!await passes(r.when,i,filesOnce))continue;
     fired.add(r.name);more=true;
     for(const x of r.roles)if(!out.has(x.role))out.set(x.role,r.name);
    }
   }
   return [...out].map(([role,rule])=>({role,rule}));
  },
  // Something happened to an item: every rule of its repository listening for one of the triggers opens its roles.
  // now: given the tasks already opened here, returns the current item after each await, right before a rule opens;
  // null opens nothing more. When what the filters look at changed meanwhile, the rule and those that opened
  // nothing before it are judged again by the item as it is now, and files read for another head or base are read
  // again; what opens is always the latest item. A head or base that changed and changed back within one read is
  // not noticed. told: the trigger is an `opened` webhook (Told); the lead's decisions are asked as each role opens.
  async fire(triggers:string[],i:RuleItem,now:(opened:readonly string[])=>RuleItem|null=()=>i,told?:Told){
   // A paused project takes in no work, from rules either (HUB.md, Projects on and off).
   if(isPaused(db,i.repo))return [];
   // A draft's pull request: its reviews run on the draft (draft.revised), not on GitHub's heads.
   if(i.kind==='pr'&&draftOfPull(db,i.repo,i.number))triggers=triggers.filter(t=>!t.startsWith('pull_request.')||t.startsWith('pull_request.labeled:'));
   const matching=applying(i.repo).map(r=>({r,on:r.on.find(t=>triggers.includes(t))})).filter((x):x is {r:Rule,on:string}=>!!x.on);
   if(!matching.length)return [];
   const at=(x:RuleItem)=>JSON.stringify([x.head,x.base]),seen=(x:RuleItem)=>JSON.stringify([x.head,x.base,x.draft,x.labels]);
   let read:{at:string,files:Promise<string[]|null>}|null=null;
   const filesOf=(x:RuleItem)=>()=>(read?.at===at(x)?read:read={at:at(x),files:changedFiles(x.repo,x.number)}).files;
   const out:NonNullable<ReturnType<typeof open>>[]=[],opened:string[]=[];
   for(let n=0;n<matching.length;){
    const {r,on}=matching[n]!,judged=i,pass=await passes(r.when,judged,filesOf(judged)),next=now(opened);
    if(!next)return out;
    i=next;
    if(seen(i)!==seen(judged)){n=0;continue}
    if(!pass){n++;continue}
    matching.splice(n,1);
    const fired=store.write(emit=>open(emit,r,on,next,told));
    if(fired){out.push(fired);opened.push(...fired.opened)}
   }
   return out;
  },
  // A pull request moved to a new head: what was done for an older one is stale, except a writer's correction
  // that moved it there (its own commit is the new head, publish.ts).
  headMoved(repo:string,number:number,head:string){
   return store.write(emit=>{
    // Only the head the pull request is at now makes others stale, never an older one told late.
    const now=coord.currentHead(repo,number);
    if(now&&now!==head)return 0;
    const rows=db.find<WriterReceipt&Pick<Task,'id'|'ref'>>('task',{repo:ci(repo),number,kind:'pr',parent:null,state:'done',ref:ne(head),stale_at:null},{cols:['id','role','ref','state','stale_at','correction_sha','correction']})
     .filter(t=>!writerAtHead(t,head));
    for(const t of rows){
     db.update('task',{id:t.id},{stale_at:store.now()});
     emit('task.stale',String(t.id),{repo,number,ref:t.ref,head},true);
    }
    // A lead's claim of a review at an older head (review-claim.ts) ends, as no review of it can be completed: the task is
    // the nodes' again (stale when done, or superseded by a review the new head's rules open), and the lead is told so.
    for(const c of db.find<{task:number,role:string,head:string,token:string}>('review_claim',{repo:ci(repo),number,completed_at:null,head:ne(head)},{cols:['task','role','head','token']})){
     db.delete('review_claim',{task:c.task,completed_at:null});
     emit('review.released',String(c.task),{task:String(c.task),repo,number,role:c.role,head:c.head,now:head,by:c.token,reason:'head-moved'});
     const room=itemRoom(repo,number);
     createRoom(emit,store,room,false);
     emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',mentions:['lead'],for:LEAD_WIRE,task:c.task,
      text:`@lead ${repo}#${number} moved to ${head.slice(0,12)}: your claim of the ${c.role} of task ${c.task} at ${c.head.slice(0,12)} is released and its task is open for nodes again. To take over a review of the new head, give the role at it (item_give) and claim that task.`},false);
    }
    // Publication and synchronize can arrive in either order. If the receipt
    // came first, the corrected head is now current and can accept its chains.
    for(const t of db.find<Task>('task',{repo:ci(repo),number,kind:'pr',correction_sha:head,correction:'pushed',stale_at:null}))runChain(t);
    return rows.length;
   });
  },
  // A chain: a top-level task finished, so the rules on task.done:ROLE open their roles on the same item at the same head.
  async chain(t:Task){
   if(t.credit_selection!=null||t.parent!==null||t.state!=='done'||t.stale_at!==null)return [];
   const trigger=`task.done:${t.role}`;
   if(!api.wants(t.repo,[trigger]))return [];
   const i=chainItem(t);
   // A push while its changed files are read makes the task stale: nothing follows it.
   return i?api.fire([trigger],i,()=>{const now=coord.task(t.id);return now&&now.stale_at===null?chainItem(now):null}):[];
  },
  // What an issue's draft is: the item rules see for draft.revised and draft_status.
  draftItem(d:Draft,rev:Revision):Omit<RuleItem,'opening'>&{opening:Omit<Opening,'role'>|null}{
   const item=db.get<{labels:string,url:string,author:string|null,title:string}>('item',{repo:ci(d.repo),number:d.number},{cols:['labels','url','author','title']});
   const t=coord.task(rev.task);
   return {repo:d.repo,kind:'issue',number:d.number,head:null,base:d.base,draft:false,bot:!!item?.author?.endsWith('[bot]'),labels:item?JSON.parse(item.labels):[],
    url:item?.url??`https://github.com/${d.repo}/issues/${d.number}`,files:JSON.parse(rev.files) as string[],
    opening:t?{repo:d.repo,kind:'issue',number:d.number,ref:d.base_ref,base:t.base,target:t.target,title:t.title,body:t.body,authorId:t.author_id}:null};
  },
 };
 // What a finished task's chain opens on: its item as the hub knows it now, a pull request with the base it has now
 // (the task's may be from before a retarget). null: closed, or its state or base cannot be established (currentPull).
 function chainItem(t:Task):RuleItem|null{
  const item=db.get<{author:string|null,labels:string,state:string,draft:number,url:string,head:string|null}>('item',{repo:ci(t.repo),number:t.number});
  if(item?.state==='closed')return null;
  let ref=t.ref,base=t.base;
  if(t.kind==='pr'){
   const pr=currentPull(db,t.repo,{number:t.number,base:{ref:t.base}},true);
   if(!pr)return null;
   base=pr.base.ref;
  }
  if(app&&t.kind==='pr'&&t.patch.trim()&&!t.pull_url&&t.correction!=='skipped'){
   // Never dispatch against the pre-patch head while publication is pending.
   // A reviewer must finish a fresh pass before its own chain can continue.
   if(!item?.head||writerAtHead(t,item.head)!=='pushed')return null;
   ref=item.head;
  }
  const d=t.kind==='issue'?liveDraft(db,t.repo,t.number):null,rev=d?latestRevision(db,d.id):null;
  return {repo:t.repo,kind:t.kind,number:t.number,head:t.kind==='pr'?ref:null,base,draft:item?.draft===1,bot:!!item?.author?.endsWith('[bot]'),
   labels:item?JSON.parse(item.labels):[],url:item?.url??null,...rev?{files:JSON.parse(rev.files) as string[]}:{},
   opening:{repo:t.repo,kind:t.kind,number:t.number,ref,base,target:t.target===t.base?base:t.target,title:t.title,body:t.body,authorId:t.author_id}};
 }
 function runChain(t:Task){
  void api.chain(t).catch(err=>log({level:'error',job:'rules',task:t.id,error:String((err as Error)?.message??err).slice(0,300)}));
 }
 // A draft's new revision: the rules on draft.revised open their roles on it.
 store.listen(e=>{
  if(e.type!=='draft.revised')return;
  const d=draftById(db,e.data.draft),rev=d&&latestRevision(db,d.id);
  if(!d||!rev||rev.n!==e.data.revision||!api.wants(d.repo,['draft.revised']))return;
  const i=api.draftItem(d,rev);
  if(!i.opening)return;
  void api.fire(['draft.revised'],{...i,opening:i.opening}).catch(err=>log({level:'error',job:'rules',draft:d.id,error:String((err as Error)?.message??err).slice(0,300)}));
 });
 // A skipped correction leaves the original head eligible; a pushed one needs synchronize.
 store.listen(e=>{
  if(e.type!=='task.done'&&!(e.type==='task.published'&&e.data.kind==='correction')&&
   !(e.type==='task.publish_skipped'&&e.data.step==='correction'))return;
  const t=coord.task(Number(e.subject));
  if(t)runChain(t);
 });
 return api;
}
export type Rules=ReturnType<typeof rules>;
