import {Database} from 'bun:sqlite';
import {parse,only,selection,checkPin,SELECTION_FLAGS} from './project-cli';
import {reviewParts,collectParts} from './part-receipts';
import {admitParts} from './part-admit';

export async function partsCommand(args:string[],request?:Parameters<typeof reviewParts>[1]){
 const [command,...rest]=args;
 if(command!=='inspect'&&command!=='admit'&&command!=='collect')throw Error('Expected inspect, admit or collect');
 const flags=parse(rest);
 only(flags,command==='inspect'?SELECTION_FLAGS:[...SELECTION_FLAGS,'db','pin','manifest']);
 const pick=selection(flags);
 if(pick.role!=='review')throw Error('Multipart is review only');
 if(command==='inspect'){
  const {manifest,patchHash,tasks}=await reviewParts(pick,request);
  return {state:'inspected' as const,manifest,patchHash,parts:tasks.map(({id,digest,source},index)=>({index,id,digest,bytes:Buffer.byteLength(source)}))};
 }
 const pin=checkPin(flags.get('pin')!),manifest=flags.get('manifest')!;
 if(!/^[a-f0-9]{64}$/.test(manifest))throw Error('Expected exact manifest');
 using db=new Database(flags.get('db')!,command==='collect'?{readonly:true}:{readwrite:true,create:false});
 db.run('PRAGMA busy_timeout=2000');
 if(command==='admit')return await admitParts(db,pick,manifest,pin,request);
 return await collectParts(db,pick,manifest,pin,request);
}
if(import.meta.main){
 try{
  const result=await partsCommand(Bun.argv.slice(2));
  console.log(JSON.stringify(result));
  process.exitCode=['inspected','queued','existing'].includes(result.state)?0:result.state==='integration-required'?10:2;
 }catch{
  console.error('Cannot complete multipart operation. Check selection, ledger, public patch and limits in PROJECT-CLI.md. Inspect existing assignments before retrying.');
  process.exitCode=1;
 }
}
