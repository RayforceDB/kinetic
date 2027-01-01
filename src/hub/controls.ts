import {isRoleName,LEAD_WIRE,type LeadStarted,type DraftRetire,type DraftSuccessorAck,type Effort,type Tier} from '../shared/bus';
import type {Access} from './access';
import {builtinRefusal} from './catalog';
import {Refused,type Coordinator} from './coordinator';
import {correctScope,draftWaive} from './fixed-elsewhere';
import type {Findings} from './findings';
import {holdByAgents,type PrStatusApi} from './prs';
import type {ProjectSwitch} from './projects';
import {ci,oneOf} from './rdb';
import {CONTROL_ROOM} from './room-names';
import {createRoom,type Message} from './rooms';
import type {Rules} from './rules';
import {leadPowers,type ProjectSettings} from './settings';
import type {Store} from './store';
import type {TokenScope} from './tokens';
import {unavailableUpdates,type UpdateControl} from './update-control';

// What whoever runs the hub does with it (HUB.md, Who controls the hub): projects and their settings, roles, rules, nodes,
// holds, a draft's records, updates of the hub. Each action is here once, with who may do it, what is recorded and what is
// said about it, and knows nothing of how it was asked for: the bus (the board is one client of it) and MCP only read the
// arguments and call it.
//
// The operators, the lead and the advisor may do all of it. The two agents differ from a person in three ways: they say
// why; what they did is told in the control room; and what a person decided they change only on a person's word, a message
// of an operator (for a hold, of the project's maintainer too) after that decision, given as word. So text an agent read
// somewhere never undoes what a person set.
export type Actor={login:string}|{token:string,scope:TokenScope};
export type Say={why?:unknown,word?:unknown};
// How node actions reach the nodes connected now (bus-server.ts).
// lead: the lead that listens now, and whether its program can start its session again (it subscribes to the topic lead).
export type LeadLink={name:string,restarts:boolean};
export type NodeLink={lead?():LeadLink|null,online(pin:string):boolean,tell(pin:string,method:string,params:Record<string,unknown>):boolean,pump():void};
export type ProjectChange={active?:boolean,watch_ci?:boolean,autofill?:boolean}&Parameters<ProjectSettings['plan']>[1];
export type RoleChange={name:string,prompt:string,project?:string|null,requires?:string[],model?:Tier|null,effort?:Effort|null,base?:number};
type Decided={who:string,seq:number,ts:number};
type By=Actor&{why?:string,word?:{message:number,login:string}};

const whyLimit=500,wordDays=7;
export const byAgent=(a:Actor):a is {token:string,scope:TokenScope}=>'token' in a&&a.scope!=='operator';
const nameOf=(a:Actor)=>'login' in a?`@${a.login}`:a.scope==='operator'?'An operator':`The ${a.scope} (${a.token})`;

export type ControlOptions={access?:Access,message:(seq:number)=>Message|null,
 projects:ProjectSwitch,settings:ProjectSettings,rules:Rules,prs?:PrStatusApi,findings?:Findings,updates?:UpdateControl,latest?:()=>string|null,
 migration?:{view(repo:string,number:number):unknown,preview(repo:string,number:number,r:DraftRetire):unknown,
  retire(repo:string,number:number,r:DraftRetire,fingerprint:string,why:string,by:Record<string,unknown>):unknown},
 successor?:{preview(repo:string,number:number):unknown,
  acknowledge(repo:string,number:number,pins:{revision:number,parent:string,child:string,fingerprint:string},why:string,by:Record<string,unknown>):unknown}};

export function controls(store:Store,coord:Coordinator,o:ControlOptions){
 const {db}=store;
 let link:NodeLink|null=null;
 const need=<T>(x:T|undefined|null):T=>{if(x===undefined||x===null)throw new Refused('invalid','Not available');return x};
 const operator=(a:Actor)=>'token' in a||!!o.access?.operator({kind:'person',login:a.login,account:null});
 const allow=(a:Actor)=>{if(!operator(a))throw new Refused('denied','Only the hub\'s operators, the lead and the advisor do this')};

 // Who decided something, where that was a person: on the board, with an operator's token or the hub's command, or through
 // an agent on their word. The newest event of the thing says it.
 const person=(by:any):string|null=>typeof by?.login==='string'?`@${by.login}`:typeof by?.word?.login==='string'?`@${by.word.login}`
  :by?.cli===true||by?.scope==='operator'?'an operator':null;
 function decided(types:string[],subject:string,match:(data:any)=>boolean=()=>true):Decided|null{
  const e=db.find<{seq:number,ts:number,data:string}>('event',{type:oneOf(types),subject:ci(subject)},{order:[['seq','desc']],cols:['seq','ts','data']})
   .map(x=>({seq:x.seq,ts:x.ts,data:JSON.parse(x.data)})).find(x=>match(x.data));
  const who=e?person(e.data.by):null;
  return e&&who?{who,seq:e.seq,ts:e.ts}:null;
 }
 // The word an agent acts on, checked: a person's own message, one who may decide this, newer than what it changes.
 async function wordOf(v:unknown,after:Decided|null,repo?:string):Promise<{message:number,login:string,text:string}>{
  const m=Number.isSafeInteger(v)?o.message(v as number):null,from=m?.from as {kind?:string,login?:string}|undefined;
  if(!m||from?.kind!=='person'||!from.login)throw new Refused('invalid','word is the number of a person\'s message that says to do this');
  const w={kind:'person' as const,login:from.login,account:null};
  if(repo)await o.access?.prepare(w,[repo]);
  if(!(repo?o.access?.maintains(w,repo):o.access?.operator(w)))throw new Refused('denied',`@${from.login} does not operate the hub${repo?` or maintain ${repo}`:''}: their word does not decide this`);
  if(after&&m.seq<=after.seq)throw new Refused('denied',`Message ${m.seq} is older than what ${after.who} decided on ${new Date(after.ts).toISOString().slice(0,16)}Z: ask them again`);
  if(m.ts<store.now()-wordDays*86_400_000)throw new Refused('denied',`Message ${m.seq} is over ${wordDays} days old: ask again`);
  const text=String(m.choice??m.text).trim();
  if(/^(no|not|нет|не)(?!\p{L})/iu.test(text))throw new Refused('denied',`Message ${m.seq} says no`);
  if(m.choice===undefined&&text.endsWith('?'))throw new Refused('denied',`Message ${m.seq} asks something: answer it first`);
  return {message:m.seq,login:from.login,text};
 }
 // decided: what a person decided that this changes. always: a person's word is needed even so.
 type Act={what:string,decided?:Decided|null,always?:boolean,repo?:string,quiet?:boolean};
 /** Runs one action: an agent's reason and a person's word checked first, what was done said in the control room after. */
 // Awaited wherever it is called: a refusal is thrown at once, and the bus's runtime reports a rejection nobody waits on yet.
 async function act<T>(a:Actor,say:Say,x:Act,run:(by:By)=>T|Promise<T>,changed:(r:T)=>boolean=()=>true):Promise<T>{
  if(!byAgent(a))return await run(a);
  if((x.decided||x.always)&&say.word===undefined)
   throw new Refused('denied',`${x.decided?`${x.decided.who} decided this on ${new Date(x.decided.ts).toISOString().slice(0,16)}Z`:'This widens what you may do yourself'}: it is changed on a person's word only. `
    +`Ask them in ${CONTROL_ROOM}, then give word, the number of their message, and why. Nothing was changed`);
  if(typeof say.why!=='string'||!say.why.trim()||say.why.trim().length>whyLimit)throw new Refused('invalid',`why is required: 1 to ${whyLimit} characters saying what this is for`);
  const why=say.why.trim();
  const word=say.word===undefined?null:await wordOf(say.word,x.decided??null,x.repo);
  const r=await run({...a,why,...word?{word:{message:word.message,login:word.login}}:{}});
  if(!x.quiet&&changed(r))tell(a,x.what,why,word);
  return r;
 }
 function tell(a:Actor,what:string,why:string,word:{message:number,login:string,text:string}|null=null){
  const quote=word?word.text.replace(/\s+/g,' ').slice(0,200):'';
  store.write(emit=>{
   createRoom(emit,store,CONTROL_ROOM,false);
   emit('room.message',CONTROL_ROOM,{from:{kind:LEAD_WIRE,name:'hub'},kind:'note',mentions:[],
    text:`${nameOf(a)} ${what}. Why: ${why}${word?`\n\nOn the word of @${word.login} (message ${word.message}): "${quote}"`:''}`},false);
  });
 }

 const projectOf=(repo:string)=>{
  const p=o.projects.list().find(x=>x.repo.toLowerCase()===repo.toLowerCase());
  if(!p)throw new Refused('not-found',`${repo} is not a project on this hub (the GitHub App is not installed on it)`);
  return p;
 };
 const onOff=(v:boolean)=>v?'on':'off';
 const newest=(xs:(Decided|null)[])=>xs.reduce<Decided|null>((m,x)=>x&&(!m||x.seq>m.seq)?x:m,null);

 const newestOf=(type:string)=>{
  const e=db.find<{seq:number,ts:number,data:string}>('event',{type,subject:'lead'},{order:[['seq','desc']],limit:1,cols:['seq','ts','data']})[0];
  return e?{seq:e.seq,ts:e.ts,data:JSON.parse(e.data)}:null;
 };
 // started_at: when the lead last opened its session, with hub, the version whose tools it has. restart: asked for and not done yet.
 function leadView(){
  const l=link?.lead?.()??null,started=newestOf('lead.started'),asked=newestOf('lead.restart');
  return {lead:l?.name??started?.data.lead as string??null,online:!!l,can_restart:!!l?.restarts,
   ...started?.data.standalone===true?{standalone:true,resumed:started.data.resumed}:{},started_at:started?.data.at as number??null,hub:started?.data.hub as string??null,
   restart:asked&&(!started||started.seq<asked.seq)?{asked_at:asked.ts,now:asked.data.now===true,by:nameOf(asked.data.by)}:null};
 }

 const api={
  /** The bus connects the nodes once it runs. */
  connect(l:NodeLink){link=l},
  /** What an agent did elsewhere that people should see: the action has its own record. */
  told:tell,

  // Projects: on or off, what the hub does there by itself, and the pipeline's settings, any of them at once.
  async project(a:Actor,repo:string,c:ProjectChange,say:Say={}){
   allow(a);
   const now=projectOf(repo),plan=o.settings.plan(repo,c).filter(([k,v])=>o.settings.value(repo,k)!==v);
   const said:string[]=[],was:(Decided|null)[]=[];
   if(c.active!==undefined&&c.active!==now.active){said.push(`turned ${onOff(c.active)}`);was.push(decided(['project.paused','project.resumed'],repo))}
   if(c.watch_ci!==undefined&&c.watch_ci!==now.watch_ci){said.push(`watch_ci ${onOff(c.watch_ci)}`);was.push(decided(['project.watch_ci'],repo))}
   if(c.autofill!==undefined&&c.autofill!==now.autofill){said.push(`autofill ${onOff(c.autofill)}`);was.push(decided(['project.autofill'],repo))}
   for(const [k,v] of plan){said.push(`${k.replace(/^rule:/,'rule ')} ${v}`);was.push(decided(['project.setting'],repo,d=>d.key===k))}
   const always=plan.some(([k,v])=>leadPowers.includes(k)&&v==='on');
   const run=(by?:By)=>{
    const f=c.autofill!==undefined?o.projects.autofill(repo,c.autofill,by as never):null;
    const w=c.watch_ci!==undefined?o.projects.watchCi(repo,c.watch_ci,by as never):null;
    const p=o.settings.plan(repo,c).length?o.settings.apply(repo,c,by):null;
    const s=c.active!==undefined?o.projects.set(repo,c.active,by as never):null;
    const parts=[s,w,f,p].filter(x=>x!==null);
    if(parts.length===1)return parts[0]!;
    return {...p??{},...f?{repo:f.repo,autofill:f.autofill,autofill_changed:f.changed}:{},...w?{repo:w.repo,watch_ci:w.watch_ci,watch_ci_changed:w.changed}:{},...s??{}};
   };
   // Nothing would change: nobody's decision is touched.
   if(!said.length)return run('login' in a?a:{...a});
   return await act(a,say,{what:`changed ${now.repo}: ${said.join(', ')}`,decided:newest(was),always},run);
  },
  /** A rule on or off, for the hub or one project. */
  async ruleSwitch(a:Actor,r:{name:string,on:boolean,project?:string|null},say:Say={}){
   allow(a);
   const repo=r.project??null,key=`rule:${r.name}`,run=(by?:By)=>o.settings.set(repo,key,onOff(r.on),by);
   if(o.settings.value(repo,key)===onOff(r.on))return run();
   return await act(a,say,{what:`turned the rule ${r.name} ${onOff(r.on)}${repo?` in ${repo}`:' for the whole hub'}`,decided:decided(['project.setting'],repo??'hub',d=>d.key===key)},run);
  },
  async ruleDefine(a:Actor,r:{name:string,project:string|null,rule:{on:unknown,roles:unknown,when?:unknown}},say:Say={}){
   allow(a);
   return await act(a,say,{what:`set the rule ${r.name}${r.project?` of ${r.project}`:''}`,decided:decided(['rule.defined','rule.removed'],r.name,d=>same(d.project,r.project))},
    by=>o.rules.define(r.name,r.rule as never,by as never,r.project));
  },
  async ruleRemove(a:Actor,r:{name:string,project:string|null},say:Say={}){
   allow(a);
   return await act(a,say,{what:`removed the rule ${r.name}${r.project?` of ${r.project}`:''}`,decided:decided(['rule.defined','rule.removed'],r.name,d=>same(d.project,r.project))},by=>{
    if(!o.rules.remove(r.name,by as never,r.project))throw new Refused('invalid',`No rule ${r.name}${r.project?` in ${r.project}`:''}`);
    return true;
   });
  },

  // Roles. base: the version the change was made from, refused when it moved. An agent's copy of a role there is, is refused.
  async roleDefine(a:Actor,r:RoleChange,say:Say={}):Promise<number>{
   allow(a);
   const project=r.project??null,builtin=builtinRefusal(db,r.name,project,r.prompt);
   if(builtin)throw new Refused('invalid',builtin);
   const current=coord.roleIn(r.name,project??''),version=current?.version??0,what=project?`${r.name} in ${project}`:r.name;
   if(r.base!==undefined&&r.base!==version)
    throw new Refused('stale',!r.base?`A role named ${what} already exists`:version?`${what} changed meanwhile: it is at version ${version} now`:`${what} was removed meanwhile`);
   if(byAgent(a)&&isRoleName(r.name)){
    const copied=coord.copiedRole(r.name,r.prompt,project);
    if(copied)throw new Refused('invalid',`This is largely the role ${copied} under another name. Give ${copied}: what one task needs goes in its instructions, and what one project always needs is an addition to ${copied} there (role_define {name: "${copied}", project, prompt: only what it adds}).`);
   }
   return await act(a,say,{what:`${current?'changed':'made'} the role ${what}`,decided:decided(['role.defined','role.removed'],r.name,d=>same(d.project,project))},
    by=>coord.defineRole(r.name,r.prompt,by as never,project,r.requires,{...r.model!==undefined?{model:r.model}:{},...r.effort!==undefined?{effort:r.effort}:{}}));
  },
  async roleRemove(a:Actor,r:{name:string,project?:string|null},say:Say={}){
   allow(a);
   const project=r.project??null,builtin=builtinRefusal(db,r.name,project);
   if(builtin)throw new Refused('invalid',builtin);
   return await act(a,say,{what:`removed the role ${r.name}${project?` of ${project}`:''}`,decided:decided(['role.defined','role.removed'],r.name,d=>same(d.project,project))},by=>{
    if(!coord.removeRole(r.name,by as never,project))throw new Refused('invalid',`No role ${r.name}${project?` in ${project}`:''}`);
    return true;
   });
  },

  // Nodes.
  async nodeHold(a:Actor,pin:string,hold:boolean,say:Say={}){
   allow(a);
   const n=db.get<{hold:number,hold_brain:string|null}>('node',{pin},{cols:['hold','hold_brain']});
   if(!n)throw new Refused('not-found','No such node');
   // Holding stops no work under way and takes nothing back: it asks for no reason. A person's hold ends on a person's word.
   const theirs=!hold&&!!n.hold&&n.hold_brain===null?decided(['node.held'],pin,d=>d.hold===true)??{who:'An operator',seq:0,ts:0}:null;
   if(theirs)return await act(a,say,{what:`let the node ${shortPin(pin)} take work again`,decided:theirs},by=>coord.hold(pin,hold,by));
   return coord.hold(pin,hold,a);
  },
  /** Hands back what a node runs; its agents send their last checkpoint first. */
  async nodeRelease(a:Actor,pin:string,say:Say={}){
   allow(a);
   return await act(a,say,{what:`handed back the tasks of the node ${shortPin(pin)}`},by=>{
    const released=coord.release(pin,by);
    for(const x of released)link?.tell(pin,'task.cancel',{task:String(x.task),attempt:x.attempt,reason:`handoff: released by ${'token' in a&&a.scope!=='operator'?`the ${a.scope}`:'an operator'}`});
    return released;
   },r=>r.length>0);
  },
  /** The node finishes what it runs, then its host replaces it, where its owner allows that. */
  async nodeUpdate(a:Actor,pin:string,say:Say={}){
   allow(a);
   const latest=o.latest?.()??null,l=need(link);
   if(!l.online(pin))throw new Refused('invalid','The node is not connected');
   if(!latest)throw new Refused('invalid','The hub knows of no release to update to');
   return await act(a,say,{what:`asked the node ${shortPin(pin)} to update to ${latest}`},by=>{
    const sent=l.tell(pin,'node.update',{latest,by:'login' in a?a.login:a.token});
    store.write(emit=>emit('node.update',pin,{latest,by},false));
    return {pin,latest,sent};
   });
  },
  /** Only a node gone for good: an online one is refused. A person may forget their own (own: the caller checked it is). */
  async nodeForget(a:Actor,pin:string,say:Say={},own=false){
   if(!own)allow(a);
   if(!db.exists('node',{pin}))throw new Refused('not-found','No such node');
   if(link?.online(pin))throw new Refused('invalid','The node is online: only an offline node can be forgotten');
   return await act(a,say,{what:`forgot the node ${shortPin(pin)}`},by=>{
    const released=coord.forget(pin,by as never);
    if(released.length)link?.pump();
    return {pin,forgotten:true as const,released};
   });
  },

  // Releasing a hold on a merge or a draft. by_kind maintainer: a person who maintains the project (the caller checked it).
  async release(a:Actor,repo:string,number:number,draft:boolean,say:Say={},maintainer=false){
   if(!maintainer)allow(a);
   const prs=need(o.prs),h=prs.held(repo,number).held;
   const by_kind='login' in a?maintainer?'maintainer' as const:'operator' as const:a.scope;
   const run=(by:By)=>prs.release(repo,number,{by:'login' in a?a.login:a.token,by_kind},{...draft?{draft}:{},...by.word?{word:by.word}:{}});
   if(!byAgent(a)||!h||holdByAgents(h.by_kind))return await run(a);
   const e=db.find<{seq:number}>('event',{type:oneOf(['pr.held','draft.held']),subject:ci(`${repo}#${number}`)},{order:[['seq','desc']],limit:1,cols:['seq']})[0];
   return await act(a,say,{what:`released the hold of ${h.by} on ${repo}#${number}`,decided:{who:h.by_kind==='maintainer'||h.by_kind==='operator'?h.by:'A person',seq:e?.seq??0,ts:h.at},repo},run);
  },

  // A draft's records.
  migrationView:(a:Actor,repo:string,number:number)=>{allow(a);return need(o.migration).view(repo,number)},
  migrationPreview:(a:Actor,r:DraftRetire)=>{allow(a);return need(o.migration).preview(r.repo,r.number,r)},
  async migrationCorrect(a:Actor,r:DraftRetire,fingerprint:string,why:string){
   allow(a);
   return await act(a,{why},{what:`corrected the migration notes of the draft of ${r.repo}#${r.number}`,quiet:true},by=>need(o.migration).retire(r.repo,r.number,r,fingerprint,why,by));
  },
  successorPreview:(a:Actor,repo:string,number:number)=>{allow(a);return need(o.successor).preview(repo,number)},
  async successorAcknowledge(a:Actor,r:DraftSuccessorAck){
   allow(a);
   return await act(a,{why:r.why},{what:`accepted commit ${r.child.slice(0,12)} on the branch of ${r.repo}#${r.number}`,quiet:true},
    by=>need(o.successor).acknowledge(r.repo,r.number,{revision:r.revision,parent:r.parent,child:r.child,fingerprint:r.fingerprint},r.why,by));
  },
  async scopeCorrect(a:Actor,r:Omit<Parameters<typeof correctScope>[1],'by'>){
   allow(a);
   return await act(a,{why:r.why},{what:`recorded ${r.pull_url} as partial work`},by=>correctScope(store,{...r,by}));
  },
  async waive(a:Actor,r:Omit<Parameters<typeof draftWaive>[1],'by'>){
   allow(a);
   return await act(a,{why:r.why},{what:`waived ${r.pull_url} for the draft of its reopened issue`},by=>draftWaive(store,{...r,by}));
  },
  /** File a finding as an issue. A maintainer may in their project (the caller checked it). */
  async findingFile(a:Actor,id:number,say:Say={},maintainer=false){
   if(!maintainer)allow(a);
   const f=need(o.findings);
   return await act(a,say,{what:`filed finding ${id} as an issue`},by=>f.file(id,by as never,typeof say.why==='string'&&say.why.trim()?say.why.trim().slice(0,whyLimit):null));
  },

  leadStatus(a:Actor){allow(a);return leadView()},
  /** The lead's own word that it opened a session (the caller checked it is the lead); told again after each reconnect. */
  leadStarted(name:string,s:LeadStarted){
   const at=Math.min(s.at,store.now()),was=newestOf('lead.started');
   if(was?.data.at!==at||was.data.lead!==name)store.write(emit=>emit('lead.started','lead',{lead:name,at,...s.standalone?{standalone:true,resumed:s.resumed}:{},...s.hub?{hub:s.hub}:{}},false));
  },
  /** The lead's session closed and opened again, with the tools and playbook the hub has now; what it was in the middle of
   *  is not lost. now: its turn is cut, not waited for. */
  async leadRestart(a:Actor,now:boolean,say:Say={}){
   allow(a);
   if(now&&'token' in a&&a.scope==='lead')throw new Refused('invalid','now would cut the turn you call this from: leave it out, and you start again when this turn ends');
   const lead=link?.lead?.()??null;
   if(!lead)throw new Refused('invalid','The lead is not connected: its process has to be started on its own machine');
   if(!lead.restarts)throw new Refused('invalid',`The lead (${lead.name}) cannot be restarted from here: its program is older than this or another one. It has to be updated or restarted on its own machine`);
   // Asked twice, such as when the first answer was lost: the one under way is it.
   const under=leadView();
   if(under.restart&&(under.restart.now||!now))return {...under,asked:false};
   return await act(a,say,{what:`restarted the lead${now?', cutting its turn':''}`},by=>{
    store.write(emit=>emit('lead.restart','lead',{now,by},false));
    return {...leadView(),asked:true};
   });
  },

  /** Ask the host's updater for the newest release. */
  hubUpdate(a:Actor){
   allow(a);
   const r=(o.updates??unavailableUpdates).request();
   if(byAgent(a))tell(a,'asked the hub to update itself','a newer release is out');
   return r;
  },
 };
 return api;
}
export type Controls=ReturnType<typeof controls>;
const same=(a:unknown,b:string|null)=>String(a??'').toLowerCase()===String(b??'').toLowerCase();
const shortPin=(pin:string)=>pin.slice(0,8);
