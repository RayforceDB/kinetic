import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deviceChannel,devicePin} from './device-channel';
import {exchange} from './device-client';
import {pairing} from './device-pair';
import {runtime} from './live-run';
import {setup,host,type UI} from './setup-node';
import {enqueue} from './node-dispatch';
import raw from './offline-task.json';
import {pilotTask} from './pilot-task';
test('approved node polls, runs once and recovers missing delivery after restart',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'node-e2e-')),old=process.env.PATH;
 const marker=join(dir,'launch');
 try{
  writeFileSync(join(dir,'claude'),`#!${process.execPath}\nimport {appendFileSync} from 'node:fs';await Bun.stdin.text();appendFileSync(${JSON.stringify(marker)},'x');console.log('fixture');`,{mode:0o700});
  process.env.PATH=dir;
  const open=()=>new Database(join(dir,'client.db'),{create:true});
  const server=()=>new Database(join(dir,'server.db'),{create:true});
  let db=open(),central=server(),channel=deviceChannel(central),pair=pairing(central);
  let saved='',code='',drop=true;
  const ui:UI={vault:{set:async({value})=>{saved=value},get:async()=>saved} as any,status:async()=> 'ready',login:async()=>false,open:()=>{},say:s=>{code=s.split(' · ').at(-1)!},wait:async()=>{
   expect((await pair(new Request(host+'/pair',{method:'POST',headers:{Origin:host},body:new URLSearchParams({code})}),true)).status).toBe(200);
  },post:async(path,data)=>{
   if(drop&&path==='/node/v1'&&JSON.parse((data as any).payload).body.op==='result')throw Error('delivery lost');
   const req=new Request(host+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
   const r=path==='/node/v1'?await channel(req):await pair(req,false);if(r.status!==200)throw Error('Denied');return r.json();
  }};
  await setup(db,'pair',ui);
  const key=(db.query('select publicKey from device').get() as any).publicKey;
  enqueue(central,devicePin(key),pilotTask(raw,'claude'));
  const node=runtime(db),signal=new AbortController().signal;
  node.control.change('claude','a');await exchange(db,node,ui,signal);
  expect(central.query('select available from panel_poll').values()).toEqual([[0]]);
  expect(central.query('select state from node_dispatch').values()).toEqual([['queued']]);
  node.control.change('claude','p');await expect(exchange(db,node,ui,signal)).rejects.toThrow('delivery lost');
  expect(central.query('select state from node_dispatch').values()).toEqual([['pending']]);
  db.close();central.close();drop=false;db=open();central=server();channel=deviceChannel(central);
  const second=runtime(db);second.control.change('claude','p');await exchange(db,second,ui,signal);
  expect(central.query('select state from node_dispatch').values()).toEqual([['finished']]);
  expect(readFileSync(marker,'utf8')).toBe('x');
  central.run('delete from device_pair_keys');await expect(exchange(db,second,ui,signal)).rejects.toThrow('Denied');
  db.close();central.close();
 }finally{process.env.PATH=old;rmSync(dir,{recursive:true,force:true})}
});
