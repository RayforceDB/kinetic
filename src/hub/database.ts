import {chmodSync,existsSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {Rdb} from './rdb';
import {importSqlite} from './import-sqlite';

// Where a hub's database is, and how one is opened. The hub's setting `db` (KINETIC_HUB_DB) names
// it as it always did, `/var/lib/kinetic-hub/hub.db`: a name ending in `.db` is the SQLite file
// of a hub from before Rayforce, and the database is the directory beside it, `hub.rdb`. A hub
// that finds the directory without a generation and the file present imports the file once.

export type DataPaths={dir:string,legacy:string|null,socket:string};

export function dataPaths(db:string):DataPaths{
 const dir=db.endsWith('.db')?`${db.slice(0,-3)}.rdb`:db;
 return {dir,legacy:db.endsWith('.db')?db:null,socket:join(dir,'admin.sock')};
}

/** Whether a database directory holds a generation already. */
export const hasGeneration=(dir:string)=>existsSync(join(dir,'CURRENT'));

/** Opens the database for this process alone, importing a SQLite hub's file the first time. */
export function openDatabase(db:string,log:(line:Record<string,unknown>)=>void=()=>{}):{db:Rdb,imported:ReturnType<typeof importSqlite>|null}{
 const paths=dataPaths(db);
 // An import that did not finish (the hub stopped during it) is begun again from nothing.
 const marker=join(paths.dir,'IMPORTING');
 if(existsSync(marker)){log({level:'warn',job:'import',restart:true});rmSync(paths.dir,{recursive:true,force:true})}
 const importing=!hasGeneration(paths.dir)&&!!paths.legacy&&existsSync(paths.legacy);
 if(importing){mkdirSync(paths.dir,{recursive:true,mode:0o700});writeFileSync(marker,'')}
 const rdb=new Rdb({dir:paths.dir});
 let imported:ReturnType<typeof importSqlite>|null=null;
 try{
  if(importing){
   log({level:'info',job:'import',from:paths.legacy,to:paths.dir});
   imported=importSqlite(paths.legacy!,rdb,log);
   rmSync(marker,{force:true});
   log({level:'info',job:'import',done:true,...imported});
  }
 }catch(e){rdb.close();throw e}
 return {db:rdb,imported};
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
