import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {setup,type UI} from './setup-node';
function fixture(){
 let saved='',approved=false,logged=false;const actions:string[]=[];
 const ui:UI={say:()=>{},open:url=>actions.push(url),wait:async()=>{},status:async name=>name==='claude'?'missing':logged?'ready':'signed-out',login:async name=>{actions.push(name);return logged=true},post:async(path,data)=>{actions.push(path);expect(Object.keys(data).sort()).toEqual(path.endsWith('request')?['name','publicKey']:['code','publicKey']);if(path.endsWith('request'))return {code:'TEST-ONLY'};if(!approved){approved=true;return {state:'pending'}}return {state:'approved'}},vault:{set:async({value}:any)=>{saved=value},get:async()=>saved} as any};
 return {ui,actions};
}
test('pairing never authorizes a provider or resets local policy',async()=>{
 using db=new Database(':memory:');const {ui,actions}=fixture();
 let prompt='';ui.say=s=>prompt=s;
 await setup(db,'pair',ui);
 expect(actions).toEqual(['/pair/request','/pair/status','/pair/status']);
 expect(prompt).toContain("operator to approve");
 const slots=()=>db.query('select slots from role_policy order by provider').values();expect(slots()).toEqual([[0],[0]]);
 await setup(db,'pair',ui);await setup(db,'pause',ui);await setup(db,'pair',ui);expect(actions.length).toBe(3);expect(slots()).toEqual([[0],[0]]);
});
test('expired device never prompts provider',async()=>{
 using db=new Database(':memory:');const {ui,actions}=fixture();ui.post=async()=>({code:'TEST-ONLY',state:'expired'});
 await expect(setup(db,'pair',ui)).rejects.toThrow('pair');expect(actions.length).toBe(0);expect(db.query('select sum(slots) from role_policy').values()).toEqual([[0]]);
});
import {pairing} from '../hub/device-pair';
import {host} from './setup-node';
test('terminal must await authenticated browser confirmation before showing paired',async()=>{
 using node=new Database(':memory:');using server=new Database(':memory:');const request=pairing(server);
 const {ui}=fixture();let code='';ui.say=s=>code=s.split(' · ').at(-1)!;
 ui.post=async(path,data)=>{const r=await request(new Request(host+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}),false);expect(r.status).toBe(200);return r.json()};
 ui.wait=async()=>{
  const form=()=>new Request(host+'/pair',{method:'POST',headers:{Origin:host},body:new URLSearchParams({code,confirm:'1'})});
  expect((await request(form(),false)).status).toBe(403);
  expect(node.query('select approved from device').values()).toEqual([[0]]);
  expect((await request(form(),true)).status).toBe(200);
 };
 await setup(node,'pair',ui);expect(node.query('select approved from device').values()).toEqual([[1]]);
});

import {generateKeyPairSync} from 'node:crypto';
const pem=()=>generateKeyPairSync('ed25519').privateKey.export({format:'pem',type:'pkcs8'}).toString();
const device=(db:Database)=>db.query('select account,publicKey,approved from device').get() as {account:string,publicKey:string,approved:number}|null;
test('a keychain that cannot read the key back leaves no device row',async()=>{
 using db=new Database(':memory:');const {ui,actions}=fixture();
 ui.vault={set:async()=>{},get:async()=>null} as any;
 await expect(setup(db,'pair',ui)).rejects.toThrow('vault');
 expect(device(db)).toBeNull();expect(actions).toEqual([]);
 ui.vault={set:async()=>{},get:async()=>{throw Error('no keychain')}} as any;
 await expect(setup(db,'pair',ui)).rejects.toThrow('vault');
 expect(device(db)).toBeNull();
});
for(const lost of ['missing','different'] as const)test(`an unapproved device whose secret is ${lost} gets a new key`,async()=>{
 using db=new Database(':memory:');const {ui,actions}=fixture();
 ui.post=async()=>({code:'TEST-ONLY',state:'expired'});
 await expect(setup(db,'pair',ui)).rejects.toThrow('pair');
 const first=device(db)!;expect(first.approved).toBe(0);
 const real=ui.vault;let swapped=lost==='missing'?null:pem();
 ui.vault={set:async(v:any)=>{swapped=undefined as any;await real.set(v)},get:async(e:any)=>swapped===undefined?real.get(e):swapped} as any;
 const keys:string[]=[];ui.post=async(path,data:any)=>{if(path.endsWith('request'))keys.push(data.publicKey);return {code:'TEST-ONLY',state:'approved'}};
 await setup(db,'pair',ui);
 const second=device(db)!;
 expect(second.publicKey).not.toBe(first.publicKey);expect(keys).toEqual([second.publicKey]);expect(second.approved).toBe(1);
 expect(actions).toEqual([]);
});
test('an approved device whose secret is gone asks for kinetic reset',async()=>{
 using db=new Database(':memory:');const {ui}=fixture();
 await setup(db,'pair',ui);const paired=device(db)!;expect(paired.approved).toBe(1);
 for(const get of [async()=>null,async()=>pem()]){
  ui.vault={set:async()=>{throw Error('must not regenerate')},get} as any;
  await expect(setup(db,'pair',ui)).rejects.toThrow('kinetic reset');
  expect(device(db)).toEqual(paired);
 }
 // An unreachable keychain is not a lost key: never suggest a reset for it.
 ui.vault={set:async()=>{},get:async()=>{throw Error('locked')}} as any;
 await expect(setup(db,'pair',ui)).rejects.toThrow('vault');
});

import {reset} from './setup-node';
import {controls} from './live';
import {configure,claimRole,finishRole} from '../shared/role-slots';
test('resume restores authorized capacity and reset forgets only the key and pairing',async()=>{
 using db=new Database(':memory:');const {ui}=fixture();let lines:string[]=[];ui.say=s=>lines.push(s);
 expect(await reset(db,{delete:async()=>true} as any)).toBe('none');
 await setup(db,'pair',ui);
 const c=controls(db);c.change('claude','a');c.change('claude','+');c.change('claude','+');c.change('claude','p');
 db.run("INSERT INTO local_access VALUES('codex',2)");
 const slots=()=>db.query('select provider,slots from role_policy order by provider').values();
 await setup(db,'pause',ui);expect(slots()).toEqual([['claude',0],['codex',0]]);
 lines=[];await setup(db,'resume',ui);expect(slots()).toEqual([['claude',3],['codex',0]]);
 expect(lines).toEqual(['Paired · local policy','claude: limit 3, held 0','codex: limit 0, held 0']);
 claimRole(db,'a'.repeat(32),'b'.repeat(64),'claude');finishRole(db,'a'.repeat(32),'b'.repeat(64),'claude','ok');
 const account=(db.query('select account from device').get() as any).account,removed:unknown[]=[];
 expect(await reset(db,{delete:async(e:unknown)=>{removed.push(e);return true}} as any)).toBe('reset');
 expect(removed).toEqual([{service:'com.rayforcedb.kinetic',name:account}]);
 expect(db.query('select * from device').get()).toBeNull();expect(slots()).toEqual([['claude',3],['codex',0]]);
 expect(db.query('select output from role_run').values()).toEqual([['ok']]);
 await setup(db,'pair',ui);
 expect(await reset(db,{delete:async()=>{throw Error('locked')}} as any)).toBe('kept');
 expect(db.query('select * from device').get()).toBeNull();
 // Resume on a database that never authorized anything changes nothing.
 using fresh=new Database(':memory:');for(const n of ['claude','codex'] as const)configure(fresh,n,0,true);
 await setup(fresh,'resume',ui);expect(fresh.query('select sum(slots) from role_policy').values()).toEqual([[0]]);
});

import {githubPairing} from '../hub/github-pair';
import {GITHUB_DEVICE,Refused} from './setup-node';
function githubNode(user:object,policy?:{minAgeDays?:number}){
 const node=new Database(':memory:'),server=new Database(':memory:');
 const fetch=(async(url:string)=>url.endsWith('/device/code')
  ?Response.json({device_code:'d',user_code:'WDJB-MJHT',expires_in:900,interval:0})
  :url.endsWith('/access_token')?Response.json({access_token:'t'}):Response.json(user)) as unknown as typeof globalThis.fetch;
 const signIn=githubPairing(server,{clientId:'Iv1.0123456789abcdef',fetch,policy});
 const {ui,actions}=fixture();const said:string[]=[];ui.say=s=>said.push(s);
 ui.post=async(path,data)=>(await signIn(new Request(host+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}))).json();
 return {node,ui,actions,said};
}
test('GitHub sign-in pairs the node, opens only GitHub, and records the login',async()=>{
 const {node,ui,actions,said}=githubNode({id:5,login:'octo-cat',type:'User',created_at:'2015-01-01T00:00:00Z'});
 await setup(node,'pair',ui);
 expect(said[0]).toBe('Sign in with GitHub at github.com/login/device · WDJB-MJHT');
 expect(actions).toEqual([GITHUB_DEVICE]);
 expect(node.query('select approved,login from device').get()).toEqual({approved:1,login:'octo-cat'});
 said.length=0;await setup(node,'status',ui);
 expect(said[0]).toBe('Paired as @octo-cat · local policy');
});
test('a refused GitHub account is reported and leaves the node unpaired',async()=>{
 const {node,ui}=githubNode({id:6,login:'new',type:'User',created_at:new Date().toISOString()},{minAgeDays:30});
 const error=await setup(node,'pair',ui).catch(e=>e);
 expect(error).toBeInstanceOf(Refused);
 expect(error.reason).toBe('account-too-new');
 expect(node.query('select approved from device').values()).toEqual([[0]]);
});
test('a hub cannot make the node open another URL',async()=>{
 using node=new Database(':memory:');const {ui,actions}=fixture();const said:string[]=[];ui.say=s=>said.push(s);
 ui.post=async path=>path==='/pair/request'?{code:'WDJB-MJHT',method:'github',verify:'https://evil.example/login'}:{state:'approved'};
 await setup(node,'pair',ui);
 expect(actions).toEqual([]);
 expect(said[0]).toContain('operator to approve');
});

import {checkHub,hub,HubMismatch,DEFAULT_HUB} from './setup-node';
test('a node uses the hub its key was paired with',async()=>{
 using db=new Database(':memory:');
 expect(hub(db,undefined)).toBe(DEFAULT_HUB);
 expect(hub(db,'https://kinetic.example.org/')).toBe('https://kinetic.example.org');
 const {ui}=fixture();ui.origin='https://kinetic.example.org';
 await setup(db,'pair',ui);
 expect(db.query('select hub from device').get()).toEqual({hub:'https://kinetic.example.org'});
 // Once paired, the stored hub wins, and a different request is an error, not a silent switch.
 expect(hub(db,undefined)).toBe('https://kinetic.example.org');
 expect(()=>hub(db,'https://other.example.org')).toThrow(HubMismatch);
 const said:string[]=[];ui.say=s=>said.push(s);await setup(db,'status',ui);
 expect(said).toContain('Hub: https://kinetic.example.org');
});
test('hubs must be https, except on this machine',()=>{
 expect(checkHub('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
 expect(checkHub('http://localhost:8080')).toBe('http://localhost:8080');
 for(const bad of ['http://kinetic.example.org','https://kinetic.example.org/path','https://user:pw@kinetic.example.org','ftp://x','kinetic.example.org',''])
  expect(()=>checkHub(bad)).toThrow('hub');
});
test('keys paired before hubs were recorded keep the default',async()=>{
 using db=new Database(':memory:');
 db.run('CREATE TABLE device(id INTEGER PRIMARY KEY CHECK(id=1),account TEXT NOT NULL,publicKey TEXT NOT NULL,approved INTEGER NOT NULL)');
 db.run("INSERT INTO device VALUES(1,'a','k',1)");
 expect(hub(db,undefined)).toBe(DEFAULT_HUB);
 expect(()=>hub(db,'https://kinetic.example.org')).toThrow(HubMismatch);
});
test('a key recorded with the public hub\'s old origin follows it to its new one',()=>{
 using db=new Database(':memory:');
 db.run('CREATE TABLE device(id INTEGER PRIMARY KEY CHECK(id=1),account TEXT NOT NULL,publicKey TEXT NOT NULL,approved INTEGER NOT NULL,hub TEXT)');
 db.run("INSERT INTO device VALUES(1,'a','k',1,'https://kinetic.rayforcedb.com')");
 expect(DEFAULT_HUB).toBe('https://hub.rayforcedb.com');
 expect(hub(db,undefined)).toBe(DEFAULT_HUB);
 expect(hub(db,'https://hub.rayforcedb.com')).toBe(DEFAULT_HUB);
});
