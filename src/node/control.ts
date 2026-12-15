import {rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// The running node's local door: a unix socket, one JSON object per line. A CLI command that
// changed the settings (kinetic pause, limits, projects) says `changed` and the node acts on it at
// once; a dashboard says `watch` and gets the node's state now and after every change. It lives
// in the container's own /tmp, not in the mounted state directory, so it works the same on every
// kind of Docker; `docker exec` reaches it.
export const socketPath=()=>process.env.KINETIC_SOCKET||join(tmpdir(),`kinetic-node-${process.getuid?.()??0}.sock`);
type Conn={data:{buf:string,watching:boolean}};
export function serve(path:string,h:{changed:(note?:string)=>void,state:()=>unknown}){
 if(existsSync(path))rmSync(path,{force:true});
 const watchers=new Set<import('bun').Socket<Conn['data']>>();
 const server=Bun.listen<Conn['data']>({unix:path,socket:{
  open(s){s.data={buf:'',watching:false}},
  data(s,chunk){
   s.data.buf+=chunk.toString();
   let i;
   while((i=s.data.buf.indexOf('\n'))>=0){
    const line=s.data.buf.slice(0,i);s.data.buf=s.data.buf.slice(i+1);
    let m:{op?:unknown,note?:unknown};try{m=JSON.parse(line)}catch{s.end();return}
    if(m.op==='changed'){h.changed(typeof m.note==='string'?m.note.replace(/[\x00-\x1f\x7f]/g,' ').slice(0,200):undefined);s.write('{"ok":true}\n')}
    else if(m.op==='watch'){s.data.watching=true;watchers.add(s);s.write(JSON.stringify({state:h.state()})+'\n')}
    else s.write('{"ok":false}\n');
   }
   if(s.data.buf.length>65536)s.end();
  },
  close(s){watchers.delete(s)},
  error(s){watchers.delete(s)},
 }});
 return {
  /** Sends the current state to every watcher. */
  publish(){if(!watchers.size)return;const line=JSON.stringify({state:h.state()})+'\n';for(const s of watchers)s.write(line)},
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
/** Follows a running node's state. Resolves to a closer, or null when no node is running. */
export async function watch(path:string,on:(state:any)=>void,closed:()=>void=()=>{}):Promise<(()=>void)|null>{
 if(!existsSync(path))return null;
 let buf='';
 try{
  const s=await Bun.connect<undefined>({unix:path,socket:{
   open(s){s.write('{"op":"watch"}\n')},
   data(_s,chunk){buf+=chunk.toString();let i;while((i=buf.indexOf('\n'))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1);try{const m=JSON.parse(line);if(m.state)on(m.state)}catch{}}},
   close(){closed()},error(){},
  }});
  return ()=>s.end();
 }catch{return null}
}
