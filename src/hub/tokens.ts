import type {Database} from 'bun:sqlite';
import {randomBytes} from 'node:crypto';
import {hashToken} from './coordinator';
import type {Store} from './store';

// Operator and lead tokens for the bus and MCP. Only a SHA-256 of each token
// is stored; the token itself is shown once, when it is created. Both scopes
// have the same tools, but a lead must say why it gives work, its role_define
// is a proposal an operator approves, and it can only resume its own node holds.
// A lead token fills the lead role (HUB.md, The lead): its name is display only,
// never an address; agents and people write @lead.
// The scope is stored as 'brain' (the lead's name before 1.2.0; the column's CHECK
// predates it) and read as 'lead'; 'brain' is accepted wherever a scope is given.
// A lead token may carry a GitHub login (token.github, schema version 26), only so the board can show
// its avatar beside what the lead says: each message a lead token posts records the login it had then
// (rooms.ts, from.github). Only the login is stored, never a URL or an image, and it is never an address.

export const tokenNamePattern=/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type TokenScope='operator'|'lead';
const stored=(scope:string)=>scope==='lead'||scope==='brain'?'brain':'operator';
const read=(scope:string|undefined|null):TokenScope=>scope==='brain'||scope==='lead'?'lead':'operator';
// A scope as given (the CLI, MCP): operator or lead, and brain for lead; null when it is neither.
export const scopeOf=(v:unknown):TokenScope|null=>v==='operator'?'operator':v==='lead'||v==='brain'?'lead':null;
// A GitHub login as GitHub allows it: letters, digits and single dashes inside, at most 39.
export const githubLoginPattern=/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const githubLogin=(login:unknown):string=>{
 if(typeof login!=='string'||!githubLoginPattern.test(login))throw Error('A GitHub login is letters, digits and single dashes, at most 39 (a login, not a URL or an image)');
 return login;
};
export function createToken(db:Database,name:string,now=Date.now(),scope:TokenScope|'brain'='operator',github?:string):string{
 if(scopeOf(scope)===null)throw Error('A token\'s scope is operator or lead');
 if(!tokenNamePattern.test(name))throw Error('Token names are letters, digits, dots, dashes and underscores, at most 64');
 if(github!==undefined){if(scopeOf(scope)!=='lead')throw Error('Only a lead token has a GitHub login');githubLogin(github)}
 if(db.query('SELECT 1 FROM token WHERE name=?').get(name))throw Error(`A token named ${name} exists; revoke it first`);
 const token='kht_'+randomBytes(32).toString('base64url');
 db.run('INSERT INTO token (name,hash,created_at,scope,github) VALUES (?,?,?,?,?)',[name,hashToken(token),now,stored(scope),github??null]);
 return token;
}
export const listTokens=(db:Database)=>db.query<{name:string,created_at:number,revoked_at:number|null,scope:string,github:string|null},[]>('SELECT name,created_at,revoked_at,scope,github FROM token ORDER BY name').all().map(t=>({...t,scope:read(t.scope)}));
// Sets (a login) or clears (null) a lead token's GitHub login. Its name and hash stay: the same token
// still authenticates. Returns whether it changed.
export function setTokenGithub(db:Database,name:string,github:string|null):boolean{
 const t=db.query<{scope:string,github:string|null},[string]>('SELECT scope,github FROM token WHERE name=? AND revoked_at IS NULL').get(name);
 if(!t)throw Error(`No token ${name}`);
 if(read(t.scope)!=='lead')throw Error(`${name} is an operator token: only a lead token has a GitHub login`);
 if(github!==null)githubLogin(github);
 if(t.github===github)return false;
 db.run('UPDATE token SET github=? WHERE name=?',[github,name]);
 return true;
}
// How a token's messages record their sender (rooms.ts): its scope, and a lead's GitHub login.
// null when no token has that name (any more).
export function tokenSender(db:Database,name:string):{scope:TokenScope,github:string|null}|null{
 const t=db.query<{scope:string,github:string|null},[string]>('SELECT scope,github FROM token WHERE name=? AND revoked_at IS NULL').get(name);
 if(!t)return null;
 const scope=read(t.scope);
 return {scope,github:scope==='lead'?t.github:null};
}
// Revoking frees the name for a new token.
export const revokeToken=(db:Database,name:string)=>db.run('DELETE FROM token WHERE name=?',[name]).changes>0;
export function tokenScope(db:Database,name:string):TokenScope{
 return read(db.query<{scope:string},[string]>('SELECT scope FROM token WHERE name=?').get(name)?.scope);
}
export function tokenName(db:Database,token:string):string|null{
 if(typeof token!=='string'||!token.startsWith('kht_')||token.length>256)return null;
 return db.query<{name:string},[string]>('SELECT name FROM token WHERE hash=? AND revoked_at IS NULL').get(hashToken(token))?.name??null;
}

// The same, recorded in the event log (private events), for the CLI and MCP.
// by: the token that made the change, when one did (MCP).
export type By={token:string,scope:string};
export const createTokenLogged=(store:Store,name:string,scope:TokenScope|'brain'='operator',by?:By,github?:string)=>store.write(emit=>{const t=createToken(store.db,name,store.now(),scope,github);emit('token.created',name,{scope:scopeOf(scope),...github!==undefined?{github}:{},...by?{by}:{}});return t});
// token.github: {github: the login, or null when cleared}; written only when it changed.
export const setTokenGithubLogged=(store:Store,name:string,github:string|null,by?:By)=>store.write(emit=>{const ok=setTokenGithub(store.db,name,github);if(ok)emit('token.github',name,{github,...by?{by}:{}});return ok});
export const revokeTokenLogged=(store:Store,name:string,by?:By)=>store.write(emit=>{const ok=revokeToken(store.db,name);if(ok)emit('token.revoked',name,by?{by}:{});return ok});
export const muteName=/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export function mute(store:Store,who:string,by?:By){
 const name=who.replace(/^@/,'');
 if(!muteName.test(name))throw Error('Give a login or a token name');
 return store.write(emit=>{const ok=store.db.run('INSERT INTO mute (who,at) VALUES (?,?) ON CONFLICT DO NOTHING',[name,store.now()]).changes>0;if(ok)emit('mute.added',name,by?{by}:{});return name});
}
export function unmute(store:Store,who:string,by?:By){
 const name=who.replace(/^@/,'');
 return store.write(emit=>{const ok=store.db.run('DELETE FROM mute WHERE lower(who)=lower(?)',[name]).changes>0;if(ok)emit('mute.removed',name,by?{by}:{});return ok});
}
