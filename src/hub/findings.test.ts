import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,startHub,type BusClient,type StartedHub} from './testing';
import {findingsSaid,recommendationsSaid} from './quality';
import {oneOf} from './rdb';

// Findings (HUB.md, Findings): what agents notice outside their task is kept per project, deduplicated,
// and filed as an issue only when a person decides (or an operator approves the lead's proposal).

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

test('findings are kept per project and deduplicated; nothing is filed until a person decides; the lead proposes and an operator approves',async()=>{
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

  // The lead proposes filing; the operators decide.
  const lead=createToken(h.db,'morsel',Date.now(),'lead');
  const id=all[0].id;
  const p=await h.tool(lead,'finding_file',{id,why:'Two reviews hit it.'});
  expect(p).toMatchObject({proposed:true,room:'#operators'});
  expect(await h.tool(lead,'finding_file',{id,why:'Two reviews hit it.'})).toEqual({...p,already:true});
  const boss=await h.board(h.signIn('boss',70));
  const needs=(await boss.request('needs.list')).needs;
  expect(needs).toEqual([expect.objectContaining({request:p.request,options:[{label:'approve'},{label:'deny'}],to:'operators'})]);
  expect(needs[0].text).toContain('read() ignores a short read');
  // The lead's own approval files nothing; an operator's does.
  await h.tool(lead,'room_post',{room:'#operators',text:'approve',kind:'answer',reply_to:p.request});
  await Bun.sleep(30);
  expect(h.hub.findings.get(id)!.state).toBe('open');
  await boss.request('room.post',{room:'#operators',kind:'answer',reply_to:p.request,text:'approve'});
  expect(await until(()=>h.hub.findings.get(id)!.state==='filed')).toBe(true);
  const filed=h.hub.findings.get(id)!;
  const issue=gh.items.get(repo)!.at(-1)!;
  expect(filed.issue_url).toBe(`https://github.com/${repo}/issues/${issue.number}`);
  expect(issue).toMatchObject({title:'read() ignores a short read',labels:[]});
  expect(issue.body).toContain('**Severity:** high');
  expect(issue.body).toContain('Filed because: Two reviews hit it.');
  expect(events(h,'finding.filed')).toEqual([expect.objectContaining({finding:id,url:filed.issue_url,by:{login:'boss'}})]);
  // A later report of the filed finding counts on it, and it stays filed.
  await run(h,c,6,'FINDING: low src/io.ts — read() ignores a short read');
  expect(h.hub.findings.get(id)).toMatchObject({state:'filed',reports:3,severity:'high'});
  expect(await until(()=>events(h,'room.message').some(e=>e.subject==='#operators'&&/is filed as https/.test(e.text)))).toBe(true);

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
