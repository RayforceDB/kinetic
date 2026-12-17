import {isPaused} from './registry';
import {isRepo,isRequires,isRoleName,limits,REQUIREMENTS} from '../shared/bus';
import {Refused,type Coordinator,type Opening,type Task} from './coordinator';
import type {GitHubApp} from './github-app';
import {kindOf} from './catalog';
import type {Emit,Store} from './store';
import {latestRevision,liveDraft,draftOfPull,draftById,roundsUsed,type Draft,type Revision} from './drafts';
import {ruleOff,rulesOffHubWide} from './settings';
import {catalogRule} from './rule-catalog';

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
 opening:Omit<Opening,'role'>,files?:string[]};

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
 // Writer rounds a draft has (drafts.ts): a rule opens no writer on a draft that used them.
 draftRounds:number=3){
 const {db}=store;
 const roundsSpent=(d:Draft)=>roundsUsed(db,d.id)>=draftRounds+d.granted;
 type Row={name:string,project:string,spec:string,version:number,updated_at:number,builtin?:string|null};
 const fromRow=(r:Row):Rule=>{const s=JSON.parse(r.spec) as RuleSpec;return {name:r.name,project:r.project||null,on:s.on,roles:s.roles,when:s.when??{},version:r.version,updated_at:r.updated_at,...r.builtin?{builtin:true}:{}}};
 const one=(name:string,project:string)=>db.query<Row,[string,string]>('SELECT * FROM rule WHERE name=? AND lower(project)=lower(?)').get(name,project);
 const projectName=(repo:string)=>db.query<{full_name:string},[string]>('SELECT full_name FROM projects WHERE lower(full_name)=lower(?) AND active=1').get(repo)?.full_name??null;
 // The rules that apply in a repository: its own, and the hub-wide ones it has no rule of the same name for.
 function applying(repo:string):Rule[]{
  const rows=db.query<Row,[string]>("SELECT * FROM rule WHERE project='' OR lower(project)=lower(?) ORDER BY name,project DESC").all(repo);
  const out=new Map<string,Rule>();
  for(const r of rows)if(!out.has(r.name))out.set(r.name,fromRow(r));
  // A rule turned off for the project or the hub (settings.ts) does not apply there.
  return [...out.values()].filter(r=>!ruleOff(db,repo,r.name));
 }
 // rule_task.rule: NAME, or NAME@owner/repo for a project's rule.
 const key=(r:{name:string,project:string|null})=>`${r.name}${r.project?'@'+r.project.toLowerCase():''}`;
 const stats=(r:{name:string,project:string|null})=>db.query<{fired:number,last:number|null},[string]>('SELECT COUNT(*) AS fired,max(created_at) AS last FROM rule_task WHERE rule=?').get(key(r))!;

 // The files a pull request changes, for when.paths; null when GitHub cannot say.
 async function changedFiles(repo:string,number:number):Promise<string[]|null>{
  if(!app)return null;
  const inst=db.query<{installation_id:number},[string]>('SELECT installation_id FROM projects WHERE lower(full_name)=lower(?) AND active=1').get(repo)?.installation_id;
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
 // Opens a rule's roles on an item, each once per head. Returns the rule.fired data, or null when it did nothing worth telling.
 function open(emit:Emit,rule:Rule,trigger:string,i:RuleItem){
  const head=i.kind==='pr'?i.head??i.opening.ref:'';
  const opened:string[]=[],skipped:{role:string,reason:string,task?:string}[]=[];
  for(const r of rule.roles){
   if(!coord.role(r.role,i.repo)){skipped.push({role:r.role,reason:'no-role'});continue}
   // A held draft (draft_hold): no writer opens on it by itself until a person releases it.
   if(i.kind==='issue'&&isWriter(r.role)&&db.query('SELECT 1 FROM pr_hold WHERE repo=lower(?) AND number=?').get(i.repo,i.number)){skipped.push({role:r.role,reason:'held'});continue}
   // A head the pull request has moved past (a late webhook, a slow read): the newer head's work stands.
   const now=i.kind==='pr'?coord.currentHead(i.repo,i.number):null;
   if(now&&now!==head){skipped.push({role:r.role,reason:'older-head'});continue}
   // An issue with a draft: once per revision, the one it is at now (drafts.ts). A writer would
   // continue the draft: never past its rounds, unless it only brings the draft up to its base.
   const d=i.kind==='issue'?liveDraft(db,i.repo,i.number):null,rev=d?latestRevision(db,d.id):null;
   if(d&&rev){
    if(isWriter(r.role)&&!i.opening.refresh?.only&&roundsSpent(d)){skipped.push({role:r.role,reason:'rounds'});continue}
    // Bringing it up to its base is once per attempt, which the pipeline counts (pipeline.ts), not once per revision.
    const refresh=isWriter(r.role)?i.opening.refresh:undefined;
    if(refresh&&coord.liveTasks(i.repo,i.number).some(t=>isWriter(t.role))){skipped.push({role:r.role,reason:'exists'});continue}
    const at=refresh?null:db.query<{id:number},[number,number,string]>("SELECT id FROM task WHERE draft=? AND draft_rev=? AND role=? AND parent IS NULL AND state IN ('open','assigned','waiting','done') ORDER BY id DESC LIMIT 1").get(d.id,rev.n,r.role);
    if(at){skipped.push({role:r.role,reason:'exists',task:String(at.id)});continue}
    const key2=`draft:${d.id}:${rev.n}`+(refresh?`:${refresh.ref}:${db.query<{n:number},[number]>('SELECT coalesce(max(id),0) AS n FROM task WHERE draft=?').get(d.id)!.n}`:'');
    if(db.query('SELECT 1 FROM rule_task WHERE repo=lower(?) AND number=? AND role=? AND head=?').get(i.repo,i.number,r.role,key2)){skipped.push({role:r.role,reason:'exists'});continue}
    const t=coord.open({...i.opening,role:r.role});
    db.run('INSERT OR IGNORE INTO rule_task (repo,number,role,head,task,rule,created_at) VALUES (lower(?),?,?,?,?,?,?)',[i.repo,i.number,r.role,key2,t.id,key(rule),store.now()]);
    configure(t,r,rule,trigger,rev.n);
    opened.push(String(t.id));
    continue;
   }
   // Never the same work twice: a task for this item, role and head (for an issue, any live or finished one) is enough.
   // A writer's correction is its own work, but never a review of the resulting head.
   const had=i.kind==='pr'
    ?db.query<WriterReceipt&Pick<Task,'id'|'ref'>,[string,number,string,string]>("SELECT id,role,ref,state,stale_at,correction_sha,correction FROM task WHERE lower(repo)=lower(?1) AND number=?2 AND kind='pr' AND role=?3 AND (ref=?4 OR correction_sha=?4) AND parent IS NULL ORDER BY id DESC").all(i.repo,i.number,r.role,head)
      .find(t=>t.ref===head||writerAtHead(t,head))
    :db.query<{id:number},[string,number,string]>("SELECT id FROM task WHERE lower(repo)=lower(?) AND number=? AND role=? AND parent IS NULL AND state IN ('open','assigned','waiting','done') ORDER BY id DESC LIMIT 1").get(i.repo,i.number,r.role);
   if(had){skipped.push({role:r.role,reason:'exists',task:String(had.id)});continue}
   if(db.query('SELECT 1 FROM rule_task WHERE repo=lower(?) AND number=? AND role=? AND head=?').get(i.repo,i.number,r.role,head)){skipped.push({role:r.role,reason:'exists'});continue}
   const t=coord.open({...i.opening,role:r.role});
   db.run('INSERT OR IGNORE INTO rule_task (repo,number,role,head,task,rule,created_at) VALUES (lower(?),?,?,?,?,?,?)',[i.repo,i.number,r.role,head,t.id,key(rule),store.now()]);
   configure(t,r,rule,trigger,null);
   opened.push(String(t.id));
  }
  if(!opened.length&&!skipped.some(s=>s.reason!=='exists'))return null;
  const rev=i.kind==='issue'?(()=>{const d=liveDraft(db,i.repo,i.number);return d?latestRevision(db,d.id)?.n??null:null})():null;
  const data={rule:rule.name,...rule.project?{project:rule.project}:{},on:trigger,repo:i.repo,number:i.number,kind:i.kind,head:i.kind==='pr'?head:null,...rev!==null?{revision:rev}:{},url:i.url,opened,skipped};
  emit('rule.fired',rule.name,data,false);
  return data;
 }

 const api={
  // off: turned off for the hub, or (with project) for that project.
  list(project?:string|null):(Rule&{fired:number,last_fired_at:number|null,off:boolean})[]{
   const rows=db.query<Row,[string|null]>("SELECT * FROM rule WHERE ?1 IS NULL OR project='' OR lower(project)=lower(?1) ORDER BY name,project").all(project??null);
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
    db.run('INSERT INTO rule (name,project,spec,version,updated_at,builtin) VALUES (?,?,?,?,?,NULL) ON CONFLICT (name,project) DO UPDATE SET spec=excluded.spec,version=excluded.version,updated_at=excluded.updated_at,builtin=NULL',
     [name,scope,JSON.stringify(s),version,store.now()]);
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
     db.run("UPDATE rule SET spec=?,version=version+1,updated_at=?,builtin=? WHERE name=? AND project=''",[JSON.stringify(c.spec),store.now(),'restored',name]);
     emit('rule.defined',name,{...c.spec,version:r.version+1,builtin:true,...by?{by}:{}});
     return true;
    }
    db.run('DELETE FROM rule WHERE name=? AND project=?',[r.name,r.project]);
    emit('rule.removed',name,{...r.project?{project:r.project}:{},...by?{by}:{}});
    return true;
   });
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
  // still: asked after each await (the changed files), right before a rule opens; false opens nothing more.
  async fire(triggers:string[],i:RuleItem,still?:()=>boolean){
   // A paused project takes in no work, from rules either (HUB.md, Projects on and off).
   if(isPaused(db,i.repo))return [];
   // A draft's pull request: its reviews run on the draft (draft.revised), not on GitHub's heads.
   if(i.kind==='pr'&&draftOfPull(db,i.repo,i.number))triggers=triggers.filter(t=>!t.startsWith('pull_request.')||t.startsWith('pull_request.labeled:'));
   const matching=applying(i.repo).map(r=>({r,on:r.on.find(t=>triggers.includes(t))})).filter((x):x is {r:Rule,on:string}=>!!x.on);
   if(!matching.length)return [];
   let files:Promise<string[]|null>|null=null;
   const filesOnce=()=>files??=(i.files?Promise.resolve(i.files):changedFiles(i.repo,i.number));
   const out:NonNullable<ReturnType<typeof open>>[]=[];
   for(const {r,on} of matching){
    if(!await passes(r.when,i,filesOnce))continue;
    if(still&&!still())break;
    const fired=store.write(emit=>open(emit,r,on,i));
    if(fired)out.push(fired);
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
    const rows=db.query<WriterReceipt&Pick<Task,'id'|'ref'>,[string,number,string]>("SELECT id,role,ref,state,stale_at,correction_sha,correction FROM task WHERE lower(repo)=lower(?) AND number=? AND kind='pr' AND parent IS NULL AND state='done' AND ref<>?3 AND stale_at IS NULL").all(repo,number,head)
     .filter(t=>!writerAtHead(t,head));
    for(const t of rows){
     db.run('UPDATE task SET stale_at=? WHERE id=?',[store.now(),t.id]);
     emit('task.stale',String(t.id),{repo,number,ref:t.ref,head},true);
    }
    // Publication and synchronize can arrive in either order. If the receipt
    // came first, the corrected head is now current and can accept its chains.
    for(const t of db.query<Task,[string,number,string]>("SELECT * FROM task WHERE lower(repo)=lower(?) AND number=? AND kind='pr' AND correction_sha=? AND correction='pushed' AND stale_at IS NULL").all(repo,number,head))runChain(t);
    return rows.length;
   });
  },
  // A chain: a top-level task finished, so the rules on task.done:ROLE open their roles on the same item at the same head.
  async chain(t:Task){
   if(t.parent!==null||t.state!=='done'||t.stale_at!==null)return [];
   const trigger=`task.done:${t.role}`;
   if(!api.wants(t.repo,[trigger]))return [];
   const item=db.query<{kind:string,author:string|null,labels:string,state:string,draft:number,url:string,head:string|null},[string,number]>('SELECT * FROM item WHERE lower(repo)=lower(?) AND number=?').get(t.repo,t.number);
   if(item?.state==='closed')return [];
   let ref=t.ref;
   if(app&&t.kind==='pr'&&t.patch.trim()&&!t.pull_url&&t.correction!=='skipped'){
    // Never dispatch against the pre-patch head while publication is pending.
    // A reviewer must finish a fresh pass before its own chain can continue.
    if(!item?.head||writerAtHead(t,item.head)!=='pushed')return [];
    ref=item.head;
   }
   const d=t.kind==='issue'?liveDraft(db,t.repo,t.number):null,rev=d?latestRevision(db,d.id):null;
   return api.fire([trigger],{repo:t.repo,kind:t.kind,number:t.number,head:t.kind==='pr'?ref:null,base:t.base,draft:item?.draft===1,bot:!!item?.author?.endsWith('[bot]'),
    labels:item?JSON.parse(item.labels):[],url:item?.url??null,...rev?{files:JSON.parse(rev.files) as string[]}:{},
    opening:{repo:t.repo,kind:t.kind,number:t.number,ref,base:t.base,target:t.target,title:t.title,body:t.body,authorId:t.author_id}});
  },
  // What an issue's draft is: the item rules see for draft.revised and draft_status.
  draftItem(d:Draft,rev:Revision):Omit<RuleItem,'opening'>&{opening:Omit<Opening,'role'>|null}{
   const item=db.query<{labels:string,url:string,author:string|null,title:string},[string,number]>('SELECT labels,url,author,title FROM item WHERE lower(repo)=lower(?) AND number=?').get(d.repo,d.number);
   const t=coord.task(rev.task);
   return {repo:d.repo,kind:'issue',number:d.number,head:null,base:d.base,draft:false,bot:!!item?.author?.endsWith('[bot]'),labels:item?JSON.parse(item.labels):[],
    url:item?.url??`https://github.com/${d.repo}/issues/${d.number}`,files:JSON.parse(rev.files) as string[],
    opening:t?{repo:d.repo,kind:'issue',number:d.number,ref:d.base_ref,base:t.base,target:t.target,title:t.title,body:t.body,authorId:t.author_id}:null};
  },
 };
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
