import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {catalog,extraRoles,kindOf,parseRole,supersededBy} from './catalog';
import {isWriter} from './rules';
import {createToken} from './tokens';
import {startHub} from './testing';
import {defaultRoles} from './schema';

// Kinetic's role catalog (roles/*.md): embedded, installed hub-wide on start, built in, and the
// kind of a role deciding writer or reader. And the lead's role_define as the operators' decision.

const events=(db:Database,type:string)=>db.query<{subject:string,data:string},[string]>('SELECT subject,data FROM event WHERE type=? ORDER BY seq').all(type).map(e=>({subject:e.subject,...JSON.parse(e.data)}));

test('the catalog: eight roles from roles/*.md with their kind, parsed from front matter',()=>{
 expect(catalog.map(r=>[r.name,r.kind])).toEqual([['triage','reads'],['design','reads'],['fix','writes'],['docs','writes'],['review','reads'],['verify','reads'],['benchmark','reads'],['retro','reads']]);
 for(const r of catalog){expect(r.prompt.startsWith('---')).toBe(false);expect(r.prompt.length).toBeGreaterThan(100)}
 // The lines every task writes by its shape (FINDING, SCOPE, RAN, CHECKED, VERDICT) are the node's (prompt.test.ts);
 // a role defines only its own: triage PATHS and ACCEPT, retro RECOMMEND and its verdict.
 for(const r of catalog)expect([r.name,/\b(FINDING|SCOPE|RAN|CHECKED):/.test(r.prompt)]).toEqual([r.name,false]);
 expect(catalog.find(r=>r.name==='triage')!.prompt).toContain('- `PATHS: <path>, <directory>/`');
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
 const db=new Database(':memory:');
 let h=await startHub({db,catalog:true});
 try{
  // review and fix came with the schema; the catalog replaced their prompts, keeping the old in history.
  const roles=db.query<{name:string,version:number,prompt:string},[]>("SELECT name,version,prompt FROM role WHERE project='' ORDER BY name").all();
  expect(roles.map(r=>r.name)).toEqual(['benchmark','design','docs','fix','retro','review','triage','verify']);
  for(const r of roles)expect(r.prompt).toBe(catalog.find(c=>c.name===r.name)!.prompt);
  expect(roles.find(r=>r.name==='review')!.version).toBeGreaterThan(1);
  const history=events(db,'role.defined').filter(e=>e.subject==='review');
  expect(history.some(e=>e.prompt===defaultRoles.review)).toBe(true);
  expect(history.at(-1)).toMatchObject({prompt:catalog.find(c=>c.name==='review')!.prompt,by:{token:expect.stringMatching(/^catalog /),scope:'hub'}});
  // Requires, model and effort operators set stay.
  db.run("UPDATE role SET model='strong' WHERE name='fix' AND project=''");
 }finally{await h.stop()}
 const before=events(db,'role.defined').length;
 h=await startHub({db,catalog:true});
 try{expect(events(db,'role.defined').length).toBe(before)}finally{await h.stop()}
 // A release whose triage prompt differs: a new version, model kept.
 db.run("UPDATE role SET prompt='Old triage.' WHERE name='triage' AND project=''");
 const v=db.query<{version:number},[]>("SELECT version FROM role WHERE name='triage' AND project=''").get()!.version;
 h=await startHub({db,catalog:true});
 try{
  expect(db.query("SELECT version,prompt FROM role WHERE name='triage' AND project=''").get()).toEqual({version:v+1,prompt:catalog.find(c=>c.name==='triage')!.prompt});
  expect(db.query("SELECT model FROM role WHERE name='fix' AND project=''").get()).toEqual({model:'strong'});
 }finally{await h.stop()}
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
  expect(list.roles.find((r:any)=>r.name==='docs')).toMatchObject({builtin:true,kind:'writes'});
 }finally{await h.stop()}
});

test('the lead proposes a role; an operator decides it in "Needs you"; operators define at once',async()=>{
 const h=await startHub({catalog:true,operators:['boss']});
 try{
  const lead=createToken(h.db,'morsel',Date.now(),'lead'),op=createToken(h.db,'anna');
  const p=await h.tool(lead,'role_define',{name:'parser-expert',prompt:'You know the parser.',why:'Half the backlog is in the parser.'});
  expect(p).toMatchObject({proposed:true,room:'#operators'});
  expect(h.db.query("SELECT 1 FROM role WHERE name='parser-expert'").get()).toBeNull();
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
  expect(h.db.query("SELECT 1 FROM role WHERE name='parser-expert'").get()).toBeNull();
  // An operator's approve defines it, as theirs.
  await boss.request('room.post',{room:'#operators',kind:'answer',reply_to:p.request,text:'approve'});
  await Bun.sleep(20);
  expect(h.db.query("SELECT prompt,version FROM role WHERE name='parser-expert' AND project=''").get()).toEqual({prompt:'You know the parser.',version:1});
  expect(events(h.db,'role.defined').at(-1)).toMatchObject({subject:'parser-expert',by:{login:'boss'}});
  expect(events(h.db,'role.proposal.decided')).toEqual([expect.objectContaining({subject:String(p.request),outcome:'defined',version:1})]);
  // A deny by an operator token: nothing defined.
  const q=await h.tool(lead,'role_define',{name:'one-off',prompt:'Fix #12 only.'});
  await h.tool(op,'room_post',{room:'#operators',text:'deny',kind:'answer',reply_to:q.request});
  await Bun.sleep(20);
  expect(h.db.query("SELECT 1 FROM role WHERE name='one-off'").get()).toBeNull();
  expect(events(h.db,'role.proposal.decided').at(-1)).toMatchObject({subject:String(q.request),outcome:'denied'});
  // A lead cannot propose a catalog role's prompt away either.
  await expect(h.tool(lead,'role_define',{name:'review',prompt:'Look.'})).rejects.toThrow('built-in role');
  // An operator token defines at once.
  expect(await h.tool(op,'role_define',{name:'release',prompt:'Cut a release.'})).toMatchObject({name:'release',version:1});
 }finally{await h.stop()}
});

test('kinetic-hub check lists hub-wide roles outside the catalog',()=>{
 const db=new Database(':memory:');
 db.run("CREATE TABLE role (name TEXT, project TEXT, prompt TEXT)");
 for(const n of ['fix','review','revise','audit-quality','core-api'])db.run("INSERT INTO role VALUES (?,'','p')",[n]);
 db.run("INSERT INTO role VALUES ('build','o/r','p')");
 expect(extraRoles(db)).toEqual([{name:'audit-quality',superseded_by:'review'},{name:'core-api',superseded_by:null},{name:'revise',superseded_by:'fix'}]);
});
