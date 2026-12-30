import {isCopy,withAddition} from '../shared/role-adds';
import {test,expect} from 'bun:test';
import {Rdb} from './rdb';
import {catalog,extraRoles,kindOf,parseRole,supersededBy} from './catalog';
import {isWriter} from './rules';
import {createToken} from './tokens';
import {startHub} from './testing';
import {defaultRoles} from './default-roles';

// Kinetic's role catalog (roles/*.md): embedded, installed hub-wide on start, built in, and the
// kind of a role deciding writer or reader. And the lead's role_define as the operators' decision.

const events=(db:Rdb,type:string)=>db.find<{subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({subject:e.subject,...JSON.parse(e.data)}));

test('the catalog: seven roles from roles/*.md with their kind, parsed from front matter',()=>{
 expect(catalog.map(r=>[r.name,r.kind])).toEqual([['triage','reads'],['design','reads'],['fix','writes'],['review','reads'],['verify','reads'],['audit','reads'],['retro','reads']]);
 for(const r of catalog){expect(r.prompt.startsWith('---')).toBe(false);expect(r.prompt.length).toBeGreaterThan(100)}
 // The lines every task writes by its shape (FINDING, SCOPE, RAN, CHECKED, VERDICT) are the node's (prompt.test.ts);
 // a role defines only its own: triage PATHS and ACCEPT, retro RECOMMEND and its verdict.
 for(const r of catalog)expect([r.name,/\b(FINDING|SCOPE|RAN|CHECKED):/.test(r.prompt)]).toEqual([r.name,false]);
 expect(catalog.find(r=>r.name==='triage')!.prompt).toContain('- `PATHS: <path>, <directory>/`');
 for(const marker of ['PATHS: none','PATHS: unknown'])expect(catalog.find(r=>r.name==='triage')!.prompt).toContain(marker);
 expect(catalog.find(r=>r.name==='triage')!.prompt).toContain('- `ACCEPT: <criterion>`');
 expect(catalog.find(r=>r.name==='retro')!.prompt).toContain('RECOMMEND: <role:NAME|lead|instructions|docs>');
 expect(parseRole('---\nname: x-ray\nkind: writes\nrequires: [python, make]\nmodel: strong\neffort: high\n---\nDo it.\n')).toEqual({name:'x-ray',kind:'writes',prompt:'Do it.',requires:['python','make'],model:'strong',effort:'high'});
 expect(()=>parseRole('no front matter')).toThrow('no front matter');
 expect(()=>parseRole('---\nname: x\nkind: maybe\n---\nDo.')).toThrow('kind is reads or writes');
 expect(()=>parseRole('---\nname: x\nkind: reads\ncolour: red\n---\nDo.')).toThrow('unknown front matter colour');
 expect(()=>parseRole('---\nname: x\nkind: reads\nmodel: huge\n---\nDo.')).toThrow('model huge');
});

test('a role writes by its kind; roles from before the catalog keep what they were',()=>{
 for(const r of ['fix','docs','revise','writer','writer-parser','refactor','perf'])expect(isWriter(r)).toBe(true);
 for(const r of ['review','triage','design','verify','benchmark','audit-quality','design-review','writer-review','anything'])expect(isWriter(r)).toBe(false);
 expect(kindOf('docs')).toBe('writes');
 expect([supersededBy('revise'),supersededBy('audit-naming'),supersededBy('design-review'),supersededBy('core-api')]).toEqual(['fix','review','review',null]);
});

test('the hub installs the catalog on start: missing roles, a new version where the prompt changed, nothing when it is the same',async()=>{
 const db=new Rdb();
 let h=await startHub({db,catalog:true});
 try{
  // review and fix came with the schema; the catalog replaced their prompts, keeping the old in history.
  const roles=db.find<{name:string,version:number,prompt:string}>('role',{project:''},{order:'name',cols:['name','version','prompt']});
  expect(roles.map(r=>r.name)).toEqual(['audit','design','fix','retro','review','triage','verify']);
  for(const r of roles)expect(r.prompt).toBe(catalog.find(c=>c.name===r.name)!.prompt);
  expect(roles.find(r=>r.name==='review')!.version).toBeGreaterThan(1);
  const history=events(db,'role.defined').filter(e=>e.subject==='review');
  expect(history.some(e=>e.prompt===defaultRoles.review)).toBe(true);
  expect(history.at(-1)).toMatchObject({prompt:catalog.find(c=>c.name==='review')!.prompt,by:{token:expect.stringMatching(/^catalog /),scope:'hub'}});
  // Requires, model and effort operators set stay.
  db.update('role',{name:'fix',project:''},{model:'strong'});
 }finally{await h.stop()}
 const before=events(db,'role.defined').length;
 h=await startHub({db,catalog:true});
 try{expect(events(db,'role.defined').length).toBe(before)}finally{await h.stop()}
 // A release whose triage prompt differs: a new version, model kept.
 db.update('role',{name:'triage',project:''},{prompt:'Old triage.'});
 const v=db.get<{version:number}>('role',{name:'triage',project:''})!.version;
 h=await startHub({db,catalog:true});
 try{
  expect(db.get('role',{name:'triage',project:''},{cols:['version','prompt']})).toEqual({version:v+1,prompt:catalog.find(c=>c.name==='triage')!.prompt});
  expect(db.get('role',{name:'fix',project:''},{cols:['model']})).toEqual({model:'strong'});
 }finally{await h.stop()}
});

test('a role the catalog no longer has leaves the hub at its start, unless something uses it or it is the hub\'s own',async()=>{
 const db=new Rdb();
 let h=await startHub({db,catalog:true});
 try{
  const was={token:'catalog 1.13.8',scope:'hub'};
  h.hub.coord.defineRole('docs','You write documentation.',was);
  h.hub.coord.defineRole('benchmark','You measure performance.',was);
  h.db.insert('rule',{name:'measure',project:'',spec:JSON.stringify({on:['issues.labeled:perf'],roles:[{role:'benchmark'}]}),version:1,updated_at:1});
 }finally{await h.stop()}
 h=await startHub({db,catalog:true});
 try{
  expect(db.exists('role',{name:'docs'})).toBe(false);
  expect(events(db,'role.removed')).toEqual([expect.objectContaining({subject:'docs',by:expect.objectContaining({scope:'hub'})})]);
  // A rule still gives it.
  expect(db.exists('role',{name:'benchmark'})).toBe(true);
  // What it did reads as before, and one asked for by its old name hears which does its work.
  expect(kindOf('docs')).toBe('writes');
  db.delete('rule',{name:'measure'});
  // Written by an operator in its place: theirs.
  h.hub.coord.defineRole('benchmark','Ours: run bench.sh.',{token:'boss',scope:'operator'});
 }finally{await h.stop()}
 h=await startHub({db,catalog:true});
 try{expect(db.exists('role',{name:'benchmark'})).toBe(true)}finally{await h.stop()}
});

test('built-in roles: their prompt is the catalog\'s and they stay; a project overrides one; the board marks them',async()=>{
 const h=await startHub({catalog:true,operators:['boss']});
 try{
  const op=createToken(h.db,'anna');
  const fix=catalog.find(c=>c.name==='fix')!;
  await expect(h.tool(op,'role_define',{name:'fix',prompt:'Just fix it.'})).rejects.toThrow('fix is a built-in role');
  await expect(h.tool(op,'role_remove',{name:'review'})).rejects.toThrow('review is a built-in role');
  // The catalog's prompt with a model: allowed.
  expect(await h.tool(op,'role_define',{name:'fix',prompt:fix.prompt,model:'strong'})).toMatchObject({name:'fix',model:'strong'});
  const boss=await h.board(h.signIn('boss',7));
  await expect(boss.request('role.define',{name:'review',prompt:'Look.'})).rejects.toMatchObject({message:expect.stringContaining('built-in role')});
  await expect(boss.request('role.remove',{name:'triage'})).rejects.toMatchObject({message:expect.stringContaining('built-in role')});
  const list=await boss.request('roles.list');
  expect(list.builtin).toEqual(catalog.map(c=>c.name));
  expect(list.roles.find((r:any)=>r.name==='fix')).toMatchObject({builtin:true,kind:'writes'});
 }finally{await h.stop()}
});

test('the lead proposes a role; an operator decides it in "Needs you"; operators define at once',async()=>{
 const h=await startHub({catalog:true,operators:['boss']});
 try{
  const lead=createToken(h.db,'morsel',Date.now(),'lead'),op=createToken(h.db,'anna');
  const p=await h.tool(lead,'role_define',{name:'parser-expert',prompt:'You know the parser.',why:'Half the backlog is in the parser.'});
  expect(p).toMatchObject({proposed:true,room:'#operators'});
  expect(h.db.exists('role',{name:'parser-expert'})).toBe(false);
  // The same proposal again: the open question.
  expect(await h.tool(lead,'role_define',{name:'parser-expert',prompt:'You know the parser.',why:'Half the backlog is in the parser.'})).toEqual({...p,already:true});
  // It waits on every operator.
  const boss=await h.board(h.signIn('boss',7));
  const needs=(await boss.request('needs.list')).needs;
  expect(needs).toEqual([expect.objectContaining({kind:'question',room:'#operators',request:p.request,options:[{label:'approve'},{label:'deny'}],to:'operators'})]);
  expect(needs[0].text).toContain('parser-expert');
  expect(needs[0].text).toContain('Half the backlog is in the parser.');
  // The lead's own answer decides nothing.
  await h.tool(lead,'room_post',{room:'#operators',text:'approve',kind:'answer',reply_to:p.request});
  await Bun.sleep(20);
  expect(h.db.exists('role',{name:'parser-expert'})).toBe(false);
  // An operator's approve defines it, as theirs.
  await boss.request('room.post',{room:'#operators',kind:'answer',reply_to:p.request,text:'approve'});
  await Bun.sleep(20);
  expect(h.db.get('role',{name:'parser-expert',project:''},{cols:['prompt','version']})).toEqual({prompt:'You know the parser.',version:1});
  expect(events(h.db,'role.defined').at(-1)).toMatchObject({subject:'parser-expert',by:{login:'boss'}});
  expect(events(h.db,'role.proposal.decided')).toEqual([expect.objectContaining({subject:String(p.request),outcome:'defined',version:1})]);
  // A deny by an operator token: nothing defined.
  const q=await h.tool(lead,'role_define',{name:'one-off',prompt:'Fix #12 only.'});
  await h.tool(op,'room_post',{room:'#operators',text:'deny',kind:'answer',reply_to:q.request});
  await Bun.sleep(20);
  expect(h.db.exists('role',{name:'one-off'})).toBe(false);
  expect(events(h.db,'role.proposal.decided').at(-1)).toMatchObject({subject:String(q.request),outcome:'denied'});
  // A lead cannot propose a catalog role's prompt away either.
  await expect(h.tool(lead,'role_define',{name:'review',prompt:'Look.'})).rejects.toThrow('built-in role');
  // An operator token defines at once.
  expect(await h.tool(op,'role_define',{name:'release',prompt:'Cut a release.'})).toMatchObject({name:'release',version:1});
 }finally{await h.stop()}
});

const repo='octo/project';
const gcc='   Our C tests: force a fresh compile with gcc before you trust them, and report its version.';
// The catalog's prompt with a line of the project's own inside its list, as the copies were.
const copyOf=(prompt:string)=>{const l=prompt.split('\n');l.splice(6,0,gcc);return l.join('\n')};

test('a project role of a hub-wide name keeps only what it adds; the hub-wide role goes on under it',async()=>{
 const h=await startHub({catalog:true,operators:['boss']});
 try{
  [repo,'octo/other'].forEach((full_name,i)=>h.db.insert('projects',{repo_id:900+i,full_name,installation_id:9,active:1,synced_at:0}));
  const lead=createToken(h.db,'morsel',Date.now(),'lead'),op=createToken(h.db,'anna');
  const fix=catalog.find(c=>c.name==='fix')!;
  // The lead sends an edited copy: the operators are asked about the addition alone.
  const p=await h.tool(lead,'role_define',{name:'fix',project:repo,prompt:copyOf(fix.prompt),why:'gcc'});
  const boss=await h.board(h.signIn('boss',7));
  const [need]=(await boss.request('needs.list')).needs;
  expect(need.text).toContain('an addition to the role fix');
  expect(need.text).toContain(gcc.trim());
  expect(need.text).not.toContain(fix.prompt.split('\n')[0]!);
  // The copy again, or its addition alone: the same question.
  expect(await h.tool(lead,'role_define',{name:'fix',project:repo,prompt:copyOf(fix.prompt),why:'gcc'})).toEqual({...p,already:true});
  await boss.request('room.post',{room:'#operators',kind:'answer',reply_to:p.request,text:'approve'});
  await Bun.sleep(20);
  expect(h.db.get('role',{name:'fix',project:repo},{cols:['prompt','version']})).toEqual({prompt:gcc.trim(),version:1});
  expect(h.hub.coord.role('fix',repo)!.prompt).toBe(withAddition(fix.prompt,gcc,repo));
  expect(h.hub.coord.role('fix','octo/other')!.prompt).toBe(fix.prompt);
  // The hub-wide role's settings hold there until the project sets its own, which may be all it adds.
  await h.tool(op,'role_define',{name:'fix',prompt:fix.prompt,model:'strong',effort:'high'});
  expect(h.hub.coord.role('fix',repo)).toMatchObject({model:'strong',effort:'high'});
  await h.tool(op,'role_define',{name:'fix',project:repo,prompt:fix.prompt,model:'fast'});
  expect(h.hub.coord.role('fix',repo)).toMatchObject({model:'fast',effort:'high',prompt:withAddition(fix.prompt,gcc,repo)});
  // Nothing new, from anyone.
  for(const t of [lead,op])await expect(h.tool(t,'role_define',{name:'review',project:repo,prompt:catalog.find(c=>c.name==='review')!.prompt})).rejects.toThrow('already says all of this');
  // A copy under another name: refused to the lead, with the role it copies. A role of its own is a proposal as before.
  await expect(h.tool(lead,'role_define',{name:'c-fix',project:repo,prompt:copyOf(fix.prompt)})).rejects.toThrow('largely the role fix');
  await expect(h.tool(lead,'role_define',{name:'c-fix',prompt:copyOf(fix.prompt)})).rejects.toThrow('largely the role fix');
  expect(await h.tool(lead,'role_define',{name:'release',prompt:'Cut a release.'})).toMatchObject({proposed:true});
  const list=await boss.request('roles.list');
  expect(list.roles.find((r:any)=>r.name==='fix'&&r.project===repo)).toMatchObject({adds:true,prompt:gcc.trim(),builtin:false});
  // Removing the addition leaves its tasks the hub-wide role.
  await h.tool(op,'role_remove',{name:'fix',project:repo});
  expect(h.hub.coord.role('fix',repo)!.prompt).toBe(fix.prompt);
 }finally{await h.stop()}
});

test('project roles from when they replaced the hub-wide one become additions once, also copies of an older version',async()=>{
 const h=await startHub({catalog:true});
 try{
  [repo,'octo/other'].forEach((full_name,i)=>h.db.insert('projects',{repo_id:900+i,full_name,installation_id:9,active:1,synced_at:0}));
  const {db}=h,{coord}=h.hub,fix=catalog.find(c=>c.name==='fix')!,by={token:'catalog 9',scope:'hub'};
  // An older version of the hub-wide role, with a line the current one no longer has.
  const older=fix.prompt.replace('\n','\nAn old line the catalog dropped since.\n');
  coord.defineRole('fix',older);coord.defineRole('fix',fix.prompt);
  const row=(project:string,name:string,prompt:string,model:string|null=null)=>db.insert('role',{name,project,prompt,version:3,updated_at:1,requires:null,model,effort:null});
  row(repo,'fix',copyOf(older));row(repo,'docs','Write docs for octo.');row(repo,'mine','Mine alone.');
  row('octo/other','fix',older);row('octo/other','review',catalog.find(c=>c.name==='review')!.prompt,'strong');
  expect(coord.rolesToAdditions(by).sort((a,b)=>(a.project+a.name).localeCompare(b.project+b.name))).toEqual([
   {name:'fix',project:'octo/other',version:null},{name:'review',project:'octo/other',version:4},{name:'fix',project:repo,version:4}]);
  expect(coord.roleIn('fix',repo)!.prompt).toBe(gcc.trim());
  expect(coord.roleIn('docs',repo)).toMatchObject({prompt:'Write docs for octo.',version:3});
  expect(coord.roleIn('mine',repo)).toMatchObject({prompt:'Mine alone.',version:3});
  expect(coord.roleIn('fix','octo/other')).toBeNull();
  expect(coord.role('review','octo/other')).toMatchObject({model:'strong',prompt:catalog.find(c=>c.name==='review')!.prompt});
  expect(events(db,'role.defined').at(-1)).toMatchObject({by});
  expect(coord.rolesToAdditions(by)).toEqual([]);
 }finally{await h.stop()}
});

test('no two catalog roles count as copies of each other',()=>{
 for(const a of catalog)for(const b of catalog)if(a!==b)expect([a.name,b.name,isCopy(a.prompt,b.prompt)]).toEqual([a.name,b.name,false]);
});

test('kinetic-hub check lists hub-wide roles outside the catalog',()=>{
 const db=new Rdb();
 for(const n of ['fix','review','revise','audit-quality','core-api'])db.insert('role',{name:n,project:'',prompt:'p',version:1,updated_at:0});
 db.insert('role',{name:'build',project:'o/r',prompt:'p',version:1,updated_at:0});
 expect(extraRoles(db)).toEqual([{name:'audit-quality',superseded_by:'review'},{name:'core-api',superseded_by:null},{name:'revise',superseded_by:'fix'}]);
});
