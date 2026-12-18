import {PROTOCOL} from '../shared/bus';
import type {Access,Who} from './access';
import type {Store} from './store';
import {keyFingerprint} from './device-pair';
import {mainModel} from '../shared/bus';
import {modelsField} from './board';
import {toolsOf} from './coordinator';
import {provides} from '../shared/bus';
import {isVersion,newer} from '../shared/version';
import {ge,isNull,notNull,oneOf,type Where} from './rdb';

// The board's Nodes view (HUB.md, The board): the computers that run agents for this hub. Operators
// see every node; a signed-in person sees their own (by GitHub account); nobody else sees any, only
// the public totals (hub.capacity). A node's pin is its key's fingerprint; it is not secret, but who
// runs which node is kept to its owner and the operators.

const day=24*3600_000;
export {lastModelsOf};
// The main model of each agent's latest attempt on a node that said which.
function lastModelsOf(db:Store['db'],pin:string){
 const out=new Map<string,string>();
 for(const a of db.find<{agent:string,models:string}>('attempt',{node:pin,agent:notNull,models:notNull},{order:[['assigned_at','desc']],limit:200,cols:['agent','models','assigned_at']}))
  if(!out.has(a.agent)){const m=mainModel(modelsField(a.models).models);if(m)out.set(a.agent,m)}
 return out;
}
// Lower case, ASCII only (as Rayfall's lower folds it).
const lower=(s:string)=>s.replace(/[A-Z]/g,c=>c.toLowerCase());
// json_extract(data,'$.connected')=1: true reads as 1.
const connectedEvent=(d:Record<string,unknown>)=>d.connected===1||d.connected===true;
// What a node said of its updates (ready's update), or null when its kinetic is too old to say.
const updateOf=(detail:Record<string,unknown>)=>{const u=detail.update as Record<string,unknown>|undefined;return u&&typeof u==='object'&&!Array.isArray(u)?u:null};
export function nodes(store:Store,access:Access,online:()=>Set<string>,latest:()=>string|null=()=>null){
 const {db}=store;
 type Row={pin:string,account:number|null,login:string|null,agents:number,projects:string,online:number,seen_at:number,detail:string,connected_at:number|null,hold:number,device:string|null,
  replaced_by:string|null,replaced_at:number|null,forgotten_at:number|null};
 // The name the node was paired with, by its key's fingerprint.
 const devices=()=>new Map(db.find<{public_key:string,name:string|null}>('device_pair_keys',{},{cols:['public_key','name']}).map(d=>[keyFingerprint(d.public_key),d.name]));
 // A stable order, so cards do not jump as nodes report in: online ones by owner and name (their
 // seen_at moves with every message), then offline ones by when they were last seen.
 const nameOf=(detail:string)=>{let v:unknown;try{v=JSON.parse(detail)?.name}catch{v=null}return v==null?'':typeof v==='string'?v:JSON.stringify(v)};
 const cmp=(a:string|number|null,b:string|number|null)=>a===b?0:a===null?-1:b===null?1:a<b?-1:1;
 function ordered(rs:Row[]){
  const key=(r:Row)=>({online:r.online,login:r.online===1?lower(r.login??''):null,name:r.online===1?lower(nameOf(r.detail)):null,seen:r.online===0?r.seen_at:null});
  const keys=new Map(rs.map(r=>[r,key(r)]));
  return rs.sort((x,y)=>{const a=keys.get(x)!,b=keys.get(y)!;return cmp(b.online,a.online)||cmp(a.login,b.login)||cmp(a.name,b.name)||cmp(b.seen,a.seen)||cmp(x.pin,y.pin)}).slice(0,500);
 }
 const rows=(where:Where,order=false)=>{const names=devices(),rs=db.find<Row>('node',where);return (order?ordered(rs):rs).map(r=>({...r,device:names.get(r.pin)??null}))};
 // attempt JOIN task: each attempt with the columns of its task (an attempt without one is left out).
 const withTasks=(as:Record<string,any>[],cols:string[])=>{
  const ts=new Map(db.find('task',{id:oneOf([...new Set(as.map(a=>a.task as number))])},{cols:['id',...cols]}).map(t=>[t.id,Object.fromEntries(cols.map(c=>[c,t[c]]))]));
  return as.filter(a=>ts.has(a.task)).map(a=>({a,t:ts.get(a.task)!}));
 };
 const may=(who:Who,r:{account:number|null})=>access.operator(who)||(who.kind==='person'&&who.account!==null&&r.account===who.account);
 const usage=(pin:string,since:number)=>{
  const u=db.one<{input_tokens:number,output_tokens:number,cost_usd:number,attempts:number}>(`(select {from: $attempt where: (and (== node @pin) (>= assigned_at @since))
   input_tokens: (sum input_tokens) output_tokens: (sum output_tokens) cost_usd: (sum cost_usd) attempts: (count node)})`,{pin,since})!;
  return {...u,cost_usd:Number(u.cost_usd.toFixed(6))};
 };
 const lastModels=(pin:string)=>lastModelsOf(db,pin);
 // The version it ran before this one, and when it came back on this one: the last week's connections.
 function lastUpdate(pin:string,version:string|null){
  if(!isVersion(version))return null;
  const seen=db.find<{ts:number,data:string}>('event',{subject:pin,type:'node.ready',ts:ge(store.now()-7*day)},{order:[['seq','desc']],cols:['seq','ts','data']})
   .map(e=>({ts:e.ts,d:JSON.parse(e.data) as Record<string,unknown>})).filter(e=>connectedEvent(e.d)).slice(0,50).map(e=>({ts:e.ts,v:(e.d.version??null) as string|null}));
  let at:number|null=null;
  for(const e of seen){
   if(e.v===version){at=e.ts;continue}
   return at!==null&&isVersion(e.v)&&newer(version,e.v)?{from:e.v,at}:null;
  }
  return null;
 }
 function card(r:Row){
  const now=store.now(),detail=JSON.parse(r.detail||'{}') as Record<string,unknown>;
  const running=withTasks(db.find('attempt',{node:r.pin,outcome:isNull},{order:'assigned_at'}),['repo','number','kind','title','role','state'])
   .map(({a,t})=>({task:a.task,attempt:a.n,agent:a.agent,models:a.models,tier:a.tier,effort:a.effort,effort_unsupported:a.effort_unsupported,since:a.assigned_at,...t,
    input_tokens:a.input_tokens,output_tokens:a.output_tokens,cost_usd:a.cost_usd})).map(a=>({...a,...modelsField(a.models)}));
  // Each agent CLI as the node reports it (model: the one its owner chose, 'default' when the CLI
  // decides), with last_model: what its latest attempt here actually ran on.
  const last=lastModels(r.pin);
  const agents_detail=(Array.isArray(detail.agents_detail)?detail.agents_detail:[]).map((a:Record<string,unknown>)=>({...a,last_model:typeof a?.name==='string'?last.get(a.name)??null:null}));
  const outcomes:Record<string,number>={};
  for(const x of db.find<{outcome:string}>('attempt',{node:r.pin,ended_at:ge(now-7*day),outcome:notNull},{cols:['outcome']}))outcomes[x.outcome]=(outcomes[x.outcome]??0)+1;
  const d=new Date(now);d.setUTCHours(0,0,0,0);
  // Connected: its socket is open now (the table can lag a hub restart).
  const connected=online().has(r.pin);
  const version=typeof detail.version==='string'?detail.version:null,newest=latest();
  return {pin:r.pin,login:r.login,device:r.device,name:typeof detail.name==='string'?detail.name:null,version,protocol:PROTOCOL,
   // Updates: the newest release the hub knows, whether this node is older (update_available), what it
   // says of its own updates (mode auto|off, updater attached, state current|available|draining|updating),
   // and its last update (from, at) in the past week.
   latest:newest,update_available:newer(newest,version),update:updateOf(detail),updated:lastUpdate(r.pin,version),
   online:connected&&r.online===1,seen_at:r.seen_at,connected_at:connected?r.connected_at:null,hold:r.hold===1,
   // Replaced by a reinstall on the same machine (the pin that took its place, and when), or forgotten
   // by its owner or an operator: hidden from list unless asked for.
   replaced_by:r.replaced_by??null,replaced_at:r.replaced_at??null,forgotten_at:r.forgotten_at??null,
   agents:r.agents,limit:typeof detail.limit==='number'?detail.limit:null,paused:detail.paused===true,reason:typeof detail.reason==='string'?detail.reason:null,
   projects:JSON.parse(r.projects) as 'all'|string[],agents_detail,
   // The toolchains it reported (null: it did not say) and the requirements (REQUIREMENTS) they meet.
   tools:toolsOf(r.detail),provides:provides(toolsOf(r.detail)),
   running,today:usage(r.pin,d.getTime()),total:usage(r.pin,0),week:{done:outcomes.done??0,handed_back:(outcomes.yield??0)+(outcomes.lost??0)+(outcomes.handoff??0),failed:outcomes.failed??0,cancelled:outcomes.cancelled??0}};
 }
 return {
  // replaced: also the nodes replaced by a reinstall or forgotten (hidden by default).
  list(who:Who,opts:{replaced?:boolean}={}){
   if(who.kind==='anonymous')return null;
   const all=rows(opts.replaced?{}:{replaced_by:null,forgotten_at:null},true).filter(r=>may(who,r)).map(card);
   return {nodes:all,operator:access.operator(who)};
  },
  // One node with its history: attempts it ran and what happened to it (connected, lost, held).
  get(who:Who,pin:string){
   const r=rows({pin})[0];
   if(!r||!may(who,r))return null;
   const attempts=withTasks(db.find('attempt',{node:pin},{order:[['assigned_at','desc']]}),['repo','number','kind','title','role']).slice(0,100)
    .map(({a,t})=>({task:a.task,attempt:a.n,agent:a.agent,models:a.models,tier:a.tier,effort:a.effort,effort_unsupported:a.effort_unsupported,assigned_at:a.assigned_at,ended_at:a.ended_at,
     outcome:a.outcome,reason:a.reason,input_tokens:a.input_tokens,output_tokens:a.output_tokens,cost_usd:a.cost_usd,...t}) as Record<string,unknown>)
    // Why an attempt failed may quote the workspace: only for those who see the task.
    .map(a=>({...a,...modelsField(a.models),reason:a.outcome==='failed'&&!access.seesTask(who,Number(a.task))?null:a.reason}));
   const history=db.find<{seq:number,ts:number,type:string,data:string}>('event',{subject:pin,type:oneOf(['node.lost','node.held','node.released','node.update','node.replaced','node.forgotten','node.ready'])},
    {order:[['seq','desc']],cols:['seq','ts','type','data']})
    .map(e=>({seq:e.seq,ts:e.ts,type:e.type,data:JSON.parse(e.data)})).filter(e=>e.type!=='node.ready'||connectedEvent(e.data)).slice(0,100);
   // mine: the viewer owns it (they may forget it, as operators may).
   return {node:card(r),attempts,history,operator:access.operator(who),mine:who.kind==='person'&&who.account!==null&&r.account===who.account};
  },
  owner:(pin:string)=>db.get<{account:number|null}>('node',{pin},{cols:['account']})?.account??null,
 };
}
export type Nodes=ReturnType<typeof nodes>;
