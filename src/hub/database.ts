import {chmodSync,existsSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {Rdb} from './rdb';

// Where a hub's database is, and how one is opened. The hub's setting `db` (KINETIC_HUB_DB) names
// it as it always did, `/var/lib/kinetic-hub/hub.db`: a name ending in `.db` means the directory
// beside it, `hub.rdb`. A file of that name is a hub's from before 1.10 (SQLite), which 1.10.x
// imported: this hub refuses to start beside one it has no database for (legacyOnly).

export type DataPaths={dir:string,legacy:string|null,socket:string};

export function dataPaths(db:string):DataPaths{
 const dir=db.endsWith('.db')?`${db.slice(0,-3)}.rdb`:db;
 return {dir,legacy:db.endsWith('.db')?db:null,socket:join(dir,'admin.sock')};
}

/** Whether a database directory holds a generation already. */
export const hasGeneration=(dir:string)=>existsSync(join(dir,'CURRENT'));

/** A hub's database from before 1.10 with no Rayforce database made from it (or one 1.10.x began to import and did not finish): why this hub does not start on it, or null. */
export function legacyOnly(paths:DataPaths):string|null{
 const half=existsSync(join(paths.dir,'IMPORTING'));
 if(!half&&(hasGeneration(paths.dir)||!paths.legacy||!existsSync(paths.legacy)))return null;
 return `${paths.legacy??paths.dir} is the database of a hub before 1.10, not imported${half?' (the import did not finish)':''}: run kinetic-hub 1.10.2 on it once, which imports it, then this version`;
}

/** Opens the database for this process alone. */
export function openDatabase(db:string):Rdb{
 const paths=dataPaths(db),old=legacyOnly(paths);
 if(old)throw Error(old);
 return new Rdb({dir:paths.dir});
}

export type AdminRequest={command:string,rest:string[],flags:[string,string][]}|{backup:string};
export type AdminReply={code:number,out:string[],err:string[]};

/**
 * The running hub's door for `kinetic-hub` commands on the same machine: a Unix socket in the
 * database's directory, readable by the hub's user alone. The database has one writer, the hub,
 * so a command given while it runs is carried out by it.
 */
export function adminSocket(path:string,handle:(req:AdminRequest)=>Promise<AdminReply>){
 rmSync(path,{force:true});
 const server=Bun.serve({unix:path,fetch:async req=>{
  try{return Response.json(await handle(await req.json() as AdminRequest))}
  catch(e){return Response.json({code:1,out:[],err:[(e as Error).message]} satisfies AdminReply)}
 }});
 chmodSync(path,0o600);
 return {stop:()=>{server.stop(true);rmSync(path,{force:true})}};
}

/** Sends a command to the running hub; null when no hub listens. */
export async function askHub(path:string,req:AdminRequest,timeoutMs=600_000):Promise<AdminReply|null>{
 if(!existsSync(path))return null;
 try{
  const r=await fetch('http://hub/admin',{unix:path,method:'POST',body:JSON.stringify(req),headers:{'content-type':'application/json'},signal:AbortSignal.timeout(timeoutMs)} as RequestInit);
  return await r.json() as AdminReply;
 }catch(e){
  const code=(e as NodeJS.ErrnoException)?.code;
  if(code==='ECONNREFUSED'||code==='ENOENT'||code==='FailedToOpenSocket')return null;
  throw e;
 }
}
