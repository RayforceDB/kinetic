import {dlopen} from 'bun:ffi';
import type {Rdb} from './rdb';
import {createHash,randomUUID} from 'node:crypto';
import {closeSync,constants,fstatSync,mkdirSync,openSync,readFileSync,renameSync,rmdirSync,unlinkSync,type BigIntStats} from 'node:fs';
import {join,resolve} from 'node:path';

// Linux node only. The local state and database are trusted like the node's keys;
// neither task names nor requests supply any part of a path. No recovery by
// globbing: a crash, failed seal or interrupted deletion leaves unknown data.
// KINETIC_ALLOW_CLEANUP=1 opts this node into managed agent temp and permits
// apply. Immediate removal additionally requires KINETIC_AUTO_CLEANUP=1.
// Estimates count logical bytes, not allocated blocks. Same-UID code with
// access to the node's database and the private staging area is not a security boundary.
const ROOT='task-temp-v1',TTL=60_000;
const enabled=()=>process.env.KINETIC_ALLOW_CLEANUP==='1';
const automatic=()=>enabled()&&process.env.KINETIC_AUTO_CLEANUP==='1';
const requireSafe=(ok:boolean)=>{if(!ok)throw Error('unsafe scratch')};
const pathOf=(fd:number)=>`/proc/self/fd/${fd}`;
const stat=(fd:number)=>fstatSync(fd,{bigint:true});
const identity=(s:BigIntStats)=>`${s.dev}:${s.ino}:${s.birthtimeNs}`;
const version=(s:BigIntStats)=>`${identity(s)}:${s.mode}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const owned=(s:BigIntStats)=>s.uid===BigInt(process.getuid!());
function mount(fd:number){
 const id=/^mnt_id:\s*(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`,'utf8'));
 if(!id)throw Error('unknown mount');return id[1];
}
type Walk<T>=Generator<void,T>;
// Keep descriptors pinned across slices; throwing inside a walk unwinds all pins.
function sync<T>(walk:Walk<T>):T{
 for(;;){const step=walk.next();if(step.done)return step.value}
}
async function sliced<T>(walk:Walk<T>):Promise<T>{
 for(;;){
  const until=performance.now()+4;
  do{const step=walk.next();if(step.done)return step.value}while(performance.now()<until);
  await new Promise<void>(resolve=>setImmediate(resolve));
 }
}
// O_PATH pins even a special file without opening it for IO. Every lookup
// below a pinned descriptor is a single component, never through a symlink.
function* pin<T>(path:string,fn:(fd:number,s:BigIntStats)=>Walk<T>):Walk<T>{
 const fd=openSync(path,0x200000|constants.O_NOFOLLOW);
 try{return yield* fn(fd,stat(fd))}finally{closeSync(fd)}
}
function* root<T>(state:string,create:boolean,fn:(dir:string,mnt:string,key:string)=>Walk<T>):Walk<T>{
 requireSafe(process.platform==='linux'&&['x64','arm64'].includes(process.arch)&&state!=='/');
 const parts=state.slice(1).split('/');requireSafe(parts.length<=64);
 function* descend(parent:string,i:number):Walk<T>{
  const path=join(parent,parts[i]);
  return yield* pin(path,function*(fd,s){
   requireSafe(s.isDirectory());
   if(i+1<parts.length)return yield* descend(pathOf(fd),i+1);
   requireSafe(owned(s)&&!(s.mode&0o022n));
   const dir=join(pathOf(fd),ROOT);
   if(create)try{mkdirSync(dir,{mode:0o700})}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e}
   return yield* pin(dir,function*(r,t){
    requireSafe(t.isDirectory()&&owned(t)&&!(t.mode&0o077n)&&mount(fd)===mount(r));
    return yield* fn(pathOf(r),mount(r),identity(t));
   });
  });
 }
 return yield* descend('/',0);
}

// One inventory includes rejected trees. Apply allows one additional inventory
// and one discard pass, all sharing the same deadline (hub timeout: 5s).
const ROWS=256,ENTRIES=4096,REQUEST_MS=3500;
class Deadline extends Error{}
class EntryLimit extends Error{}
class Budget{
 constructor(private deadline:number,private left=ENTRIES,private allowed=()=>true){}
 check(){if(!(performance.now()<this.deadline))throw new Deadline();requireSafe(this.left>=0&&this.allowed())}
 get fresh(){return this.left===ENTRIES}
 charge(){this.check();if(!this.left)throw new EntryLimit();this.left--}
}
// Bun 1.4 opendir().readSync() calls readdirSync on first read, even with
// bufferSize:1. Read bounded linux_dirent64 batches on the pinned directory
// instead. Linux x64/arm64 glibc only; no unbounded fallback.
function libc(){return dlopen('libc.so.6',{getdents64:{args:['i32','ptr','usize'],returns:'i64'}})}
let native:ReturnType<typeof libc>|undefined;
function* names(fd:number,budget:Budget):Walk<string[]>{
 const api=native??=libc(),buf=Buffer.alloc(4096),out:string[]=[];
 const reader=openSync(pathOf(fd),constants.O_RDONLY|constants.O_DIRECTORY);
 try{
  for(;;){
   yield;budget.check();
   const size=Number(api.symbols.getdents64(reader,buf,buf.length));
   requireSafe(size>=0&&size<=buf.length);
   if(!size)return out.sort();
   for(let pos=0;pos<size;){
    const len=buf.readUInt16LE(pos+16);
    requireSafe(len>=21&&pos+len<=size);
    const field=buf.subarray(pos+19,pos+len),end=field.indexOf(0);
    requireSafe(end>0);
    const raw=field.subarray(0,end),name=raw.toString();
    pos+=len;
    if(name==='.'||name==='..')continue;
    budget.charge();
    requireSafe(Buffer.from(name).equals(raw)&&!name.includes('/'));
    out.push(name);
   }
  }
 }finally{closeSync(reader)}
}

type Entry={name:string,key:string,stamp:string,children?:Entry[]};
function* snapshot(budget:Budget,dir:string,id:string,mnt:string,key:string){
 yield;budget.charge();
 let bytes=0;
 function* visit(parent:string,name:string,depth:number):Walk<Entry>{
  yield;budget.check();
  // Refuse the whole tree if it looks like a checkout or persistent data.
  requireSafe(!/^(?:\.git|\.kinetic|\.?cache|journal(?:\..*)?|.*\.patch)$/i.test(name));
  requireSafe(depth<=32);
  return yield* pin(join(parent,name),function*(fd,s){
   requireSafe(owned(s)&&mount(fd)===mnt);
   const e:Entry={name,key:identity(s),stamp:version(s)};
   if(s.isDirectory()){
    e.children=[];
    for(const n of yield* names(fd,budget))e.children.push(yield* visit(pathOf(fd),n,depth+1));
    requireSafe(version(stat(fd))===e.stamp);
   }else{
    requireSafe(depth>0&&s.isFile()&&s.nlink===1n);
    bytes+=Number(s.size);requireSafe(Number.isSafeInteger(bytes));
   }
   return e;
  });
 }
 const tree=yield* visit(dir,id,0);
 const seal=createHash('sha256').update(JSON.stringify([key,tree])).digest('hex');
 budget.check();
 return {tree,bytes,seal};
}

// Claim by rename into a new private directory before unlinking. If a name
// raced, leave the unexpected object alone in quarantine. No recursive rm,
// no traversal based on a previously checked absolute pathname.
function* discard(budget:Budget,dir:string,tree:Entry,mnt:string){
 const stage=join(dir,randomUUID());budget.check();mkdirSync(stage,{mode:0o700});
 yield* pin(stage,function*(q,s){
  requireSafe(s.isDirectory()&&owned(s)&&!(s.mode&0o077n)&&mount(q)===mnt);
  function* take(parent:string,e:Entry):Walk<void>{
   yield;budget.charge();
   const from=join(parent,e.name),to=join(pathOf(q),randomUUID());
   yield* pin(from,function*(fd,before){
    requireSafe(version(before)===e.stamp&&mount(fd)===mnt);
    budget.check();renameSync(from,to);
    yield* pin(to,function*(claimed,after){
     requireSafe(identity(after)===e.key&&mount(claimed)===mnt&&after.mtimeNs===before.mtimeNs);
     if(e.children){
      requireSafe(after.isDirectory());
      for(const child of e.children)yield* take(pathOf(claimed),child);
      budget.check();rmdirSync(to); // fails closed on any unlisted entry
     }else{
      requireSafe(after.isFile()&&after.nlink===1n&&after.size===before.size);
      budget.check();unlinkSync(to);
     }
    });
   });
  }
  yield* take(dir,tree);
 });
 budget.check();rmdirSync(stage);
}

type RecordRow={id:string,seal:string,finished:number};
// A row number of completed_scratch, which the paging below is keyed on: a number per record in
// the order records were made (the table's order), never given twice while the process runs.
// Records new since the last look get the next numbers; numbers of records gone are forgotten.
const rowids=new WeakMap<Rdb,{last:number,of:Map<string,number>}>();
function numbered(db:Rdb):(RecordRow&{seq:number})[]{
 const all=db.find<RecordRow>('completed_scratch',{},{cols:['id','seal','finished']});
 let n=rowids.get(db);
 if(!n)rowids.set(db,n={last:0,of:new Map()});
 const of=new Map<string,number>();
 for(const {id} of all)of.set(id,n.of.get(id)??++n.last);
 n.of=of;
 return all.map(({id,seal,finished})=>({seq:of.get(id)!,id,seal,finished}));
}
type Candidate=RecordRow&{bytes:number};
export type ScratchPreview={token:string,expires:number,allowed:boolean,more:boolean,count:number,estimatedBytes:number};
export type ScratchResult={status:'disabled'|'stale'|'applied'|'partial',removed:number,estimatedBytes:number};

/** Construct once per node with its own local state; automatic cleanup never uses the manual preview slot. */
export function taskScratch(db:Rdb,nodeState:string){
 const state=resolve(nodeState);
 type Batch={after:number,window:string,next:number,list:Candidate[]};
 let cursor=0,pending:{token:string,deadline:number,allowed:boolean,batch:Batch}|undefined;
 function* remove(budget:Budget,dir:string,mnt:string,key:string,item:RecordRow){
  const {id,seal,finished}=item,snap=yield* snapshot(budget,dir,id,mnt,key);
  requireSafe(snap.seal===seal);budget.check();
  // Consume before mutation. Concurrent applies cannot both claim this record.
  requireSafe(db.delete('completed_scratch',{id,seal,finished})===1);
  yield* discard(budget,dir,snap.tree,mnt);
  return snap.bytes;
 }
 function begin(){
  if(!enabled())return;
  try{
   const id='.'+randomUUID(); // hidden from ordinary wildcards; older records have no dot
   const original=sync(root(state,true,function*(dir,mnt,key){
    mkdirSync(join(dir,id),{mode:0o700});
    return yield* pin(join(dir,id),function*(fd,s){requireSafe(s.isDirectory()&&owned(s)&&mount(fd)===mnt);return key+'/'+identity(s)});
   }));
   const auto=automatic();
   let completed=false;
   return {temp:join(state,ROOT,id),async complete(signal?:AbortSignal){
    if(completed)return;
    completed=true;
    let failure='unsafe or unsupported tree';
    try{
     // One inventory to seal; removal gets its own deadline for recheck and discard.
     const allowed=()=>!signal?.aborted&&enabled();
     const autoAllowed=()=>!signal?.aborted&&automatic();
     const removeNow=auto&&autoAllowed();
     const budget=new Budget(performance.now()+REQUEST_MS,ENTRIES,allowed);
     const item=await sliced(root(state,false,function*(dir,mnt,key){
      const {tree,seal}=yield* snapshot(budget,dir,id,mnt,key),finished=Date.now();
      requireSafe(key+'/'+tree.key===original);
      failure='record unavailable';
      requireSafe(db.insert('completed_scratch',{id,seal,finished}).changes===1);
      return {id,seal,finished};
     }));
     failure='';
     // Re-open and revalidate only this completion, never sweep older records.
     if(removeNow&&autoAllowed()){
      const removal=new Budget(performance.now()+REQUEST_MS,2*ENTRIES,autoAllowed);
      await sliced(root(state,false,(dir,mnt,key)=>remove(removal,dir,mnt,key,item)));
     }
    }catch(error){
     // One fixed diagnostic, never paths or exception text. Never retry a claim.
     if(!failure)return; // automatic removal remains best effort
     const reason=error instanceof Deadline?'time budget':error instanceof EntryLimit?'entry cap':
      signal?.aborted?'stopped':!enabled()?'disabled':failure;
     console.warn('scratch seal skipped: '+reason);
    }
   }};
  }catch{return undefined}
 }
 let busy=false;
 // Keyset paging keeps rejected records in place without repeatedly scanning
 // the same prefix. Bind the window and high-water mark to the one-use plan.
 function rows(after:number){
  const all=numbered(db);
  const records=all.filter(r=>r.seq>after).sort((a,b)=>a.seq-b.seq).slice(0,ROWS);
  const tail=all.reduce<number|null>((m,r)=>m===null||r.seq>m?r.seq:m,null);
  return {records,tail};
 }
 async function candidates(budget:Budget,after:number):Promise<Batch>{
  budget.check();const page=rows(after),window=JSON.stringify(page);budget.check();
  const {records}=page,list:Candidate[]=[];
  let next=0;
  if(records.length)await sliced(root(state,false,function*(dir,mnt,key){
   let last=after;
   for(const {seq,id,seal,finished} of records){
    yield;budget.check();requireSafe(Number.isSafeInteger(seq)&&seq>last);
    if(typeof id==='string'&&/^\.?[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)&&
       Number.isSafeInteger(finished)&&finished>0&&finished<=Date.now()){
     const fresh=budget.fresh;
     try{
      const snap=yield* snapshot(budget,dir,id,mnt,key);
      if(snap.seal===seal)list.push({id,seal,finished,bytes:snap.bytes});
     }catch(error){
      budget.check(); // deadlines and opt-out are never batch boundaries
      if(error instanceof EntryLimit){
       // Retry a whole tree with a fresh budget. If even that cannot fit,
       // it cannot match a completion seal; advance without authorizing it.
       next=fresh?seq:last;
       if(next===page.tail)next=0;
       return;
      }
     }
    }
    last=seq;
   }
   if(last!==page.tail)next=last;
  }));
  requireSafe(window===JSON.stringify(rows(after)));budget.check();
  return {after,window,next,list};
 }
 async function preview():Promise<ScratchPreview>{
  requireSafe(!busy);busy=true;pending=undefined;
  try{
   const optedIn=enabled(),budget=new Budget(performance.now()+REQUEST_MS);
   const batch=await candidates(budget,cursor),{list,next}=batch,token=randomUUID(),allowed=optedIn&&enabled();
   const estimatedBytes=list.reduce((n,x)=>n+x.bytes,0);
   requireSafe(Number.isSafeInteger(estimatedBytes));budget.check();
   pending={token,deadline:performance.now()+TTL,allowed,batch};
   cursor=next;
   return {token,expires:Date.now()+TTL,allowed,more:next!==0,count:list.length,estimatedBytes};
  }finally{busy=false}
 }
 async function apply(token:string):Promise<ScratchResult>{
  const p=pending,empty={removed:0,estimatedBytes:0};
  if(busy||!p||token!==p.token)return {status:'stale',...empty};
  pending=undefined;
  if(!enabled()||!p.allowed)return {status:'disabled',...empty};
  busy=true;
  let removed=0,estimatedBytes=0,validated=false;
  try{
   const deadline=Math.min(p.deadline,performance.now()+REQUEST_MS);
   const budget=new Budget(deadline,2*ENTRIES,enabled);
   const batch=await candidates(new Budget(deadline,ENTRIES,enabled),p.batch.after);
   requireSafe(JSON.stringify(batch)===JSON.stringify(p.batch));budget.check();validated=true;
   if(p.batch.list.length)await sliced(root(state,false,function*(dir,mnt,key){
    for(const item of p.batch.list){
     estimatedBytes+=yield* remove(budget,dir,mnt,key,item);removed++;
    }
   }));
   return {status:'applied',removed,estimatedBytes};
  }catch{return {status:validated?'partial':'stale',removed,estimatedBytes}}
  finally{busy=false}
 }
 return {begin,cleanup:{preview,apply}};
}
