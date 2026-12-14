import {expect,test,afterEach} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync,existsSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {record} from './activity';
import {setDaily,setHours,parseHours} from './limits';
import {projectScope} from './project-scope';

// Drives the real dashboard in a pseudo-terminal (util-linux `script`) against a disposable,
// pre-seeded node database. The UI stub has no provider, keychain or network.
const here=import.meta.dir;
const dirs:string[]=[];
afterEach(()=>{for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true})});
const SGR=/\x1b\[[0-9;?]*[a-zA-Z]/g;
async function until(check:()=>boolean,ms=5000){
 const end=Date.now()+ms;
 while(!check()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(25)}
}

function workspace(){
 const dir=mkdtempSync(join(tmpdir(),'kinetic-rich-'));dirs.push(dir);
 {
  using db=new Database(join(dir,'node.db'),{create:true});
  db.run('CREATE TABLE device(id INTEGER PRIMARY KEY CHECK(id=1),account TEXT NOT NULL,publicKey TEXT NOT NULL,approved INTEGER NOT NULL,login TEXT)');
  db.run("INSERT INTO device VALUES(1,'acct','key',1,'octocat')");
  // Hours that exclude the current minute, so the header must say so.
  // The harness runs with TZ=UTC (as bun test does), so the window is computed in UTC here.
  const now=new Date(),m=now.getUTCHours()*60+now.getUTCMinutes(),clock=(x:number)=>`${String(Math.floor(x/60)%24).padStart(2,'0')}:${String(x%60).padStart(2,'0')}`;
  setHours(db,parseHours(`${clock((m+60)%1440)}-${clock((m+120)%1440)}`));setDaily(db,25);
  record(db,'finished','octo/widgets#41 review',now.getTime()-60000);
  record(db,'declined','octo/widgets#42 review · outside active hours',now.getTime()-30000);
 }
 writeFileSync(join(dir,'harness.ts'),`
import {Database} from 'bun:sqlite';
import {dashboard} from ${JSON.stringify(join(here,'dashboard'))};
const dir=${JSON.stringify(dir)};
const touched=()=>{throw Error('unexpected')};
const ui={status:touched,login:touched,say(){},open:touched,wait:touched,post:touched,vault:{get:touched,set:touched}};
const db=new Database(dir+'/node.db');
await Bun.write(dir+'/ready','');
await dashboard(db,ui as never,undefined,()=>'Rate limited · retrying',()=>'rate-limited');
db.close();
`);
 return dir;
}

async function session(dir:string,cols:number,rows:number,keys:string[]){
 rmSync(join(dir,'ready'),{force:true});rmSync(join(dir,'code'),{force:true});
 const inner=`stty rows ${rows} cols ${cols}; '${process.execPath}' harness.ts; echo $? > code`;
 const term=Bun.spawn(['script','-qec',inner,'/dev/null'],{cwd:dir,env:{...process.env,TZ:'UTC'},stdin:'pipe',stdout:'pipe',stderr:'ignore'});
 const screen=new Response(term.stdout).text();
 try{
  await until(()=>existsSync(join(dir,'ready')));await Bun.sleep(400);
  for(const k of keys){term.stdin.write(k);term.stdin.flush();await Bun.sleep(150)}
  term.stdin.write('q');term.stdin.flush();
  await until(()=>existsSync(join(dir,'code')));
  term.stdin.end();await term.exited;
  const raw=await screen;
  const frame=raw.slice(raw.lastIndexOf('\x1b[H')).replace(SGR,'').split('\r\n').map(l=>l.trimEnd());
  return {code:readFileSync(join(dir,'code'),'utf8').trim(),frame};
 }finally{term.kill('SIGKILL')}
}
const scope=(dir:string)=>{using db=new Database(join(dir,'node.db'));return projectScope(db)};

test('80×24: header, limits, persisted activity and the help overlay',async()=>{
 const dir=workspace();
 let s=await session(dir,80,24,[]);
 expect(s.code).toBe('0');
 const text=s.frame.join('\n');
 expect(s.frame[0]).toMatch(/node .* · @octocat .*Rate limited · retrying$/);
 expect(s.frame[1]).toContain('○ outside · no new work');
 expect(s.frame[1]).toContain('0/25 tasks');
 for(const t of ['AGENTS 2','PUBLIC TASKS','PROJECTS all registered projects','JOBS 0','YOUR CONTRIBUTION','ACTIVITY','octo/widgets#42 review · outside active hours'])expect(text).toContain(t);
 expect(s.frame.at(-1)).toContain('? help');
 // ? opens the overlay; Q still quits from it.
 s=await session(dir,80,24,['?']);
 expect(s.code).toBe('0');
 expect(s.frame.join('\n')).toContain('HELP · every key');
 expect(s.frame.at(-1)).toContain('? close');
 // A second ? closes it again.
 s=await session(dir,80,24,['?','?']);
 expect(s.frame.join('\n')).not.toContain('HELP');
},30000);

test('J edits projects inline; Q types inside the prompt and Esc cancels',async()=>{
 const dir=workspace();
 // Q inside the prompt is text, not quit; Esc then cancels and nothing changes.
 let s=await session(dir,80,24,['j','q/q','\x1b']);
 expect(s.code).toBe('0');
 expect(scope(dir)).toEqual({mode:'all'});
 expect(s.frame.join('\n')).toContain('Projects unchanged');
 // A bad name is refused whole.
 s=await session(dir,80,24,['j','octo/widgets ../x','\r']);
 expect(scope(dir)).toEqual({mode:'all'});
 expect(s.frame.join('\n')).toContain('Not a GitHub repository: ../x');
 s=await session(dir,80,24,['j','octo/widgets RayforceDB/rayforce','\r']);
 expect(scope(dir)).toEqual({mode:'list',repos:['octo/widgets','RayforceDB/rayforce']});
 expect(s.frame.join('\n')).toMatch(/PROJECTS octo\/widgets · RayforceDB\/rayforce/);
 s=await session(dir,80,24,['j','-octo/widgets','\r']);
 expect(scope(dir)).toEqual({mode:'list',repos:['RayforceDB/rayforce']});
 s=await session(dir,80,24,['j','all','\r']);
 expect(scope(dir)).toEqual({mode:'all'});
},40000);
