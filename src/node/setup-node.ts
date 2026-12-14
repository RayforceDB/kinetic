import {Database} from 'bun:sqlite';
import {configure,heldSql,type Engine} from '../shared/role-slots';
import {generateKeyPairSync,createPrivateKey,createPublicKey} from 'node:crypto';
import {hostname} from 'node:os';
import {REFUSED} from './local-model';
import {forgetKey} from './device-key';
export const DEFAULT_COORDINATOR='https://kinetic.rayforcedb.com';
const origin=DEFAULT_COORDINATOR;
const engines:Engine[]=['claude','codex'];
export const host=origin;
export const GITHUB_DEVICE='https://github.com/login/device';
// Thrown when the coordinator's policy turns down the GitHub account that signed in.
export class Refused extends Error{constructor(readonly reason:string){super(`The coordinator did not accept this GitHub account (${reason}).`);this.name='Refused'}}
// An https origin, or plain http on this machine for development.
export function checkCoordinator(value:string):string{
 let url:URL;try{url=new URL(value)}catch{throw Error('coordinator')}
 const local=url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname);
 if((url.protocol!=='https:'&&!local)||url.username||url.password||url.origin!==value.replace(/\/$/,''))throw Error('coordinator');
 return url.origin;
}
export class CoordinatorMismatch extends Error{constructor(readonly paired:string,readonly requested:string){super(`This computer is paired with ${paired}. Run kinetic reset to pair with ${requested} instead.`);this.name='CoordinatorMismatch'}}
// The coordinator this node talks to: the one its key was registered with,
// otherwise KINETIC_COORDINATOR, otherwise the default.
export function coordinator(db:Database,requested:string|undefined=process.env.KINETIC_COORDINATOR):string{
 const wanted=requested?checkCoordinator(requested):undefined;
 // A key from before coordinators were recorded was registered with the default.
 const hasDevice=db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='device'").get()!==null;
 const row=hasDevice?db.query(db.query("SELECT 1 FROM pragma_table_info('device') WHERE name='coordinator'").get()
  ?'SELECT coordinator FROM device':'SELECT NULL AS coordinator FROM device').get() as {coordinator:string|null}|null:null;
 const stored=row?row.coordinator??DEFAULT_COORDINATOR:null;
 if(stored&&wanted&&stored!==wanted)throw new CoordinatorMismatch(stored,wanted);
 return stored??wanted??DEFAULT_COORDINATOR;
}
export const RESET='The system keychain no longer holds the key of this paired computer. Run kinetic reset, then kinetic to pair again.';
export type UI={say:(s:string)=>void,open:(url:string)=>void,
 status:(n:Engine,cancel?:AbortSignal)=>Promise<string>,login:(n:Engine,cancel?:AbortSignal)=>Promise<boolean>,
 post:(path:string,data:object,signal?:AbortSignal)=>Promise<any>,wait:()=>Promise<void>,vault:Pick<typeof Bun.secrets,'get'|'set'>,
 // The coordinator a new key is registered with; defaults to DEFAULT_COORDINATOR.
 origin?:string};
const SERVICE='com.rayforcedb.kinetic';
export async function setup(db:Database,cmd:"pair"|"pause"|"resume"|"status",ui:UI){
 for(const n of engines)configure(db,n,0,true);
 db.run('CREATE TABLE IF NOT EXISTS device(id INTEGER PRIMARY KEY CHECK(id=1),account TEXT NOT NULL,publicKey TEXT NOT NULL,approved INTEGER NOT NULL)');
 // The GitHub account the coordinator bound this key to, when it pairs by GitHub sign-in.
 if(!db.query("SELECT 1 FROM pragma_table_info('device') WHERE name='login'").get())db.run('ALTER TABLE device ADD COLUMN login TEXT');
 // Which coordinator the key belongs to. Rows from before this column used the default.
 if(!db.query("SELECT 1 FROM pragma_table_info('device') WHERE name='coordinator'").get())db.run('ALTER TABLE device ADD COLUMN coordinator TEXT');
 const info=()=>db.query('select * from device').get() as {account:string,publicKey:string,approved:number,login:string|null}|null;
 let node=info();
 const show=()=>{
  ui.say(!node?.approved?'Not paired':node.login?`Paired as @${node.login} · local policy`:'Paired · local policy');
  const where=(node as {coordinator?:string|null}|null)?.coordinator;
  if(node&&where&&where!==DEFAULT_COORDINATOR)ui.say(`Coordinator: ${where}`);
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
  // Only an unpaired key may be replaced. A paired one is known to the coordinator.
  if(node.approved)throw Error(RESET);
  node=null;
 }
 if(!node){
  // The row is written only once the keychain has returned the exact key, so the two never disagree.
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const key=publicKey.export({format:'der',type:'spki'}).toString('base64');
  try{await ui.vault.set({...entry,value:privateKey.export({format:'pem',type:'pkcs8'}).toString()})}catch{throw Error('vault')}
  if(await stored()!==key)throw Error('vault');
  db.run('INSERT OR REPLACE INTO device(id,account,publicKey,approved,coordinator) VALUES(1,?,?,0,?)',[account,key,ui.origin??DEFAULT_COORDINATOR]);forgetKey();node=info()!;
 }
 if(!node.approved){
  const publicKey=node.publicKey;
  const {code,method,verify}=await ui.post('/pair/request',{publicKey,name:hostname().replace(/[^a-zA-Z0-9.-]/g,'-').slice(0,40)||'node'});
  if(typeof code!=='string'||!/^[A-Z0-9-]{6,24}$/.test(code))throw Error('pair');
  // Only GitHub's own device page is ever opened, whatever the coordinator sends.
  if(method==='github'&&verify===GITHUB_DEVICE){ui.say(`Sign in with GitHub at github.com/login/device · ${code}`);ui.open(GITHUB_DEVICE)}
  else ui.say(`Ask the coordinator operator to approve this code · ${code}`);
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
