#!/usr/bin/env bun
import {chmodSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {feed,playbook,type Feed} from './hub';
import {lead,type State} from './lead';
import {claude,type Mode} from './model';

// kinetic-lead: the hub's lead, run by Claude Code (HUB.md, A lead run by Claude Code).
const env=process.env,fail=(m:string):never=>{console.error(`kinetic-lead: ${m}`);process.exit(2)};
const url=env.KINETIC_LEAD_HUB??fail('set KINETIC_LEAD_HUB to the hub\'s address, such as https://hub.example.org');
const parsed=URL.canParse(url)?new URL(url):fail('KINETIC_LEAD_HUB is not an address');
if(parsed.protocol!=='https:'&&!['127.0.0.1','localhost','[::1]'].includes(parsed.hostname))fail('KINETIC_LEAD_HUB must be https: the token goes over it');
const token=(env.KINETIC_LEAD_TOKEN_FILE?readFileSync(env.KINETIC_LEAD_TOKEN_FILE,'utf8'):env.KINETIC_LEAD_TOKEN??fail('set KINETIC_LEAD_TOKEN_FILE to a file with a lead token (kinetic-hub token create NAME --lead)')).trim();
const mode=(env.KINETIC_LEAD_MODE??'observe') as Mode;
if(mode!=='observe'&&mode!=='act')fail('KINETIC_LEAD_MODE is observe or act');
const dir=env.KINETIC_LEAD_STATE??join(homedir(),'.kinetic-lead'),cwd=join(dir,'empty'),file=join(dir,'state.json');
mkdirSync(cwd,{recursive:true,mode:0o700});chmodSync(dir,0o700);
const log=(line:Record<string,unknown>)=>console.log(JSON.stringify({time:new Date().toISOString(),...line}));

const howHere=[
 'How you work here:',
 '- You get the hub\'s events in batches, each a turn. Deal with a batch, then end the turn: new events come by themselves, so never wait, poll or subscribe. Give wait_seconds: 0 wherever a tool takes it; an answer comes as an event.',
 '- The hub\'s tools are all you have. You act on GitHub only through them.',
 '- A batch that needs nothing from you needs no tool call and no message in a room. End a turn with one or two plain sentences on what you did and why: they go to a log, nobody is asked by them.',
 ...mode==='observe'?['- You are observing. Another lead runs this hub; what you do is noted and not carried out. Decide as if it were.']:[],
].join('\n');

const load=():State=>{try{return JSON.parse(readFileSync(file,'utf8'))}catch{return {}}};
const save=(s:State)=>{writeFileSync(`${file}.new`,JSON.stringify(s),{mode:0o600});renameSync(`${file}.new`,file)};
const {query}=await import('@anthropic-ai/claude-agent-sdk');
let bus:Feed;
const l=lead({load,save,log,
 system:async()=>`${await playbook(url,token)}\n\n${howHere}`,
 start:s=>claude({query,url,token,mode,cwd,...env.KINETIC_LEAD_MODEL?{model:env.KINETIC_LEAD_MODEL}:{},refused:(tool,input)=>log({level:'info',would:tool,input})},s),
 // Only the lead in charge speaks for the lead.
 status:s=>{if(mode==='act')void bus?.request('lead.status',s).catch(()=>{})},
});
bus=feed({url,token,since:l.since,event:l.event,caught:seq=>{l.caught(seq);l.online()},log:m=>log({level:'info',bus:m})});
log({level:'info',started:mode,hub:parsed.origin});
for(const s of ['SIGINT','SIGTERM'] as const)process.on(s,()=>{bus.stop();void l.stop().finally(()=>process.exit(0))});
