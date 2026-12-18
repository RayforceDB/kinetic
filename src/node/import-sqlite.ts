import {Database} from 'bun:sqlite';
import {NODE_TABLES} from './tables';
import type {Rdb} from './rdb';

// A node that kept its state in SQLite (~/.kinetic/node.db) moves to Rayforce once: each table its
// modules made, with whichever of its columns the file has (a column added later takes its default),
// is loaded into the new database, which then writes its first generation. The file stays as it was.
// SQLite took any value in a column; one the new table cannot hold (text or infinity in a number) is
// read as null, or as the column's default where it may not be null.
export function importNodeSqlite(path:string,db:Rdb):{tables:number,rows:number}{
 const old=new Database(path,{readonly:true});
 let tables=0,rows=0;
 try{
  const present=new Set(old.query<{name:string},[]>("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r=>r.name));
  for(const spec of Object.values(NODE_TABLES)){
   if(!present.has(spec.name))continue;
   const have=new Set(old.query<{name:string},[]>(`SELECT name FROM pragma_table_info('${spec.name}')`).all().map(c=>c.name));
   const all=old.query<Record<string,unknown>,[]>(`SELECT * FROM "${spec.name}"`).all().map(r=>{
    const out:Record<string,unknown>={};
    for(const c of spec.cols){
     if(!have.has(c.name))continue;
     let v=r[c.name];
     if(v!==null&&c.type!=='text'){const n=typeof v==='number'?v:Number.NaN;v=Number.isFinite(n)?(c.type==='int'?Math.trunc(n):n):null}
     if(v===null&&c.notNull)v=c.default??null;
     out[c.name]=v;
    }
    return out;
   });
   db.load(spec.name,all);
   tables++;rows+=all.length;
  }
  // AUTOINCREMENT's counters: an id SQLite gave once is not given again.
  if(present.has('sqlite_sequence'))db.load('rdb_seq',old.query<{name:string,seq:number},[]>('SELECT name,seq FROM sqlite_sequence').all()
   .filter(r=>NODE_TABLES[r.name]?.strict).map(r=>({name:r.name,seq:Number(r.seq)})));
 }finally{old.close()}
 db.checkpoint();
 return {tables,rows};
}
