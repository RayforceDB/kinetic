import type {Database} from 'bun:sqlite';
import {randomBytes} from 'node:crypto';
import {hashToken} from './coordinator';
import type {Store} from './store';

// Operator and brain tokens for the bus and MCP. Only a SHA-256 of each token
// is stored; the token itself is shown once, when it is created. Both scopes
// have the same tools; brains can only resume their own node holds.

export const tokenNamePattern=/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type TokenScope='operator'|'brain';
export function createToken(db:Database,name:string,now=Date.now(),scope:TokenScope='operator'):string{
 if(scope!=='operator'&&scope!=='brain')throw Error('A token\'s scope is operator or brain');
 if(!tokenNamePattern.test(name))throw Error('Token names are letters, digits, dots, dashes and underscores, at most 64');
 if(db.query('SELECT 1 FROM token WHERE name=?').get(name))throw Error(`A token named ${name} exists; revoke it first`);
 const token='kht_'+randomBytes(32).toString('base64url');
 db.run('INSERT INTO token (name,hash,created_at,scope) VALUES (?,?,?,?)',[name,hashToken(token),now,scope]);
 return token;
}
export const listTokens=(db:Database)=>db.query<{name:string,created_at:number,revoked_at:number|null,scope:TokenScope},[]>('SELECT name,created_at,revoked_at,scope FROM token ORDER BY name').all();
// Revoking frees the name for a new token.
export const revokeToken=(db:Database,name:string)=>db.run('DELETE FROM token WHERE name=?',[name]).changes>0;
export function tokenScope(db:Database,name:string):TokenScope{
 return db.query<{scope:TokenScope},[string]>('SELECT scope FROM token WHERE name=?').get(name)?.scope??'operator';
}
export function tokenName(db:Database,token:string):string|null{
 if(typeof token!=='string'||!token.startsWith('kht_')||token.length>256)return null;
 return db.query<{name:string},[string]>('SELECT name FROM token WHERE hash=? AND revoked_at IS NULL').get(hashToken(token))?.name??null;
}

// The same, recorded in the event log (private events), for the CLI and MCP.
// by: the token that made the change, when one did (MCP).
export type By={token:string,scope:string};
export const createTokenLogged=(store:Store,name:string,scope:TokenScope='operator',by?:By)=>store.write(emit=>{const t=createToken(store.db,name,store.now(),scope);emit('token.created',name,{scope,...by?{by}:{}});return t});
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
