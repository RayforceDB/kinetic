import {Database} from 'bun:sqlite';
import {configure,heldSql,type Engine} from '../shared/role-slots';
import {generateKeyPairSync,createPrivateKey,createPublicKey} from 'node:crypto';
import {hostname} from 'node:os';
import {REFUSED} from './local-model';
import {forgetKey} from './device-key';
export const DEFAULT_HUB='https://hub.rayforcedb.com';
// The public hub's earlier origin, now the project site; keys recorded with it belong to DEFAULT_HUB.
const MOVED:Record<string,string>={'https://kinetic.rayforcedb.com':DEFAULT_HUB};
const origin=DEFAULT_HUB;
const engines:Engine[]=['claude','codex'];
export const host=origin;
export const GITHUB_DEVICE='https://github.com/login/device';
// Thrown when the hub's policy turns down the GitHub account that signed in.
export class Refused extends Error{constructor(readonly reason:string){super(`The hub did not accept this GitHub account (${reason}).`);this.name='Refused'}}
// An https origin, or plain http on this machine for development.
export function checkHub(value:string):string{
 let url:URL;try{url=new URL(value)}catch{throw Error('hub')}
 const local=url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname);
 if((url.protocol!=='https:'&&!local)||url.username||url.password||url.origin!==value.replace(/\/$/,''))throw Error('hub');
 return url.origin;
}
export class HubMismatch extends Error{constructor(readonly paired:string,readonly requested:string){super(`This computer is paired with ${paired}. Run kinetic reset to pair with ${requested} instead.`);this.name='HubMismatch'}}
// The hub this node talks to: the one its key was registered with,
// otherwise KINETIC_HUB, otherwise the default.
export function hub(db:Database,requested:string|undefined=process.env.KINETIC_HUB):string{
 const wanted=requested?checkHub(requested):undefined;
 // A key from before hubs were recorded was registered with the default.
 const hasDevice=db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='device'").get()!==null;
 const row=hasDevice?db.query(db.query("SELECT 1 FROM pragma_table_info('device') WHERE name='hub'").get()
  ?'SELECT hub FROM device':'SELECT NULL AS hub FROM device').get() as {hub:string|null}|null:null;
 const stored=row?(row.hub&&MOVED[row.hub])??row.hub??DEFAULT_HUB:null;
 if(stored&&wanted&&stored!==wanted)throw new HubMismatch(stored,wanted);
 return stored??wanted??DEFAULT_HUB;
}
export const RESET='The system keychain no longer holds the key of this paired computer. Run kinetic reset, then kinetic to pair again.';
export type UI={say:(s:string)=>void,open:(url:string)=>void,
 status:(n:Engine,cancel?:AbortSignal)=>Promise<string>,login:(n:Engine,cancel?:AbortSignal)=>Promise<boolean>,
 post:(path:string,data:object,signal?:AbortSignal)=>Promise<any>,wait:()=>Promise<void>,vault:Pick<typeof Bun.secrets,'get'|'set'>,
 // The hub a new key is registered with; defaults to DEFAULT_HUB.
 origin?:string};
const SERVICE='com.rayforcedb.kinetic';
export async function setup(db:Database,cmd:"pair"|"pause"|"resume"|"status",ui:UI){
 for(const n of engines)configure(db,n,0,true);
 db.run('CREATE TABLE IF NOT EXISTS device(id INTEGER PRIMARY KEY CHECK(id=1),account TEXT NOT NULL,publicKey TEXT NOT NULL,approved INTEGER NOT NULL)');
 // The GitHub account the hub bound this key to, when it pairs by GitHub sign-in.
 if(!db.query("SELECT 1 FROM pragma_table_info('device') WHERE name='login'").get())db.run('ALTER TABLE device ADD COLUMN login TEXT');
 // Which hub the key belongs to. Rows from before this column used the default.
 if(!db.query("SELECT 1 FROM pragma_table_info('device') WHERE name='hub'").get())db.run('ALTER TABLE device ADD COLUMN hub TEXT');
 const info=()=>db.query('select * from device').get() as {account:string,publicKey:string,approved:number,login:string|null}|null;
 let node=info();
 const show=()=>{
  ui.say(!node?.approved?'Not paired':node.login?`Paired as @${node.login} · local policy`:'Paired · local policy');
  const where=(node as {hub?:string|null}|null)?.hub;
  if(node&&where&&where!==DEFAULT_HUB)ui.say(`Hub: ${where}`);
  for(const row of db.query(`SELECT provider,slots,${heldSql(db)} AS held FROM role_policy p ORDER BY provider`).all() as any[])ui.say(`${row.provider}: limit ${row.slots}, held ${row.held}`);
 };
 if(cmd==='pause')db.run('UPDATE role_policy SET slots=0');
 // The inverse of pause: every authorized, supported provider gets its local capacity back.
 if(cmd==='resume'&&db.query("select 1 from sqlite_master where name='local_access'").get())
  db.run(`UPDATE role_policy SET slots=(SELECT capacity FROM local_access a WHERE a.provider=role_policy.provider) WHERE provider IN (SELECT provider FROM local_access) AND provider NOT IN (${Object.keys(REFUSED).map(()=>'?').join(',')||"''"})`,Object.keys(REFUSED));
 if(cmd!=='pair')return show();
 const account=node?.account??crypto.randomUUID();const entry={service:SERVICE,name:account};
 // The public key the keychain secret belongs to, or null if it is missing or unreadable as a key.
 // Throws 'vault' when the keychain itself cannot be read.
 const stored=async()=>{
  let saved:string|null;try{saved=await ui.vault.get(entry)}catch{throw Error('vault')}
  try{return saved?createPublicKey(createPrivateKey(saved)).export({format:'der',type:'spki'}).toString('base64'):null}catch{return null}
 };
 if(node&&await stored()!==node.publicKey){
  // Only an unpaired key may be replaced. A paired one is known to the hub.
  if(node.approved)throw Error(RESET);
  node=null;
 }
 if(!node){
  // The row is written only once the keychain has returned the exact key, so the two never disagree.
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const key=publicKey.export({format:'der',type:'spki'}).toString('base64');
  try{await ui.vault.set({...entry,value:privateKey.export({format:'pem',type:'pkcs8'}).toString()})}catch{throw Error('vault')}
  if(await stored()!==key)throw Error('vault');
  db.run('INSERT OR REPLACE INTO device(id,account,publicKey,approved,hub) VALUES(1,?,?,0,?)',[account,key,ui.origin??DEFAULT_HUB]);forgetKey();node=info()!;
 }
 if(!node.approved){
  const publicKey=node.publicKey;
  const {code,method,verify}=await ui.post('/pair/request',{publicKey,name:hostname().replace(/[^a-zA-Z0-9.-]/g,'-').slice(0,40)||'node'});
  if(typeof code!=='string'||!/^[A-Z0-9-]{6,24}$/.test(code))throw Error('pair');
  // Only GitHub's own device page is ever opened, whatever the hub sends.
  if(method==='github'&&verify===GITHUB_DEVICE){ui.say(`Sign in with GitHub at github.com/login/device · ${code}`);ui.open(GITHUB_DEVICE)}
  else ui.say(`Ask the hub operator to approve this code · ${code}`);
  // GitHub device codes last 15 minutes.
  for(let i=0;i<300;i++){
   await ui.wait();const {state,login,reason}=await ui.post('/pair/status',{publicKey,code});
   if(state==='approved'){
    db.run('UPDATE device SET approved=1,login=? WHERE publicKey=?',[typeof login==='string'&&/^[A-Za-z0-9-]{1,39}$/.test(login)?login:null,publicKey]);break;
   }
   if(state==='refused')throw new Refused(typeof reason==='string'?reason.replace(/[^a-z-]/g,'').slice(0,40)||'policy':'policy');
   if(state!=='pending')break;
  }
  node=info()!;if(!node.approved)throw Error('pair');
 }
}
// Forgets this computer's key and pairing. Task history and local limits stay.
// Call only while holding the instance lock. 'kept' means the keychain entry could not be removed.
export async function reset(db:Database,vault:Pick<typeof Bun.secrets,'delete'>):Promise<'none'|'reset'|'kept'>{
 if(!db.query("select 1 from sqlite_master where name='device'").get())return 'none';
 const node=db.query('select account from device').get() as {account:string}|null;
 if(!node)return 'none';
 let removed=true;
 try{await vault.delete({service:SERVICE,name:node.account})}catch{removed=false}
 db.run('DELETE FROM device');forgetKey();
 return removed?'reset':'kept';
}
