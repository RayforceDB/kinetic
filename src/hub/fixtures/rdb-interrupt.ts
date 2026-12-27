// A process for rdb-recovery.test.ts: opens the database in argv[2], checkpointing every argv[3]
// transactions, runs the plan's transactions after the counter it finds and exits. The plan (argv[5],
// JSON) is one list of steps per transaction: ['e', i, day] puts event i on that day after 2026-12-10,
// ['u', i] changes event i, ['d', i] removes it; each also sets the counter to its number. A rename
// (argv[4], 'FROM>TO@N:before' or ':after', file names, FROM * for any, '-' for none) kills the process
// at the Nth such rename, before or after making it: an interruption at a chosen point of putting a day
// of the history in place, or of opening.
import fs from 'node:fs';
import {basename} from 'node:path';
import {mock} from 'bun:test';

const [dir,every,at,planText]=process.argv.slice(2) as [string,string,string,string];
const m=at.match(/^(.+)>(.+)@(\d+):(before|after)$/);
if(at!=='-'&&!m)throw new Error('Invalid rename: '+at);
let seen=0;
const rename=fs.renameSync;
mock.module('node:fs',()=>({...fs,renameSync(from:fs.PathLike,to:fs.PathLike){
 const hit=m&&(m[1]==='*'||basename(String(from))===m[1])&&basename(String(to))===m[2]&&++seen===Number(m[3]);
 if(hit&&m[4]==='before')process.kill(process.pid,'SIGKILL');
 rename(from,to);
 if(hit)process.kill(process.pid,'SIGKILL');
}}));
const {Rdb}=await import('../rdb');

type Step=['e',number,number]|['u',number]|['d',number];
const plan=JSON.parse(planText) as Step[][];
const day=86_400_000,t0=Date.UTC(2026,11,10);
const db=new Rdb({dir,checkpointEvery:Number(every)});
let i=Number(db.get('mute',{who:'counter'})?.at??0);
while(i<plan.length){
 i++;
 db.tx(()=>{
  for(const s of plan[i-1]!){
   if(s[0]==='e')db.insert('event',{ts:t0+s[2]*day+s[1],type:'t',subject:String(s[1]),data:JSON.stringify({i:s[1]}),public:0});
   else if(s[0]==='u')db.update('event',{subject:String(s[1])},{data:JSON.stringify({i:s[1],changed:true})});
   else db.delete('event',{subject:String(s[1])});
  }
  db.upsert('mute',{who:'counter',at:i});
 });
 db.maybeCheckpoint();
 process.stdout.write(i+'\n');
}
db.close();
