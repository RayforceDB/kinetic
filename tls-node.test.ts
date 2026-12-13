import {dispatch,recover,accept,identityPin} from './tls-attempt';
import {test,expect} from 'bun:test';
import {createServer} from 'node:tls';
import {once} from 'node:events';
import {join} from 'node:path';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {X509Certificate} from 'node:crypto';
import {Database} from 'bun:sqlite';
import {Ledger} from './ledger';
import {round,digest,type Role} from './protocol';
import {receive} from './tls-node';

// Throwaway self-signed identities, delivered only through anonymous pipes.
function identity(){
 const p=Bun.spawnSync(['openssl','req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost','-keyout','-','-out','-'],{env:{PATH:process.env.PATH}});
 if(p.exitCode)throw Error('Cannot create test identity');
 const text=p.stdout.toString(),i=text.indexOf('-----BEGIN CERTIFICATE');
 return {key:text.slice(0,i),cert:text.slice(i)};
}
test('role-pinned outbound nodes recover a discarded packet',async()=>{
 const dir=mkdtempSync('/tmp/kin-tls-');
 const host=identity(),nodes={author:identity(),reviewer:identity(),second:identity()};
 const pin=(peer:keyof typeof nodes)=>nodes[peer].cert;
 const path=join(dir,'controller.db'),job='aa'.repeat(16);
 let db=new Ledger(path),request=dispatch(db,job,'author',pin('author'));
 for(const role of Object.keys(nodes))mkdirSync(join(dir,role));
 async function exchange(role:Role,peer:keyof typeof nodes,mode='normal'){
  const result=Promise.withResolvers<any>();
  const server=createServer({...host,ca:Object.values(nodes).map(n=>n.cert),requestCert:true,rejectUnauthorized:true},s=>{
   if(!s.authorized||identityPin(s.getPeerCertificate().raw)!==request.node){s.destroy();result.resolve(null);return}
   receive(s).then(result.resolve,result.reject).finally(()=>s.destroy());
   if(mode==='silent')return;
   s.write(JSON.stringify(request)+'\n');
  });
  server.on('tlsClientError',()=>result.reject(Error('TLS rejected')));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const port=(server.address() as {port:number}).port;
  const child=Bun.spawn([process.execPath,join(import.meta.dir,'tls-node.ts')],{cwd:join(dir,peer),env:{},stdin:'pipe',stderr:'ignore'});
  child.stdin.write(JSON.stringify({port,role,...nodes[peer],ca:mode==='wrong'?identity().cert:host.cert}));child.stdin.end();
  const timer=setTimeout(()=>{child.kill();result.reject(Error("Deadline"))},4000);
  try{const packet=await result.promise;expect(await child.exited).toBe(packet?0:1);return packet}
  finally{clearTimeout(timer);server.close();child.kill();await child.exited}
 }
 try{
  expect(await exchange('author','reviewer')).toBeNull();
  const file=join(dir,'author','results.db');expect(await Bun.file(file).exists()).toBe(false);
  await expect(exchange('author','author','wrong')).rejects.toThrow('TLS rejected');
  const start=Date.now();
  await expect(exchange('author','author','silent')).rejects.toThrow('Disconnected');
  expect(Date.now()-start).toBeLessThan(4000);
  expect(await Bun.file(file).exists()).toBe(false);
  const lost=await exchange('author','author');
  db.close();db=new Ledger(path);
  expect(round(job,db).status().state).toBe('awaiting-author');
  request=recover(db,job,'author');
  expect(await exchange('author','second')).toBeNull();
  expect(await Bun.file(join(dir,'second','results.db')).exists()).toBe(false);
  expect(()=>accept(db,job,'author',lost,pin('second'))).toThrow('Wrong node');
  request=dispatch(db,job,'author',pin('second'),lost.attempt);
  expect(()=>accept(db,job,'author',lost,pin('author'))).toThrow('Stale attempt');
  const launch=request;
  request=recover(db,job,'author');
  await expect(exchange('author','second')).rejects.toThrow('Disconnected');
  const check=new Database(file,{readonly:true});
  expect(check.query('SELECT attempt FROM packets').all()).toEqual([{attempt:lost.attempt}]);
  check.close();
  request=launch;
  const replacement=await exchange('author','second');
  expect(replacement.attempt).not.toBe(lost.attempt);
  db.close();
  function restart(packet?:unknown){
   const child=Bun.spawnSync([process.execPath,'-e',`
    import {Ledger} from './ledger';
    import {recover,accept} from './tls-attempt';
    const {path,job,packet,peer}=await Bun.stdin.json();
    const db=new Ledger(path,!packet);
    try{console.log(JSON.stringify(packet?accept(db,job,'author',packet,peer):recover(db,job,'author')))}finally{db.close()}
   `],{cwd:import.meta.dir,env:{},stdin:Buffer.from(JSON.stringify({path,job,packet,peer:pin('second')})),timeout:3000});
   if(child.exitCode!==0)throw Error(child.stderr.toString());
   return JSON.parse(child.stdout.toString());
  }
  request=restart();
  expect(await exchange('author','author')).toBeNull();
  const local=new Database(join(dir,'second','results.db'));local.run("CREATE TRIGGER no_insert BEFORE INSERT ON packets BEGIN SELECT RAISE(ABORT,'no rerun'); END");local.close();
  const recovered=await exchange('author','second');expect(recovered).toEqual(replacement);
  db=new Ledger(path);
  expect(()=>accept(db,job,'author',lost,pin('author'))).toThrow('Stale attempt');
  expect(restart(recovered).created).toBe(true);
  expect(restart(recovered).created).toBe(false);
  expect(()=>dispatch(db,job,'reviewer',pin('second'))).toThrow('Independent node required');
  expect(db.capacity().used).toBe(0);
  request=dispatch(db,job,'reviewer',pin('reviewer'));
  accept(db,job,'reviewer',await exchange('reviewer','reviewer'),pin('reviewer'));
  expect(round(job,db).status().state).toBe('verified');
 }finally{db.close();rmSync(dir,{recursive:true,force:true})}
},15000);

test('invalid TLS selection rolls back admission and stopped replacement',()=>{
 const db=new Ledger(':memory:'), job='bc'.repeat(16);
 try{
  expect(()=>dispatch(db,job,'author','bad')).toThrow('Invalid node pin');
  expect(db.capacity().used).toBe(0);
  const original=dispatch(db,job,'author',identity().cert);
  expect(()=>dispatch(db,job,'author','bad',original.attempt)).toThrow('Invalid node pin');
  expect(recover(db,job,'author')).toEqual({...original,op:'lookup'});
  expect(db.capacity().used).toBe(1);
 }finally{db.close()}
});

import {implement} from './example';
for(const replace of [false,true])test(`author certificate cannot review, replacement=${replace}`,()=>{
 const db=new Ledger(':memory:'), job='cd'.repeat(16);
 const author=identity().cert, reviewer=identity().cert;
 try{
  const {attempt}=dispatch(db,job,'author',author);
  accept(db,job,'author',{job,role:'author',attempt,value:implement()},author);
  const prior=replace?dispatch(db,job,'reviewer',reviewer):undefined;
  expect(()=>dispatch(db,job,'reviewer',author,prior?.attempt)).toThrow('Independent node required');
  expect(db.capacity().used).toBe(replace?1:0);
  if(prior)expect(recover(db,job,'reviewer')).toEqual({...prior,op:'lookup'});
  else expect(dispatch(db,job,'reviewer',reviewer).node).toBe(identityPin(reviewer));
 }finally{db.close()}
});

test('renewing the producing key cannot make it an independent reviewer',()=>{
 const db=new Ledger(':memory:'), job='ef'.repeat(16);
 const original=identity();
 const renewal=Bun.spawnSync(['openssl','req','-x509','-key','/dev/stdin','-subj','/CN=renewed','-days','1'],{stdin:Buffer.from(original.key),env:{PATH:process.env.PATH}});
 if(renewal.exitCode)throw Error('Renewal failed');
 const a=new X509Certificate(original.cert),b=new X509Certificate(renewal.stdout);
 expect(a.fingerprint256).not.toBe(b.fingerprint256);
 expect(a.publicKey.equals(b.publicKey)).toBe(true);
 try{
  const author=a.raw,renewed=b.raw;
  const {attempt}=dispatch(db,job,'author',author);
  accept(db,job,'author',{job,role:'author',attempt,value:implement()},author);
  expect(()=>dispatch(db,job,'reviewer',renewed)).toThrow('Independent node required');
  expect(db.capacity().used).toBe(0);
  const other=dispatch(db,job,'reviewer',identity().cert);
  expect(()=>dispatch(db,job,'reviewer',renewed,other.attempt)).toThrow('Independent node required');
  expect(recover(db,job,'reviewer').node).toBe(other.node);
 }finally{db.close()}
});

import {coordinate} from './tls-coordinator';
test('coordinator binds dispatch and lookup to the actual TLS peer',async()=>{
 const dir=mkdtempSync('/tmp/kin-coord-'),path=join(dir,'controller.db'),job='31'.repeat(16);
 const author=identity(),reviewer=identity(),host={...identity(),ca:[author.cert,reviewer.cert]};
 let db=new Ledger(path);
 async function run(peer:typeof author,mode:'run'|'lookup',role:Role='author',interrupt=false,target=job){
  const {port,done}=await coordinate(db,target,role,host,mode==='lookup'?{mode}:{mode,certificate:role==='author'?author.cert:reviewer.cert});
  const worker=join(import.meta.dir,'tls-node.ts');
  const args=interrupt?['-e',`import {node} from ${JSON.stringify(worker)};await node(()=>{process.stdout.write('held\\n');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5000);process.exit(79)});`]:[worker];
  const child=Bun.spawn([process.execPath,...args],{cwd:join(dir,role),env:{},stdin:'pipe',stdout:'pipe',stderr:'ignore'});
  child.stdin.write(JSON.stringify({...peer,port,role,ca:host.cert}));child.stdin.end();
  if(interrupt){
   const outcome=done.then(()=> 'delivered',e=>e.message);
   try{
    const reader=child.stdout.getReader();
    const ready=await reader.read();
    expect(new TextDecoder().decode(ready.value)).toBe('held\n');
    const sibling='32'.repeat(16);
    db.decide(true,()=>db.bind(sibling,'01'));
    await run(author,'run','author',false,sibling);
    await run(reviewer,'run','reviewer',false,sibling);
    expect(round(sibling,db).status().state).toBe('verified');
    expect(round(job,db).status().state).toBe('awaiting-author');
    expect(db.capacity().used).toBe(1);
    expect(child.exitCode).toBeNull();
    child.kill('SIGKILL');await child.exited;
    expect(await outcome).toBe('Disconnected');
    return;
   }finally{child.kill();await child.exited}
  }
  try{return await done}finally{child.kill();await child.exited}
 }
 try{
  for(const role of ['author','reviewer'])mkdirSync(join(dir,role));
  await expect(run(reviewer,'run')).rejects.toThrow('Wrong node');
  expect(db.capacity().used).toBe(0);
  await run(author,'run','author',true);
  expect(round(job,db).status().state).toBe('awaiting-author');
  const req=recover(db,job,'author');
  const local=new Database(join(dir,'author','results.db'),{readonly:true});
  const rows=local.query('SELECT attempt,input,packet FROM packets WHERE attempt=?').all(req.attempt) as {attempt:string,input:string,packet:string}[];
  local.close();
  expect(rows).toHaveLength(1);
  expect(rows[0].attempt).toBe(req.attempt);
  expect(rows[0].input).toBe(digest(req.offer));
  const guard=new Database(join(dir,'author','results.db'));
  for(const op of ['INSERT','UPDATE','DELETE'])guard.run(`CREATE TRIGGER forbid_${op} BEFORE ${op} ON packets BEGIN SELECT RAISE(ABORT,'no rerun'); END`);
  guard.close();
  db.close();db=new Ledger(path);
  await expect(run(reviewer,'lookup')).rejects.toThrow('Wrong node');
  expect(await run(author,'lookup')).toEqual({created:true});
  expect(db.read(job,'author')).toBe(JSON.stringify(JSON.parse(rows[0].packet).value));
  expect(await run(reviewer,'run','reviewer')).toEqual({created:true});
  expect(round(job,db).status().state).toBe('verified');
  expect(round('32'.repeat(16),db).status().state).toBe('verified');
  expect(db.capacity().used).toBe(0);
 }finally{db.close();rmSync(dir,{recursive:true,force:true})}
},15000);

import {pool} from './node-limit';
for(const kill of [false,true])test(kill?'stopped worker requires explicit local release':'two workers share one local slot and pause permits lookup',async()=>{
 const dir=mkdtempSync('/tmp/kin-slot-'),db=new Ledger(join(dir,'controller.db'));
 const peer=identity(),host={...identity(),ca:[peer.cert]},local=new Database(join(dir,'results.db'));
 const policy=pool(local),worker=join(import.meta.dir,'tls-node.ts');
 const first='ab'.repeat(16),second='ac'.repeat(16),third='ad'.repeat(16);
 const children:Bun.Subprocess[]=[];
 async function start(job:string,hold=false,lookup=false,drop=false){
  const {port,done}=await coordinate(db,job,'author',host,lookup?{mode:'lookup'}:{mode:'run',certificate:peer.cert});
  const args=drop?['-e',`import {node} from ${JSON.stringify(worker)};await node(()=>process.exit(79));`]:hold?['-e',`import {node} from ${JSON.stringify(worker)};import {existsSync} from 'node:fs';await node(()=>process.exit(79),()=>{console.log('claimed');const end=Date.now()+3000;while(!existsSync('release')&&Date.now()<end)Bun.sleepSync(10)});`]:[worker];
  const child=Bun.spawn([process.execPath,...args],{cwd:dir,env:{},stdin:'pipe',stdout:'pipe',stderr:'pipe'});children.push(child);
  child.stdin.write(JSON.stringify({...peer,port,role:'author',ca:host.cert}));child.stdin.end();
  return {child,result:done.then(r=>'refused' in r?r:'saved',e=>e.message)};
 }
 try{
  const held=await start(first,true);
  expect(new TextDecoder().decode((await held.child.stdout.getReader().read()).value).trim()).toBe('claimed');
  expect(policy.status()).toEqual({slots:1,used:1});
  if(kill){
   const attempt=db.current(first,'author')!;
   held.child.kill('SIGKILL');await held.child.exited;
   expect(held.child.signalCode).toBe('SIGKILL');
   expect(await held.result).toBe('Disconnected');
   const cli=(...args:string[])=>Bun.spawnSync([process.execPath,join(import.meta.dir,'node-limit.ts'),...args],{cwd:dir,env:{}});
   expect(JSON.parse(cli().stdout.toString()).active).toEqual([{attempt}]);
   expect(await (await start(second)).result).toEqual({refused:'capacity',attempt:db.current(second,'author')});
   expect(cli('release-stopped',crypto.randomUUID()).exitCode).not.toBe(0);
   expect(policy.status().used).toBe(1);
   const release=()=>JSON.parse(cli('release-stopped',attempt).stdout.toString());
   expect(release()).toEqual({released:true,slots:1,used:0});
   expect(release().released).toBe(false);
   expect(()=>local.transaction(()=>policy.claim(attempt)).immediate()).toThrow('Stopped attempt');
   expect(()=>local.transaction(()=>policy.finish(attempt)).immediate()).toThrow('Missing local claim');
   expect(await (await start(third)).result).toBe('saved');
   expect(local.query("SELECT attempt FROM packets WHERE json_extract(packet,'$.refused') IS NULL").all()).toEqual([{attempt:db.current(third,'author')}]);
   expect(db.current(first,'author')).toBe(attempt);
   return;
  }
  const busy=await start(second);
  expect(await busy.result).toEqual({refused:'capacity',attempt:db.current(second,'author')});
  policy.set(0);
  await Bun.write(join(dir,'release'),'ok');
  expect(await held.child.exited).toBe(79);expect(await held.result).toBe('Disconnected');
  expect(policy.status()).toEqual({slots:0,used:0});
  const paused=await start(third,false,false,true);
  expect(await paused.result).toBe('Disconnected');
  expect(await paused.child.exited).toBe(79);
  const attempt=db.current(third,'author');
  policy.set(1);
  const delayed={...recover(db,third,"author"),op:"run"};
  const response=Promise.withResolvers<any>();
  const server=createServer({...host,requestCert:true,rejectUnauthorized:true},s=>{
   if(!s.authorized||identityPin(s.getPeerCertificate().raw)!==delayed.node){s.destroy();return}
   receive(s).then(response.resolve,response.reject);s.write(JSON.stringify(delayed)+"\n");
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const retry=Bun.spawn([process.execPath,worker],{cwd:dir,env:{},stdin:"pipe",stderr:"pipe"});children.push(retry);
  retry.stdin.write(JSON.stringify({...peer,port:(server.address() as {port:number}).port,role:"author",ca:host.cert}));retry.stdin.end();
  const timer=setTimeout(()=>response.reject(Error("Deadline")),4000);
  try{expect(await response.promise).toEqual({attempt,job:third,role:"author",refused:"capacity",input:digest(delayed.offer)})}
  finally{clearTimeout(timer);server.close();retry.kill()}
  for(let i=0;i<2;i++)expect(await (await start(third,false,true)).result).toEqual({refused:'capacity',attempt});
  expect(db.current(third,'author')).toBe(attempt);
  expect(db.read(third,'author')).toBeNull();
  policy.set(0);
  expect(await (await start(first,false,true)).result).toBe('saved');
  expect(local.query("SELECT count(*) AS n FROM packets WHERE json_extract(packet,'$.refused') IS NULL").get()).toEqual({n:1});
 }finally{for(const child of children){child.kill();await child.exited}local.close();db.close();rmSync(dir,{recursive:true,force:true})}
},15000);

import {outstanding,replaceRefused,recordRefusal} from './tls-attempt';
test('offline refusal permits one explicit replacement, disconnect alone does not',()=>{
 const dir=mkdtempSync('/tmp/kin-offline-'),path=join(dir,'controller.db'),job='bc'.repeat(16);
 let db=new Ledger(path);
 const a=identity().cert,b=identity().cert;
 try{
  const {attempt,offer}=dispatch(db,job,'author',a);
  const packet={attempt,job,role:'author',refused:'capacity',input:digest(offer)};
  const replace=()=>replaceRefused(db,job,'author',b,attempt);
  expect(replace).toThrow('No matching refusal');
  expect(()=>recordRefusal(db,job,'author',packet,b)).toThrow('Invalid refusal');
  expect(outstanding(db,job,'author').state).toBe('unconfirmed');
  recordRefusal(db,job,'author',packet,a);
  db.close();db=new Ledger(path,true);
  expect(outstanding(db,job,'author')).toEqual({attempt,state:'refused'});
  db.close();db=new Ledger(path);
  expect(()=>accept(db,job,'author',{attempt,job,role:'author',value:implement()},a)).toThrow('Attempt refused');
  const fresh=replace();expect(fresh.attempt).not.toBe(attempt);
  expect(replace).toThrow('No matching refusal');
  expect(()=>recordRefusal(db,job,'author',packet,a)).toThrow('Invalid refusal');
  expect(db.capacity().used).toBe(1);
 }finally{db.close();rmSync(dir,{recursive:true,force:true})}
});

test('fresh controllers race to replace one refused TLS attempt',async()=>{
 const dir=mkdtempSync('/tmp/kin-race-'),job='de'.repeat(16);
 const peers=[identity(),identity(),identity(),identity()];
 const host={...identity(),ca:peers.map(p=>p.cert)};
 const path=join(dir,'controller.db');
 const store=(i:number)=>join(dir,String(i),'results.db');
 const script=`
  import {Ledger} from './ledger';
  import {coordinate} from './tls-coordinator';
  const {path,job,role,host,action}=await Bun.stdin.json();
  const db=new Ledger(path);
  try{
   const {port,done}=await coordinate(db,job,role,host,action);
   console.log(port);
   try{console.log(JSON.stringify(await done))}
   catch(e){console.log(JSON.stringify({error:e.message}))}
  }finally{db.close()}`;
 async function prepare(i:number,role:Role,attempt?:string){
  const peer=peers[i],action={mode:attempt?'replace-refused':'run',certificate:peer.cert,attempt};
  const ctrl=Bun.spawn([process.execPath,'-e',script],{cwd:import.meta.dir,env:{},stdin:'pipe',stdout:'pipe',stderr:'ignore'});
  ctrl.stdin.write(JSON.stringify({path,job,role,host,action}));ctrl.stdin.end();
  const reader=ctrl.stdout.getReader();
  const port=Number(new TextDecoder().decode((await reader.read()).value));
  expect(port).toBeGreaterThan(0);
  return async()=>{
   const child=Bun.spawn([process.execPath,join(import.meta.dir,'tls-node.ts')],{cwd:join(dir,String(i)),env:{},stdin:'pipe',stderr:'ignore'});
   child.stdin.write(JSON.stringify({...peer,role,port,ca:host.cert}));child.stdin.end();
   try{
    const reply=await reader.read();
    expect(await ctrl.exited).toBe(0);
    return JSON.parse(new TextDecoder().decode(reply.value));
   }finally{child.kill();await child.exited}
  };
 }
 try{
  peers.forEach((_,i)=>mkdirSync(join(dir,String(i))));
  const paused=new Database(store(0));pool(paused).set(0);paused.close();
  const refused=await (await prepare(0,'author'))();
  expect(refused.refused).toBe('capacity');
  const contenders=await Promise.all([1,2].map(i=>prepare(i,'author',refused.attempt)));
  const results=await Promise.all(contenders.map(run=>run()));
  expect(results.filter(r=>r.created===true)).toHaveLength(1);
  expect(results.filter(r=>r.error)).toHaveLength(1);
  const winner=results.findIndex(r=>r.created)+1;
  expect(await Bun.file(store(3-winner)).exists()).toBe(false);
  expect((await (await prepare(winner,'reviewer'))()).error).toBe('Independent node required');
  expect((await (await prepare(3,'reviewer'))()).created).toBe(true);
  const db=new Ledger(path,true);
  try{
   expect(round(job,db).status().state).toBe('verified');
   expect(db.capacity().used).toBe(0);
   for(const [i,role] of [[winner,'author'],[3,'reviewer']] as const){
    const local=new Database(store(i),{readonly:true});
    try{expect(local.query('SELECT attempt FROM packets').all()).toEqual([{attempt:db.current(job,role)}])}finally{local.close()}
   }
  }finally{db.close()}
 }finally{rmSync(dir,{recursive:true,force:true})}
},15000);

import {discover} from './tls-coordinator';
test('capacity discovery reads initialized pools without reserving or changing them',async()=>{
 const dir=mkdtempSync('/tmp/kin-discover-'),peer=identity(),other=identity();
 const host={...identity(),ca:[peer.cert,other.cert]},file=join(dir,'results.db');
 async function query(client=peer,role:Role='author'){
  const {port,done}=await discover(host,peer.cert,'author');
  const child=Bun.spawn([process.execPath,join(import.meta.dir,'tls-node.ts')],{cwd:dir,env:{},stdin:'pipe',stderr:'ignore'});
  child.stdin.write(JSON.stringify({...client,port,ca:host.cert,role}));child.stdin.end();
  try{return await done}finally{child.kill();await child.exited}
 }
 try{
  await expect(query(other)).rejects.toThrow('Wrong node');
  await expect(query()).rejects.toThrow('Disconnected');
  expect(await Bun.file(file).exists()).toBe(false);
  const db=new Database(file);
  try{
   const local=pool(db),attempt=crypto.randomUUID();
   async function check(slots:number,used:number,free:number){
    const before=await Bun.file(file).bytes();
    expect(await query()).toEqual({node:identityPin(peer.cert),role:'author',slots,used,free});
    expect(await Bun.file(file).bytes()).toEqual(before);
   }
   await expect(query(peer,'reviewer')).rejects.toThrow('Disconnected');
   await check(1,0,1);
   db.transaction(()=>local.claim(attempt)).immediate();
   await check(1,1,0);
   local.set(0);await check(0,1,0);
   db.transaction(()=>local.finish(attempt)).immediate();
   await check(0,0,0);
   local.set(2);await check(2,0,2);
   expect(db.query("SELECT name FROM sqlite_master WHERE name='packets'").get()).toBeNull();
   // The last snapshot advertised two free slots. Pause before dispatch.
   local.set(0);
   const controller=new Ledger(":memory:"),job="ab".repeat(16);
   try{
    const {port,done}=await coordinate(controller,job,"author",host,{mode:"run",certificate:peer.cert});
    const child=Bun.spawn([process.execPath,join(import.meta.dir,"tls-node.ts")],{cwd:dir,env:{},stdin:"pipe",stderr:"ignore"});
    child.stdin.write(JSON.stringify({...peer,port,ca:host.cert,role:"author"}));child.stdin.end();
    try{
     const reply=await done;
     expect(reply).toEqual({refused:"capacity",attempt:controller.current(job,"author")});
     expect(outstanding(controller,job,"author").state).toBe("refused");
     expect(controller.read(job,"author")).toBeNull();
     expect(local.status()).toEqual({slots:0,used:0});
    }finally{child.kill();await child.exited}
   }finally{controller.close()}
  }finally{db.close()}
 }finally{rmSync(dir,{recursive:true,force:true})}
},15000);

import {requestReport,reportNode} from './tls-report';
import {assignment} from './model';
test('opt-in reports recover after a lost reply and reject mismatched peers and input',async()=>{
 const dir=mkdtempSync('/tmp/kin-report-'),path=join(dir,'local.db');
 const worker=identity(),other=identity(),host={...identity(),ca:[worker.cert,other.cert]};
 const id='dc'.repeat(16),task=assignment(id);
 let calls=0,db=new Database(path);
 const report=JSON.stringify({id,input:task.input,cases:[['00',0],['ff',255],['1a',26],['FF',null],['x0',null],['0',null]]});
 const provider=async(prompt:string)=>{calls++;expect(prompt).toBe(JSON.stringify(task));return report};
 async function trial(mode:string){
  const {port,done}=await requestReport(host,worker.cert,id,mode==='lookup'?'lookup':'run');
  const local={...mode==='worker'?other:worker,port,controller:mode==='controller'?other.cert:host.cert,id:mode==='input'?'cb'.repeat(16):id};
  const node=reportNode(db,local,provider,()=>{if(mode==='drop')throw Error('Lost reply')});
  return Promise.allSettled([done,node]);
 }
 try{
  for(const mode of ['worker','controller','input']){
   const pair=await trial(mode);
   expect(pair.map(r=>r.status)).toEqual(['rejected','rejected']);
   expect(calls).toBe(0);
  }
  expect((await trial('drop')).map(r=>r.status)).toEqual(['rejected','rejected']);
  expect(calls).toBe(1);
  db.close();db=new Database(path,{readonly:true});
  const foreign=await requestReport({...other,ca:[worker.cert]},worker.cert,id,"lookup");
  const denied=reportNode(db,{...worker,controller:other.cert,port:foreign.port,id},provider);
  expect((await Promise.allSettled([foreign.done,denied])).map(r=>r.status)).toEqual(["rejected","rejected"]);
  for(let n=0;n<2;n++)expect(await trial('lookup')).toEqual([{status:'fulfilled',value:report},{status:'fulfilled',value:undefined}]);
  expect(calls).toBe(1);
 }finally{db.close();rmSync(dir,{recursive:true,force:true})}
},15000);

import {reportStatus,collectReport} from './report-controller';
test('controller crash during and after report commit permits lookup only',async()=>{
 const dir=mkdtempSync('/tmp/kin-commit-'),path=join(dir,'controller.db');
 const worker=identity(),host={...identity(),ca:[worker.cert]},id='fa'.repeat(16);
 const code=`
 import {Database} from 'bun:sqlite';
 import {collectReport} from './report-controller';
 import {reportNode} from './tls-report';
 import {appendFileSync} from 'node:fs';
 const {dir,port,id,host,worker,op,phase}=await Bun.stdin.json();
 if(port){
  const db=new Database(dir+'/worker.db',op==='lookup'?{readonly:true}:{create:true});
  await reportNode(db,{...worker,id,port,controller:host.cert},async prompt=>{
   appendFileSync(dir+'/calls','1');
   return JSON.stringify({id,input:JSON.parse(prompt).input,cases:[['00',0],['ff',255],['1a',26],['FF',null],['x0',null],['0',null]]});
  });
 }else{
  const db=new Database(dir+'/controller.db');
  const job=await collectReport(db,host,worker.cert,id,op);
  if(phase==='during'){
   db.function('interrupt',()=>process.kill(process.pid,'SIGKILL'));
   db.run('CREATE TEMP TRIGGER crash AFTER UPDATE ON report_jobs BEGIN SELECT interrupt(); END');
  }
  console.log(job.port);
  await job.done;
  if(phase==='after')process.kill(process.pid,'SIGKILL');
 }`;
 try{
  for(const phase of ['during','after','retry']){
   const op=phase==='during'?'run':'lookup';
   function spawn(port?:number){
    const child=Bun.spawn([process.execPath,'-e',code],{cwd:import.meta.dir,env:{},stdin:'pipe',stdout:'pipe',stderr:'ignore'});
    child.stdin.write(JSON.stringify({dir,phase,id,op,port,host:port?{cert:host.cert}:host,worker:port?worker:{cert:worker.cert}}));child.stdin.end();return child;
   }
   const ctrl=spawn();
   const port=Number(new TextDecoder().decode((await ctrl.stdout.getReader().read()).value));
   expect(port).toBeGreaterThan(0);
   const node=spawn(port);
   expect(await node.exited).toBe(0);await ctrl.exited;
   if(phase==='retry')expect(ctrl.exitCode).toBe(0);else expect(ctrl.signalCode).toBe('SIGKILL');
   const db=new Database(path);
   try{
    expect(reportStatus(db,id,worker.cert,host.cert).state).toBe(phase==='during'?'unconfirmed':'verified');
    expect(()=>reportStatus(db,id,host.cert,host.cert)).toThrow('changed assignment');
    await expect(collectReport(db,host,worker.cert,id,'run')).rejects.toThrow('Already reserved');
    expect(await Bun.file(join(dir,'calls')).text()).toBe('1');
   }finally{db.close()}
  }
 }finally{rmSync(dir,{recursive:true,force:true})}
},15000);

import {finishPending,pending} from './report-provider';
test('deferred intake closes TLS before local work and later delivers by lookup',async()=>{
 const dir=mkdtempSync('/tmp/kin-async-'),path=join(dir,'worker.db');
 const worker=identity(),host={...identity(),ca:[worker.cert]},id='91'.repeat(16);
 const db=new Database(join(dir,'controller.db'));
 let local=new Database(path);
 async function exchange(op:'run'|'lookup'){
  const {port,done}=await collectReport(db,host,worker.cert,id,op);
  return Promise.allSettled([done,reportNode(local,{...worker,id,controller:host.cert,port},'defer')]);
 }
 try{
  expect((await exchange('run')).map(r=>r.status)).toEqual(['rejected','fulfilled']);
  expect(reportStatus(db,id,worker.cert,host.cert).state).toBe('unconfirmed');
  local.close();local=new Database(path);
  expect(pending(local,id)).toEqual(assignment(id));
  expect((await exchange('lookup'))[0].status).toBe('rejected');
  await expect(exchange('run')).rejects.toThrow('Already reserved');
  const task=pending(local,id);
  const text=JSON.stringify({id,input:task.input,cases:[['00',0],['ff',255],['1a',26],['FF',null],['x0',null],['0',null]]});
  expect(()=>finishPending(local,id,'{}')).toThrow();
  expect(pool(local).status().used).toBe(1);
  expect(finishPending(local,id,text)).toBe(text);
  expect(()=>finishPending(local,id,text)).toThrow('Not pending');
  expect(pool(local).status().used).toBe(0);
  local.close();local=new Database(path,{readonly:true});
  expect((await exchange('lookup'))[0].status).toBe('fulfilled');
  expect(reportStatus(db,id,worker.cert,host.cert)).toMatchObject({state:'verified',text});
 }finally{db.close();local.close();rmSync(dir,{recursive:true,force:true})}
});
