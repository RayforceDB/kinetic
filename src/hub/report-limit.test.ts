import {test,expect} from 'bun:test';
import {Rdb} from './rdb';
import {seed} from './seed';
import {store} from './store';
import {coordinator} from './coordinator';
import {publisher} from './publish';
import {roomOfTask,textLimit} from './rooms';

const header='**Stale:** this was written for `abcdef123456`.\n\n';
for(const size of ['huge','exact','header overflow'])test(`private task report respects the UTF-8 room limit: ${size}`,async()=>{
 const db=new Rdb();seed(db);
 const s=store(db),coord=coordinator(s),pub=publisher(s,coord,null);
 const output=size==='huge'?'@alice '+'🚀界'.repeat(35000)+'private tail':'x'.repeat(textLimit-Buffer.byteLength(header)+(size==='exact'?0:1));
 db.insert('task',{id:1,repo:'octo/project',kind:'issue',number:6,ref:'abcdef1234567890',role:'fix',title:'Fix',state:'done',attempts:2,output,created_at:1,ended_at:2,stale_at:3});
 await pub.publish(1);
 await pub.publish(1);
 await pub.pending();
 const notes=s.since(0,100,{types:['room.message'],subject:roomOfTask(db,1)});
 expect(notes).toHaveLength(1);
 expect(notes[0]).toMatchObject({public:false,data:{kind:'note',mentions:[],report:1,attempt:2}});
 const text=notes[0]!.data.text as string;
 expect(Buffer.byteLength(text)).toBeLessThanOrEqual(textLimit);
 if(size==='exact')expect(text).toBe(header+output);
 else{
  expect(text.startsWith(header+output.slice(0,100))).toBe(true);
  expect(text).toMatch(/truncated.*task_get/i);
  expect(text).not.toContain('\uFFFD');
  expect(Buffer.from(text).toString()).toBe(text);
 }
 expect(coord.task(1)!.output).toBe(output);
 expect(coord.task(1)!.published_at).toBeNull();
});
