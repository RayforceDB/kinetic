import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {guide,remaining,type IO} from './first-run';
import {device} from './pair';
import {readSettings} from './settings';
import {projectScope} from './project-scope';
import {readLimits} from './limits';

// Scripted answers; the transcript is what the contributor would see.
function io(answers:string[],o:{claude?:string[],pairOk?:boolean}={}){
 const out:string[]=[],claude=[...(o.claude??['ready'])];let logins=0;
 const db=new Database(':memory:');
 const x:IO={say:s=>out.push(s),ask:async q=>{out.push(q);const a=answers.shift();if(a!==undefined)out.push(`> ${a}`);return a??null},
  claude:async()=>(claude.length>1?claude.shift():claude[0]) as never,login:async()=>{logins++;return true},
  pair:async say=>{
   say('Sign in with GitHub at https://github.com/login/device · ABCD-1234');
   if(o.pairOk===false)throw Error('pair');
   device(db);db.run("INSERT INTO device(id,account,publicKey,approved,login,hub) VALUES(1,'a','k',1,'octocat','https://hub')");
  }};
 return {db,x,out,logins:()=>logins};
}

test('a first run signs in, enables the agent, chooses projects and limits, and starts in the background',async()=>{
 const t=io(['','','','2','n','octo/demo RayforceDB/rayforce','n','22:00-07:00','20',''],{claude:['signed-out','ready']});
 expect(remaining(t.db)).toEqual(['github','agent','projects','limits','start']);
 expect(await guide(t.db,t.x)).toBe('background');
 expect(t.logins()).toBe(1);
 expect(readSettings(t.db)).toMatchObject({enabled:true,agents:2,background:true});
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

test('declining the background runs in the foreground; declining the agent leaves it off',async()=>{
 const t=io(['','','','','','n']);
 expect(await guide(t.db,t.x)).toBe('foreground');
 const u=io(['','n','','','']);
 expect(await guide(u.db,u.x)).toBe('incomplete');
 expect(readSettings(u.db).enabled).toBe(false);
});

test('a failed GitHub sign-in or closed input stops early',async()=>{
 const t=io([''],{pairOk:false});
 expect(await guide(t.db,t.x)).toBe('incomplete');
 expect(t.out.join('\n')).toContain('the code expired or was not approved');
 const u=io([]);
 expect(await guide(u.db,u.x)).toBe('stopped');
});
