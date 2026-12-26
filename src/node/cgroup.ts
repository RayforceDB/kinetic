import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {type CgroupMemory} from '../shared/resources';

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

// The mounts as this process sees them. Each level and each control file is resolved through this
// tree on its own, as the kernel would: any mount over a directory or a single file on the way shows
// something else there, so a path counts only if the mount that ends up holding it is cgroup2 and
// shows exactly that cgroup's file. Another view of the same cgroup (a bind mount) may stand in.
type Mount={id:string,parent:string,root:string,point:string,cgroup:boolean};
function mountTree(mountinfo:string){
 const mounts:Mount[]=[];
 for(const f of mountinfo.split('\n').map(l=>l.split(' '))){
  const sep=f.indexOf('-',6);
  if(sep<0||f.length<sep+2)continue;
  // A root outside this cgroup namespace (..) or of a deleted directory shows no cgroup of ours.
  const root=unescape(f[3]);
  const cgroup=f[sep+1]==='cgroup2'&&root.startsWith('/')&&!root.split('/').includes('..')&&!root.endsWith('//deleted');
  mounts.push({id:f[0],parent:f[1],root,point:unescape(f[4]),cgroup});
 }
 const ids=new Set(mounts.map(m=>m.id)),children=new Map<string,Mount>();
 // Of mounts on one point under one parent, a later line is mounted later.
 for(const m of mounts)children.set(`${m.parent}\0${m.point}`,m);
 const roots=mounts.filter(m=>m.point==='/'&&!ids.has(m.parent));
 if(roots.length!==1)return;
 // Follow mounts stacked on the same point to the one on top; the bound stops a looping table.
 const top=(m:Mount)=>{
  for(let i=0;i<mounts.length;i++){const next=children.get(`${m.id}\0${m.point}`);if(!next)break;m=next}
  return m;
 };
 // The cgroup path shown at a path, or undefined where a mount of another kind holds it.
 const view=(path:string)=>{
  let m=top(roots[0]),at='',rel:string[]=[];
  for(const part of path.split('/').filter(Boolean)){
   at+=`/${part}`;rel.push(part);
   const next=children.get(`${m.id}\0${at}`);
   if(next){m=top(next);rel=[]}
  }
  return m.cgroup?join(m.root,...rel):undefined;
 };
 // Where the cgroup at path should show, through each cgroup2 mount whose root holds it.
 const places=(path:string)=>mounts.flatMap(m=>{
  if(!m.cgroup||m.root!=='/'&&path!==m.root&&!path.startsWith(`${m.root}/`))return [];
  return [join(m.point,m.root==='/'?path:path.slice(m.root.length))];
 });
 return {view,places};
}

export async function cgroupMemory(proc='/proc',root='/'):Promise<CgroupMemory|undefined>{
 try{
  const [self,mountinfo]=await Promise.all([text(join(proc,'self','cgroup')),text(join(proc,'self','mountinfo'))]);
  if(typeof self!=='string'||typeof mountinfo!=='string')return;
  const line=self.split('\n').find(l=>l.startsWith('0::'));
  const path=line?.slice(3);
  if(!path?.startsWith('/')||path.split('/').includes('..'))return;
  const tree=mountTree(mountinfo);
  if(!tree)return;
  const below=path.split('/').filter(Boolean);
  let own:CgroupMemory['own']|undefined,nearest:CgroupMemory['nearest']=null,complete=true;
  // Every level up to the top of the namespace, however deep: a limit is never skipped for depth.
  for(let up=0;up<=below.length;up++){
   const cgroup=`/${below.slice(0,below.length-up).join('/')}`,top=up===below.length;
   const dirs=tree.places(cgroup).filter(d=>tree.view(d)===cgroup);
   if(!dirs.length){
    // Not visible here (above a subtree's mount, or shadowed): a tighter limit may be unseen.
    if(!up)return;
    complete=false;continue;
   }
   // A control file with a mount of its own may be another cgroup's: read it where it is this one's.
   const control=async(name:string):Promise<Read>=>{
    const at=dirs.map(d=>join(d,name)).find(f=>tree.view(f)===join(cgroup,name));
    return at===undefined?null:await text(join(root,at));
   };
   const [current,max,stat,events]=await Promise.all(['memory.current','memory.max','memory.stat','memory.events'].map(control));
   // The real root has no memory.max and no cgroup.type, and lists memory among its controllers.
   // Without the last check, a hybrid v1/v2 host whose v2 tree has no memory would look unlimited.
   if(top&&max===undefined){
    const [type,controllers]=await Promise.all([control('cgroup.type'),control('cgroup.controllers')]);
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
   // The top of this namespace is not the real root: a tighter limit may be hidden above it.
   if(top)complete=false;
  }
  return own&&{own,nearest,complete};
 }catch{return undefined}
}
