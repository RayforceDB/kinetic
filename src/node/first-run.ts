import type {Database} from 'bun:sqlite';
import {controls} from './live';
import {enabledRoles,toggleRole} from '../shared/project-policy';
import {formatHours,parseDaily,parseHours,readLimits,setDaily,setHours} from './limits';
import {Refused,RESET} from './setup-node';
import {NodeError} from './node-error';

// The guided first run: plain-language steps before the dashboard. Progress is the node's own
// state (paired, opted in), plus a row per optional step once answered, so rerunning kinetic
// picks up where the last run stopped. "s" skips a step for now; it is offered again next time.
export type Step='github'|'optin'|'limits'|'service';
export type IO={
 say:(line:string)=>void,
 // One line of input without its newline; null when input has closed.
 ask:(question:string)=>Promise<string|null>,
 claude:()=>Promise<string>, // providers.Status: missing, signed-out, ready or unknown
 login:()=>Promise<boolean>, // runs `claude auth login` in this terminal
 pair:(say:(s:string)=>void)=>Promise<void>, // setup(db,'pair') with its messages
 // null where no background service is available.
 service:{installed:()=>boolean,install:()=>string[],describe:string}|null,
};
const TABLE='CREATE TABLE IF NOT EXISTS node_setup(step TEXT PRIMARY KEY,at INTEGER NOT NULL)';
const has=(db:Database,table:string)=>!!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
export const paired=(db:Database)=>has(db,'device')&&!!db.query('SELECT 1 FROM device WHERE approved=1').get();
export function login(db:Database):string|undefined{
 if(!paired(db)||!db.query("SELECT 1 FROM pragma_table_info('device') WHERE name='login'").get())return;
 return (db.query('SELECT login FROM device WHERE approved=1').get() as {login:string|null}).login??undefined;
}
const capacity=(db:Database)=>has(db,'local_access')?(db.query("SELECT capacity FROM local_access WHERE provider='claude'").get() as {capacity:number}|null)?.capacity??null:null;
// Claude is authorized here and reviews are opted in.
export const contributing=(db:Database)=>capacity(db)!==null&&enabledRoles(db).includes('review');
const answered=(db:Database,step:Step)=>has(db,'node_setup')&&!!db.query('SELECT 1 FROM node_setup WHERE step=?').get(step);
const answer=(db:Database,step:Step)=>{db.run(TABLE);db.run('INSERT OR REPLACE INTO node_setup VALUES(?,?)',[step,Date.now()])};

/** Steps still to do. `service` is undefined where no background service exists. */
export function remaining(db:Database,service?:{installed:boolean}):Step[]{
 const out:Step[]=[];
 if(!paired(db))out.push('github');
 if(!contributing(db))out.push('optin');
 if(!answered(db,'limits'))out.push('limits');
 if(service&&!service.installed&&!answered(db,'service'))out.push('service');
 return out;
}
const TODO:Record<Step,string>={github:'sign in with GitHub',optin:'opt in to reviews',limits:'choose limits',service:'choose whether to run in the background'};
/** What a non-interactive run prints instead of asking. */
export function explain(steps:Step[]):string{
 return ['Kinetic is not set up yet. Run kinetic in a terminal to finish setup:',...steps.map(s=>`  · ${TODO[s]}`),
  'Each step can be skipped, and kinetic picks up where it stopped.'].join('\n');
}

// Opts in: authorizes Claude here with its capacity (1 the first time) and turns reviews on.
export function optIn(db:Database){
 const c=controls(db);
 if(capacity(db)===null)c.change('claude','a');
 if(c.agents().find(a=>a.name==='claude')!.limit===0)c.change('claude','p');
 if(!enabledRoles(db).includes('review'))toggleRole(db,'review');
}
// Sets how many tasks run at once. A paused agent stays paused.
export function setCapacity(db:Database,n:number){
 if(!Number.isInteger(n)||n<1||n>64)throw Error('Choose a number from 1 to 64');
 db.transaction(()=>{
  db.run("UPDATE local_access SET capacity=? WHERE provider='claude'",[n]);
  db.run("UPDATE role_policy SET slots=? WHERE provider='claude' AND slots>0",[n]);
 }).immediate();
}

const why=(e:unknown)=>{
 const m=String((e as Error)?.message??e);
 if(e instanceof Refused)return `the hub did not accept this GitHub account (${e.reason})`;
 if(e instanceof NodeError)return e.kind==='offline'?'cannot reach the hub · check your connection':m;
 return m==='pair'?'the code expired or was not approved':m==='vault'?'could not use the system keychain · check that it is unlocked':m===RESET?RESET:m;
};
type Reply='yes'|'no'|'skip'|'quit';
/** Runs the steps in order. Answered optional steps are confirmed, not asked, unless `all` (kinetic setup).
 * Returns false when input closed before the end. */
export async function guide(db:Database,io:IO,{all=false}={}):Promise<boolean>{
 const {say}=io;
 // Enter takes the default; y/n/s answer; anything else asks again.
 async function yes(q:string,dflt:'yes'|'no'='yes'):Promise<Reply>{
  for(;;){
   const a=await io.ask(`  ${q} ${dflt==='yes'?'[Y/n/s]':'[y/N/s]'} `);
   if(a===null)return 'quit';
   const t=a.trim().toLowerCase();
   if(!t)return dflt;
   if(['y','yes'].includes(t))return 'yes';
   if(['n','no'].includes(t))return 'no';
   if(['s','skip'].includes(t))return 'skip';
   say('  Answer y (yes), n (no) or s (skip for now).');
  }
 }
 // Asks until `parse` accepts the answer; Enter keeps `dflt`. null when input closed.
 async function value<T>(q:string,dflt:string,parse:(t:string)=>T):Promise<{v:T}|null>{
  for(;;){
   const a=await io.ask(`  ${q} [${dflt}] `);if(a===null)return null;
   try{return {v:parse(a.trim()||dflt)}}catch(e){say(`  ${(e as Error).message}`)}
  }
 }
 const later=(what:string)=>say(`  Skipped · ${what}`);
 const head=(n:number,title:string)=>{say('');say(`${n}/5 · ${title}`)};

 say('Welcome to Kinetic. Your computer will review public pull requests with your own Claude,');
 say('and every review is credited to you on GitHub. Five short steps:');
 say('Enter accepts the answer in capitals, s skips a step for now, Ctrl-C stops.');
 say('Run kinetic again at any time to pick up where you left off.');

 head(1,'Claude Code');
 let claude=await io.claude();
 while(claude!=='ready'){
  let r:Reply;
  if(claude==='missing'){
   say('  Kinetic runs reviews through your own Claude Code CLI, and it is not installed.');
   say('  Install it: https://docs.claude.com/en/docs/claude-code/setup');
   const a=await io.ask('  Press Enter once it is installed, or s to skip: ');
   r=a===null?'quit':['s','skip'].includes(a.trim().toLowerCase())?'skip':'yes';
  }else{
   say(claude==='signed-out'?'  Claude Code is installed but not signed in.':'  Could not confirm that Claude Code is signed in (claude auth status failed).');
   r=await yes('Sign in now?');
   if(r==='yes'){say('  Starting claude auth login…');await io.login()}
  }
  if(r==='quit')return false;
  if(r!=='yes'){later('reviews need a signed-in Claude Code');break}
  claude=await io.claude();
 }
 if(claude==='ready')say('  ✓ Claude Code is installed and signed in.');

 head(2,'Sign in with GitHub');
 if(!paired(db)){
  say('  Kinetic credits every review to your GitHub account. Nothing else is shared.');
  const r=await yes('Sign in with GitHub now?');
  if(r==='quit')return false;
  if(r!=='yes')later('you can sign in next time');
  else try{
   await io.pair(s=>{
    const m=/^(.*?) · ([A-Z0-9-]{6,24})$/.exec(s);
    if(!m)return say(`  ${s}`);
    say(`  Your code:  ${m[2]}`);
    if(m[1]!.startsWith('Sign in with GitHub')){
     say('  Opening https://github.com/login/device in your browser. Enter the code there and approve Kinetic.');
     say('  (If no browser opens, visit that address yourself.)');
    }else say(`  ${m[1]}.`);
    say('  Waiting for approval… Ctrl-C stops; run kinetic again to start over.');
   });
  }catch(e){say(`  Sign-in did not finish: ${why(e)}.`);later('run kinetic to try again')}
 }
 if(paired(db)){const who=login(db);say(`  ✓ Signed in${who?` as @${who}`:''}.`)}

 head(3,'What your computer will do');
 if(contributing(db))say('  ✓ Opted in to reviews.');
 else if(claude!=='ready'&&capacity(db)===null)later('this needs Claude Code (step 1)');
 else{
  const who=login(db);
  say('  · Projects that want reviews label their pull requests; the hub queues them.');
  say('  · Your computer picks one up and your own Claude reviews its public diff.');
  say('    Claude runs with every tool turned off, in an empty directory: it cannot run');
  say('    commands or read your files.');
  say(`  · The review is posted on the pull request, credited to ${who?`@${who}`:'your GitHub account'}.`);
  say('  · It uses your Claude plan or API key, within the limits you choose next.');
  say('  · Pause any time with kinetic pause, or press O in the dashboard to opt out.');
  const r=await yes('Contribute reviews?');
  if(r==='quit')return false;
  if(r==='yes'){optIn(db);say('  ✓ Opted in to reviews.')}else later('nothing runs until you opt in');
 }

 head(4,'Limits');
 const lim=readLimits(db),cap=capacity(db)??1;
 const describe=(n:number,h:typeof lim.hours,d:number|null)=>`${n} review${n===1?'':'s'} at a time, ${h?`only ${formatHours(h)} local time`:'any time of day'}, ${d?`at most ${d} a day`:'no daily cap'}`;
 if(!all&&answered(db,'limits'))say(`  ✓ ${describe(cap,lim.hours,lim.daily)}.`);
 else{
 say(`  Now: ${describe(cap,lim.hours,lim.daily)}.`);
 const r4=await yes('Keep these? (n to change)');
 if(r4==='quit')return false;
 if(r4==='skip')later('change them any time with kinetic limits');
 else{
  if(r4==='no'){
   const n=capacity(db)===null?{v:cap}:await value('Reviews at a time (1-64):',String(cap),t=>{const n=Number(t);if(!/^\d+$/.test(t)||n<1||n>64)throw Error('Choose a number from 1 to 64');return n});
   if(n===null)return false;
   const hours=await value('Active hours, like 22:00-07:00, or any:',lim.hours?formatHours(lim.hours):'any',t=>['any','off'].includes(t.toLowerCase())?null:parseHours(t));
   if(hours===null)return false;
   const daily=await value('Daily cap, or none:',lim.daily?String(lim.daily):'none',t=>['none','off'].includes(t.toLowerCase())?0:parseDaily(t));
   if(daily===null)return false;
   if(capacity(db)!==null)setCapacity(db,n.v);
   setHours(db,hours.v);setDaily(db,daily.v);
   const now=readLimits(db);say(`  ✓ ${describe(capacity(db)??n.v,now.hours,now.daily)}.`);
  }else say('  ✓ Keeping them. Change them any time with kinetic limits.');
  answer(db,'limits');
 }
 }

 head(5,'Run in the background');
 const svc=io.service;
 if(!svc){say('  No background service on this system. Keep this dashboard open, or run kinetic run');say('  under your own process manager.');answer(db,'service')}
 else if(svc.installed())say('  ✓ The background service is installed.');
 else if(!paired(db))later('sign in with GitHub first (step 2)');
 else if(!all&&answered(db,'service'))say('  Not installed · kinetic service install sets it up.');
 else{
  say('  Keep contributing with this window closed: Kinetic can run as a background service');
  say(`  that starts when you log in (${svc.describe}).`);
  const r=await yes('Install the background service?');
  if(r==='quit')return false;
  if(r==='yes'){
   try{for(const l of svc.install())say(`  ${l}`);say('  ✓ The service takes over whenever the dashboard is closed.');answer(db,'service')}
   catch(e){say(`  Could not install it: ${(e as Error).message}`);later('try kinetic service install later')}
  }else if(r==='no'){say('  OK. Install it later with kinetic service install.');answer(db,'service')}
  else later('you will be asked next time');
 }

 say('');
 const left=remaining(db,svc?{installed:svc.installed()}:undefined);
 if(paired(db)&&contributing(db))say('All set. Your computer reviews pull requests whenever the hub has work.');
 else say(`Not finished yet: ${left.map(s=>TODO[s]).join(', ')}. Run kinetic again to continue.`);
 return true;
}

// Line input for guide() in a cooked terminal. Input is paused between questions, so a login CLI
// started in between owns the terminal. close() hands stdin back, for the dashboard.
export function lineReader(input:NodeJS.ReadStream,out:{write(s:string):unknown}){
 let buf='',ended=false,want:((s:string|null)=>void)|null=null;
 const flush=()=>{
  if(!want)return;
  const i=buf.indexOf('\n');if(i<0&&!ended)return;
  const w=want;want=null;input.pause();
  if(i<0)return w(null);
  const line=buf.slice(0,i).replace(/\r$/,'');buf=buf.slice(i+1);w(line);
 };
 const data=(b:Buffer|string)=>{buf+=b.toString();flush()},end=()=>{ended=true;flush()};
 input.on('data',data);input.on('end',end);
 return {ask(q:string){out.write(q);return new Promise<string|null>(r=>{want=r;input.resume();flush()})},
  close(){input.off('data',data);input.off('end',end);input.pause()}};
}
