import {expect,test,afterEach} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {enabledRoles,toggleRole,PROJECT_ROLES,type ProjectRole} from '../shared/project-policy';
import {controls} from './live';

const dirs:string[]=[];
afterEach(()=>{for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true})});
const file=()=>{const d=mkdtempSync(join(tmpdir(),'kinetic-optin-'));dirs.push(d);return join(d,'node.db')};
const tables=(db:Database)=>(db.query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as {name:string}[]).map(r=>r.name);

test('every role is off by default and reading never creates state',()=>{
 using db=new Database(':memory:');
 expect(enabledRoles(db)).toEqual([]);
 expect(tables(db)).toEqual([]);
 // A node that already has agents and capacity is still opted out of every role.
 controls(db);
 expect(enabledRoles(db)).toEqual([]);
 expect(tables(db)).not.toContain('project_optin');
});

test('toggle flips one role at a time and reports roles in fixed order',()=>{
 using db=new Database(':memory:');
 expect(toggleRole(db,'test')).toEqual(['test']);
 expect(toggleRole(db,'review')).toEqual(['review','test']);
 expect(toggleRole(db,'code')).toEqual(['review','code','test']);
 expect(toggleRole(db,'review')).toEqual(['code','test']);
 expect(toggleRole(db,'code')).toEqual(['test']);
 expect(toggleRole(db,'test')).toEqual([]);
 expect(enabledRoles(db)).toEqual([]);
});

test('the choice persists across connections and is visible live to other connections',()=>{
 const path=file();
 {using a=new Database(path,{create:true});using b=new Database(path,{readonly:false});
  expect(enabledRoles(b)).toEqual([]);
  toggleRole(a,'review');
  expect(enabledRoles(b)).toEqual(['review']);
  toggleRole(b,'code');
  expect(enabledRoles(a)).toEqual(['review','code']);}
 using again=new Database(path,{readonly:true});
 expect(enabledRoles(again)).toEqual(['review','code']);
 // A read-only status connection can read but not change the choice.
 expect(()=>toggleRole(again,'test')).toThrow();
 expect(enabledRoles(again)).toEqual(['review','code']);
});

test('unknown roles and nested transactions are rejected without writing',()=>{
 using db=new Database(':memory:');
 for(const bad of ['','REVIEW','tests','proposal',null,1,'review;DROP TABLE x'])
  expect(()=>toggleRole(db,bad as unknown as ProjectRole)).toThrow('Unknown role');
 expect(tables(db)).toEqual([]);
 db.transaction(()=>{expect(()=>toggleRole(db,'review')).toThrow('Independent commit required')})();
 expect(enabledRoles(db)).toEqual([]);
 // The table itself refuses rows that are not a known role.
 toggleRole(db,'review');toggleRole(db,'review');
 expect(()=>db.run("INSERT INTO project_optin VALUES('deploy')")).toThrow();
 expect(PROJECT_ROLES).toEqual(['review','code','test']);
});

test('opting in leaves pairing and Claude capacity untouched',()=>{
 using db=new Database(':memory:');
 const c=controls(db);
 c.change('claude','a');
 const before={agents:c.agents(),policy:db.query('SELECT * FROM role_policy ORDER BY provider').all(),tables:tables(db)};
 for(const r of PROJECT_ROLES)toggleRole(db,r);
 expect(c.agents()).toEqual(before.agents);
 expect(db.query('SELECT * FROM role_policy ORDER BY provider').all()).toEqual(before.policy);
 expect(tables(db)).toEqual([...before.tables,'project_optin'].sort());
 expect(tables(db)).not.toContain('device');
});

import {admitRole,configure,isRefused} from '../shared/role-slots';
test('opt-out committed by another terminal after poll wins at admission',()=>{
 const dir=mkdtempSync(join(tmpdir(),'role-race-'));
 try{
  using client=new Database(join(dir,'local.db'),{create:true});
  using terminal=new Database(join(dir,'local.db'));
  configure(client,'claude',1);toggleRole(terminal,'code');
  const allowed=enabledRoles(client).includes('code');expect(allowed).toBe(true);
  toggleRole(terminal,'code');
  expect(admitRole(client,'1'.repeat(32),'a'.repeat(64),'claude',allowed,'code')).toBe('refused');
  expect(isRefused(terminal,'1'.repeat(32),'a'.repeat(64),'claude')).toBe(true);
 }finally{rmSync(dir,{recursive:true,force:true})}
});
