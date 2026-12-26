import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {cgroupLevels,type CgroupMemory} from '../shared/resources';

// The cgroup v2 memory controls visible to this process, for node.resources (#349). Reporting only:
// nothing here may steer scheduling. Names and paths stay local; only numbers leave. Unknown is
// null (or the whole object absent), never 0. proc and root let tests point at fixtures.
type Read=string|null|undefined; // text, unreadable, missing
async function text(path:string):Promise<Read>{
 try{return await readFile(path,'utf8')}catch(e){return (e as NodeJS.ErrnoException).code==='ENOENT'?undefined:null}
}
const integer=(s:string)=>{
 if(!/^\d+$/.test(s))return null;
 const n=Number(s);return Number.isSafeInteger(n)?n:null;
};
const single=(r:Read)=>typeof r==='string'?integer(r.replace(/\n$/,'')):null;
const limit=(r:Read)=>typeof r==='string'&&r.replace(/\n$/,'')==='max'?'max' as const:single(r);
function key(r:Read,name:string){
 if(typeof r!=='string')return null;
 const line=r.split('\n').find(l=>l.startsWith(`${name} `));
 return line?integer(line.slice(name.length+1)):null;
}
// mountinfo escapes space, tab, newline and backslash as \ooo.
const unescape=(s:string)=>s.replace(/\\([0-7]{3})/g,(_,o)=>String.fromCharCode(parseInt(o,8)));

// Which directory holds this process's cgroup, and how many levels above it are visible.
function locate(self:string,mountinfo:string,root:string){
 const line=self.split('\n').find(l=>l.startsWith('0::'));
 if(!line)return;
 const path=line.slice(3);
 if(!path.startsWith('/')||path.split('/').includes('..'))return;
 // Of several cgroup2 mounts, take the one that shows the most ancestors. A mount with a child on the
 // same mount point is covered by it, and any mount on a directory between it and this process's
 // cgroup shadows that part of the way: another cgroup's files would be read there.
 let best:{mount:string,prefix:string,below:string[]}|undefined;
 const mounts=mountinfo.split('\n').map(l=>l.split(' ')),covered=new Set(mounts.map(f=>`${f[1]} ${f[4]}`));
 const points=new Set(mounts.filter(f=>f.length>4).map(f=>unescape(f[4])));
 for(const f of mounts){
  const sep=f.indexOf('-',6);
  if(sep<0||f[sep+1]!=='cgroup2'||covered.has(`${f[0]} ${f[4]}`))continue;
  const prefix=unescape(f[3]),mount=unescape(f[4]);
  if(prefix.split('/').includes('..'))continue;
  const inside=prefix==='/'||path===prefix||path.startsWith(`${prefix}/`);
  if(!inside||best&&prefix.length>=best.prefix.length)continue;
  const below=(prefix==='/'?path:path.slice(prefix.length)).split('/').filter(Boolean);
  if(below.some((_,i)=>points.has(join(mount,...below.slice(0,i+1)))))continue;
  best={mount,prefix,below};
 }
 if(!best)return;
 return {top:join(root,best.mount),below:best.below,real:best.prefix==='/'};
}

export async function cgroupMemory(proc='/proc',root='/'):Promise<CgroupMemory|undefined>{
 try{
  const [self,mountinfo]=await Promise.all([text(join(proc,'self','cgroup')),text(join(proc,'self','mountinfo'))]);
  if(typeof self!=='string'||typeof mountinfo!=='string')return;
  const at=locate(self,mountinfo,root);
  if(!at)return;
  let own:CgroupMemory['own']|undefined,nearest:CgroupMemory['nearest']=null,complete=true;
  const depth=at.below.length;
  for(let up=0;up<=Math.min(depth,cgroupLevels);up++){
   const dir=join(at.top,...at.below.slice(0,depth-up)),top=up===depth;
   const [current,max,stat,events]=await Promise.all(['memory.current','memory.max','memory.stat','memory.events'].map(f=>text(join(dir,f))));
   // The real root has no memory.max and no cgroup.type, and lists memory among its controllers.
   // Without the last check, a hybrid v1/v2 host whose v2 tree has no memory would look unlimited.
   if(top&&at.real&&max===undefined){
    const [type,controllers]=await Promise.all([text(join(dir,'cgroup.type')),text(join(dir,'cgroup.controllers'))]);
    if(type===undefined&&typeof controllers==='string'&&controllers.trim().split(/\s+/).includes('memory')){
     own??={current_bytes:single(current),max_bytes:null,file_bytes:key(stat,'file'),oom:null,oom_kill:null};
     break;
    }
   }
   const level={current_bytes:single(current),max_bytes:limit(max),file_bytes:key(stat,'file')};
   if(level.current_bytes===null||level.max_bytes===null)complete=false;
   own??={...level,oom:key(events,'oom'),oom_kill:key(events,'oom_kill')};
   if(level.current_bytes!==null&&typeof level.max_bytes==='number'){
    const margin_bytes=Math.max(0,level.max_bytes-level.current_bytes);
    if(!nearest||margin_bytes<nearest.margin_bytes)
     nearest={levels_up:up,current_bytes:level.current_bytes,max_bytes:level.max_bytes,file_bytes:level.file_bytes,margin_bytes};
   }
   // The top of this mount is not the real root (a namespace or bind mount): a tighter limit may be hidden.
   if(top)complete&&=false;
  }
  if(depth>cgroupLevels)complete=false;
  return own&&{own,nearest,complete};
 }catch{return undefined}
}
