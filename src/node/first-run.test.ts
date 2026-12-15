import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {guide,remaining,type IO} from './first-run';
import {device} from './pair';
import {readSettings} from './settings';
import {projectScope} from './project-scope';
import {readLimits} from './limits';
import {readAgents} from './agents';
import type {AgentName} from './harness';

// Scripted answers; the transcript is what the contributor would see. status: each agent's sign-in
// states in turn (the last one stays); 'missing' until it is installed.
function io(answers:string[],o:{claude?:string[],status?:Partial<Record<AgentName,string[]>>,pairOk?:boolean,installOk?:boolean}={}){
 const out:string[]=[];let logins=0;const installs:string[]=[],signins:string[]=[];
 const states:Record<string,string[]>={claude:[...(o.claude??['ready'])],codex:['ready'],gemini:['ready'],opencode:['ready'],...o.status};
 const db=new Database(':memory:');
 const x:IO={say:s=>out.push(s),ask:async q=>{out.push(q);const a=answers.shift();if(a!==undefined)out.push(`> ${a}`);return a??null},
  status:async n=>{const q=states[n]!;return (q.length>1?q.shift():q[0]) as never},
  install:async n=>{installs.push(n);return o.installOk!==false},
  login:async n=>{logins++;signins.push(n);return true},
  pair:async say=>{
   say('Sign in with GitHub at https://github.com/login/device · ABCD-1234');
   if(o.pairOk===false)throw Error('pair');
   device(db);db.run("INSERT INTO device(id,account,publicKey,approved,login,hub) VALUES(1,'a','k',1,'octocat','https://hub')");
  }};
 return {db,x,out,logins:()=>logins,installs,signins};
}

test('a first run signs in, enables the agent, chooses projects and limits, and starts in the background',async()=>{
 // GitHub yes · agents [claude] · sign in to Claude yes · 2 at once · projects no, a list · limits no, hours, cap · background yes
 const t=io(['','','','2','n','octo/demo RayforceDB/rayforce','n','22:00-07:00','20',''],{claude:['signed-out','ready']});
 expect(remaining(t.db)).toEqual(['github','agent','projects','limits','start']);
 expect(await guide(t.db,t.x)).toBe('background');
 expect(t.logins()).toBe(1);
 expect(readSettings(t.db)).toMatchObject({enabled:true,agents:2,background:true});
 expect(readAgents(t.db).filter(a=>a.enabled).map(a=>a.name)).toEqual(['claude']);
 expect(projectScope(t.db)).toEqual({mode:'list',repos:['octo/demo','RayforceDB/rayforce']});
 expect(readLimits(t.db)).toEqual({hours:{start:1320,end:420},daily:20});
 expect(remaining(t.db)).toEqual([]);
 const text=t.out.join('\n');
 expect(text).toContain('ABCD-1234');expect(text).toContain('✓ Signed in as @octocat.');
 expect(text).toContain('every tool on');
 expect(text).not.toMatch(/Contribute reviews|opt in to reviews|choose a role/i);
 // A second run confirms every answer instead of asking.
 const before=t.out.length;
 expect(await guide(t.db,t.x)).toBe('background');
 expect(t.out.slice(before).filter(l=>l.includes('[Y/n]')||l.includes('['))).toEqual([]);
 if(process.env.KINETIC_TRANSCRIPT)console.log(t.out.join('\n'));
});

test('declining the background runs in the foreground; choosing no agent leaves Kinetic off',async()=>{
 const t=io(['','','','','','n']);
 expect(await guide(t.db,t.x)).toBe('foreground');
 const u=io(['','none','','','']);
 expect(await guide(u.db,u.x)).toBe('incomplete');
 expect(readSettings(u.db).enabled).toBe(false);
 expect(readAgents(u.db).some(a=>a.enabled)).toBe(false);
});

test('several agents: each missing one is installed and signed in; one declined stays off',async()=>{
 // GitHub · codex gemini opencode · install codex, sign in yes · gemini ready · opencode sign in: no · 3 at once · rest default
 const t=io(['','codex gemini opencode','','n','3','','','',''],{status:{codex:['missing','signed-out','ready'],gemini:['ready'],opencode:['signed-out']}});
 expect(await guide(t.db,t.x)).toBe('background');
 expect(t.installs).toEqual(['codex']);
 expect(t.signins).toEqual(['codex']);
 expect(readAgents(t.db).filter(a=>a.enabled).map(a=>a.name)).toEqual(['codex','gemini']);
 expect(readSettings(t.db)).toMatchObject({enabled:true,agents:3});
 const text=t.out.join('\n');
 for(const s of ['Claude Code','Codex','Gemini CLI','OpenCode','Installing Codex (@openai/codex)','open the link on any device','✓ Gemini CLI is signed in.',
  'OpenCode stays off until it is signed in: kinetic agents login opencode','✓ Codex, Gemini CLI · up to 3 at once.'])expect(text).toContain(s);
 // Next time the choice stands, and an expired sign-in is asked for again.
 const again=io(['n'],{status:{codex:['signed-out'],gemini:['ready']}});
 Object.assign(again,{db:t.db});
 expect(await guide(t.db,again.x)).toBe('background');
 expect(readAgents(t.db).filter(a=>a.enabled).map(a=>a.name)).toEqual(['gemini']);
 expect(again.out.join('\n')).toContain('✓ Gemini CLI · up to 3 at once.');
});

test('an unknown agent name is asked again; a failed install leaves the agent off',async()=>{
 const t=io(['','cursor','codex','','',''],{status:{codex:['missing']},installOk:false});
 expect(await guide(t.db,t.x)).toBe('incomplete');
 const text=t.out.join('\n');
 expect(text).toContain('Unknown agent cursor');
 expect(text).toContain('Could not install Codex');
 expect(readAgents(t.db).some(a=>a.enabled)).toBe(false);
});

test('a failed GitHub sign-in or closed input stops early',async()=>{
 const t=io([''],{pairOk:false});
 expect(await guide(t.db,t.x)).toBe('incomplete');
 expect(t.out.join('\n')).toContain('the code expired or was not approved');
 const u=io([]);
 expect(await guide(u.db,u.x)).toBe('stopped');
});
