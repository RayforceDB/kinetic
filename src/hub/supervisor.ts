import {Database} from 'bun:sqlite';
import {chmodSync,closeSync,copyFileSync,existsSync,fsyncSync,lstatSync,mkdirSync,openSync,readFileSync,
 readlinkSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {backup} from './backup';
import {managedActivated,managedReady,type UpdateStatus} from './update-control';
import {quarantined,stageMain} from './update-source';

// One atomic record: changing the pin and disarming rollback must never be
// separate operations. Only this unit owns the releases and the database.
type Owned={id:string,key:string};
type State={owned:Owned[],lastGood:string|null,active:string,db:string,pending:string|null,rollback:boolean,failed:string|null};
function sha(s:unknown):s is string{
 return typeof s==='string'&&/^[a-f0-9]{40}$/.test(s)&&s!=='0'.repeat(40);
}
function sync(path:string){
 const fd=openSync(path,'r');
 try{fsyncSync(fd)}finally{closeSync(fd)}
}
function publish(tmp:string,path:string){
 sync(tmp);renameSync(tmp,path);sync(dirname(path));
}
function store(root:string,initial:string,db:string){
 const file=join(root,'supervisor.json'),snapshot=join(root,'.rollback.db');
 const activated=join(root,'activated'),ready=join(root,'ready');
 if([file,file+'.tmp',snapshot,activated,activated+'.tmp',ready,ready+'.tmp'].includes(db))throw Error('Database conflicts with supervisor files');
 function receipt(path:string,id:string){
  writeFileSync(path+'.tmp',id+'\n',{mode:0o600});
  publish(path+'.tmp',path);
 }
 function clearReady(){
  rmSync(ready,{force:true});sync(root);
 }
 const releases=join(root,'releases'),incoming=join(root,'.incoming');
 const release=(id:string)=>join(releases,id);
 // Record the staged directory before rename in the same journal as pending.
 // A SHA alone (including a legacy pin) never establishes ownership.
 function identity(path:string){
  const d=lstatSync(path,{bigint:true,throwIfNoEntry:false});
  if(!d)return null;
  if(!d.isDirectory())throw Error('Expected release directory');
  return `${d.dev}:${d.ino}:${d.birthtimeNs}`;
 }
 function stage(s:State,id:string){
  const src=join(incoming,'releases');
  if(!identity(releases)||identity(release(id))||!identity(incoming)||!identity(src))throw Error('Invalid staging directories');
  const key=identity(join(src,id));
  if(!key)throw Error('Missing staged directory');
  const owned=s.owned.filter(r=>r.id!==id).concat({id,key});
  return save({...s,pending:id,failed:null,owned});
 }
 function save(state:State):State{
  writeFileSync(file+'.tmp',JSON.stringify(state),{mode:0o600});
  publish(file+'.tmp',file);
  return state;
 }
 function load():State{
  let raw:string;
  try{raw=readFileSync(file,'utf8')}catch(e){
   if((e as NodeJS.ErrnoException).code!=='ENOENT'||!sha(initial))throw e;
   return save({active:initial,db,pending:null,rollback:false,failed:null,lastGood:null,owned:[]});
  }
  const s:State=JSON.parse(raw);
  if(s.failed===undefined)s.failed=null; // Pre-quarantine journal.
  if(s.owned===undefined&&s.lastGood===undefined){s.owned=[];s.lastGood=null}
  if(!Array.isArray(s.owned)||!s.owned.every(r=>sha(r?.id)&&typeof r.key==='string'&&/^\d+:\d+:\d+$/.test(r.key))||
   new Set(s.owned.map(r=>r.id)).size!==s.owned.length||s.lastGood!==null&&!sha(s.lastGood))throw Error('Invalid release journal');
  if(s.failed!==null&&(!sha(s.failed)||s.failed===s.active||s.pending!==null)||
   !sha(s.active)||s.db!==db||typeof s.rollback!=='boolean'||s.pending===s.active||
   !(sha(s.pending)||s.pending===null&&!s.rollback))throw Error('Invalid hub supervisor state or database path');
  return s;
 }
 // Only direct, documented bootstrap links are unambiguous. Never resolve
 // through a link or enumerate releases (or anything under supervisors).
 function clean(s:State,discard=false):State{
  if(s.pending||s.rollback||!s.owned.length)return s;
  try{
   const link=readlinkSync(join(root,'bootstrap'));
   const [base,target]=link.split('/');
   if(!sha(initial)||!sha(target)||link!==`${base}/${target}`||!['releases','supervisors'].includes(base)||
    !identity(releases)||!identity(join(root,base))||!identity(join(root,link)))throw Error('Unsafe release layout');
   const keep=[initial,base==='releases'?target:null,s.active,s.lastGood];
   const owned=s.owned.filter(({id,key})=>{
    if(keep.includes(id)||discard&&id!==s.failed||db.startsWith(release(id)+'/'))return true;
    try{
     const actual=identity(release(id));
     if(actual===key)rmSync(release(id),{recursive:true});
     else if(actual)console.error(`Leaving replaced release ${id}`);
     return false;
    }catch{console.error(`Could not clean release ${id}`);return true}
   });
   if(owned.length!==s.owned.length){sync(releases);return save({...s,owned})}
  }catch{console.error('Managed release cleanup incomplete')}
  return s;
 }
 function prepare(s:State){
  rmSync(snapshot,{force:true});
  const live=new Database(db,{readwrite:true,create:false});
  try{backup(live,snapshot)}finally{live.close()}
  sync(snapshot);sync(root);
  return save({...s,rollback:true});
 }
 function discard(s:State){
  // Only the cancelled candidate, never historical pruning during recovery.
  return clean(save({...s,pending:null,rollback:false,failed:s.pending}),true);
 }
 function recover(s:State){
  // Retain the immutable snapshot until even an interrupted restore can be
  // repeated. Never open the candidate's database to perform a rollback.
  const tmp=db+'.restore';
  copyFileSync(snapshot,tmp);chmodSync(tmp,0o600);
  for(const suffix of ['-wal','-shm','-journal'])rmSync(db+suffix,{force:true});
  publish(tmp,db);
  return discard(s);
 }
 function install(s:State){
  const id=s.pending!,src=join(incoming,'releases',id);
  if(!identity(releases))throw Error('Missing releases');
  const staged=identity(incoming)&&identity(dirname(src))&&identity(src);
  const key=s.owned.find(r=>r.id===id)?.key;
  if(staged){
   if(identity(release(id))||key&&key!==staged)throw Error('Invalid staged release');
   renameSync(src,release(id));sync(releases);sync(dirname(src));
  }
  const installed=identity(release(id));
  if(!installed||key&&key!==installed||!existsSync(join(release(id),'src/hub/kinetic-hub.ts')))throw Error('Missing staged release');
 }
 return {save,stage,clean,load,prepare,recover,discard,release,incoming,install,clearReady,
  commit:(id:string)=>receipt(activated,id),confirm:(id:string)=>receipt(ready,id)};
}

/** Linux, one systemd control group. Unexpected active exits fail the unit;
 * systemd restarts from the durable pin, never from an older database. */
export async function supervise(root:string,initial:string,db:string,automatic:boolean,stage=stageMain){
 root=resolve(root);db=resolve(db);
 const disk=store(root,initial,db);
 // A crash can leave a same-SHA ready receipt. Never erase the commit point.
 disk.clearReady();
 let state=disk.load();
 const blocked='Previously failed update; retry manually or wait for a new revision';
 let failure=state.failed?blocked:'';
 if(state.rollback){
  state=disk.recover(state);
  failure='Recovered interrupted update';
 }
 if(state.pending){
  try{disk.install(state)}catch{
   state=disk.discard(state);
   failure='Could not install staged release';
  }
 }
 const shutdown=new AbortController();
 const stop=()=>shutdown.abort();
 process.on('SIGINT',stop);process.on('SIGTERM',stop);
 try{
  while(!shutdown.signal.aborted){
   const running=state.rollback?state.pending!:state.active;
   const status=(phase:string,detail:string,target=state.pending??(phase==='failed'?state.failed:null)):UpdateStatus=>
    ({automatic,running,target,phase,detail,at:Date.now()});
   const initialStatus=failure?status('failed',failure):status('idle','Ready',null);
   failure='';
   const cancel=new AbortController();
   let active=false,drainTimedOut=false,replyExpired=false;
   const replyMs=60_000;
   let attempt:{id:string,phase:'probe'|'confirm'|'accepted',until:number}|undefined;
   let reply:ReturnType<typeof setTimeout>|undefined;
   let watchdog:ReturnType<typeof setTimeout>|undefined;
   let checking:Promise<void>|undefined;
   let retry:ReturnType<typeof setTimeout>|undefined,auto:ReturnType<typeof setInterval>|undefined;
   const ready=Promise.withResolvers<boolean>();
   function expire(sent:NonNullable<typeof attempt>){
    if(cancel.signal.aborted||attempt!==sent||sent.phase==='accepted')return;
    clearTimeout(reply);
    attempt=undefined;
    replyExpired=true;
    state=disk.discard(state);
    report('failed','Hub drain reply timed out; update cancelled');
   }
   function sendDrain(id:string,phase:'probe'|'confirm'){
    clearTimeout(reply);
    const until=Date.now()+replyMs;
    const sent=attempt={id,phase,until};
    reply=setTimeout(()=>expire(sent),replyMs);
    try{child.send({id,drain:phase,until})}catch{expire(sent)}
   }
   function message(m:unknown){
    if(cancel.signal.aborted)return;
    if(!active){ready.resolve(m===managedReady);return}
    // Older ready:2 children can still serve and drain without this optional ack.
    if(m===managedActivated)return disk.confirm(running);
    if(m==='request')return check(true);
    if(!attempt||attempt.phase==='accepted'||!m||typeof m!=='object'||
     !('id' in m)||m.id!==attempt.id||!('drain' in m))return;
    if(Date.now()>=attempt.until)return expire(attempt);
    if(m.drain==='offer'&&attempt.phase==='probe'){
     sendDrain(attempt.id,'confirm');
    }else if(m.drain==='accepted'&&attempt.phase==='confirm'){
     // Only this reply proves admission is closed and no attempts remain.
     clearTimeout(reply);
     attempt.phase='accepted';
     watchdog=setTimeout(()=>{
      if(cancel.signal.aborted)return;
      drainTimedOut=true;
      child.kill('SIGKILL');
     },30_000);
    }else if(m.drain==='busy'){
     clearTimeout(reply);
     attempt=undefined;
     report('pending','Waiting for active work to finish');
     retry=setTimeout(drain,5000);
    }
   }
   function launch(){
    return Bun.spawn([process.execPath,'--no-install','--no-env-file',join(disk.release(running),'src/hub/kinetic-hub.ts'),'serve',`--db=${db}`],{
     env:{...process.env,KINETIC_MANAGED_STATUS:JSON.stringify(initialStatus)},
     stdin:'ignore',stdout:'inherit',stderr:'inherit',ipc:message,
    });
   }
   let child:ReturnType<typeof launch>;
   try{child=launch()}catch(e){
    if(!state.rollback)throw e;
    state=disk.recover(state);
    failure='Could not launch update; rolled back';
    continue;
   }
   function report(phase:string,detail:string){
    try{child.send({status:status(phase,detail)})}catch{console.error(`Could not report ${phase}: ${detail}`)}
   }
   function drain(){
    if(cancel.signal.aborted)return;
    report('restarting','Checking for active work');
    sendDrain(crypto.randomUUID(),'probe');
   }
   async function update(manual:boolean){
    report('checking','Checking main');
    // stageMain refuses existing releases. Isolate even the window between
    // its rename and our journal write. A pending pin resumes without fetch.
    rmSync(disk.incoming,{recursive:true,force:true});
    mkdirSync(disk.incoming,{mode:0o700});
    const skip=manual?null:state.failed;
    const id=await stage(disk.incoming,running,cancel.signal,skip);
    if(cancel.signal.aborted)return;
    if(id===quarantined||skip!==null&&id===skip)return report('failed',blocked);
    if(!id||id===running)return report('idle','Up to date');
    if(!sha(id))throw Error('Invalid release');
    state=disk.stage(state,id);
    try{disk.install(state)}catch(e){state=disk.discard(state);throw e}
    drain();
   }
   function check(manual:boolean){
    if(checking||state.pending||cancel.signal.aborted)return;
    checking=update(manual).catch(()=>{
     if(!cancel.signal.aborted)report('failed','Update check or staging failed');
    }).finally(()=>{checking=undefined});
   }
   let kill:ReturnType<typeof setTimeout>|undefined;
   function terminate(){
    cancel.abort();child.kill('SIGTERM');
    kill=setTimeout(()=>child.kill('SIGKILL'),10_000);
   }
   shutdown.signal.addEventListener('abort',terminate);
   const timeout=setTimeout(()=>ready.resolve(false),5*60_000);
   let code:number;
   try{
    const booted=await Promise.race([ready.promise,child.exited.then(()=>false)]);
    clearTimeout(timeout);
    if(!booted||shutdown.signal.aborted){
     if(!shutdown.signal.aborted)child.kill('SIGKILL');
    }else{
     // Once committed, even send failure or immediate exit must NOT restore.
     if(state.rollback)state=disk.save({...state,lastGood:state.active,active:running,pending:null,rollback:false});
     disk.commit(running);
     active=true;
     child.send('activate');
     if(!state.failed)state=disk.clean(state);
     if(state.pending)drain();
     if(automatic)auto=setInterval(()=>check(false),15*60_000);
    }
    code=await child.exited;
   }finally{
    active=false;cancel.abort();
    shutdown.signal.removeEventListener('abort',terminate);
    clearTimeout(timeout);clearTimeout(kill);clearTimeout(reply);clearTimeout(watchdog);clearTimeout(retry);clearInterval(auto);
    if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
    await child.exited;
    disk.clearReady();
    await checking;
   }
   if(shutdown.signal.aborted)return;
   if(state.rollback){
    state=disk.recover(state);
    failure='Update did not become ready; rolled back';
   }else if(attempt?.phase==='accepted'&&state.pending&&!drainTimedOut&&code===75){
    try{state=disk.prepare(state)}catch{
     // No candidate ran. Clear any intent before restarting the old hub.
     state=disk.discard(state);
     failure='Could not prepare rollback snapshot';
    }
   }else if(replyExpired&&code===75&&!state.pending){
    // A shutdown raced the reply deadline. Never promote on a late exit.
    failure='Hub drain reply timed out; restarted current release';
   }else if(state.pending&&(attempt||replyExpired&&code===75)){
    // Reaped, but not a clean handoff. No candidate ran: retain the live DB
    // and clear the pending pin before relaunch so we don't drain in a loop.
    state=disk.discard(state);
    failure=drainTimedOut?'Idle hub shutdown timed out; update cancelled, restarted current release':
     'Hub drain failed; update cancelled, restarted current release';
   }else throw Error(`Managed hub exited unexpectedly (${code})`);
  }
 }finally{process.off('SIGINT',stop);process.off('SIGTERM',stop)}
}
