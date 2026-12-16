import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {migrate} from './schema';
import {store} from './store';
import {coordinator} from './coordinator';
import {publisher} from './publish';
import {roomOfTask,textLimit} from './rooms';

const header='**Stale:** this was written for `abcdef123456`.\n\n';
for(const size of ['huge','exact','header overflow'])test(`private task report respects the UTF-8 room limit: ${size}`,async()=>{
 using db=new Database(':memory:');migrate(db);
 const s=store(db),coord=coordinator(s),pub=publisher(s,coord,null);
 const output=size==='huge'?'@alice '+'🚀界'.repeat(35000)+'private tail':'x'.repeat(textLimit-Buffer.byteLength(header)+(size==='exact'?0:1));
 db.run(`INSERT INTO task(id,repo,kind,number,ref,role,title,state,attempts,output,created_at,ended_at,stale_at)
  VALUES(1,'octo/project','issue',6,'abcdef1234567890','fix','Fix','done',2,?,1,2,3)`,[output]);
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
