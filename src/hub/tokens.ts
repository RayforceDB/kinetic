import {ci,type Rdb} from './rdb';
import {randomBytes} from 'node:crypto';
import {hashToken} from './coordinator';
import type {Store} from './store';

// Operator and lead tokens for the bus and MCP. Only a SHA-256 of each token
// is stored; the token itself is shown once, when it is created. Every scope
// controls the hub (controls.ts); a lead's and an advisor's token must say why, change what a person decided only on a
// person's word, and neither make nor revoke tokens: who has access is people's.
// An advisor token (HUB.md, The advisor) works over MCP only: the bus does not take it, and what it writes in rooms is an
// opinion. Whatever checks a scope names the ones it lets through.
// A lead token fills the lead role (HUB.md, The lead): its name is display only,
// never an address; agents and people write @lead.
// The scope is stored as 'brain' (the lead's name before 1.2.0; the column's CHECK
// predates it) and read as 'lead'; 'brain' is accepted wherever a scope is given.
// A lead token may carry a GitHub login (token.github, schema version 26), only so the board can show
// its avatar beside what the lead says: each message a lead token posts records the login it had then
// (rooms.ts, from.github). Only the login is stored, never a URL or an image, and it is never an address.

export const tokenNamePattern=/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type TokenScope='operator'|'lead'|'advisor';
const stored=(scope:string)=>scope==='lead'||scope==='brain'?'brain':scope==='advisor'?'advisor':'operator';
const read=(scope:string|undefined|null):TokenScope=>scope==='brain'||scope==='lead'?'lead':scope==='advisor'?'advisor':'operator';
// A scope as given (the CLI, MCP): operator or lead, and brain for lead; null when it is neither.
export const scopeOf=(v:unknown):TokenScope|null=>v==='operator'?'operator':v==='advisor'?'advisor':v==='lead'||v==='brain'?'lead':null;
// A GitHub login as GitHub allows it: letters, digits and single dashes inside, at most 39.
export const githubLoginPattern=/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const githubLogin=(login:unknown):string=>{
 if(typeof login!=='string'||!githubLoginPattern.test(login))throw Error('A GitHub login is letters, digits and single dashes, at most 39 (a login, not a URL or an image)');
 return login;
};
export function createToken(db:Rdb,name:string,now=Date.now(),scope:TokenScope|'brain'='operator',github?:string):string{
 if(scopeOf(scope)===null)throw Error('A token\'s scope is operator, lead or advisor');
 if(!tokenNamePattern.test(name))throw Error('Token names are letters, digits, dots, dashes and underscores, at most 64');
 if(github!==undefined){if(scopeOf(scope)==='operator')throw Error('Only a lead or advisor token has a GitHub login');githubLogin(github)}
 if(db.exists('token',{name}))throw Error(`A token named ${name} exists; revoke it first`);
 const token='kht_'+randomBytes(32).toString('base64url');
 db.insert('token',{name,hash:hashToken(token),created_at:now,scope:stored(scope),github:github??null});
 return token;
}
export const listTokens=(db:Rdb)=>db.find<{name:string,created_at:number,revoked_at:number|null,scope:string,github:string|null}>('token',{},{order:'name',cols:['name','created_at','revoked_at','scope','github']}).map(t=>({...t,scope:read(t.scope)}));
// Sets (a login) or clears (null) a lead token's GitHub login. Its name and hash stay: the same token
// still authenticates. Returns whether it changed.
export function setTokenGithub(db:Rdb,name:string,github:string|null):boolean{
 const t=db.get<{scope:string,github:string|null}>('token',{name,revoked_at:null});
 if(!t)throw Error(`No token ${name}`);
 if(read(t.scope)==='operator')throw Error(`${name} is an operator token: only a lead or advisor token has a GitHub login`);
 if(github!==null)githubLogin(github);
 if(t.github===github)return false;
 db.update('token',{name},{github});
 return true;
}
// How a token's messages record their sender (rooms.ts): its scope, and a lead's or an advisor's GitHub login.
// null when no token has that name (any more).
export function tokenSender(db:Rdb,name:string):{scope:TokenScope,github:string|null}|null{
 const t=db.get<{scope:string,github:string|null}>('token',{name,revoked_at:null});
 if(!t)return null;
 const scope=read(t.scope);
 return {scope,github:scope==='operator'?null:t.github};
}
// Revoking frees the name for a new token.
export const revokeToken=(db:Rdb,name:string)=>db.delete('token',{name})>0;
export function tokenScope(db:Rdb,name:string):TokenScope{
 return read(db.get<{scope:string}>('token',{name})?.scope);
}
export function tokenName(db:Rdb,token:string):string|null{
 if(typeof token!=='string'||!token.startsWith('kht_')||token.length>256)return null;
 return db.get<{name:string}>('token',{hash:hashToken(token),revoked_at:null})?.name??null;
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
 return store.write(emit=>{const ok=store.db.insert('mute',{who:name,at:store.now()},{or:'ignore'}).changes>0;if(ok)emit('mute.added',name,by?{by}:{});return name});
}
export function unmute(store:Store,who:string,by?:By){
 const name=who.replace(/^@/,'');
 return store.write(emit=>{const ok=store.db.delete('mute',{who:ci(name)})>0;if(ok)emit('mute.removed',name,by?{by}:{});return ok});
}
