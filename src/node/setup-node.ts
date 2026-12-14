import {Database} from 'bun:sqlite';
import {configure,heldSql,type Engine} from '../shared/role-slots';
import {generateKeyPairSync,createPrivateKey,createPublicKey} from 'node:crypto';
import {hostname} from 'node:os';
const origin='https://kinetic.rayforcedb.com';
const engines:Engine[]=['claude','codex'];
export const host=origin;
export const RESET='The system keychain no longer holds the key of this paired computer. Run kinetic reset, then kinetic to pair again.';
export type UI={say:(s:string)=>void,open:(url:string)=>void,
 status:(n:Engine,cancel?:AbortSignal)=>Promise<string>,login:(n:Engine,cancel?:AbortSignal)=>Promise<boolean>,
 post:(path:string,data:object)=>Promise<any>,wait:()=>Promise<void>,vault:Pick<typeof Bun.secrets,'get'|'set'>};
export async function setup(db:Database,cmd:"pair"|"pause"|"status",ui:UI){
 for(const n of engines)configure(db,n,0,true);
 db.run('CREATE TABLE IF NOT EXISTS device(id INTEGER PRIMARY KEY CHECK(id=1),account TEXT NOT NULL,publicKey TEXT NOT NULL,approved INTEGER NOT NULL)');
 const info=()=>db.query('select * from device').get() as {account:string,publicKey:string,approved:number}|null;
 let node=info();
 const show=()=>{
  ui.say(node?.approved?'Paired · local policy':'Not paired');
  for(const row of db.query(`SELECT provider,slots,${heldSql(db)} AS held FROM role_policy p ORDER BY provider`).all() as any[])ui.say(`${row.provider}: limit ${row.slots}, held ${row.held}`);
 };
 if(cmd==='pause')db.run('UPDATE role_policy SET slots=0');
 if(cmd==='status'||cmd==='pause')return show();
 const account=node?.account??crypto.randomUUID();const entry={service:'com.rayforcedb.kinetic',name:account};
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
  db.run('INSERT OR REPLACE INTO device VALUES(1,?,?,0)',[account,key]);node=info()!;
 }
 if(!node.approved){
  const publicKey=node.publicKey;
  const {code}=await ui.post('/pair/request',{publicKey,name:hostname().replace(/[^a-zA-Z0-9.-]/g,'-').slice(0,40)||'node'});
  if(typeof code!=='string'||!/^[A-Z0-9-]{6,24}$/.test(code))throw Error('pair');
  ui.say(`Enter this code in your Kinetic invitation link · ${code}`);
  for(let i=0;i<200;i++){
   await ui.wait();const {state}=await ui.post('/pair/status',{publicKey,code});
   if(state==='approved'){db.run('UPDATE device SET approved=1 WHERE publicKey=?',[publicKey]);break}
   if(state!=='pending')break;
  }
  node=info()!;if(!node.approved)throw Error('pair');
 }
}
