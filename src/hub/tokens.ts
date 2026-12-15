import type {Database} from 'bun:sqlite';
import {randomBytes} from 'node:crypto';
import {hashToken} from './coordinator';

// Operator and brain tokens for the bus and MCP. Only a SHA-256 of each token
// is stored; the token itself is shown once, when it is created.

export const tokenNamePattern=/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function createToken(db:Database,name:string,now=Date.now()):string{
 if(!tokenNamePattern.test(name))throw Error('Token names are letters, digits, dots, dashes and underscores, at most 64');
 if(db.query('SELECT 1 FROM token WHERE name=?').get(name))throw Error(`A token named ${name} exists; revoke it first`);
 const token='kht_'+randomBytes(32).toString('base64url');
 db.run('INSERT INTO token (name,hash,created_at) VALUES (?,?,?)',[name,hashToken(token),now]);
 return token;
}
export const listTokens=(db:Database)=>db.query<{name:string,created_at:number,revoked_at:number|null},[]>('SELECT name,created_at,revoked_at FROM token ORDER BY name').all();
// Revoking frees the name for a new token.
export const revokeToken=(db:Database,name:string)=>db.run('DELETE FROM token WHERE name=?',[name]).changes>0;
export function tokenName(db:Database,token:string):string|null{
 if(typeof token!=='string'||!token.startsWith('kht_')||token.length>256)return null;
 return db.query<{name:string},[string]>('SELECT name FROM token WHERE hash=? AND revoked_at IS NULL').get(hashToken(token))?.name??null;
}
