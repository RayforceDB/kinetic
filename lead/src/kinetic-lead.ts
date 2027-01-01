#!/usr/bin/env bun
import {createRequire} from 'node:module';
import {chmodSync,existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {feed,hubVersion,playbook,type Feed} from './hub';
import {lead,type State} from './lead';
import {claude,subscriptionEnv,type Mode} from './model';

// kinetic-lead: the hub's lead, run by Claude Code (HUB.md, A lead run by Claude Code).
//   kinetic-lead        lead (or observe)
//   kinetic-lead fresh | normal   with the lead stopped, start a new conversation with the standalone or normal playbook
//   kinetic-lead login  sign Claude Code in, on a subscription
//   kinetic-lead token  read the hub's token from standard input and keep it
//   kinetic-lead check  whether it is signed in and the hub takes the token; exit 0 when both hold
const env=process.env,fail=(m:string):never=>{console.error(`kinetic-lead: ${m}`);process.exit(2)};
const dir=env.KINETIC_LEAD_STATE??join(homedir(),'.kinetic-lead'),kept=join(dir,'token'),command=process.argv[2];
const claudeCode=(...args:string[])=>{
 // The Claude Code the SDK brings, so that the one signed in is the one that runs.
 const sdk=createRequire(createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk'));
 for(const libc of ['','-musl'])try{
  return Bun.spawnSync([sdk.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${libc}/claude`),...args],{stdio:['inherit','inherit','inherit'],env:subscriptionEnv(env) as Record<string,string>}).exitCode;
 }catch{}
 return fail('the Agent SDK brought no Claude Code for this machine');
};
if(command==='login')process.exit(claudeCode('auth','login'));
if(command==='token'){
 const given=(await Bun.stdin.text()).trim();
 if(!/^kht_[A-Za-z0-9_-]{16,200}$/.test(given))fail('that is no hub token: it begins with kht_, as kinetic-hub token create prints it');
 mkdirSync(dir,{recursive:true,mode:0o700});writeFileSync(`${kept}.new`,`${given}\n`,{mode:0o600});renameSync(`${kept}.new`,kept);
 console.error('kinetic-lead: the token is kept.');process.exit(0);
}
const change=command==='fresh'||command==='normal';
if(command!==undefined&&command!=='check'&&!change)fail(`unknown command ${command}: login, token, check, fresh, normal, or none to lead`);
const file=join(dir,'state.json');
function load():State{
 let s:State;
 try{s=JSON.parse(readFileSync(file,'utf8'))}
 catch(e){
  if(!change&&(e as NodeJS.ErrnoException).code==='ENOENT')return {};
  return fail('cannot read state.json; expected existing lead state');
 }
 if(!s||s.seq===undefined||!Number.isSafeInteger(s.seq)||s.seq<0||
    s.session!==undefined&&(typeof s.session!=='string'||!s.session.trim())||
    s.context!==undefined&&(!Number.isSafeInteger(s.context)||s.context<0)||
    s.again!==undefined&&typeof s.again!=='boolean'||
    s.standalone!==undefined&&s.standalone!==true)fail('invalid lead state in state.json');
 return s;
}
const save=(s:State)=>{writeFileSync(`${file}.new`,JSON.stringify(s),{mode:0o600});renameSync(`${file}.new`,file)};
const state=load();
if(change){
 // Change the playbook and forget the conversation together, never the replay cursor or an interrupted turn.
 const {session,context,standalone,...rest}=state;
 save(command==='fresh'?{...rest,standalone:true}:rest);
 console.error(`kinetic-lead: the next session will use the ${command==='fresh'?'standalone':'normal'} playbook.`);
 process.exit(0);
}
const standalone=state.standalone;
const url=env.KINETIC_LEAD_HUB??fail('set KINETIC_LEAD_HUB to the hub\'s address, such as https://hub.example.org');
const parsed=URL.canParse(url)?new URL(url):fail('KINETIC_LEAD_HUB is not an address');
if(parsed.protocol!=='https:'&&!['127.0.0.1','localhost','[::1]'].includes(parsed.hostname))fail('KINETIC_LEAD_HUB must be https: the token goes over it');
const token=(env.KINETIC_LEAD_TOKEN_FILE?readFileSync(env.KINETIC_LEAD_TOKEN_FILE,'utf8'):env.KINETIC_LEAD_TOKEN??(existsSync(kept)?readFileSync(kept,'utf8'):fail('no hub token: kinetic-hub token create NAME --lead | kinetic-lead token'))).trim();
if(command==='check'){
 const signed=claudeCode('auth','status')===0;
 const hub=await playbook(url,token,fetch,standalone).then(()=>'the hub takes the token',e=>`the hub: ${(e as Error).message}`);
 console.error(`kinetic-lead: ${signed?'signed in':'not signed in (kinetic-lead login)'}; ${hub}.`);
 process.exit(signed&&hub==='the hub takes the token'?0:1);
}
const mode=(env.KINETIC_LEAD_MODE??'observe') as Mode;
if(mode!=='observe'&&mode!=='act')fail('KINETIC_LEAD_MODE is observe or act');
const cwd=join(dir,'empty');
mkdirSync(cwd,{recursive:true,mode:0o700});chmodSync(dir,0o700);
const log=(line:Record<string,unknown>)=>console.log(JSON.stringify({time:new Date().toISOString(),...line}));

const howHere=[
 'How you work here:',
 '- You get the hub\'s events in batches, each a turn. Deal with a batch, then end the turn: new events come by themselves, so never wait, poll or subscribe. Give wait_seconds: 0 wherever a tool takes it; an answer comes as an event.',
 '- The hub\'s tools are all you have. You act on GitHub only through them.',
 '- A batch that needs nothing from you needs no tool call and no message in a room. End a turn with one or two plain sentences on what you did and why: they go to a log, nobody is asked by them.',
 ...mode==='observe'?['- You are observing. Another lead runs this hub; what you do is noted and not carried out. Decide as if it were.']:[],
].join('\n');

const {query}=await import('@anthropic-ai/claude-agent-sdk');
let bus:Feed;
const l=lead({load:()=>state,save,log,
 system:async()=>`${await playbook(url,token,fetch,standalone)}\n\n${howHere}`,
 version:()=>hubVersion(url,token,fetch,standalone),
 started:s=>{if(mode==='act')void bus?.request('lead.started',s).catch(()=>{})},
 start:s=>claude({query,url,token,standalone,mode,cwd,...env.KINETIC_LEAD_MODEL?{model:env.KINETIC_LEAD_MODEL}:{},refused:(tool,input)=>log({level:'info',would:tool,input})},s),
 answering:messages=>{if(mode==='act')void bus?.request('lead.turn',{messages}).catch(()=>{})},
 // Only the lead in charge speaks for the lead.
 status:s=>{if(mode==='act')void bus?.request('lead.status',s).catch(()=>{})},
});
bus=feed({url,token,since:l.since,event:l.event,caught:seq=>{l.caught(seq);l.online()},log:m=>log({level:'info',bus:m})});
log({level:'info',started:mode,hub:parsed.origin});
for(const s of ['SIGINT','SIGTERM'] as const)process.on(s,()=>{bus.stop();void l.stop().finally(()=>process.exit(0))});
