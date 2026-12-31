import {mkdtempSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';

// A reader may parse every entry as soon as it appears, without filtering names.
export function publishCall(log:string,record:object,write=(path:string,data:string)=>writeFileSync(path,data)){
 const stage=mkdtempSync(join(dirname(log),'.call-'));
 try{
  const file=join(stage,'record');
  write(file,JSON.stringify(record));
  renameSync(file,join(log,`call-${Date.now()}-${process.pid}.json`));
 }finally{rmSync(stage,{recursive:true,force:true})}
}
