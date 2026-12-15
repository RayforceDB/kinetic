import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {generateKeyPairSync} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deviceChannel,devicePin} from './device-channel';
import {githubPairing} from './github-pair';
import {addWork,leaseMs,settleWork} from './open-queue';
import {publishReviews} from './publish';
import {api} from './api';
import type {GitHubApp} from './github-app';
import {poll,handle} from '../node/device-client';
import {runtime} from '../node/live-run';
import {recent} from '../node/activity';
import {NodeError} from '../node/node-error';
import {toggleRole} from '../shared/project-policy';
import type {UI} from '../node/setup-node';

// The core promise, end to end over the signed /node/v1 channel: node A takes a
// stepped review, finishes step 1 and then stops answering (killed) or yields
// (paused); node B, another contributor, gets the checkpointed context, runs
// only the remaining steps, and the published review credits both and holds
// every finding.

// Three files of about 20 KB each: one step per file.
const file=(name:string)=>`diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1,1 +1,400 @@\n-old\n`+Array.from({length:400},(_,i)=>`+${name} line ${i} ${'x'.repeat(30)}`).join('\n')+'\n';
const SOURCE=file('one.ts')+file('two.ts')+file('three.ts');
const PR={repo:'octo/project',number:9,base:'a'.repeat(40),head:'b'.repeat(40),role:'review' as const,source:SOURCE,authorId:1001};

async function world(visit:(w:ReturnType<typeof make>)=>Promise<void>){
 const dir=mkdtempSync(join(tmpdir(),'kinetic-handoff-')),old=process.env.PATH;
 const w=make(dir);
 try{process.env.PATH=dir;await visit(w)}
 finally{process.env.PATH=old;w.close();rmSync(dir,{recursive:true,force:true})}
}

function make(dir:string){
 // The agent: answers each step with a finding naming the step's files, and
 // logs which step it ran. While `hang` holds a step number, that step hangs.
 const log=join(dir,'steps.log'),hang=join(dir,'hang');
 writeFileSync(join(dir,'claude'),`#!${process.execPath}
import {appendFileSync,existsSync,readFileSync} from 'node:fs';
const prompt=await Bun.stdin.text();
const {source}=JSON.parse(prompt.slice(prompt.lastIndexOf('\\n{')+1));
const frame=JSON.parse(source);
appendFileSync(${JSON.stringify(log)},frame.step+' '+(prompt.includes('do not restart')?'continue':'fresh')+'\\n');
if(existsSync(${JSON.stringify(hang)})&&readFileSync(${JSON.stringify(hang)},'utf8')===String(frame.step))await Bun.sleep(60000);
console.log(JSON.stringify({verdict:frame.step===1?'changes':'pass',findings:['Finding in '+frame.label+' (step '+(frame.step+1)+')'],notes:'Notes after step '+(frame.step+1)+'; saw '+frame.done.length+' done'}));
`,{mode:0o700});
 const central=new Database(join(dir,'hub.db'),{create:true});
 const channel=deviceChannel(central);
 githubPairing(central,{clientId:'Iv1.0123456789abcdef'});
 central.run('CREATE TABLE projects(repo_id INTEGER PRIMARY KEY,full_name TEXT NOT NULL,installation_id INTEGER NOT NULL,active INTEGER NOT NULL,synced_at INTEGER NOT NULL)');
 central.run("INSERT INTO projects VALUES (1,'octo/project',77,1,0)");
 const nodes:{db:Database}[]=[];
 function node(name:string,accountId:number,login:string){
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const key=publicKey.export({format:'der',type:'spki'}).toString('base64');
  central.run('INSERT INTO device_pair_keys (public_key,name,approved_at,github_id,github_login) VALUES (?,?,?,?,?)',[key,name,1,accountId,login]);
  const db=new Database(join(dir,`${name}.db`),{create:true});
  nodes.push({db});
  db.run('CREATE TABLE device (publicKey TEXT, account TEXT, approved INTEGER)');
  db.run('INSERT INTO device VALUES(?,?,1)',[key,name]);
  const rt=runtime(db);rt.control.change('claude','a');rt.control.change('claude','p');toggleRole(db,'review');
  let dead=false;
  const ui:UI={vault:{get:async()=>privateKey.export({format:'pem',type:'pkcs8'}).toString(),set:async()=>{}} as any,
   status:async()=>'ready',login:async()=>false,open:()=>{},say:()=>{},wait:async()=>{},
   post:async(path,data)=>{
    if(dead)throw new NodeError('offline');
    const r=await channel(new Request('https://hub.invalid'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}));
    if(r.status!==200)throw new NodeError('denied',`HTTP ${r.status} ${await r.text()}`);
    return r.json();
   }};
  const signal=new AbortController().signal;
  // One poll, and the offer run to its end.
  const turn=async()=>{const offer=await poll(db,rt,ui,signal);if(!offer)return null;await handle(db,rt,offer,signal,()=>{},undefined,{watchMs:20,sleep:ms=>Bun.sleep(Math.min(ms,5))});return offer};
  return {db,rt,ui,pin:devicePin(key),turn,kill:()=>{dead=true},revive:()=>{dead=false},running:()=>rt.control.jobs().filter(j=>j.state==='running')};
 }
 const steps=()=>central.query<{step:number,account_id:number|null,done:number},[]>('SELECT step,account_id,done_at IS NOT NULL AS done FROM work_step ORDER BY step').all();
 const ran=()=>existsSync(log)?readFileSync(log,'utf8').trim().split('\n'):[];
 const until=async(what:()=>boolean,ms=10000)=>{const end=Date.now()+ms;while(!what()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(10)}};
 const posts:{body:any}[]=[];
 const app={installationJson:async()=>posts.map(p=>({body:p.body.body,html_url:'u'})),installationPost:async(_i:number,_p:string,body:unknown)=>{posts.push({body});return {html_url:'https://github.com/octo/project/pull/9#r'}}} as unknown as GitHubApp;
 const get=async(path:string)=>(await api(central)(new Request('https://hub.invalid'+path))!.json()) as any;
 return {central,node,steps,ran,until,hang:(step:number|null)=>step===null?rmSync(hang,{force:true}):writeFileSync(hang,String(step)),app,posts,get,
  close:()=>{for(const n of nodes)n.db.close();central.close()}};
}

async function afterHandoff(w:ReturnType<typeof make>,a:ReturnType<ReturnType<typeof make>['node']>,b:ReturnType<ReturnType<typeof make>['node']>){
 // B continues from the checkpoint: it is told step 1 is done, gets its result, and runs only steps 2 and 3.
 w.hang(null);
 const offer=(await b.turn())!;
 expect(offer.op).toBe('run');
 const frame=JSON.parse(offer.task.source);
 expect([frame.step,frame.total,frame.resumed,frame.others]).toEqual([1,3,1,1]);
 expect(frame.done).toEqual([{step:0,label:'one.ts',verdict:'pass',findings:['Finding in one.ts (step 1)']}]);
 expect(frame.notes).toBe('Notes after step 1; saw 0 done');
 expect(w.ran()).toEqual(['0 fresh','1 continue','1 continue','2 continue']);
 expect(recent(b.db).find(e=>e.kind==='resumed')?.text).toBe('octo/project#9 review · resumed from checkpoint (1/3 steps done by another contributor)');
 expect(recent(b.db).filter(e=>e.kind==='checkpoint').map(e=>e.text)).toEqual(['octo/project#9 review · step 2/3 saved','octo/project#9 review · step 3/3 saved']);
 expect(w.steps()).toEqual([{step:0,account_id:2002,done:1},{step:1,account_id:3003,done:1},{step:2,account_id:3003,done:1}]);
 expect(w.central.query('SELECT state FROM work').get()).toEqual({state:'done'});
 // A finished step is never handed out again: A, back online, gets nothing, not even its old attempt.
 a.revive();
 expect(await a.turn()).toBeNull();

 expect(await publishReviews(w.central,w.app)).toMatchObject({posted:1,failed:0});
 const body:string=w.posts[0]!.body.body;
 expect(body).toStartWith('### Kinetic review · contributed by @alice, @bob');
 expect(body).toContain('**Changes suggested**');
 for(const f of ['one.ts (step 1)','two.ts (step 2)','three.ts (step 3)'])expect(body).toContain(`> - Finding in ${f}`);
 expect(body).toContain('> Notes after step 3; saw 2 done');
 expect(body).toContain('the coding agents of @alice and @bob');
 // Publishing stays idempotent.
 expect(await publishReviews(w.central,w.app)).toMatchObject({posted:0});

 const work=(await w.get('/api/v1/work')).items[0];
 expect(work).toMatchObject({state:'done',steps:3,steps_done:3,handoffs:1,contributors:['alice','bob'],attempts:2});
 const people=(await w.get('/api/v1/contributors')).items.map((c:any)=>[c.login,c.steps,c.credited]);
 expect(people).toEqual([['bob',2,1],['alice',1,1]]);
}

test('a killed node loses its lease and another contributor finishes the review from its checkpoint',()=>world(async w=>{
 addWork(w.central,PR);
 const a=w.node('a',2002,'alice'),b=w.node('b',3003,'bob');
 w.hang(1);
 const running=a.turn();
 await w.until(()=>w.steps()[0]!.done===1&&a.running().length===1&&w.ran().length===2);
 // A stops answering: its process is gone. The lease still holds for now.
 a.kill();
 for(const j of a.running())a.rt.control.stop(j.id);
 await expect(running).rejects.toThrow();
 settleWork(w.central,Date.now()+leaseMs-5000);
 expect(w.central.query('SELECT state FROM work').get()).toEqual({state:'assigned'});
 expect(await b.turn()).toBeNull();
 settleWork(w.central,Date.now()+leaseMs+1);
 // It saved a checkpoint, so the missed lease is a handoff, not a failure.
 expect(w.central.query('SELECT outcome,reason FROM work_attempt WHERE account_id=2002').get()).toEqual({outcome:'expired',reason:'lease'});
 expect(w.central.query('SELECT state,failures FROM work').get()).toEqual({state:'open',failures:0});
 await afterHandoff(w,a,b);
}));

test('a paused node yields at once with its checkpoint and another contributor continues',()=>world(async w=>{
 addWork(w.central,PR);
 const a=w.node('a',2002,'alice'),b=w.node('b',3003,'bob');
 w.hang(1);
 const running=a.turn();
 await w.until(()=>w.steps()[0]!.done===1&&a.running().length===1&&w.ran().length===2);
 // kinetic pause, from another process: the running step is given back.
 {using other=new Database(a.db.filename);other.run('UPDATE role_policy SET slots=0');}
 await running;
 expect(w.central.query('SELECT outcome,reason FROM work_attempt WHERE account_id=2002').get()).toEqual({outcome:'yielded',reason:'paused'});
 expect(w.central.query('SELECT state,failures FROM work').get()).toEqual({state:'open',failures:0});
 expect(recent(a.db).find(e=>e.kind==='handed-off')?.text).toBe('octo/project#9 review · handed off at step 2/3 · paused');
 expect(recent(a.db).find(e=>e.kind==='delivered')?.text).toBe('octo/project#9 review · handoff');
 // The paused node's slot is free again and it takes nothing new.
 expect(a.rt.control.agents().find(x=>x.name==='claude')?.held).toBe(0);
 await afterHandoff(w,a,b);
}));

import {connect} from '../node/node-loop';
test('a node that shuts down hands its stepped work back before it exits',()=>world(async w=>{
 addWork(w.central,PR);
 const a=w.node('a',2002,'alice');
 w.hang(1);
 const link=connect(a.db,a.rt,a.ui,{sleep:(ms,signal)=>new Promise(r=>{const t=setTimeout(r,Math.min(ms,20));signal.addEventListener('abort',()=>{clearTimeout(t);r()},{once:true})})});
 await w.until(()=>w.steps()[0]!.done===1&&a.running().length===1&&w.ran().length===2);
 const notes:string[]=[];
 await link.stop(()=>notes.push('Stopping'));
 expect(notes).toEqual(['Stopping']);
 expect(w.central.query('SELECT outcome,reason FROM work_attempt').get()).toEqual({outcome:'yielded',reason:'stopped'});
 expect(w.central.query('SELECT state,failures FROM work').get()).toEqual({state:'open',failures:0});
 expect(recent(a.db).find(e=>e.kind==='handed-off')?.text).toBe('octo/project#9 review · handed off at step 2/3 · node stopped');
}));
