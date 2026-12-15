import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {contributing,explain,guide,lineReader,optIn,paired,remaining,setCapacity,type IO} from './first-run';
import {controls} from './live';
import {enabledRoles} from '../shared/project-policy';
import {readLimits} from './limits';
import {Refused} from './setup-node';
import {PassThrough} from 'node:stream';

// Pairs the way setup(db,'pair') leaves the database.
function pairDb(db:Database,login='octo'){
 db.run('CREATE TABLE IF NOT EXISTS device(id INTEGER PRIMARY KEY CHECK(id=1),account TEXT NOT NULL,publicKey TEXT NOT NULL,approved INTEGER NOT NULL,login TEXT,hub TEXT)');
 db.run('INSERT OR REPLACE INTO device VALUES(1,?,?,1,?,NULL)',['acct','key',login]);
}
// Scripted IO: answers in order (null closes input), everything said and asked in one transcript.
function script(db:Database,answers:(string|null)[],o:{claude?:string[],login?:boolean,pair?:'ok'|'refused'|'expired',service?:boolean|'fails'}={}){
 const lines:string[]=[],calls:string[]=[],states=[...(o.claude??['ready'])];let installed=false;
 const io:IO={
  say:s=>{lines.push(s)},
  ask:async q=>{lines.push(q.trimEnd());if(!answers.length)throw Error('unexpected question: '+q);const a=answers.shift()!;if(a!==null)lines.push('> '+a);return a},
  claude:async()=>{calls.push('claude');return states.length>1?states.shift()!:states[0]!},
  login:async()=>{calls.push('login');return o.login??true},
  pair:async say=>{
   calls.push('pair');say('Sign in with GitHub at github.com/login/device · ABCD-1234');
   if(o.pair==='refused')throw new Refused('account-age');
   if(o.pair==='expired')throw Error('pair');
   pairDb(db);
  },
  service:o.service===undefined?null:{installed:()=>installed,describe:'a systemd user service',install:()=>{
   calls.push('install');if(o.service==='fails')throw Error('systemd is not available here.');installed=true;return ['Installed ~/.config/systemd/user/kinetic.service']}},
 };
 return {io,lines,calls,text:()=>lines.join('\n')};
}

test('first run, all defaults: checks Claude, signs in, opts in, keeps limits, installs the service',async()=>{
 const db=new Database(':memory:');
 expect(remaining(db,{installed:false})).toEqual(['github','optin','limits','service']);
 const s=script(db,['','','','',''],{service:true});
 expect(await guide(db,s.io)).toBe(true);
 expect(s.calls).toEqual(['claude','pair','install']);
 expect(paired(db)).toBe(true);expect(contributing(db)).toBe(true);
 expect(controls(db).agents().find(a=>a.name==='claude')).toMatchObject({capacity:1,limit:1});
 expect(enabledRoles(db)).toEqual(['review']);
 expect(readLimits(db)).toEqual({hours:null,daily:null});
 expect(remaining(db,{installed:true})).toEqual([]);
 const t=s.text();
 for(const l of ['1/5 · Claude Code','  ✓ Claude Code is installed and signed in.','  Your code:  ABCD-1234','  ✓ Signed in as @octo.',
  '  · The review is posted on the pull request, credited to @octo.','  ✓ Opted in to reviews.','  Now: 1 review at a time, any time of day, no daily cap.',
  '  Installed ~/.config/systemd/user/kinetic.service','All set. Your computer reviews pull requests whenever the hub has work.'])expect(t).toContain(l);
 // Nothing is left, so a second run has nothing to ask.
 expect(remaining(db,{installed:true})).toEqual([]);
});

test('skipping steps leaves them for the next run, which resumes where it stopped',async()=>{
 const db=new Database(':memory:');
 // Claude is signed out and the user skips signing in; GitHub is skipped too.
 let s=script(db,['s','s','s'],{claude:['signed-out'],service:true});
 expect(await guide(db,s.io)).toBe(true);
 expect(s.calls).toEqual(['claude']);
 expect(s.text()).toContain('  Skipped · this needs Claude Code (step 1)');
 expect(s.text()).toContain('  Skipped · sign in with GitHub first (step 2)');
 expect(s.text()).toContain('Not finished yet: sign in with GitHub, opt in to reviews, choose limits, choose whether to run in the background. Run kinetic again to continue.');
 expect(remaining(db,{installed:false})).toEqual(['github','optin','limits','service']);

 // Next run: sign in to Claude (login runs, then ready), GitHub, decline opt-in, keep limits, decline service.
 s=script(db,['','','n','','n'],{claude:['signed-out','ready'],service:true});
 expect(await guide(db,s.io)).toBe(true);
 expect(s.calls).toEqual(['claude','login','claude','pair']);
 expect(remaining(db,{installed:false})).toEqual(['optin']);
 expect(s.text()).toContain('  OK. Install it later with kinetic service install.');

 // Third run: only the opt-in is asked; done steps are confirmed in one line.
 s=script(db,['y'],{service:true});
 expect(await guide(db,s.io)).toBe(true);
 expect(s.lines.filter(l=>l.startsWith('  ✓'))).toEqual(['  ✓ Claude Code is installed and signed in.','  ✓ Signed in as @octo.','  ✓ Opted in to reviews.','  ✓ 1 review at a time, any time of day, no daily cap.']);
 expect(s.text()).toContain('  Not installed · kinetic service install sets it up.');
 expect(remaining(db,{installed:false})).toEqual([]);
});

test('closing input stops at once and keeps what was done',async()=>{
 const db=new Database(':memory:');
 const s=script(db,['',null],{service:true});
 expect(await guide(db,s.io)).toBe(false);
 expect(paired(db)).toBe(true);
 expect(remaining(db,{installed:false})).toEqual(['optin','limits','service']);
});

test('Claude missing: explains how to install, checks again on Enter',async()=>{
 const db=new Database(':memory:');
 const s=script(db,['','s','s','s'],{claude:['missing','missing']});
 await guide(db,s.io);
 expect(s.calls).toEqual(['claude','claude']);
 expect(s.text()).toContain('  Install it: https://docs.claude.com/en/docs/claude-code/setup');
 expect(s.text()).toContain('  Skipped · reviews need a signed-in Claude Code');
 // No service on this system: said once, and recorded so it is not asked again.
 expect(s.text()).toContain('  No background service on this system.');
 expect(remaining(db,{installed:false})).toEqual(['github','optin','limits']);
});

test('a refused or expired sign-in is explained and left for next time',async()=>{
 for(const [pair,why] of [['refused','the hub did not accept this GitHub account (account-age)'],['expired','the code expired or was not approved']] as const){
  const db=new Database(':memory:');
  const s=script(db,['','','s'],{pair});
  await guide(db,s.io);
  expect(s.text()).toContain(`  Sign-in did not finish: ${why}.`);
  expect(paired(db)).toBe(false);
  // Opting in does not need GitHub; it was accepted.
  expect(contributing(db)).toBe(true);
 }
});

test('changing limits: validates each answer and asks again; a paused agent stays paused',async()=>{
 const db=new Database(':memory:');pairDb(db);optIn(db);
 const s=script(db,['n','0','3','7-8','22:00-07:00','lots','20','n'],{service:true});
 await guide(db,s.io);
 expect(s.text()).toContain('  Choose a number from 1 to 64');
 expect(s.text()).toContain('  Active hours must look like 22:00-07:00 (24-hour local time)');
 expect(s.text()).toContain('  Daily cap must be a whole number');
 expect(s.text()).toContain('  ✓ 3 reviews at a time, only 22:00-07:00 local time, at most 20 a day.');
 expect(controls(db).agents().find(a=>a.name==='claude')).toMatchObject({capacity:3,limit:3});
 expect(readLimits(db)).toEqual({hours:{start:1320,end:420},daily:20});
 controls(db).change('claude','p');setCapacity(db,5);
 expect(controls(db).agents().find(a=>a.name==='claude')).toMatchObject({capacity:5,limit:0});
 expect(()=>setCapacity(db,65)).toThrow();
 // kinetic setup asks answered steps again: back to any time and no cap.
 const again=script(db,['n','','any','none']);
 await guide(db,again.io,{all:true});
 expect(again.text()).toContain('  ✓ 5 reviews at a time, any time of day, no daily cap.');
 expect(readLimits(db)).toEqual({hours:null,daily:null});
});

test('a service that fails to install is explained and offered again',async()=>{
 const db=new Database(':memory:');pairDb(db);optIn(db);
 const s=script(db,['',''],{service:'fails'});
 await guide(db,s.io);
 expect(s.text()).toContain('  Could not install it: systemd is not available here.');
 expect(remaining(db,{installed:false})).toEqual(['service']);
});

test('opting in resumes a paused agent and keeps its capacity; unclear answers ask again',async()=>{
 const db=new Database(':memory:');
 const c=controls(db);c.change('claude','a');c.change('claude','+');
 expect(c.agents().find(a=>a.name==='claude')).toMatchObject({capacity:2,limit:0});
 const s=script(db,['s','maybe','y','s']);
 await guide(db,s.io);
 expect(s.text()).toContain('  Answer y (yes), n (no) or s (skip for now).');
 expect(c.agents().find(a=>a.name==='claude')).toMatchObject({capacity:2,limit:2});
 expect(enabledRoles(db)).toEqual(['review']);
});

test('explain lists what is left for a non-interactive run',()=>{
 expect(explain(['github','optin'])).toBe('Kinetic is not set up yet. Run kinetic in a terminal to finish setup:\n  · sign in with GitHub\n  · opt in to reviews\nEach step can be skipped, and kinetic picks up where it stopped.');
});

test('lineReader: one line per question, CRLF trimmed, null at end of input',async()=>{
 const input=new PassThrough(),out:string[]=[];
 const r=lineReader(input as never,{write:s=>out.push(s)});
 input.write('first\r\nsec');
 expect(await r.ask('A? ')).toBe('first');
 const second=r.ask('B? ');input.write('ond\n');
 expect(await second).toBe('second');
 const third=r.ask('C? ');input.end();
 expect(await third).toBeNull();
 expect(out).toEqual(['A? ','B? ','C? ']);
 r.close();
});
