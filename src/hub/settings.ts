import {ci,like,oneOf,type Rdb} from './rdb';
import {Refused} from './coordinator';
import type {Store} from './store';
import {createRoom} from './rooms';
import {LEAD_WIRE} from '../shared/bus';
import {isImportance,type Importance} from './share';

// A project's pipeline settings (HUB.md, The pipeline): what the hub does by itself in it, apart from
// the lead. Kept in project_setting (schema version 30), one row per changed value; a project without
// a row has the default. The operators, the lead and the advisor change them (controls.ts).
//
// work                    auto | given  given: the hub gives nobody anything by itself here, only what the lead or a person gives; default auto
// autopublish             on | off      a ready draft is published by the hub (draft.ready); default on
// automerge               off | kinetic a Kinetic pull request ready to merge is merged by the hub; default off
// review_delivery         comment | request_changes | off   a review of a person's pull request is posted on it; default comment
// lead_merges_people_prs  on | off      a lead token may merge, approve and close pull requests other people opened; default off
// lead_merges_own_prs     on | off      linked lead may self-merge into RayforceDB/kinetic main under strict gates; default off
// importance              low | normal | high   how large a share of the free agents it gets (share.ts); default normal
// audit                   on | off      free agents go through its code for one kind of problem at a time (audit.ts); default off
// readiness               on | off      a writer starts only under a readiness record for the version it starts from (readiness.ts); default off
// rule:NAME               on | off      a rule (built in or not) applies in the project; default on. repo '' is the hub.
//
// project.setting  subject OWNER/REPO, data {key, value, was, by}

export type Settings={work:'auto'|'given',autopublish:boolean,automerge:'off'|'kinetic',review_delivery:'comment'|'request_changes'|'off',lead_merges_people_prs:boolean,lead_merges_own_prs:boolean,importance:Importance,audit:boolean,readiness:boolean,rules_off:string[]};
export const defaults:Settings={work:'auto',autopublish:true,automerge:'off',review_delivery:'comment',lead_merges_people_prs:false,lead_merges_own_prs:false,importance:'normal',audit:false,readiness:false,rules_off:[]};
const allowed:Record<string,readonly string[]>={work:['auto','given'],autopublish:['on','off'],automerge:['off','kinetic'],review_delivery:['comment','request_changes','off'],lead_merges_people_prs:['on','off'],lead_merges_own_prs:['on','off'],importance:['low','normal','high'],audit:['on','off'],readiness:['on','off']};
export const settingKeys=Object.keys(allowed);
// Settings that widen what the lead itself may do: turned on only by a person, or on their word (controls.ts).
export const leadPowers:readonly string[]=['lead_merges_people_prs','lead_merges_own_prs'];

const rows=(db:Rdb,repo:string)=>db.find<{key:string,value:string}>('project_setting',{repo:repo.toLowerCase()},{cols:['key','value']});

// Only this project permits a lead's own merge, subject to the project setting and live gates.
export const leadMergeRepo=(repo:string)=>repo.toLowerCase()==='rayforcedb/kinetic';

// A project's settings, the defaults where nothing was set.
export function settingsOf(db:Rdb,repo:string):Settings{
 const s:Settings={...defaults,rules_off:[]};
 for(const r of rows(db,repo)){
  if(r.key==='work')s.work=r.value==='given'?'given':'auto';
  else if(r.key==='autopublish')s.autopublish=r.value!=='off';
  else if(r.key==='automerge')s.automerge=r.value==='kinetic'?'kinetic':'off';
  else if(r.key==='review_delivery')s.review_delivery=(allowed.review_delivery!.includes(r.value)?r.value:'comment') as Settings['review_delivery'];
  else if(r.key==='lead_merges_people_prs')s.lead_merges_people_prs=r.value==='on';
  else if(r.key==='lead_merges_own_prs')s.lead_merges_own_prs=leadMergeRepo(repo)&&r.value==='on';
  else if(r.key==='importance')s.importance=isImportance(r.value)?r.value:'normal';
  else if(r.key==='audit')s.audit=r.value==='on';
  else if(r.key==='readiness')s.readiness=r.value==='on';
  else if(r.key.startsWith('rule:')&&r.value==='off')s.rules_off.push(r.key.slice(5));
 }
 s.rules_off.sort();
 return s;
}
// The projects (lowercase) where only what the lead or a person gives is worked on: no rule, round, review, audit or step of the
// backlog opens by itself (planner.ts asks), what the hub had queued waits, and what was begun is finished.
export const givenOnly=(db:Rdb)=>new Set(db.find<{repo:string}>('project_setting',{key:'work',value:'given'},{cols:['repo']}).map(r=>r.repo.toLowerCase()));
export const onlyGiven=(db:Rdb,repo:string)=>db.exists('project_setting',{repo:repo.toLowerCase(),key:'work',value:'given'});
// The projects (lowercase) whose writers start only under a current readiness record (readiness.ts).
export const readinessRepos=(db:Rdb):ReadonlySet<string>=>db.memo('readiness repos',['project_setting'],()=>new Set(db.find<{repo:string}>('project_setting',{key:'readiness',value:'on'},{cols:['repo']}).map(r=>r.repo.toLowerCase())));
// Whether a queued task waits because its project is one of those: the hub's own, not begun.
export const waitsToBeGiven=(t:{repo:string,parent:number|null,origin?:string|null,attempts:number},given:Set<string>)=>
 t.parent===null&&t.attempts===0&&(t.origin==='rule'||t.origin==='hub')&&given.has(t.repo.toLowerCase());
// Whether a rule is off in a repository: turned off for the project, or for the whole hub.
export function ruleOff(db:Rdb,repo:string,name:string):boolean{
 return db.exists('project_setting',{repo:oneOf([repo.toLowerCase(),'']),key:`rule:${name}`,value:'off'});
}
// The issue a project's audits were kept on before 1.13.12 (audit.ts), opened by the hub: it asks for no work.
export const auditIssue=(db:Rdb,repo:string)=>Number(db.get<{value:string}>('project_setting',{repo:repo.toLowerCase(),key:'audit_issue'},{cols:['value']})?.value)||null;
export const isAuditIssue=(db:Rdb,repo:string,number:number)=>auditIssue(db,repo)===number;
export const rulesOffHubWide=(db:Rdb)=>db.find<{key:string}>('project_setting',{repo:'',key:like('rule:%'),value:'off'},{order:'key',cols:['key']}).map(r=>r.key.slice(5));

type Wanted={work?:unknown,autopublish?:unknown,automerge?:unknown,review_delivery?:unknown,lead_merges_people_prs?:unknown,lead_merges_own_prs?:unknown,importance?:unknown,audit?:unknown,readiness?:unknown,rules?:unknown};

export function settings(store:Store){
 const {db}=store;
 const projectName=(repo:string)=>db.get<{full_name:string}>('projects',{full_name:ci(repo),active:1})?.full_name??null;
 // Sets one value (key: a setting, or rule:NAME); repo null is the hub (rules only). Unchanged values change nothing.
 function set(repo:string|null,key:string,value:string,by?:Record<string,unknown>):{repo:string|null,key:string,value:string,changed:boolean}{
  const name=repo===null?'':projectName(repo);
  if(name===null)throw new Refused('not-found',`${repo} is not a project on this hub (the GitHub App is not installed on it)`);
  if(key.startsWith('rule:')){
   if(!/^rule:[a-z][a-z0-9-]{0,31}$/.test(key))throw new Refused('invalid','A rule is named with lowercase letters, digits and dashes');
   if(value!=='on'&&value!=='off')throw new Refused('invalid',`A rule is on or off, not ${value}`);
  }else{
   if(repo===null)throw new Refused('invalid',`${key} is a project's setting: give the project`);
   if(key==='lead_merges_own_prs'&&value==='on'&&!leadMergeRepo(name))throw new Refused('invalid','Self-merge is only available in RayforceDB/kinetic');
   const ok=allowed[key];
   if(!ok)throw new Refused('invalid',`No setting ${key}: the settings are ${settingKeys.join(', ')} and rules`);
   if(!ok.includes(value))throw new Refused('invalid',`${key} is ${ok.join(' or ')}`);
  }
  return store.write(emit=>{
   const was=db.get<{value:string}>('project_setting',{repo:name.toLowerCase(),key})?.value??null;
   const before=was??(key.startsWith('rule:')?'on':String(fmt(key,(defaults as any)[key])));
   if(before===value)return {repo:name||null,key,value,changed:false};
   db.upsert('project_setting',{repo:name.toLowerCase(),key,value,updated_at:store.now()},['value','updated_at']);
   emit('project.setting',name||'hub',{key,value,was:before,...by?{by}:{}},false);
   if(key==='work'){
    const room=`#${name}`,person=typeof by?.login==='string'?`@${by.login}`:by?.scope==='lead'||by?.scope==='advisor'?`the ${by.scope}`:'an operator';
    createRoom(emit,store,room,false);
    emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',mentions:['lead'],for:LEAD_WIRE,about:'work',text:value==='given'
     ?`@lead ${person} set ${name} to work only on what is given: the hub opens no triage, fix, review, round or audit here by itself, and what it had queued waits. Give each step you want yourself, the reviews of a draft included, and only toward what people asked for; free agents are no reason to give anything.`
     :`@lead ${person} set ${name} back to automatic: the hub gives the backlog's steps, reviews and rounds by itself again.`},false);
   }
   return {repo:name||null,key,value,changed:true};
  });
 }
 const api={
  get:(repo:string)=>settingsOf(db,repo),
  set,
  // What a setting (or rule:NAME; repo null: the hub) is now, as set takes it.
  value:(repo:string|null,key:string)=>db.get<{value:string}>('project_setting',{repo:(repo??'').toLowerCase(),key})?.value
   ??(key.startsWith('rule:')?'on':String(fmt(key,(defaults as any)[key]))),
  // project_set's settings as [key, value], in order, every one checked.
  plan(repo:string,a:Wanted):[string,string][]{
   const onOff=(k:string,v:unknown)=>{
    if(typeof v==='boolean')return v?'on':'off';
    if(v==='on'||v==='off')return v;
    throw new Refused('invalid',`${k} is on or off`);
   };
   const todo:[string,string][]=[];
   if(a.work!==undefined){if(a.work!=='auto'&&a.work!=='given')throw new Refused('invalid','work is auto or given');todo.push(['work',a.work])}
   if(a.autopublish!==undefined)todo.push(['autopublish',onOff('autopublish',a.autopublish)]);
   if(a.audit!==undefined)todo.push(['audit',onOff('audit',a.audit)]);
   if(a.readiness!==undefined)todo.push(['readiness',onOff('readiness',a.readiness)]);
   if(a.lead_merges_people_prs!==undefined)todo.push(['lead_merges_people_prs',onOff('lead_merges_people_prs',a.lead_merges_people_prs)]);
   if(a.lead_merges_own_prs!==undefined){
    const value=onOff('lead_merges_own_prs',a.lead_merges_own_prs);
    if(value==='on'&&!leadMergeRepo(repo))throw new Refused('invalid','Self-merge is only available in RayforceDB/kinetic');
    todo.push(['lead_merges_own_prs',value]);
   }
   if(a.automerge!==undefined){if(typeof a.automerge!=='string')throw new Refused('invalid','automerge is off or kinetic');todo.push(['automerge',a.automerge])}
   if(a.review_delivery!==undefined){if(typeof a.review_delivery!=='string')throw new Refused('invalid','review_delivery is comment, request_changes or off');todo.push(['review_delivery',a.review_delivery])}
   if(a.importance!==undefined){if(!isImportance(a.importance))throw new Refused('invalid','importance is low, normal or high');todo.push(['importance',a.importance])}
   if(a.rules!==undefined){
    if(!a.rules||typeof a.rules!=='object'||Array.isArray(a.rules))throw new Refused('invalid','rules is {NAME: "on" | "off"}');
    const entries=Object.entries(a.rules as Record<string,unknown>);
    if(entries.length>32)throw new Refused('invalid','rules names at most 32 rules');
    for(const [k,v] of entries)todo.push([`rule:${k}`,onOff(`rules.${k}`,v)]);
   }
   for(const [k,v] of todo)check(k,v);
   return todo;
  },
  // The same set at once; the answer lists what changed. Every value is checked before any is written.
  apply(repo:string,a:Wanted,by?:Record<string,unknown>){
   const out:Record<string,unknown>={},todo=api.plan(repo,a);
   let name=projectName(repo)??repo;
   for(const [k,v] of todo){const r=set(repo,k,v,by);out[k]={value:v,changed:r.changed};name=r.repo??name}
   return {repo:name,set:out,settings:settingsOf(db,repo)};
  },
 };
 return api;
}
const fmt=(key:string,v:unknown)=>typeof v==='boolean'?(v?'on':'off'):String(v);
function check(key:string,value:string){
 if(key.startsWith('rule:')){if(!/^rule:[a-z][a-z0-9-]{0,31}$/.test(key))throw new Refused('invalid',`${key.slice(5)} is not a rule name`);return}
 const ok=allowed[key];
 if(!ok||!ok.includes(value))throw new Refused('invalid',`${key} is ${ok?.join(' or ')??'not a setting'}`);
}
export type ProjectSettings=ReturnType<typeof settings>;
