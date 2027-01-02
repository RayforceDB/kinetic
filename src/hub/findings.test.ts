import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,startHub,type BusClient,type StartedHub} from './testing';
import {findingsSaid,recommendationsSaid} from './quality';
import {oneOf} from './rdb';

// Findings (HUB.md, Findings): what agents notice outside their task is kept per project, deduplicated,
// and filed as an issue only when the lead, the advisor or a person decides.

const repo='octo/project',user={id:42,login:'reporter'};
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
const until=async<T>(f:()=>T,ms=2000)=>{const end=Date.now()+ms;for(;;){const v=f();if(v||Date.now()>end)return v;await Bun.sleep(10)}};

async function world(){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.addRepo(9,{id:101,full_name:'octo/other'});
 for(const number of [6,7])gh.items.get(repo)!.push({number,title:`Issue ${number}`,labels:[],user});
 gh.permissions.set(`${repo} maint`,'maintain');
 const h=await startHub({fake:gh,operators:['boss']});
 await h.hub.start();
 h.hub.coord.defineRole('review','Review it.');
 return {gh,h};
}
// A task on an issue, taken by a node and finished with this output.
async function run(h:StartedHub,c:BusClient,number:number,output:string){
 h.hub.coord.open({repo,kind:'issue',number,ref:'main',role:'review',title:`Issue ${number}`});
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:''});
 await Bun.sleep(20);
 return Number(a.task);
}

test('FINDING lines: severity, place, title and evidence; Markdown and missing parts are fine',()=>{
 expect(findingsSaid([
  'Reviewed.',
  'FINDING: high src/io.ts:88 — read() ignores a short read',
  '  read(fd, buf, 4096) returned 10 and the loop stopped',
  '  repro: bun test src/io.test.ts',
  '',
  '- **FINDING:** low `docs/a.md` - a stale link',
  'FINDING: the CI cache key ignores bun.lock',
  'FINDING: medium',
  'VERDICT: approve',
 ].join('\n'))).toEqual([
  {severity:'high',path:'src/io.ts',line:88,title:'read() ignores a short read',evidence:'  read(fd, buf, 4096) returned 10 and the loop stopped\n  repro: bun test src/io.test.ts'},
  {severity:'low',path:'docs/a.md',line:null,title:'a stale link',evidence:null},
  {severity:'medium',path:null,line:null,title:'the CI cache key ignores bun.lock',evidence:null},
 ]);
 expect(findingsSaid('No findings here.\nVERDICT: approve')).toEqual([]);
 expect(recommendationsSaid('RECOMMEND: role:fix — run the focused tests first\n**RECOMMEND:** lead - triage before fix\nRECOMMEND: docs: say how to build\nRECOMMEND: keep it short\nRECOMMEND:'))
  .toEqual([{about:'role:fix',text:'run the focused tests first'},{about:'lead',text:'triage before fix'},{about:'docs',text:'say how to build'},{about:'other',text:'keep it short'}]);
});

test('findings are kept per project and deduplicated; nothing is filed until the lead or a person decides',async()=>{
 const {gh,h}=await world();
 try{
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  const t1=await run(h,c,6,'Fine.\nFINDING: high src/io.ts:88 — read() ignores a short read\n  returned 10, loop stopped\nFINDING: low README.md — typo in Usage\nVERDICT: approve');
  // The same problem in other words of case and punctuation, at another line, from another item: one finding, two reports.
  const t2=await run(h,c,7,'FINDING: medium src/io.ts:90 — Read() ignores a short read.\nVERDICT: comment');
  const op=createToken(h.db,'anna');
  const all=(await h.tool(op,'findings_list',{repo})).findings;
  expect(all.map((f:any)=>[f.severity,f.path,f.title,f.reports,f.state])).toEqual([['high','src/io.ts','read() ignores a short read',2,'open'],['low','README.md','typo in Usage',1,'open']]);
  expect(all[0]).toMatchObject({line:88,evidence:'  returned 10, loop stopped',first_task:t1,last_task:t2});
  expect(all[0].reported_by.map((r:any)=>r.number).sort()).toEqual([6,7]);
  expect(events(h,'finding.reported').map(e=>e.new)).toEqual([true,true,false]);
  // A finding is no work: no task opened, no issue filed.
  expect(gh.calls.filter(x=>x.startsWith(`POST /repos/${repo}/issues`)&&!x.includes('/labels')&&!x.includes('/comments'))).toEqual([]);
  expect(h.db.count('task',{state:oneOf(['open','assigned'])})).toBe(0);

  // The lead files it, saying why.
  const lead=createToken(h.db,'morsel',Date.now(),'lead'),id=all[0].id;
  await expect(h.tool(lead,'finding_file',{id})).rejects.toThrow('why is required');
  expect(h.hub.findings.get(id)!.state).toBe('open');
  await h.tool(lead,'finding_file',{id,why:'Two reviews hit it.'});
  const filed=h.hub.findings.get(id)!;
  const issue=gh.items.get(repo)!.at(-1)!;
  expect(filed.issue_url).toBe(`https://github.com/${repo}/issues/${issue.number}`);
  expect(issue).toMatchObject({title:'read() ignores a short read',labels:[]});
  expect(issue.body).toContain('**Severity:** high');
  expect(issue.body).toContain('Filed because: Two reviews hit it.');
  expect(events(h,'finding.filed')).toEqual([expect.objectContaining({finding:id,url:filed.issue_url,by:expect.objectContaining({token:'morsel',scope:'lead'})})]);
  // A later report of the filed finding counts on it, and it stays filed.
  await run(h,c,6,'FINDING: low src/io.ts — read() ignores a short read');
  expect(h.hub.findings.get(id)).toMatchObject({state:'filed',reports:3,severity:'high'});

  // A maintainer sees the project's findings on the board and dismisses one, saying why; a stranger sees none.
  const maint=await h.board(h.signIn('maint',71));
  const mine=(await maint.request('findings.list',{})).findings;
  expect(mine.map((f:any)=>f.title)).toEqual(['typo in Usage']);
  const typo=mine[0].id;
  await expect(maint.request('finding.dismiss',{id:typo})).rejects.toMatchObject({message:expect.stringContaining('{id, why}')});
  expect(await maint.request('finding.dismiss',{id:typo,why:'Fixed in the docs rewrite.'})).toEqual({finding:typo,state:'dismissed'});
  expect(h.hub.findings.get(typo)).toMatchObject({state:'dismissed',why:'Fixed in the docs rewrite.',decided_by:{login:'maint'}});
  expect(await maint.request('finding.reopen',{id:typo})).toEqual({finding:typo,state:'open'});
  const stranger=await h.board(h.signIn('someone',72));
  expect((await stranger.request('findings.list',{})).findings).toEqual([]);
  await expect(stranger.request('finding.dismiss',{id:typo,why:'no'})).rejects.toMatchObject({message:expect.stringContaining('maintainers')});
  await expect((await h.board()).request('findings.list',{})).rejects.toMatchObject({message:expect.stringContaining('Sign in')});

  // Two findings that are the same: merged, and later reports of the merged one count on the other.
  await run(h,c,7,'FINDING: low README.md:3 — Usage section has a typo in it');
  const other=h.hub.findings.list({repos:[repo]}).find(f=>f.title.startsWith('Usage section'))!;
  expect(await maint.request('finding.merge',{id:other.id,into:typo})).toEqual({finding:other.id,into:typo});
  expect(h.hub.findings.get(typo)!.reports).toBe(2);
  await run(h,c,6,'FINDING: low README.md — usage section has a typo in it!');
  expect(h.hub.findings.get(typo)!.reports).toBe(3);
  expect(h.hub.findings.get(other.id)).toMatchObject({state:'merged',merged_into:typo});
  // A maintainer files directly; the issue is unlabelled, so no work starts.
  const r=await maint.request('finding.file',{id:typo});
  expect(r.url).toMatch(/\/issues\/\d+$/);
  await Bun.sleep(30);
  expect(h.db.count('task',{state:oneOf(['open','assigned'])})).toBe(0);
  expect(await maint.request('finding.file',{id:typo})).toMatchObject({already:true,url:r.url});
  await c.close();
 }finally{await h.stop()}
});

test('the lead opens an issue itself, once: not a second with the same title, nor outside the hub\'s projects',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:6,title:'Crash on `empty` input',labels:[],user:{id:42,login:'maintainer'}});
 const h=await startHub({fake:gh,operators:['boss']});
 try{
  await h.hub.start();
  const lead=createToken(h.db,'morsel',Date.now(),'lead'),open=(a:object)=>h.tool(lead,'item_create',{repo,title:'Use the merge queue',body:'boss asked for it.',...a});
  const made=await open({}) as any;
  expect(made).toMatchObject({repo,url:expect.stringContaining('/issues/')});
  expect(events(h,'action.item_create')).toHaveLength(1);
  expect(h.db.count('task')).toBe(0);
  await expect(open({title:'crash on empty input.'})).rejects.toThrow('#6 is open with this title');
  await expect(open({repo:'else/where'})).rejects.toThrow('not an active project');
  await expect(open({title:' '})).rejects.toThrow('title is');
 }finally{await h.stop()}
});

// Paged findings_list (HUB.md, Reading findings in pages), on findings written straight into the store: many that tie on
// everything but their id, in two projects and all states, with evidence long enough that pages end on size.
function seed(h:StartedHub,n:number){
 const states=['open','open','open','filed','dismissed','merged'],severities=['high','medium','low'];
 for(let i=0;i<n;i++){
  const r=i%5===4?'octo/other':repo,state=states[i%states.length]!;
  h.db.insert('finding',{repo:r,key:`p${i}\nt${i}`,path:`src/f${i%7}.ts`,line:i,severity:severities[i%3]!,title:`Synthetic finding ${i}`,
   evidence:`${'e'.repeat(1900)} ${i}`,state,merged_into:null,issue_url:state==='filed'?`https://github.com/${r}/issues/${i}`:null,why:null,decided_by:null,
   reports:1+(i%4===0?1:0),first_task:null,last_task:null,created_at:1000,updated_at:i%10<5?2000:3000});
 }
}
// Every page from the first, raw: its text as the lead's client gets it.
async function pages(h:StartedHub,token:string,args:Record<string,unknown>){
 const out:{text:string,value:any}[]=[];
 for(let cursor:string|undefined;;){
  const r=await h.mcp(token,'tools/call',{name:'findings_list',arguments:cursor===undefined?{...args,page:true}:{...args,cursor}});
  if(r.result.isError)throw Error(r.result.content[0].text);
  const text=r.result.content[0].text,value=JSON.parse(text);
  out.push({text,value});
  if(value.next_cursor===null)return out;
  expect(out.length).toBeLessThan(1000);
  cursor=value.next_cursor;
 }
}
const ids=(l:{id:number}[])=>l.map(f=>f.id);

test('findings_list pages: whole pages under the lead\'s limit, in the list\'s order, each finding exactly once',async()=>{
 const {h}=await world();
 try{
  seed(h,260);
  const op=createToken(h.db,'anna'),lead=createToken(h.db,'morsel',Date.now(),'lead');
  for(const q of [{},{repo},{state:'all'},{repo:'OCTO/Other',state:'all'},{state:'filed'}] as Record<string,unknown>[]){
   // The unpaged answer to an operator is whole: the order pages keep.
   const whole=await h.tool(op,'findings_list',{...q,limit:500});
   expect(Object.keys(whole)).toEqual(['findings']);
   const got=await pages(h,lead,q);
   for(const p of got){
    expect(p.text.length).toBeLessThanOrEqual(45_000);
    expect(Object.keys(p.value)).toEqual(['findings','next_cursor']);
    expect(p.value.findings.length).toBeGreaterThan(0);
   }
   const seen=got.flatMap(p=>ids(p.value.findings));
   expect(seen).toEqual(ids(whole.findings));
   expect(new Set(seen).size).toBe(seen.length);
   // Each page is what the unpaged list holds there, field for field.
   expect(got.flatMap(p=>p.value.findings)).toEqual(whole.findings);
  }
  // The order: open first, severity, most reports, newest, then the id; ties on all but the id are many.
  const all=(await h.tool(op,'findings_list',{state:'all',limit:500})).findings as any[];
  expect(all.length).toBe(260);
  const sev=(s:string)=>['high','medium','low'].indexOf(s);
  expect(all.map(f=>f.id)).toEqual([...all].sort((a,b)=>Number(b.state==='open')-Number(a.state==='open')||sev(a.severity)-sev(b.severity)||b.reports-a.reports||b.updated_at-a.updated_at||a.id-b.id).map(f=>f.id));
  // The unpaged answer to the lead is still cut where it does not fit, and says so, as before.
  const cut=await h.mcp(lead,'tools/call',{name:'findings_list',arguments:{state:'all',limit:500}});
  const body=JSON.parse(cut.result.content[0].text);
  expect(body.left_out).toContain('findings: first');
  expect(body.next_cursor).toBeUndefined();
  // limit narrows a page; a last page that ends the list exactly has next_cursor null, with no empty page after it.
  const narrow=await pages(h,lead,{state:'all',limit:7});
  expect(narrow.every(p=>p.value.findings.length<=7)).toBe(true);
  expect(narrow.flatMap(p=>ids(p.value.findings))).toEqual(ids(all));
  const few=all.filter(f=>f.state==='filed'&&f.repo==='octo/other');
  expect(few.length).toBeGreaterThan(1);
  const exact=await pages(h,lead,{repo:'octo/other',state:'filed',limit:few.length});
  expect(exact.length).toBe(1);
  expect(ids(exact[0]!.value.findings)).toEqual(ids(few));
  // Nothing matches: one empty last page.
  expect(await h.tool(lead,'findings_list',{repo:'octo/none',page:true})).toEqual({findings:[],next_cursor:null});
 }finally{await h.stop()}
});

test('findings_list cursors: refused when malformed or of another query; page false is the unpaged answer',async()=>{
 const {h}=await world();
 try{
  seed(h,40);
  const lead=createToken(h.db,'morsel',Date.now(),'lead');
  const first=await h.tool(lead,'findings_list',{repo,state:'all',limit:5,page:true});
  const cursor=first.next_cursor as string;
  expect(typeof cursor).toBe('string');
  expect((await h.tool(lead,'findings_list',{repo:'Octo/Project',state:'all',limit:5,cursor})).findings[0].id).not.toBe(first.findings[0].id);
  const other=/another query/;
  await expect(h.tool(lead,'findings_list',{repo,limit:5,cursor})).rejects.toThrow(other);
  await expect(h.tool(lead,'findings_list',{state:'all',limit:5,cursor})).rejects.toThrow(other);
  await expect(h.tool(lead,'findings_list',{repo:'octo/other',state:'all',cursor})).rejects.toThrow(other);
  const decoded=JSON.parse(Buffer.from(cursor,'base64url').toString());
  const made=(v:unknown)=>Buffer.from(JSON.stringify(v)).toString('base64url');
  for(const bad of ['', 'not a cursor!', cursor+'x', 'x'.repeat(300), made({...decoded,v:2}), made({...decoded,k:decoded.k.slice(1)}), made({...decoded,k:[2,0,0,0,1]}),
   made({...decoded,k:[0,0,0,0,1.5]}), made({...decoded,extra:1}), made([1,2]), Buffer.from('{').toString('base64url')])
   await expect(h.tool(lead,'findings_list',{repo,state:'all',cursor:bad})).rejects.toThrow(/cursor/);
  await expect(h.tool(lead,'findings_list',{repo,state:'all',cursor:7})).rejects.toThrow(/cursor/);
  await expect(h.tool(lead,'findings_list',{repo,state:'all',cursor,page:false})).rejects.toThrow(/cursor/);
  await expect(h.tool(lead,'findings_list',{repo,page:'yes'})).rejects.toThrow(/page/);
  await expect(h.tool(lead,"findings_list",{repo,page:true,limit:1.5})).rejects.toThrow(/limit/);
  expect(Object.keys(await h.tool(lead,'findings_list',{repo,page:false,limit:3}))).toEqual(['findings']);
 }finally{await h.stop()}
});

test('findings_list pages while findings change: what did not change comes once; what moved may not',async()=>{
 const {h}=await world();
 try{
  seed(h,60);
  const op=createToken(h.db,'anna'),lead=createToken(h.db,'morsel',Date.now(),'lead');
  const before=ids((await h.tool(op,'findings_list',{state:'all',limit:500})).findings);
  expect(before.length).toBe(60);
  const first=await h.tool(lead,'findings_list',{state:'all',limit:10,page:true});
  const rest=before.slice(10);
  // A finding still ahead is reported again and moves to the top, behind the cursor; another is decided and its update
  // time moves; a new one sorts first. None of them is a reason to refuse the cursor.
  const moved=rest[20]!,decided=rest[5]!;
  h.db.update('finding',{id:moved},{reports:50,severity:'high',state:'open',updated_at:9000});
  h.db.update('finding',{id:decided},{updated_at:9000});
  const fresh=h.db.insert('finding',{repo,key:'new\nnew',path:null,line:null,severity:'high',title:'New',evidence:null,state:'open',reports:9,created_at:9000,updated_at:9000}).id;
  const seen=[...ids(first.findings)];
  for(let cursor=first.next_cursor;cursor;){
   const p=await h.tool(lead,'findings_list',{state:'all',limit:10,cursor});
   seen.push(...ids(p.findings));cursor=p.next_cursor;
  }
  expect(seen).not.toContain(moved);
  expect(seen).not.toContain(fresh);
  const stayed=before.filter(i=>i!==moved&&i!==decided);
  for(const i of stayed)expect(seen.filter(s=>s===i).length).toBe(1);
  expect(seen.filter(s=>s!==decided)).toEqual(stayed);
 }finally{await h.stop()}
});

test('findings_list continues beyond the unpaged 500 finding ceiling',async()=>{
 const {h}=await world();
 try{
  seed(h,511);
  const lead=createToken(h.db,'lead-reader',Date.now(),'lead');
  const seen=(await pages(h,lead,{state:'all',limit:500})).flatMap(p=>ids(p.value.findings));
  expect(seen.length).toBe(511);
  expect(new Set(seen).size).toBe(511);
 }finally{await h.stop()}
});
