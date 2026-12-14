import type {Database} from 'bun:sqlite';

// Local operator opt-in to tool-free public RayforceDB project tasks, per role.
// Every role is off until the operator turns it on: a missing table or row means "off", and
// nothing here ever writes a row except an explicit toggleRole call. This module only records the
// operator's choice. It does not change pairing, provider capacity (role_policy) or any transport.
export type ProjectRole='review'|'code'|'test';
export const PROJECT_ROLES:readonly ProjectRole[]=['review','code','test'];

const TABLE="CREATE TABLE IF NOT EXISTS project_optin(role TEXT PRIMARY KEY CHECK(role IN ('review','code','test')))";
const valid=(role:unknown):role is ProjectRole=>typeof role==='string'&&(PROJECT_ROLES as readonly string[]).includes(role);

/** Roles the operator has opted in to, in fixed order. Read-only: an unopened store reads as none. */
export function enabledRoles(db:Database):ProjectRole[]{
 let rows:{role:string}[];
 try{rows=db.query('SELECT role FROM project_optin').all() as {role:string}[]}
 catch(e){if(/no such table/.test(String((e as Error)?.message)))return [];throw e}
 const on=new Set(rows.map(r=>r.role));
 return PROJECT_ROLES.filter(r=>on.has(r));
}

/** Flips one role in its own immediate transaction and returns the roles enabled afterwards. */
export function toggleRole(db:Database,role:ProjectRole):ProjectRole[]{
 if(!valid(role))throw Error('Unknown role');
 if(db.inTransaction)throw Error('Independent commit required');
 db.run('PRAGMA busy_timeout=2000');
 db.transaction(()=>{
  db.run(TABLE);
  if(db.run('DELETE FROM project_optin WHERE role=?',[role]).changes===0)db.run('INSERT INTO project_optin(role) VALUES(?)',[role]);
 }).immediate();
 return enabledRoles(db);
}
