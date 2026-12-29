import {expect,spyOn,test} from 'bun:test';
import {generateKeyPairSync} from 'node:crypto';
import {createHub,type Options} from './server';
import {Rdb} from './rdb';

// A createHub that throws returns no hub to stop, so it must leave no timer behind (#347).

const good={origin:'https://kinetic.example.test',verifier:'0'.repeat(64),github:{clientId:'Iv1.0123456789abcdef'},log:()=>{}};
const refusals:[string,Partial<Options>,string][]=[
 ['verifier',{verifier:'nope'},'Operator verifier required'],
 ['GitHub client ID',{github:{clientId:'bad id'}},'GitHub client ID required'],
];

// The real timers armed while a synchronous run() ran, and every timer cleared since. What is armed outside run(), by a
// hub another test file left running for one, is neither counted nor cleared.
function watchTimers(){
 const live=new Set<unknown>(),cleared=new Set<unknown>();
 let recording=false;
 const {setTimeout:timeout,setInterval:interval,clearTimeout:noTimeout,clearInterval:noInterval}=globalThis;
 const arm=(real:Function)=>(...a:unknown[])=>{const t=real(...a);if(recording)live.add(t);return t};
 const clear=(real:Function)=>(t:unknown)=>{cleared.add(t);live.delete(t);real(t)};
 const spies=[
  spyOn(globalThis,'setTimeout').mockImplementation(arm(timeout) as typeof setTimeout),
  spyOn(globalThis,'setInterval').mockImplementation(arm(interval) as typeof setInterval),
  spyOn(globalThis,'clearTimeout').mockImplementation(clear(noTimeout) as typeof clearTimeout),
  spyOn(globalThis,'clearInterval').mockImplementation(clear(noInterval) as typeof clearInterval),
 ];
 return {live,cleared,
  // What run() returned, and the timers it armed and did not clear itself.
  armed<T>(run:()=>T){
   const before=new Set(live);
   recording=true;
   try{const result=run();return {result,timers:[...live].filter(t=>!before.has(t))}}finally{recording=false}
  },
  // Gives the globals back and clears what run() armed, so a failing test leaves nothing for the next file.
  end(){for(const s of spies)s.mockRestore();for(const t of live)noTimeout(t as Timer)},
 };
}

for(const [name,bad,message] of refusals)test(`a createHub refused for its ${name} leaves no timer and touches no other`,async()=>{
 const watch=watchTimers();
 try{
  const {result:unrelated}=watch.armed(()=>setInterval(()=>{},60_000));
  const {result:valid,timers:validTimers}=watch.armed(()=>createHub({...good,db:new Rdb()}));
  expect(validTimers.length).toBeGreaterThan(0);

  const db=new Rdb();
  for(let i=0;i<3;i++){
   const {timers}=watch.armed(()=>expect(()=>createHub({...good,...bad,db})).toThrow(new Error(message)));
   expect(timers).toHaveLength(0);
  }
  for(const t of [unrelated,...validTimers]){expect(watch.live.has(t)).toBe(true);expect(watch.cleared.has(t)).toBe(false)}
  expect((await valid(new Request('http://127.0.0.1/healthz'),null))!.status).toBe(200);

  // The same database takes a hub with valid settings: as many timers as a fresh one, all gone once it stops.
  const {result:retried,timers}=watch.armed(()=>createHub({...good,db}));
  expect(timers).toHaveLength(validTimers.length);
  await retried.stop();
  expect(timers.filter(t=>watch.live.has(t))).toHaveLength(0);
  await valid.stop();
  expect(watch.live.has(unrelated)).toBe(true);
 }finally{watch.end()}
});

test('of several bad settings the first is named: origin, App key, verifier, GitHub client ID',()=>{
 const watch=watchTimers();
 const refused=(o:Partial<Options>)=>{try{watch.armed(()=>createHub({...good,db:new Rdb(),...o}))}catch(e){return (e as Error).message}return 'none'};
 const [verifier,client]=refusals.map(r=>r[1]);
 const privateKey=generateKeyPairSync('ec',{namedCurve:'P-256'}).privateKey.export({format:'pem',type:'pkcs8'}).toString();
 const githubApp={appId:1,privateKey};
 try{
  const appKey=refused({githubApp});
  expect(['none','origin',...refusals.map(r=>r[2])]).not.toContain(appKey);
  expect(refused({...client,...verifier,githubApp,origin:'http://x'})).toBe('origin');
  expect(refused({...client,...verifier,githubApp})).toBe(appKey);
  expect(refused({...client,...verifier})).toBe('Operator verifier required');
  expect(refused({...client})).toBe('GitHub client ID required');
 }finally{watch.end()}
});
