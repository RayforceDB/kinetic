import {Database} from 'bun:sqlite';
import {rmSync} from 'node:fs';
import {backup} from './backup-sqlite';
import {migrate,schemaVersion,userVersion} from './schema';
import {TABLES} from './tables';
import type {Rdb} from './rdb';

// A hub that ran on SQLite moves to Rayforce once: its database is copied, the copy is brought to
// the last SQLite schema (31) with the migrations it always had, and every table of the copy is
// loaded into the new database, which then writes its first generation. The SQLite file itself is
// left as it was, so the older hub can still be run on it.
export function importSqlite(path:string,db:Rdb,log:(line:Record<string,unknown>)=>void=()=>{}):{tables:number,rows:number,version:number}{
 const copy=`${path}.import-${process.pid}`;
 rmSync(copy,{force:true});
 const source=new Database(path,{readonly:true});
 let version:number;
 try{
  version=userVersion(source);
  if(version>schemaVersion)throw Error(`The SQLite database ${path} has schema version ${version}, newer than this hub can import (${schemaVersion}). Upgrade kinetic-hub.`);
  backup(source,copy);
 }finally{source.close()}
 let tables=0,rows=0;
 try{
  const sqlite=new Database(copy,{readwrite:true});
  try{
   migrate(sqlite);
   const present=new Set(sqlite.query<{name:string},[]>("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r=>r.name));
   for(const spec of Object.values(TABLES)){
    if(!present.has(spec.name))continue;
    const all=sqlite.query<Record<string,unknown>,[]>(`SELECT * FROM "${spec.name}"`).all();
    db.load(spec.name,all);
    tables++;rows+=all.length;
    log({level:'info',job:'import',table:spec.name,rows:all.length});
   }
  }finally{sqlite.close()}
  db.checkpoint();
 }finally{rmSync(copy,{force:true});rmSync(`${copy}-wal`,{force:true});rmSync(`${copy}-shm`,{force:true})}
 return {tables,rows,version};
}
