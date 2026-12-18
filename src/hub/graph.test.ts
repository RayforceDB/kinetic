import {expect,test} from 'bun:test';
import {Rdb} from './rdb';
import {store} from './store';
import {graph,parseRef,GraphError} from './graph';
import {createToken} from './tokens';
import {fakeGitHub,startHub} from './testing';

const setup=()=>{
 const db=new Rdb(),s=store(db,()=>1000),g=graph(s);
 const item=(repo:string,number:number,state='open')=>db.insert('item',{repo,number,kind:'issue',title:`#${number}`,state,url:`https://github.com/${repo}/issues/${number}`,updated_at:1});
 const task=(o:Record<string,unknown>)=>db.insert('task',{repo:'o/r',kind:'issue',number:1,ref:'main',role:'fix',title:'t',state:'open',created_at:1,...o}).id;
 return {db,s,g,item,task};
};

test('refs are items or tasks, written the ways people write them',()=>{
 expect(parseRef('Ray/A#12')).toBe('item:ray/a#12');
 expect(parseRef('item:ray/a#12')).toBe('item:ray/a#12');
 expect(parseRef('task:345')).toBe('task:345');
 expect(parseRef('#12')).toBeNull();
 expect(parseRef('ray/a#x')).toBeNull();
});

test('a blocks edge holds its target while its source is open, across repositories',()=>{
 const {db,g,item}=setup();
 item('o/r',118);item('o/r',120);item('o/py',44);
 g.link({from:'o/r#118',to:'o/r#120',kind:'blocks',why:'needs the parser fix',by:'lead'});
 g.link({from:'O/R#120',to:'o/py#44',kind:'blocks',why:'the binding follows the core',by:'lead'});
 expect(g.heldBy('o/r',120)).toEqual(['item:o/r#118']);
 expect(g.heldBy('o/py',44)).toEqual(['item:o/r#120']);
 expect(g.around('o/py#44').waits_for.sort()).toEqual(['item:o/r#118','item:o/r#120']);
 db.update('item',{repo:'o/r',number:118},{state:'closed'});
 expect(g.heldBy('o/r',120)).toEqual([]);
 expect(g.heldBy('o/py',44)).toEqual(['item:o/r#120']);
 expect(g.unlink({from:'o/r#120',to:'o/py#44',kind:'blocks',by:'lead'})).toBe(true);
 expect(g.heldBy('o/py',44)).toEqual([]);
 expect(db.find('event',{type:oneOfTypes()},{cols:['type']}).map(e=>e.type)).toEqual(['graph.linked','graph.linked','graph.unlinked']);
});
const oneOfTypes=()=>({op:'in' as const,v:['graph.linked','graph.unlinked']});

test('a cycle of blocks edges is refused; a task holds an item while it is not done',()=>{
 const {g,item,task}=setup();
 item('o/r',1);item('o/r',2);item('o/r',3);
 g.link({from:'o/r#1',to:'o/r#2',kind:'blocks',why:'a',by:'lead'});
 g.link({from:'o/r#2',to:'o/r#3',kind:'blocks',why:'b',by:'lead'});
 expect(()=>g.link({from:'o/r#3',to:'o/r#1',kind:'blocks',why:'c',by:'lead'})).toThrow(GraphError);
 expect(()=>g.link({from:'o/r#3',to:'o/r#3',kind:'blocks',why:'c',by:'lead'})).toThrow(GraphError);
 expect(()=>g.link({from:'o/r#3',to:'task:999',kind:'blocks',why:'c',by:'lead'})).toThrow('No such task');
 expect(()=>g.link({from:'o/r#3',to:'o/r#1',kind:'nonsense',why:'c',by:'lead'})).toThrow('kind is one of');
 const t=task({number:7});
 g.link({from:`task:${t}`,to:'o/r#9',kind:'blocks',why:'after this task',by:'lead'});
 expect(g.heldBy('o/r',9)).toEqual([`task:${t}`]);
});

test('around shows the edges drawn and those the hub\'s tables say',()=>{
 const {db,g,item,task}=setup();
 item('o/r',5);
 const parent=task({number:5});
 const child=task({number:5,parent,role:'review',state:'done'});
 db.insert('draft',{repo:'o/r',number:5,base_ref:'main',state:'published',pull_url:'https://github.com/o/r/pull/77',created_at:1,updated_at:1});
 g.link({from:'o/r#4',to:'o/r#5',kind:'relates',why:'same parser',by:'lead'});
 const a=g.around('o/r#5',2);
 expect(a.edges.map(e=>`${e.from} ${e.kind} ${e.to}${e.derived?' ('+e.derived+')':''}`).sort()).toEqual([
  'item:o/r#4 relates item:o/r#5',
  'item:o/r#77 fixes item:o/r#5 (draft)',
  `task:${parent} part-of item:o/r#5 (task)`,
  `task:${child} part-of task:${parent} (task.parent)`,
 ].sort());
 expect(a.vertices.find(v=>v.ref===`task:${child}`)!.open).toBe(false);
});

// Through the hub: the lead draws blocks edges with link, the backlog gives no work on an item an open
// one holds back and accounts for it as blocked, and the item comes back once its blocker closes.
test('the lead links; the backlog holds a blocked item back until its blocker closes',async()=>{
 const repo='octo/project';
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n'}});
 const h=await startHub({fake:gh,autofill:false,backlog:{refreshMs:0,minMs:0}});
 try{
  for(const r of ['triage','fix','review'])h.hub.coord.defineRole(r,`The ${r} role.`);
  const lead=createToken(h.db,'lead',Date.now(),'lead','morsel-ray');
  const items=gh.items.get(repo)!;
  items.push({number:1,title:'Parser fix',labels:[],user:{id:5,login:'erin'}});
  items.push({number:2,title:'Use the parser fix',labels:[],user:{id:5,login:'erin'}});
  // GitHub tells the hub of them (the project joins with the first).
  for(const n of [1,2])await h.webhook('issues',gh.payload('opened',repo,n,{sender:{id:5,login:'erin'}}));
  const before=await h.tool(lead,'backlog',{accounted:true});
  expect(before.entries.map((e:any)=>e.number).sort()).toEqual([1,2]);
  const edge=await h.tool(lead,'link',{from:`${repo}#1`,to:`${repo}#2`,kind:'blocks',why:'#2 builds on the parser fix'});
  expect(edge.edge).toMatchObject({from:`item:${repo}#1`,to:`item:${repo}#2`,kind:'blocks',by:'lead'});
  await expect(h.tool(lead,'link',{from:`${repo}#2`,to:`${repo}#1`,kind:'blocks',why:'loop'})).rejects.toThrow('cycle');
  const held=await h.tool(lead,'backlog',{accounted:true});
  expect(held.entries.map((e:any)=>e.number)).toEqual([1]);
  expect(held.accounted.find((x:any)=>x.number===2)).toMatchObject({reason:'blocked',detail:expect.stringContaining(`${repo}#1`)});
  expect((await h.tool(lead,'graph',{ref:`${repo}#2`})).held_by).toEqual([`item:${repo}#1`]);
  // The blocker closes on GitHub.
  (items.find(i=>i.number===1) as any).state='closed';
  await h.webhook('issues',gh.payload('closed',repo,1,{sender:{id:5,login:'erin'}}));
  items.splice(items.findIndex(i=>i.number===1),1);
  const after=await h.tool(lead,'backlog',{accounted:true});
  expect(after.entries.map((e:any)=>e.number)).toEqual([2]);
  expect(await h.tool(lead,'unlink',{from:`${repo}#1`,to:`${repo}#2`,kind:'blocks'})).toEqual({removed:true});
 }finally{await h.stop()}
});
