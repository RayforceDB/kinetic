import {Database} from 'bun:sqlite';
import {configure,heldSql,type Engine} from './role-slots';
import {generateKeyPairSync,createPrivateKey,createPublicKey} from 'node:crypto';
import {hostname} from 'node:os';
const origin='https://kinetic.rayforcedb.com';
const engines:Engine[]=['claude','codex'];
export const host=origin;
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
 if(!node){
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  await ui.vault.set({...entry,value:privateKey.export({format:'pem',type:'pkcs8'}).toString()});
  db.run('INSERT INTO device VALUES(1,?,?,0)',[account,publicKey.export({format:'der',type:'spki'}).toString('base64')]);node=info()!;
 }
 const saved=await ui.vault.get(entry);
 if(!saved||createPublicKey(createPrivateKey(saved)).export({format:'der',type:'spki'}).toString('base64')!==node.publicKey)throw Error('vault');
 if(!node.approved){
  const publicKey=node.publicKey;
  const {code}=await ui.post('/pair/request',{publicKey,name:hostname().replace(/[^a-zA-Z0-9.-]/g,'-').slice(0,40)||'node'});
  if(typeof code!=='string'||!/^[A-Z0-9-]{6,24}$/.test(code))throw Error('pair');
  ui.say(`Confirm this computer at ${origin}/pair · ${code}`);ui.open(origin+'/pair');
  for(let i=0;i<200;i++){
   await ui.wait();const {state}=await ui.post('/pair/status',{publicKey,code});
   if(state==='approved'){db.run('UPDATE device SET approved=1 WHERE publicKey=?',[publicKey]);break}
   if(state!=='pending')break;
  }
  node=info()!;if(!node.approved)throw Error('pair');
 }
}
