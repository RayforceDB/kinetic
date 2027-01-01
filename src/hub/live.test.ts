import {expect,test} from 'bun:test';
import {readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {canWatch,createLive} from './live';
import {check} from '../shared/bus';
import {startHub} from './testing';

const src=join(import.meta.dir,'../../board/src');
const files=readdirSync(src,{recursive:true}).map(String).filter(f=>/\.tsx?$/.test(f)).map(f=>({f,text:readFileSync(join(src,f),'utf8')}));
const ev=(type:string,subject:string,data:any={})=>({type,subject,data});
const collect=(repoOf:(t:number)=>{repo:string,number:number}|null=()=>null)=>{
 const sent:number[][]=[],live=createLive<string>((_,ids)=>{sent.push(ids)},repoOf,5);
 return {sent,live};
};

test('every read a view of the board shows is one the hub tells about',()=>{
 const reads=new Set<string>();
 for(const {text} of files)for(const m of text.matchAll(/use(?:Hub|Api)Query(?:<(?:[^()]|\([^)]*\))*?>)?\(\s*"([a-z_.]+)"/g))reads.add(m[1]!);
 // Through a helper of its own (learn.tsx).
 for(const {text} of files)for(const m of text.matchAll(/useList<\w+>\("([a-z.]+)"/g))reads.add(m[1]!);
 expect(reads.size).toBeGreaterThan(18);
 // The host updater's status comes from a file, without an event: its view asks by itself (poll).
 expect([...reads].filter(r=>!canWatch(r))).toEqual(['hub.update.status']);
 expect([...reads].filter(r=>!['contributors','roles.list'].includes(r)&&!(r in check))).toEqual([]);
});
test('no view reads once and stays as it was',()=>{
 // What is asked for at a click, or kept by events in the store, is listed here with its reason.
 const known=new Set(['snapshot','subscribe','ping','auth','watch','needs.list','rooms.list','room.read','room.route','work.list','work.counts','push.key','draft.successor','draft.migration_preview','lead.view']);
 const once=files.flatMap(({f,text})=>[...text.matchAll(/\bcall(?:WhenLive)?(?:<(?:[^()]|\([^)]*\))*?>)?\(\s*"([a-z_.]+)"/g)].map(m=>({f,m:m[1]!})))
  .filter(({m})=>!known.has(m)&&(canWatch(m)||/\.(list|get|history|items|prs|status|settings|backlog|held)$/.test(m)||m==='metrics'));
 expect(once).toEqual([]);
});

test('only the reads an event may change go stale, a burst as one',async()=>{
 const {sent,live}=collect(t=>t===7?{repo:'Octo/App',number:3}:null);
 live.watch('a',[{id:1,method:'task.get',params:{task:'7'}},{id:2,method:'task.get',params:{task:'8'}},{id:3,method:'project.settings',params:{repo:'octo/app'}},
  {id:4,method:'plans.list',params:{repo:'octo/app',number:3}},{id:5,method:'decisions.list',params:{room:'#Lobby'}},{id:6,method:'project.prs',params:{repo:'octo/other'}}]);
 live.heard(ev('task.journal','7'));
 await Bun.sleep(20);
 expect(sent).toEqual([]);
 live.heard(ev('task.done','7'));live.heard(ev('task.released','7'));live.heard(ev('task.usage','7'));
 await Bun.sleep(20);
 expect(sent).toEqual([[1,4]]);
 live.heard(ev('project.setting','Octo/App',{repo:'Octo/App'}));live.heard(ev('decision.recorded','#lobby'));
 await Bun.sleep(20);
 expect(sent[1]).toEqual([3,5]);
 live.stop();
});
test('an answer that costs the hub is asked for now and then, and the last change is never lost',async()=>{
 const {sent,live}=collect();
 live.watch('a',[{id:1,method:'role.history',params:{name:'fix'}}]);
 live.heard(ev('role.defined','fix'));
 await Bun.sleep(20);
 expect(sent).toHaveLength(1);
 // Within its pace: once more, later. Saying again what is shown does not lose it.
 live.heard(ev('role.defined','fix'));
 live.watch('a',[{id:1,method:'role.history',params:{name:'fix'}},{id:2,method:'memory.list'}]);
 await Bun.sleep(50);
 expect(sent).toHaveLength(1);
 await Bun.sleep(350);
 expect(sent).toEqual([[1],[1]]);
 live.drop('a');
 live.heard(ev('role.defined','fix'));
 await Bun.sleep(350);
 expect(sent).toHaveLength(2);
 live.stop();
});

test('over the bus: a board names what it shows and hears of its changes, also those GitHub told of',async()=>{
 const h=await startHub();
 try{
  const b=await h.board(null);
  expect(await b.request('watch',{reads:[{id:4,method:'memory.list'},{id:5,method:'no.such'},{id:6,method:'project.prs',params:{repo:'octo/app'}}]})).toEqual({unknown:[5]});
  h.hub.bus.itemsChanged('Octo/App');
  expect(await b.next('stale')).toEqual({ids:[6]});
  await expect(b.request('watch',{reads:Array.from({length:65},(_,id)=>({id,method:'memory.list'}))})).rejects.toBeDefined();
 }finally{await h.stop()}
});
