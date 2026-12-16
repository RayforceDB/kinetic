import {PROTOCOL} from '../shared/bus';
import type {Access,Who} from './access';
import type {Store} from './store';
import {keyFingerprint} from './device-pair';
import {mainModel} from '../shared/bus';
import {modelsField} from './board';
import {toolsOf} from './coordinator';
import {provides} from '../shared/bus';
import {isVersion,newer} from '../shared/version';

// The board's Nodes view (HUB.md, The board): the computers that run agents for this hub. Operators
// see every node; a signed-in person sees their own (by GitHub account); nobody else sees any, only
// the public totals (hub.capacity). A node's pin is its key's fingerprint; it is not secret, but who
// runs which node is kept to its owner and the operators.

const day=24*3600_000;
export {lastModelsOf};
// The main model of each agent's latest attempt on a node that said which.
function lastModelsOf(db:Store['db'],pin:string){
 const out=new Map<string,string>();
 for(const a of db.query<{agent:string,models:string},[string]>(`SELECT agent,models FROM attempt WHERE node=? AND agent IS NOT NULL AND models IS NOT NULL ORDER BY assigned_at DESC LIMIT 200`).all(pin))
  if(!out.has(a.agent)){const m=mainModel(modelsField(a.models).models);if(m)out.set(a.agent,m)}
 return out;
}
// What a node said of its updates (ready's update), or null when its kinetic is too old to say.
const updateOf=(detail:Record<string,unknown>)=>{const u=detail.update as Record<string,unknown>|undefined;return u&&typeof u==='object'&&!Array.isArray(u)?u:null};
export function nodes(store:Store,access:Access,online:()=>Set<string>,latest:()=>string|null=()=>null){
 const {db}=store;
 type Row={pin:string,account:number|null,login:string|null,agents:number,projects:string,online:number,seen_at:number,detail:string,connected_at:number|null,hold:number,device:string|null,
  replaced_by:string|null,replaced_at:number|null,forgotten_at:number|null};
 // The name the node was paired with, by its key's fingerprint.
 const devices=()=>new Map(db.query<{public_key:string,name:string|null},[]>('SELECT public_key,name FROM device_pair_keys').all().map(d=>[keyFingerprint(d.public_key),d.name]));
 const rows=(where:string,...args:(string|number)[])=>{const names=devices();return db.query<Row,(string|number)[]>(`SELECT n.* FROM node n ${where}`).all(...args).map(r=>({...r,device:names.get(r.pin)??null}))};
 // A stable order, so cards do not jump as nodes report in: online ones by owner and name (their
 // seen_at moves with every message), then offline ones by when they were last seen.
 const ORDER="ORDER BY n.online DESC, CASE WHEN n.online=1 THEN lower(coalesce(n.login,'')) END, CASE WHEN n.online=1 THEN lower(coalesce(json_extract(n.detail,'$.name'),'')) END, CASE WHEN n.online=0 THEN n.seen_at END DESC, n.pin LIMIT 500";
 const may=(who:Who,r:{account:number|null})=>access.operator(who)||(who.kind==='person'&&who.account!==null&&r.account===who.account);
 const usage=(pin:string,since:number)=>db.query<{input_tokens:number,output_tokens:number,cost_usd:number,attempts:number},[string,number]>(`SELECT coalesce(sum(input_tokens),0) AS input_tokens,
  coalesce(sum(output_tokens),0) AS output_tokens,round(coalesce(sum(cost_usd),0),6) AS cost_usd,COUNT(*) AS attempts FROM attempt WHERE node=? AND assigned_at>=?`).get(pin,since)!;
 const lastModels=(pin:string)=>lastModelsOf(db,pin);
 // The version it ran before this one, and when it came back on this one: the last week's connections.
 function lastUpdate(pin:string,version:string|null){
  if(!isVersion(version))return null;
  const seen=db.query<{ts:number,v:string|null},[string,number]>(`SELECT ts,json_extract(data,'$.version') AS v FROM event WHERE subject=? AND type='node.ready'
   AND json_extract(data,'$.connected')=1 AND ts>=? ORDER BY seq DESC LIMIT 50`).all(pin,store.now()-7*day);
  let at:number|null=null;
  for(const e of seen){
   if(e.v===version){at=e.ts;continue}
   return at!==null&&isVersion(e.v)&&newer(version,e.v)?{from:e.v,at}:null;
  }
  return null;
 }
 function card(r:Row){
  const now=store.now(),detail=JSON.parse(r.detail||'{}') as Record<string,unknown>;
  const running=db.query<Record<string,unknown>,[string]>(`SELECT a.task,a.n AS attempt,a.agent,a.models,a.tier,a.effort,a.effort_unsupported,a.assigned_at AS since,t.repo,t.number,t.kind,t.title,t.role,t.state,
   a.input_tokens,a.output_tokens,a.cost_usd FROM attempt a JOIN task t ON t.id=a.task WHERE a.node=? AND a.outcome IS NULL ORDER BY a.assigned_at`).all(r.pin).map(a=>({...a,...modelsField(a.models)}));
  // Each agent CLI as the node reports it (model: the one its owner chose, 'default' when the CLI
  // decides), with last_model: what its latest attempt here actually ran on.
  const last=lastModels(r.pin);
  const agents_detail=(Array.isArray(detail.agents_detail)?detail.agents_detail:[]).map((a:Record<string,unknown>)=>({...a,last_model:typeof a?.name==='string'?last.get(a.name)??null:null}));
  const outcomes=Object.fromEntries(db.query<{outcome:string,n:number},[string,number]>(`SELECT outcome,COUNT(*) AS n FROM attempt WHERE node=? AND ended_at>=? AND outcome IS NOT NULL GROUP BY outcome`)
   .all(r.pin,now-7*day).map(x=>[x.outcome,x.n]));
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
   const all=rows(opts.replaced?ORDER:`WHERE n.replaced_by IS NULL AND n.forgotten_at IS NULL ${ORDER}`).filter(r=>may(who,r)).map(card);
   return {nodes:all,operator:access.operator(who)};
  },
  // One node with its history: attempts it ran and what happened to it (connected, lost, held).
  get(who:Who,pin:string){
   const r=rows('WHERE n.pin=?',pin)[0];
   if(!r||!may(who,r))return null;
   const attempts=db.query<Record<string,unknown>,[string]>(`SELECT a.task,a.n AS attempt,a.agent,a.models,a.tier,a.effort,a.effort_unsupported,a.assigned_at,a.ended_at,a.outcome,a.reason,a.input_tokens,a.output_tokens,a.cost_usd,
    t.repo,t.number,t.kind,t.title,t.role FROM attempt a JOIN task t ON t.id=a.task WHERE a.node=? ORDER BY a.assigned_at DESC LIMIT 100`).all(pin)
    // Why an attempt failed may quote the workspace: only for those who see the task.
    .map(a=>({...a,...modelsField(a.models),reason:a.outcome==='failed'&&!access.seesTask(who,Number(a.task))?null:a.reason}));
   const history=db.query<{seq:number,ts:number,type:string,data:string},[string]>(`SELECT seq,ts,type,data FROM event WHERE subject=?1
    AND (type IN ('node.lost','node.held','node.released','node.update','node.replaced','node.forgotten') OR (type='node.ready' AND json_extract(data,'$.connected')=1)) ORDER BY seq DESC LIMIT 100`).all(pin)
    .map(e=>({seq:e.seq,ts:e.ts,type:e.type,data:JSON.parse(e.data)}));
   // mine: the viewer owns it (they may forget it, as operators may).
   return {node:card(r),attempts,history,operator:access.operator(who),mine:who.kind==='person'&&who.account!==null&&r.account===who.account};
  },
  owner:(pin:string)=>db.query<{account:number|null},[string]>('SELECT account FROM node WHERE pin=?').get(pin)?.account??null,
 };
}
export type Nodes=ReturnType<typeof nodes>;
