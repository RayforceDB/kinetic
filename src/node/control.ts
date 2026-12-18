import {rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {Op} from '../shared/rdb';

// The running node's local door: a unix socket, one JSON object per line. A CLI command that
// changed the settings (kinetic pause, limits, projects) says `changed` and the node acts on it at
// once; a dashboard says `watch` and gets the node's state now and after every change. It lives
// in the container's own /tmp, not in the mounted state directory, so it works the same on every
// kind of Docker; `docker exec` reaches it.
export const socketPath=()=>process.env.KINETIC_SOCKET||join(tmpdir(),`kinetic-node-${process.getuid?.()??0}.sock`);
type Conn={data:{buf:string,watching:boolean,detach?:()=>void,out?:Uint8Array,text:TextDecoder}};
// A socket writes what fits now and says how much: the rest waits for drain. A snapshot of a node's
// tables runs to megabytes, more than one write takes, and was cut off before (the command beside the
// node waited for good).
const utf8=new TextEncoder();
type Out={data:{out?:Uint8Array}|undefined,write:(b:Uint8Array)=>number};
function send(s:Out,text:string){
 const bytes=utf8.encode(text),d=s.data!;
 if(d.out?.length){const all=new Uint8Array(d.out.length+bytes.length);all.set(d.out);all.set(bytes,d.out.length);d.out=all;return}
 const n=s.write(bytes);
 d.out=n<bytes.length?bytes.subarray(Math.max(0,n)):undefined;
}
function drain(s:Out){
 const d=s.data!,rest=d.out;
 if(!rest?.length)return;
 const n=s.write(rest);
 d.out=n<rest.length?rest.subarray(Math.max(0,n)):undefined;
}
// Two more for updates (update.ts): `await-update` is the host's updater, which stays connected and is
// sent {"update":VERSION} when the node is ready to be replaced (with now: the owner asks to update
// at once); `update` is the owner asking from the dashboard (U); `update-none` is the updater saying it
// installed nothing newer ({installed}: the version it has), so the node goes back to work.
type Answer={ok:boolean,text:string};
// Two for the database, which the running node alone writes (src/shared/rdb.ts): `snapshot` gives its
// tables to a CLI command beside it, which works on that copy, and `apply` takes back what the command
// changed, as one transaction of the node's own.
export function serve(path:string,h:{changed:(note?:string)=>void,state:()=>unknown,attach?:(send:(to:string)=>void)=>()=>void,update?:(force:boolean)=>Answer,none?:(installed:string)=>Answer,
 snapshot?:()=>Record<string,unknown[]>,apply?:(ops:Op[])=>void}){
 if(existsSync(path))rmSync(path,{force:true});
 const watchers=new Set<import('bun').Socket<Conn['data']>>();
 const server=Bun.listen<Conn['data']>({unix:path,socket:{
  open(s){s.data={buf:'',watching:false,text:new TextDecoder()}},
  data(s,chunk){
   // A character may come split across chunks: decoded as a stream.
   s.data.buf+=s.data.text.decode(chunk,{stream:true});
   let i;
   while((i=s.data.buf.indexOf('\n'))>=0){
    const line=s.data.buf.slice(0,i);s.data.buf=s.data.buf.slice(i+1);
    let m:{op?:unknown,note?:unknown,now?:unknown,installed?:unknown};try{m=JSON.parse(line)}catch{s.end();return}
    if(m.op==='changed'){h.changed(typeof m.note==='string'?m.note.replace(/[\x00-\x1f\x7f]/g,' ').slice(0,200):undefined);send(s,'{"ok":true}\n')}
    else if(m.op==='watch'){s.data.watching=true;watchers.add(s);send(s,JSON.stringify({state:h.state()})+'\n')}
    else if(m.op==='await-update'&&h.attach&&!s.data.detach){
     s.data.detach=h.attach(to=>send(s,JSON.stringify({update:to})+'\n'));
     const r=m.now===true&&h.update?h.update(true):{ok:true,text:'waiting'};
     send(s,JSON.stringify(r)+'\n');
    }
    else if(m.op==='update-none'&&h.none)send(s,JSON.stringify(h.none(typeof m.installed==='string'?m.installed.replace(/[^0-9A-Za-z.+-]/g,'').slice(0,40):''))+'\n');
    else if(m.op==='update'&&h.update)send(s,JSON.stringify(h.update(false))+'\n');
    else if(m.op==='snapshot'&&h.snapshot)send(s,JSON.stringify({ok:true,tables:h.snapshot()})+'\n');
    else if(m.op==='apply'&&h.apply&&Array.isArray((m as {ops?:unknown}).ops)){
     try{h.apply((m as {ops:Op[]}).ops);send(s,'{"ok":true}\n')}
     catch(e){send(s,JSON.stringify({ok:false,text:String((e as Error)?.message??e).slice(0,300)})+'\n')}
    }
    else send(s,'{"ok":false}\n');
   }
   // A line not ended within 64 MB is no message (a CLI's changes on a copy may run to megabytes).
   if(s.data.buf.length>64*1024*1024)s.end();
  },
  drain(s){drain(s)},
  close(s){watchers.delete(s);s.data.detach?.();s.data.detach=undefined},
  error(s){watchers.delete(s);s.data.detach?.();s.data.detach=undefined},
 }});
 return {
  /** Sends the current state to every watcher. */
  publish(){if(!watchers.size)return;const line=JSON.stringify({state:h.state()})+'\n';for(const s of watchers)send(s,line)},
  stop(){for(const s of watchers)s.end();server.stop(true);rmSync(path,{force:true})},
 };
}
/** Tells a running node that the settings changed (and what, for its activity log). False when no node is running. */
export async function notify(path=socketPath(),note?:string):Promise<boolean>{
 if(!existsSync(path))return false;
 return new Promise<boolean>(resolve=>{
  let done=false;const end=(v:boolean)=>{if(!done){done=true;resolve(v)}};
  Bun.connect<undefined>({unix:path,socket:{
   open(s){s.write(JSON.stringify({op:'changed',...note?{note}:{}})+'\n')},
   data(s){end(true);s.end()},
   close(){end(false)},error(){end(false)},connectError(){end(false)},
  }}).catch(()=>end(false));
 });
}
/** Asks a running node to update now (the dashboard's U). Null when no node is running. */
export function askUpdate(path=socketPath()):Promise<Answer|null>{return ask(path,{op:'update'})}
/** The host's updater installed nothing newer than installed: the node goes back to work. Null when no node is running. */
export function updateNone(path=socketPath(),installed=''):Promise<Answer|null>{return ask(path,{op:'update-none',installed})}
/** The running node's tables, for a copy to work on; null when no node is running. */
export async function snapshot(path=socketPath()):Promise<Record<string,Record<string,unknown>[]>|null>{
 const r=await ask(path,{op:'snapshot'}) as (Answer&{tables?:Record<string,Record<string,unknown>[]>})|null;
 return r?.ok&&r.tables?r.tables:null;
}
/** Hands changes made on a copy to the running node. */
export async function apply(path:string,ops:Op[]):Promise<Answer|null>{return ask(path,{op:'apply',ops})}
async function ask(path:string,msg:Record<string,unknown>):Promise<Answer|null>{
 if(!existsSync(path))return null;
 return new Promise<Answer|null>(resolve=>{
  let done=false,buf='';const end=(v:Answer|null)=>{if(!done){done=true;resolve(v)}};
  const text=new TextDecoder();
  Bun.connect<{out?:Uint8Array}>({unix:path,data:{},socket:{
   open(s){send(s,JSON.stringify(msg)+'\n')},
   drain(s){drain(s)},
   data(s,chunk){buf+=text.decode(chunk,{stream:true});const i=buf.indexOf('\n');if(i<0)return;try{end(JSON.parse(buf.slice(0,i)))}catch{end(null)}s.end()},
   close(){end(null)},error(){end(null)},connectError(){end(null)},
  }}).catch(()=>end(null));
 });
}
/**
 * The host's updater: waits, connected, until the node is ready to be replaced, and resolves with the
 * version to update to. With now, asks the node to update at once (it drains first). Resolves null
 * when the node stops or is not running, or {refused} when the node cannot.
 */
export async function awaitUpdate(path=socketPath(),now=false):Promise<{to:string}|{refused:string}|null>{
 if(!existsSync(path))return null;
 return new Promise(resolve=>{
  let done=false,buf='';const end=(v:{to:string}|{refused:string}|null)=>{if(!done){done=true;resolve(v)}};
  const text=new TextDecoder();
  Bun.connect<undefined>({unix:path,socket:{
   open(s){s.write(JSON.stringify({op:'await-update',now})+'\n')},
   data(s,chunk){
    buf+=text.decode(chunk,{stream:true});let i;
    while((i=buf.indexOf('\n'))>=0){
     const line=buf.slice(0,i);buf=buf.slice(i+1);
     let m:{update?:unknown,ok?:unknown,text?:unknown};try{m=JSON.parse(line)}catch{continue}
     if(typeof m.update==='string'){end({to:m.update});s.end();return}
     if(m.ok===false){end({refused:String(m.text??'refused')});s.end();return}
    }
   },
   close(){end(null)},error(){end(null)},connectError(){end(null)},
  }}).catch(()=>end(null));
 });
}
/** Follows a running node's state. Resolves to a closer, or null when no node is running. */
export async function watch(path:string,on:(state:any)=>void,closed:()=>void=()=>{}):Promise<(()=>void)|null>{
 if(!existsSync(path))return null;
 let buf='';const text=new TextDecoder();
 try{
  const s=await Bun.connect<undefined>({unix:path,socket:{
   open(s){s.write('{"op":"watch"}\n')},
   data(_s,chunk){buf+=text.decode(chunk,{stream:true});let i;while((i=buf.indexOf('\n'))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1);try{const m=JSON.parse(line);if(m.state)on(m.state)}catch{}}},
   close(){closed()},error(){},
  }});
  return ()=>s.end();
 }catch{return null}
}
