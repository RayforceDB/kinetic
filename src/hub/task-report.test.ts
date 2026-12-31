import {expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
const reportPageBytes=3072;
import {startHub,type StartedHub} from './testing';
import {createToken} from './tokens';

// The first page boundary lands inside a four-byte character. Preserve whitespace at both ends too.
const output=' '+'x'.repeat(reportPageBytes-2)+'🚀'+'界é\r\n'.repeat(10000)+'final line  \n';
const id=31,attempt=2,sha256=createHash('sha256').update(output).digest('hex'),bytes=Buffer.byteLength(output);
function reader(h:StartedHub){
 const lead=createToken(h.db,'reviewer',Date.now(),'lead','octocat');
 h.db.insert('task',{id,repo:'octo/project',kind:'issue',number:6,ref:'a'.repeat(40),role:'review',title:'Review',state:'done',attempts:attempt,output,created_at:1,ended_at:2});
 return (report_from:number,pins:Record<string,unknown>={})=>h.tool(lead,'task_get',{id,report_from,...pins});
}

test('lead task_get pages the exact final output in UTF-8 bytes',async()=>{
 const h=await startHub();
 try{
  const read=reader(h);
  let page=await read(0),text='';
  const pins={report_sha256:page.sha256,report_attempt:page.attempt};
  expect(page.next).toBe(reportPageBytes-1);
  for(;;){
   expect(page).toMatchObject({task:String(id),attempt,sha256,bytes});
   expect(Buffer.byteLength(page.text)).toBeGreaterThan(0);
   expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(reportPageBytes);
   expect(page.text).not.toContain('\uFFFD');
   text+=page.text;
   if(page.next===null)break;
   expect(page.next).toBe(Buffer.byteLength(text));
   expect(page.next).toBeLessThan(bytes);
   page=await read(page.next,pins);
  }
  expect(text).toBe(output);
 }finally{await h.stop()}
});

test('lead task_get requires both report pins and rejects stale continuations independently',async()=>{
 const h=await startHub();
 try{
  const read=reader(h),first=await read(0);
  const {next,sha256:report_sha256,attempt:report_attempt}=first;
  expect(next).toBeGreaterThan(0);
  await expect(read(next)).rejects.toThrow();
  await expect(read(next,{report_sha256})).rejects.toThrow();
  await expect(read(next,{report_attempt})).rejects.toThrow();
  const resume=()=>read(next,{report_sha256,report_attempt});
  expect((await resume()).text).toStartWith('🚀');
  // Same attempt, different bytes. Then a rerun with byte-identical output.
  h.db.update('task',{id},{output:output.replace('final line','other line')});
  await expect(resume()).rejects.toThrow();
  h.db.update('task',{id},{attempts:attempt+1,output});
  await expect(resume()).rejects.toThrow();
  expect(await read(0)).toMatchObject({attempt:attempt+1,sha256});
 }finally{await h.stop()}
});

test('lead and advisor pages exclude notes and fit even with JSON escaping',async()=>{
 const h=await startHub();
 try{
  const read=reader(h),repo='octo/project';
  const lead=createToken(h.db,'lead-reader',Date.now(),'lead'),advisor=createToken(h.db,'advisor-reader',Date.now(),'advisor');
  h.db.insert('projects',{repo_id:100,full_name:repo,installation_id:9,active:1,synced_at:1});
  await h.tool(lead,'remember',{repo,title:'Read me',text:'x',about:['#6']});
  const first=await read(0);
  await expect(read(first.next+1,{report_attempt:attempt,report_sha256:sha256})).rejects.toThrow();
  h.db.update('task',{id},{output:'\x01'.repeat(reportPageBytes+1)});
  for(const caller of [lead,advisor]){
   expect((await h.tool(caller,'task_get',{id,journal:false})).your_notes[0].title).toBe('Read me');
   const page=await h.tool(caller,'task_get',{id,report_from:0});
   expect(page.your_notes).toBeUndefined();
   expect(page.text).toBe('\x01'.repeat(reportPageBytes));
   expect(JSON.stringify(page,null,1).length).toBeLessThan(20000);
  }
  h.db.update('task',{id},{state:'open'});
  await expect(read(0)).rejects.toThrow('No completed report');
 }finally{await h.stop()}
});
