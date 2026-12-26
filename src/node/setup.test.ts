import {test,expect} from 'bun:test';
import {Rdb} from './rdb';
import {Setup,needed,type SetupIO} from './setup';
import {renderSetup} from './setup-view';
import {remaining,explain} from './first-run';
import {readSettings} from './settings';
import {projectScope} from './project-scope';
import {readLimits} from './limits';
import {readAgents,setAgent} from './agents';
import {styles} from './theme';
import {decode,type Key} from './keys';
import type {AgentName,AuthState} from './harness';

const SGR=/\x1b\[[0-9;]*m/g;
const plain=(f:string)=>f.split('\n').map(l=>l.replace(SGR,''));
const S=styles('truecolor');
// Injected IO: each agent's sign-in states in turn (the last one stays); what was installed and signed in.
function harness(o:{status?:Partial<Record<AgentName,AuthState[]>>,pairOk?:boolean,installOk?:boolean,projects?:string[]}={}){
 const db=new Rdb();
 const states:Record<string,AuthState[]>={claude:['signed-out'],codex:['missing'],gemini:['signed-out'],opencode:['signed-out'],...o.status};
 const installs:string[]=[],logins:string[]=[],keys:string[]=[];
 const io:SetupIO={
  status:async n=>{const q=states[n]!;return q.length>1?q.shift()!:q[0]!},
  install:async n=>{installs.push(n);return o.installOk!==false},
  version:async()=>'1.0.0',
  login:async n=>{logins.push(n);return true},
  apiKey:async(n,k)=>{if(k.length<20)throw Error('That does not look like a Gemini API key');keys.push(k);states[n]=['ready']},
  pair:async say=>{
   say('Sign in with GitHub at https://github.com/login/device · ABCD-1234');
   if(o.pairOk===false)throw Error('pair');
   db.insert('device',{id:1,account:'a',publicKey:'k',approved:1,login:'octocat',hub:'https://hub'});
  },
  projects:async()=>(o.projects??['RayforceDB/rayforce','RayforceDB/kinetic','octo/demo']).map(repo=>({repo,open:2})),
 };
 return {db,io,installs,logins,keys};
}
async function drive(s:Setup,keys:(Key|string)[]){
 for(const k of keys){for(const x of typeof k==='string'?decode(k):[k])s.key(x);await s.settle()}
}
const screen=(s:Setup,w=100,h=32)=>plain(renderSetup(s.state,w,h,S)).join('\n');

test('a first run: GitHub, two agents (one installed, one signed in here), projects ticked, limits, background',async()=>{
 const t=harness({status:{claude:['signed-out','ready'],codex:['missing','signed-out','ready']}});
 expect(remaining(t.db)).toEqual(['github','agent','projects','limits','start']);
 const s=new Setup(t.db,t.io,{hub:'https://hub.example'});await s.settle();
 expect(screen(s)).toContain('K I N E T I C');
 expect(screen(s)).toContain('Begin');
 await drive(s,['\r']);expect(s.state.screen).toBe('github');
 await drive(s,['\r']);
 // Approved: straight on to the agents.
 expect(s.state.screen).toBe('agents');expect(s.state.github.login).toBe('octocat');
 // Claude: Space signs it in. Right, Space: Codex is installed, then signed in.
 await drive(s,[' ','\x1b[C',' ']);
 expect(t.logins).toEqual(['claude','codex']);expect(t.installs).toEqual(['codex']);
 expect(s.state.agents.cards.filter(c=>c.on).map(c=>c.name)).toEqual(['claude','codex']);
 const cards=screen(s,120,40);
 for(const x of ['Claude Code','Codex','Gemini CLI','OpenCode','✓ signed in','not signed in','At once'])expect(cards).toContain(x);
 // At once: down, + twice; continue.
 await drive(s,['\x1b[B','\x1b[B','\x1b[B','+','+','\x1b[B','\r']);
 expect(readSettings(t.db)).toMatchObject({enabled:true,agents:3});
 expect(s.state.screen).toBe('projects');
 // Filter to "kin", tick it, filter "octo/new", add it, Enter.
 await drive(s,['kin',' ','\x15','octo/new','\r','\r']);
 expect(projectScope(t.db)).toEqual({mode:'list',repos:['octo/new','RayforceDB/kinetic']});
 expect(s.state.screen).toBe('limits');
 await drive(s,['25:00-01:00','\r']);
 expect(s.state.limits.error).toContain('22:00-07:00');
 await drive(s,['\x15','22:00-07:00','\x1b[B','20','\r']);
 expect(readLimits(t.db)).toEqual({hours:{start:1320,end:420},daily:20});
 expect(s.state.screen).toBe('start');
 expect(screen(s)).toContain('RECOMMENDED');
 await drive(s,['\r']);
 expect(await s.result).toBe('background');
 expect(remaining(t.db)).toEqual([]);
 expect(readAgents(t.db).filter(a=>a.enabled).map(a=>a.name)).toEqual(['claude','codex']);
});

test('on an agent\'s card, + and - give it a limit of its own and A shares the node\'s again; Continue saves them',async()=>{
 const t=harness({status:{claude:['ready'],codex:['ready']}});
 const s=new Setup(t.db,t.io,{hub:'https://hub.example'});await s.settle();
 await drive(s,['\r','\r']);expect(s.state.screen).toBe('agents');
 await drive(s,[' ','\x1b[C',' ']);
 const card=(n:AgentName)=>s.state.agents.cards.find(c=>c.name===n)!;
 expect(screen(s,120,40)).toContain('at once shared');
 // Codex: + twice from the node's 1: its own 3, and the node's rises with it; - twice: 1, the node's stays.
 await drive(s,['+','+']);
 expect([card('codex').atOnce,s.state.agents.atOnce]).toEqual([3,3]);
 await drive(s,['-','-']);
 expect([card('codex').atOnce,s.state.agents.atOnce]).toEqual([1,3]);
 expect(screen(s,120,40)).toContain('at once 1');
 // Claude: + gives it the node's and one more (4, the node's too); A shares the node's again.
 await drive(s,['\x1b[D','+']);
 expect([card('claude').atOnce,s.state.agents.atOnce]).toEqual([4,4]);
 // The node's down to 2 below Claude's own 4 (Tab to At once and back): - counts from the 2 it may run, the node's stays.
 await drive(s,['\t','\t','\t','\t','-','-']);
 expect([card('claude').atOnce,s.state.agents.atOnce]).toEqual([4,2]);
 expect(screen(s,120,40)).toContain('at once 2');
 await drive(s,['\x1b[Z','\x1b[Z','\x1b[Z','\x1b[Z','-']);
 expect([card('claude').atOnce,s.state.agents.atOnce]).toEqual([1,2]);
 await drive(s,['a']);
 expect(card('claude').atOnce).toBe(null);
 // Tab to Continue.
 await drive(s,['\t','\t','\t','\t','\t','\r']);
 expect(s.state.screen).toBe('projects');
 expect(readSettings(t.db).agents).toBe(2);
 expect(readAgents(t.db).filter(a=>a.enabled).map(a=>[a.name,a.atOnce])).toEqual([['claude',null],['codex',1]]);
});

test('the device code is shown large while waiting, and a refused sign-in can be tried again',async()=>{
 const t=harness({pairOk:false});
 let release!:()=>void;const gate=new Promise<void>(r=>release=r);
 const pairFail=t.io.pair;
 t.io.pair=async say=>{say('Sign in with GitHub at https://github.com/login/device · ABCD-1234');await gate;return pairFail(()=>{})};
 const s=new Setup(t.db,t.io,{hub:'https://hub.example'});
 s.key({name:'enter'});s.key({name:'enter'});await Bun.sleep(5);
 const waiting=screen(s);
 expect(waiting).toContain('https://github.com/login/device');
 expect(waiting).toContain('ABCD-1234');
 expect(waiting).toContain('▀'); // the block font
 expect(waiting).toContain('Waiting for you to approve it');
 release();await s.settle();
 expect(s.state.github.phase).toBe('error');
 expect(screen(s)).toContain('the code expired or was not approved');
 expect(screen(s)).toContain('Try again');
 s.key({name:'char',ch:'q'});expect(await s.result).toBe('stopped');
});

test('resuming: answered steps stand; an agent that signed out sends you to the agents step',async()=>{
 const t=harness({status:{claude:['ready'],codex:['signed-out']}});
 const s1=new Setup(t.db,t.io,{hub:'h'});
 await drive(s1,['\r','\r',' ','\x1b[C',' ','\x1b[B','\x1b[B','\x1b[B','\x1b[B','\r','\r','\r','\r']);
 // codex signed out during setup: only Claude is on.
 expect(readAgents(t.db).filter(a=>a.enabled).map(a=>a.name)).toEqual(['claude']);
 expect(await s1.result).toBe('background');
 expect(await needed(t.db,t.io.status)).toBe(false);
 // Later Claude's login expires.
 const u=harness({status:{claude:['signed-out']}});
 const s2=new Setup(t.db,{...t.io,status:u.io.status},{hub:'h'});await s2.settle();
 expect(await needed(t.db,u.io.status)).toBe(true);
 expect(screen(s2)).toContain('Continue where you left off');
 s2.key({name:'enter'});
 expect(s2.state.screen).toBe('agents');
 expect(s2.state.agents.cards[0]!.on).toBe(false);
 expect(s2.state.agents.cards[0]!.note).toContain('signed out');
 // Nothing on: continuing says what to do.
 await drive(s2,['\x1b[B','\x1b[B','\x1b[B','\x1b[B','\x1b[B','\r']);
 expect(s2.state.toast?.text).toContain('Turn on at least one agent');
});

test('Gemini signs in with an API key typed in the setup; Esc steps back; a failed install says so',async()=>{
 const t=harness({status:{gemini:['signed-out']},installOk:false});
 const s=new Setup(t.db,t.io,{hub:'h'});
 await drive(s,['\r','\r','\x1b[C',' ']);
 expect(s.state.agents.cards[1]!.note).toContain('could not install');
 await drive(s,['\x1b[C',' ']);
 expect(s.state.modal?.phase).toBe('choose');
 expect(screen(s)).toContain('with a Gemini API key');
 await drive(s,['k','short','\r']);
 expect(s.state.modal?.error).toContain('does not look like');
 await drive(s,['\x15','A'.repeat(30),'\r']);
 expect(t.keys).toEqual(['A'.repeat(30)]);
 expect(s.state.agents.cards[2]!.on).toBe(true);
 // The key is never drawn.
 expect(screen(s)).not.toContain('AAAA');
 await drive(s,['\x1b']);expect(s.state.screen).toBe('github');
});

test('every setup screen fills exactly width × height at many sizes, without controls',async()=>{
 const t=harness();
 const s=new Setup(t.db,t.io,{hub:'https://hub.example'});await s.settle();
 const shots:string[]=[];
 const each=()=>{for(const [w,h] of [[40,12],[80,24],[100,30],[160,50],[20,5]] as const){
  const f=renderSetup(s.state,w,h,S);shots.push(f);
  const lines=plain(f);expect(lines).toHaveLength(h);
  for(const l of lines)expect([...l].length).toBe(w);
  expect(f.replace(SGR,'')).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f]/);
 }};
 each();
 for(const k of ['\r','\r','\x1b[B','\x1b[B','\r'])s.key(decode(k)[0]!),await s.settle(),each();
 s.state.agents.cards[0]!.on=true;s.key({name:'enter'});await s.settle();each();
 expect(shots.length).toBeGreaterThan(20);
});

test('without a terminal, setup says what is left',()=>{
 const db=new Rdb();
 expect(explain(remaining(db))).toContain('sign in with GitHub');
 setAgent(db,'claude',{enabled:false});
});

test('snapshots: welcome, each step, the agent cards, the projects picker, at 100×30',async()=>{
 const t=harness({status:{claude:['ready'],codex:['missing']}});
 const s=new Setup(t.db,t.io,{hub:'https://hub.example'});await s.settle();
 const shot=()=>plain(renderSetup(s.state,100,30,S)).map(l=>l.trimEnd()).join('\n');
 const shots:Record<string,string>={};
 shots.welcome=shot();
 s.key({name:'enter'});shots.github=shot();
 s.state.github={phase:'waiting',code:'WDJB-MJHT',url:'https://github.com/login/device'};shots.githubCode=shot();
 s.state.github={phase:'idle'};s.key({name:'enter'});await s.settle();
 shots.agents=shot();
 await drive(s,[' ','\x1b[B','\x1b[B','\x1b[B','\x1b[B','+','\x1b[B','\r']);
 shots.projects=shot();
 await drive(s,['kin',' ']);shots.projectsFilter=shot();
 await drive(s,['\x15','\r']);shots.limits=shot();
 await drive(s,['\r']);shots.start=shot();
 for(const [k,v] of Object.entries(shots))expect(v).toMatchSnapshot(k);
});

test('the Start step offers this computer\'s network as an advanced option, off by default',async()=>{
 const t=harness({status:{claude:['ready']}});
 const chosen:string[]=[];
 const s=new Setup(t.db,t.io,{hub:'h',network:{mode:'default',set:m=>chosen.push(m)}});await s.settle();
 s.state.screen='start';
 expect(screen(s)).toContain("this computer's network: off");
 await drive(s,['n']);
 expect(screen(s)).toContain("this computer's network: on");
 expect(screen(s)).toContain('localhost');
 await drive(s,['\r']);
 expect(chosen).toEqual(['host']);
 // Without the option (a setup that may not choose it), nothing is shown.
 const u=new Setup(t.db,t.io,{hub:'h'});await u.settle();u.state.screen='start';
 expect(screen(u)).not.toContain('network');
});
