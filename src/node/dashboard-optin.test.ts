import {expect,test,afterEach} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync,existsSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {enabledRoles} from '../shared/project-policy';

// Drives the real dashboard in a narrow pseudo-terminal (util-linux `script`) against a
// disposable node database. The UI stub has no provider, keychain or network: any call to it
// is recorded and fails the test.
const here=import.meta.dir;
const dirs:string[]=[];
afterEach(()=>{for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true})});
const SGR=/\x1b\[[0-9;?]*[a-zA-Z]/g;

async function until(check:()=>boolean,ms=5000){
 const end=Date.now()+ms;
 while(!check()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(25)}
}

function workspace(){
 const dir=mkdtempSync(join(tmpdir(),'kinetic-optin-'));dirs.push(dir);
 writeFileSync(join(dir,'harness.ts'),`
import {Database} from 'bun:sqlite';
import {appendFileSync} from 'node:fs';
import {dashboard} from ${JSON.stringify(join(here,'dashboard'))};
const dir=${JSON.stringify(dir)};
const touched=(what:string)=>{appendFileSync(dir+'/touched',what+'\\n');throw Error('unexpected '+what)};
const ui={status:async()=>touched('status'),login:async()=>touched('login'),say(){},open:()=>touched('open'),
 wait:async()=>touched('wait'),post:async()=>touched('post'),vault:{get:async()=>touched('vault'),set:async()=>touched('vault')}};
const db=new Database(dir+'/node.db',{create:true});
await Bun.write(dir+'/ready','');
await dashboard(db,ui as never);
db.close();
`);
 return dir;
}

async function session(dir:string,cols:number,rows:number,keys:string[]){
 rmSync(join(dir,'ready'),{force:true});rmSync(join(dir,'code'),{force:true});
 const inner=`stty rows ${rows} cols ${cols}; '${process.execPath}' harness.ts; echo $? > code`;
 const term=Bun.spawn(['script','-qec',inner,'/dev/null'],{cwd:dir,stdin:'pipe',stdout:'pipe',stderr:'ignore'});
 const screen=new Response(term.stdout).text();
 try{
  await until(()=>existsSync(join(dir,'ready')));await Bun.sleep(400);
  for(const k of keys){term.stdin.write(k);term.stdin.flush();await Bun.sleep(150)}
  term.stdin.write('q');term.stdin.flush();
  await until(()=>existsSync(join(dir,'code')));
  term.stdin.end();await term.exited;
  const raw=await screen;
  // The last full frame starts at the last cursor-home.
  const frame=raw.slice(raw.lastIndexOf('\x1b[H')).replace(SGR,'').split('\r\n').map(l=>l.trimEnd());
  return {code:readFileSync(join(dir,'code'),'utf8').trim(),frame,raw:raw.replace(SGR,'')};
 }finally{term.kill('SIGKILL')}
}

const DOWN='\x1b[B',UP='\x1b[A';
const roles=(dir:string)=>{using db=new Database(join(dir,'node.db'),{readonly:true});return enabledRoles(db)};
const policy=(dir:string)=>{using db=new Database(join(dir,'node.db'),{readonly:true});
 return {slots:db.query('SELECT provider,slots FROM role_policy ORDER BY provider').all(),
  tables:(db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(r=>r.name)}};

test('narrow dashboard: off by default, O toggles live, choice persists across restarts',async()=>{
 const dir=workspace();

 // First launch at 34 columns: nothing is opted in, and keys elsewhere do not opt in.
 let s=await session(dir,34,22,['o','p','+',DOWN,'o']);
 expect(s.code).toBe('0');
 expect(roles(dir)).toEqual([]);
 let text=s.frame.join('\n');
 expect(text).toContain('PUBLIC TASKS 0/3');
 for(const l of ['Reviews','Code proposals','Test proposals'])expect(s.frame.find(x=>x.includes(l))).toMatch(/○ Off$/);
 expect(text).not.toContain('● On');
 const base=policy(dir);

 // Agents are claude, codex; the third row is Reviews. O turns it on and the frame shows it live.
 s=await session(dir,34,22,[DOWN,DOWN,'o']);
 expect(s.code).toBe('0');
 expect(roles(dir)).toEqual(['review']);
 expect(s.frame.find(l=>l.startsWith('▌'))).toMatch(/Reviews.*● On$/);
 expect(s.frame.join('\n')).toContain('Reviews: opted in');
 expect(s.frame.join('\n')).toContain('PUBLIC TASKS 1/3');

 // After a restart the choice is still shown; turn on test proposals and turn reviews off again.
 s=await session(dir,34,22,[DOWN,DOWN,DOWN,DOWN,'o',UP,UP,'o']);
 expect(roles(dir)).toEqual(['test']);
 expect(s.frame.find(l=>l.includes('Test proposals'))).toMatch(/● On$/);
 expect(s.frame.find(l=>l.startsWith('▌'))).toMatch(/Reviews.*○ Off$/);
 expect(s.frame.join('\n')).toContain('Reviews: off');

 // Stop on a project row is a no-op, not a job stop prompt.
 s=await session(dir,34,22,[DOWN,DOWN,DOWN,'s','s']);
 expect(s.raw).not.toContain('again to stop');
 expect(roles(dir)).toEqual(['test']);

 // Pairing, provider sign-in and Claude capacity were never touched.
 expect(existsSync(join(dir,'touched'))).toBe(false);
 // The only new table is the opt-in itself, and it did not exist until the first explicit O.
 expect(base.tables).not.toContain('project_optin');
 expect(policy(dir)).toEqual({...base,tables:[...base.tables,'project_optin']});
 expect(base.tables).not.toContain('device');
 expect(base.slots).toEqual([{provider:'claude',slots:0},{provider:'codex',slots:0}]);
},30000);

test('very narrow dashboard still selects and toggles opt-in rows by glyph',async()=>{
 const dir=workspace();
 const s=await session(dir,14,16,[DOWN,DOWN,DOWN,'o']);
 expect(s.code).toBe('0');
 expect(roles(dir)).toEqual(['code']);
 for(const l of s.frame.slice(0,16))expect(l.length).toBeLessThanOrEqual(14);
 expect(s.frame.find(l=>l.startsWith('▌'))).toMatch(/Cod.*●$/);
 expect(s.frame.find(l=>l.includes('Rev'))).toMatch(/○$/);
 expect(s.frame.at(-1)).toMatch(/O/);
},15000);
