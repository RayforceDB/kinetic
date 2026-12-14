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
 expect(prompt).toContain("invitation link");
 const slots=()=>db.query('select slots from role_policy order by provider').values();expect(slots()).toEqual([[0],[0]]);
 await setup(db,'pair',ui);await setup(db,'pause',ui);await setup(db,'pair',ui);expect(actions.length).toBe(3);expect(slots()).toEqual([[0],[0]]);
});
test('expired device never prompts provider',async()=>{
 using db=new Database(':memory:');const {ui,actions}=fixture();ui.post=async()=>({code:'TEST-ONLY',state:'expired'});
 await expect(setup(db,'pair',ui)).rejects.toThrow('pair');expect(actions.length).toBe(0);expect(db.query('select sum(slots) from role_policy').values()).toEqual([[0]]);
});
import {pairing} from '../coordinator/device-pair';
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
