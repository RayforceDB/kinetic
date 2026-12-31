import {expect,test} from 'bun:test';
import {answerLimit,fit} from './fit';

const size=(v:unknown)=>JSON.stringify(v).length;

test('an answer that fits is the same one',()=>{
 const v={a:1,journal:[1,2]};
 expect(fit(v)).toEqual({value:v,left:null});
 expect(fit('x'.repeat(90_000)).left).toBeNull();
});

test('a list is kept from its start, with where to go on',()=>{
 const all=Array.from({length:100},(_,i)=>({seq:i+10,text:'m'.repeat(1000)})),{value,left}=fit(all);
 const got=value as typeof all;
 expect(size(got)).toBeLessThanOrEqual(answerLimit);
 expect(got.length).toBeGreaterThan(30);
 expect(got).toEqual(all.slice(0,got.length));
 expect(left).toContain(`first ${got.length} of 100`);
 expect(left).toContain(`since: ${got.at(-1)!.seq}`);
 // Every message comes, read on so.
 const next=all.filter(m=>m.seq>got.at(-1)!.seq);
 expect(next[0]).toEqual(all[got.length]!);
 // One message past the limit alone still comes, cut, so the reading moves on.
 const one=fit([{seq:1,text:'x'.repeat(90_000)},{seq:2,text:'y'}]);
 expect(size(one.value)).toBeLessThanOrEqual(answerLimit);
 expect(one.left).toContain('since: 1');
});

test('a task loses its journal first and keeps its report; comments keep the newest; notes are never cut',()=>{
 const task={id:7,output:'the report '.repeat(500),journal:Array.from({length:200},(_,i)=>({n:i,t:'j'.repeat(1000)})),patch:'+ "a"\n'.repeat(100)};
 const t=fit(task),v=t.value as typeof task;
 expect(size(v)).toBeLessThanOrEqual(answerLimit);
 expect(v.output).toBe(task.output);
 expect(v.patch).toBe(task.patch);
 expect(v.journal.at(-1)).toEqual(task.journal.at(-1)!);
 expect(t.left).toContain('of 200');
 const item=fit({title:'T',body:'"b"\n'.repeat(20_000),comments:Array.from({length:60},(_,i)=>({i,body:'c'.repeat(900)})),your_notes:['n'.repeat(3000)]}),i=item.value as any;
 expect(size(i)).toBeLessThanOrEqual(answerLimit);
 expect(i.comments.at(-1).i).toBe(59);
 expect(i.your_notes[0]).toHaveLength(3000);
 expect(i.body.length).toBeGreaterThan(500);
});

test('what is large inside a part is cut there, and named',()=>{
 const r=fit({graph:{nodes:Array.from({length:3000},(_,i)=>({id:i,t:'node'.repeat(6)})),state:'ok'}}),v=r.value as any;
 expect(size(v)).toBeLessThanOrEqual(answerLimit);
 expect(v.graph.state).toBe('ok');
 expect(r.left).toContain('graph.nodes: first');
});

test('a short journal does not hide a long report or its paging hint',()=>{
 const r=fit({journal:[],output:'a'.repeat(80000)});
 expect(r.left).toContain('report_from:0');
 expect(size(r.value)).toBeLessThanOrEqual(answerLimit);
});
