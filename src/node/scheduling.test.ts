import {expect,test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {generateKeyPairSync} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {notify,PROTOCOL,reply,request} from '../shared/bus';
import {assignment,fixtureRepo} from './fixtures';
import {startNode} from './node';
import {writeSettings} from './settings';

test.skipIf(process.platform!=='linux')('one slot: queued assignment waits through sliced sealing without a yield',async()=>{
 const state=mkdtempSync(join(import.meta.dir,'.schedule-')),db=new Database(':memory:');
 const {gitBase}=fixtureRepo(state),bin=join(state,'agent');
 writeFileSync(bin,`#!/bin/sh
cat >/dev/null
case "$TMPDIR" in "$MARK"/task-temp-v1/*) ;; *) exit 1 ;; esac
if [ ! -e "$MARK/ran" ]; then
 touch "$MARK/ran"
 i=0; while [ "$i" -lt 2000 ]; do echo x > "$TMPDIR/$i"; i=$((i+1)); done
fi
echo '{"type":"result","subtype":"success","result":"ok","is_error":false}'
`,{mode:0o700});
 writeSettings(db,{enabled:true,agents:1});
 const allow=process.env.KINETIC_ALLOW_CLEANUP,auto=process.env.KINETIC_AUTO_CLEANUP;
 process.env.KINETIC_ALLOW_CLEANUP='1';delete process.env.KINETIC_AUTO_CLEANUP;
 // A capacity-respecting hub: release and pump immediately on done, and again on ready.
 let socket!:Socket,agents=0,busy=false,sent=0,yields=0;
 const done:string[]=[],offers:number[]=[],finished=Promise.withResolvers<void>();
 const sealsAtAssignment:number[]=[];
 const sealed=()=>db.query('SELECT id FROM completed_scratch').all().length;
 const receive=(m:unknown)=>socket.onmessage({data:JSON.stringify(m)});
 function pump(){
  if(!agents||busy||sent===2)return;
  busy=true;sent++;sealsAtAssignment.push(sealed());
  receive(request(`a${sent}`,'task.assign',assignment({task:`t${sent}`})));
 }
 class Socket{
  constructor(){socket=this}
  onmessage!:(e:{data:string})=>void;
  close(){}
  send(raw:string){
   const m=JSON.parse(raw);if(!m.method)return;
   queueMicrotask(()=>{
    receive(reply(m.id,{ok:true}));
    if(m.method==='ready')agents=m.params.agents;
    if(m.method==='task.done'){
     done.push(m.params.task);offers.push(agents);busy=false;
    }
    if(m.method==='task.yield'){yields++;finished.resolve()}
    pump();
    if(done.length===2&&agents===1)finished.resolve();
   });
  }
 }
 const n=startNode({db,state,gitBase,work:join(state,'work'),bins:{claude:bin},env:{MARK:state},
  origin:'http://test.invalid',WebSocket:Socket as unknown as typeof WebSocket,tools:async()=>({}),
  key:generateKeyPairSync('ed25519').privateKey,publicKey:'test'});
 try{
  receive(notify('hello',{protocol:PROTOCOL,nonce:'test',now:1}));
  await finished.promise;
  expect(yields).toBe(0);expect(done).toEqual(['t1','t2']);expect(offers).toEqual([0,0]);
  expect(sealsAtAssignment).toEqual([0,1]);expect(sealed()).toBe(2);
 }finally{
  await n.stop();db.close();rmSync(state,{recursive:true,force:true});
  if(allow===undefined)delete process.env.KINETIC_ALLOW_CLEANUP;else process.env.KINETIC_ALLOW_CLEANUP=allow;
  if(auto===undefined)delete process.env.KINETIC_AUTO_CLEANUP;else process.env.KINETIC_AUTO_CLEANUP=auto;
 }
},10000);
