import type {Database} from 'bun:sqlite';
import {createPrivateKey,createPublicKey,generateKeyPairSync,type KeyObject} from 'node:crypto';
import {chmodSync,existsSync,readFileSync,rmSync,writeFileSync,statSync} from 'node:fs';
import {hostname} from 'node:os';
import {join} from 'node:path';

// Pairing: this node's ed25519 key and the GitHub account the hub bound it to, by the GitHub device
// flow over HTTP /pair. The node runs in a container with no system keychain, so the private key is
// a file in the state directory, readable by the contributor alone (0600). The `device` row records
// the public key, the approval, the login and the hub.
export const DEFAULT_HUB='https://hub.rayforcedb.com';
export const GITHUB_DEVICE='https://github.com/login/device';
const MOVED:Record<string,string>={'https://kinetic.rayforcedb.com':DEFAULT_HUB};
export const KEY_FILE='node.key';
export class Refused extends Error{constructor(readonly reason:string){super(`The hub did not accept this GitHub account (${reason}).`);this.name='Refused'}}
export class HubMismatch extends Error{constructor(readonly paired:string,readonly requested:string){super(`This computer is paired with ${paired}. Run kinetic reset to pair with ${requested} instead.`);this.name='HubMismatch'}}

// An https origin, or plain http on this machine (or the Docker host) for development.
export function checkHub(value:string):string{
 let url:URL;try{url=new URL(value)}catch{throw Error('hub')}
 const local=url.protocol==='http:'&&['localhost','127.0.0.1','[::1]','host.docker.internal','host.containers.internal'].includes(url.hostname);
 if((url.protocol!=='https:'&&!local)||url.username||url.password||url.origin!==value.replace(/\/$/,''))throw Error('hub');
 return url.origin;
}
const TABLE='CREATE TABLE IF NOT EXISTS device(id INTEGER PRIMARY KEY CHECK(id=1),account TEXT NOT NULL,publicKey TEXT NOT NULL,approved INTEGER NOT NULL,login TEXT,hub TEXT)';
function init(db:Database){
 db.run(TABLE);
 for(const col of ['login','hub'])if(!db.query("SELECT 1 FROM pragma_table_info('device') WHERE name=?").get(col))db.run(`ALTER TABLE device ADD COLUMN ${col} TEXT`);
}
export type Device={account:string,publicKey:string,approved:boolean,login:string|null,hub:string|null};
export function device(db:Database):Device|null{
 init(db);
 const r=db.query('SELECT account,publicKey,approved,login,hub FROM device').get() as {account:string,publicKey:string,approved:number,login:string|null,hub:string|null}|null;
 return r?{...r,approved:!!r.approved}:null;
}
export const paired=(db:Database)=>!!device(db)?.approved;
export const login=(db:Database)=>device(db)?.login??undefined;
/** The hub: the one the key was registered with, otherwise KINETIC_HUB, otherwise the default. */
export function hub(db:Database,requested:string|undefined=process.env.KINETIC_HUB):string{
 const wanted=requested?checkHub(requested):undefined,d=device(db);
 const stored=d?(d.hub&&MOVED[d.hub])||d.hub||DEFAULT_HUB:null;
 if(stored&&wanted&&stored!==wanted)throw new HubMismatch(stored,wanted);
 return stored??wanted??DEFAULT_HUB;
}
export const busUrl=(origin:string)=>origin.replace(/^http/,'ws')+'/bus/v1';
const spki=(k:KeyObject)=>createPublicKey(k).export({format:'der',type:'spki'}).toString('base64');
/** The private key in the state directory, or null when it is missing or unreadable. */
export function readKey(dir:string):KeyObject|null{
 const file=join(dir,KEY_FILE);
 if(!existsSync(file))return null;
 if(statSync(file).mode&0o077)chmodSync(file,0o600);
 try{return createPrivateKey(readFileSync(file,'utf8'))}catch{return null}
}
/** The paired key, checked against the device row. Throws 'key' when it is gone or does not match. */
export function deviceKey(db:Database,dir:string):{publicKey:string,key:KeyObject}{
 const d=device(db),key=readKey(dir);
 if(!d?.approved)throw Error('unpaired');
 if(!key||spki(key)!==d.publicKey)throw Error('key');
 return {publicKey:d.publicKey,key};
}

export type Post=(path:string,data:object,signal?:AbortSignal)=>Promise<any>;
/** POST JSON to the hub's pairing endpoints. Any failure is Error('pair') or Error('offline'). */
export function poster(origin:string,fetcher:typeof fetch=fetch):Post{
 return async(path,data,cancel)=>{
  const timeout=AbortSignal.timeout(15000),signal=cancel?AbortSignal.any([cancel,timeout]):timeout;
  let r:Response;
  try{r=await fetcher(origin+path,{method:'POST',redirect:'error',headers:{'content-type':'application/json'},body:JSON.stringify(data),signal})}
  catch{throw Error('offline')}
  if(!r.ok){await r.body?.cancel();throw Error('pair')}
  const text=await r.text();if(text.length>65536)throw Error('pair');
  try{return JSON.parse(text)}catch{throw Error('pair')}
 };
}
export type PairIO={post:Post,say:(s:string)=>void,wait:()=>Promise<void>,origin:string};
/**
 * Pairs this node: makes a key if there is none (or an unpaired one does not match), asks the hub
 * for a GitHub device code and waits for the approval. A paired node is left as it is.
 */
export async function pair(db:Database,dir:string,io:PairIO){
 init(db);
 let d=device(db);
 if(d?.approved){if(readKey(dir)&&spki(readKey(dir)!)===d.publicKey)return;throw Error('key')}
 let key=readKey(dir);
 if(!d||!key||spki(key)!==d.publicKey){
  const pairKey=generateKeyPairSync('ed25519');key=pairKey.privateKey;
  writeFileSync(join(dir,KEY_FILE),key.export({format:'pem',type:'pkcs8'}).toString(),{mode:0o600});chmodSync(join(dir,KEY_FILE),0o600);
  db.run('INSERT OR REPLACE INTO device(id,account,publicKey,approved,hub) VALUES(1,?,?,0,?)',[crypto.randomUUID(),spki(key),io.origin]);
  d=device(db)!;
 }
 const publicKey=d.publicKey;
 const {code,method,verify}=await io.post('/pair/request',{publicKey,name:hostname().replace(/[^a-zA-Z0-9.-]/g,'-').slice(0,40)||'node'});
 if(typeof code!=='string'||!/^[A-Z0-9-]{6,24}$/.test(code))throw Error('pair');
 // Only GitHub's own device page is ever named, whatever the hub sends.
 if(method==='github'&&verify===GITHUB_DEVICE)io.say(`Sign in with GitHub at ${GITHUB_DEVICE} · ${code}`);
 else io.say(`Ask the hub operator to approve this code · ${code}`);
 // GitHub device codes last 15 minutes.
 for(let i=0;i<300;i++){
  await io.wait();const {state,login,reason}=await io.post('/pair/status',{publicKey,code});
  if(state==='approved'){
   db.run('UPDATE device SET approved=1,login=? WHERE publicKey=?',[typeof login==='string'&&/^[A-Za-z0-9-]{1,39}$/.test(login)?login:null,publicKey]);return;
  }
  if(state==='refused')throw new Refused(typeof reason==='string'?reason.replace(/[^a-z-]/g,'').slice(0,40)||'policy':'policy');
  if(state!=='pending')break;
 }
 throw Error('pair');
}
/** Forgets the key and the pairing. Task history and settings stay. */
export function reset(db:Database,dir:string):'none'|'reset'{
 init(db);
 const had=!!device(db)||existsSync(join(dir,KEY_FILE));
 db.run('DELETE FROM device');rmSync(join(dir,KEY_FILE),{force:true});
 return had?'reset':'none';
}
