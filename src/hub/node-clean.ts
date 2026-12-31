import type {RequestNode} from './node-requests';
import type {Nodes} from './nodes';
import {cleanReport,type CleanReport,type Stuck} from '../shared/cleanup';

// Cleaning the nodes (HUB.md): what earlier attempts left on every node asked about, and its removal, told node by node.
// A node that did not answer is never called clean. Applying waits until each has finished, by looking again: the removal
// is started once and never sent twice for one call.
export type NodeClean={pin:string,name:string|null,owner:string|null,hold:boolean,
 state:CleanReport['state']|'disconnected'|'unsupported'|'unknown',ready:boolean,why?:string,
 entries?:number,bytes?:number,truncated?:boolean,failed?:number,running?:number,unsent?:number,stuck?:Stuck[],before?:{entries:number,bytes:number,truncated:boolean}};
const WHY:Record<string,string>={
 leftovers:'Files of earlier attempts are there: clean it.',busy:'It runs tasks. Hold it and ask again once they ended.',
 unsent:'It has results the hub has not received yet; they go by themselves.',cleaning:'The removal is still under way: ask again.',
 shared:'Its temporary directory is not its own container\'s, so nothing there can be told to be Kinetic\'s: its owner cleans it.',
 disabled:'Its owner turned cleaning off (KINETIC_ALLOW_CLEANUP=0).',disconnected:'It is not connected.',
 unsupported:'Its Kinetic is too old for this: update it.',unknown:'It did not answer in time: ask again.'};
export function nodeCleaning(o:{nodes:Pick<Nodes,'list'>,requestNode:RequestNode,waitMs?:number,stepMs?:number}){
 async function ask(pin:string,apply:boolean):Promise<CleanReport|'disconnected'|'unsupported'|'unknown'>{
  for(let i=0;;i++){
   const r=await o.requestNode(pin,'node.clean',apply?{apply:true}:{});
   if(r.ok)return cleanReport(r.result)??'unknown';
   // busy: another request to it is under way, so this one was not sent.
   if(r.reason==='busy'&&i<20){await Bun.sleep(o.stepMs??500);continue}
   return r.reason==='disconnected'||r.reason==='unsupported'?r.reason:'unknown';
  }
 }
 return async function clean(q:{pins?:string[],apply?:boolean}):Promise<{ready:boolean,nodes:NodeClean[]}>{
  const all=o.nodes.list({kind:'lead'},{})!.nodes,known=q.pins?all.filter(n=>q.pins!.includes(n.pin)):all.filter(n=>n.online);
  const nodes=await Promise.all(known.map(async(n):Promise<NodeClean>=>{
   const base={pin:n.pin,name:n.name,owner:n.login,hold:n.hold};
   const first=n.online?await ask(n.pin,false):'disconnected';
   let last=first;
   if(q.apply&&typeof first==='object'&&first.state==='leftovers'){
    last=await ask(n.pin,true);
    for(const end=Date.now()+(o.waitMs??90_000);Date.now()<end&&(last==='unknown'||typeof last==='object'&&last.state==='cleaning');){await Bun.sleep(o.stepMs??500);last=await ask(n.pin,false)}
   }
   if(typeof last==='string')return {...base,state:last,ready:false,why:WHY[last]};
   const failed=last.failed>0?` ${last.failed} could not be removed${last.stuck?`: ${last.stuck.map(s=>`${s.name} (${s.why})`).join(', ')}`:''}.`:'';
   return {...base,...last,ready:last.state==='clean',...WHY[last.state]?{why:WHY[last.state]+failed}:{},
    ...q.apply&&typeof first==='object'&&first.state==='leftovers'?{before:{entries:first.entries,bytes:first.bytes,truncated:first.truncated}}:{}};
  }));
  return {ready:nodes.length>0&&nodes.every(n=>n.ready),nodes};
 };
}
