import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from './database';
import {memory} from './memory';
import type {Rdb} from './rdb';
import {retire,type Selection} from './retire';
import {store} from './store';

const room='#lead/ada',by={login:'ada'},person={kind:'person',...by},lead={kind:'brain',name:'lead',scope:'lead'};
const selection:Selection={projects:[],rooms:[{room,messages:[1,2,3],decisions:[4]}],versions:[5,7]};
function seed(db:Rdb){
 const s=store(db),notes=memory(s);
 s.write(emit=>{
  db.insert('room',{name:room,public:0,created_at:s.now()});
  const q=emit('room.message',room,{from:lead,kind:'question',mentions:['ada'],text:'Private rollout?',options:[{label:'Pilot'}]});
  emit('room.message',room,{from:person,kind:'answer',mentions:[],reply_to:q.seq,text:'Pilot',choice:'Pilot'});
  const d=emit('room.message',room,{from:lead,kind:'decision',mentions:[],text:'Run a pilot'});
  emit('decision.recorded',room,{by:lead,message:d.seq,text:d.data.text});
 });
 const old=notes.keep({title:'Original',text:'Old rollout details'},by).note;
 notes.keep({id:old.id,title:'Current',text:'Keep this plan'},by);
 const gone=notes.keep({title:'Draft',text:'Discard this draft'},by).note;
 notes.forget(gone.id,'Superseded by current plan',by);
 db.checkpoint();
}
function snapshot(db:Rdb){
 return {events:store(db).since(0),messages:db.find('message',{},{order:'seq'}),rooms:db.find('room'),notes:db.find('memory')};
}
function fixture(check:(path:string,dir:string)=>void){
 const dir=mkdtempSync(join(tmpdir(),'retire-')),path=join(dir,'hub.rdb');
 try{usingDb(path,seed);check(path,dir)}finally{rmSync(dir,{recursive:true,force:true})}
}
function usingDb<T>(path:string,fn:(db:Rdb)=>T){
 const db=openDatabase(path);
 try{return fn(db)}finally{db.close()}
}

test('retire-context binds confirmation to room history and persists only selected changes',()=>fixture((path,dir)=>{
 const file=join(dir,'selection.json');
 writeFileSync(file,JSON.stringify(selection));
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('KINETIC_HUB_')));
 function cli(confirm?:string,code=0){
  const args=[process.execPath,join(import.meta.dir,'kinetic-hub.ts'),'retire-context',file,`--db=${path}`];
  if(confirm!==undefined)args.push(`--confirm=${confirm}`);
  const r=Bun.spawnSync(args,{env,stdin:'ignore',stdout:'pipe',stderr:'pipe'});
  expect(r.exitCode).toBe(code);
  return r.stdout.toString();
 }
 const original=usingDb(path,snapshot);
 const first=JSON.parse(cli()).preview;
 expect(usingDb(path,snapshot)).toEqual(original);
 // Even a new, unselected message changes the reviewed history.
 usingDb(path,db=>store(db).write(emit=>emit('room.message',room,{from:person,kind:'message',mentions:[],text:'Keep this message'})));
 const expected=usingDb(path,snapshot);
 expect(cli(first.digest,1)).toBe('');
 expect(usingDb(path,snapshot)).toEqual(expected);
 const preview=JSON.parse(cli()).preview;
 expect(preview).toEqual({digest:expect.stringMatching(/^[0-9a-f]{64}$/),tasks:[],events:[1,2,3,4,5,6,7,8],messages:[1,2,3]});
 expect(preview.digest).not.toBe(first.digest);
 expect(JSON.parse(cli(preview.digest))).toEqual({retired:preview});
 const {events,messages}=expected;
 expect(messages[0]!.options).toBe(1);
 messages[0]!.options=0;
 delete events[0]!.data.options;
 delete events[1]!.data.choice;
 for(const e of events.slice(0,4))e.data.text='[retired]';
 const removed={title:'[removed]',text:'[removed]'};
 for(const i of [4,6,7])Object.assign(events[i]!.data,removed);
 events[5]!.data.was=removed;
 expect(events[7]!.data.why).toBe('Superseded by current plan');
 expect(usingDb(path,snapshot)).toEqual(expected);
}),30_000);

test('failure after writing a message projection rolls back on disk',()=>fixture(path=>{
 const before=usingDb(path,snapshot);
 usingDb(path,db=>{
  const {digest}=retire(db,selection),update=db.update.bind(db);
  db.update=(table,where,set)=>{
   if(table==='event'){
    expect(db.get('message',{seq:1})?.options).toBe(0);
    throw Error('injected event write failure');
   }
   return update(table,where,set);
  };
  expect(()=>retire(db,selection,digest)).toThrow('injected event write failure');
  expect(snapshot(db)).toEqual(before);
 });
 expect(usingDb(path,snapshot)).toEqual(before);
}));
