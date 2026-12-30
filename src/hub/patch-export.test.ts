import {test,expect} from 'bun:test';
import {createHash,randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createToken} from './tokens';
import {fakeGitHub,give as giveItem,startHub,type StartedHub} from './testing';

// task_patch_read (HUB.md, Reading a whole patch): the stored patch whole, in pages of its UTF-8 bytes,
// pinned to its digest, beyond task_get's 200,000-character preview; read-only.

const git=(cwd:string,...args:string[])=>{
 const r=Bun.spawnSync(['git','-c','user.name=t','-c','user.email=t@localhost','-c','core.autocrlf=false',...args],{cwd,stdout:'pipe',stderr:'pipe'});
 if(r.exitCode)throw Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
 return r.stdout;
};
const sha256=(b:Uint8Array)=>'sha256:'+createHash('sha256').update(b).digest('hex');
const snapshot=(h:StartedHub,id:number)=>({task:h.db.get('task',{id}),events:h.db.find('event',{},{order:'seq'}).length,attempts:h.db.find('attempt',{task:id})});

// A source repo whose work tree differs from its base commit by multibyte text and a binary file, and the
// patch as a node makes it (node/agent-run.ts: git diff --cached --binary --no-renames <base>, decoded as UTF-8).
function fixture(dir:string){
 const src=join(dir,'src');
 mkdirSync(join(src,'docs'),{recursive:true});
 git(dir,'init','--quiet','-b','main',src);
 writeFileSync(join(src,'docs','text.md'),'# Notes\n');
 writeFileSync(join(src,'blob.bin'),Buffer.from([0,1,2,3,0,255]));
 git(src,'add','-A');git(src,'commit','--quiet','-m','base');
 const base=git(src,'rev-parse','HEAD').toString().trim();
 const lines=Array.from({length:9000},(_,i)=>`${i} café naïve 東京 データ 🚀🎉 ünïcödé — line\n`).join('');
 writeFileSync(join(src,'docs','text.md'),'# Notes\n'+lines);
 writeFileSync(join(src,'docs','new-ünï.txt'),'日本語 ✓ 𝄞\n');
 writeFileSync(join(src,'blob.bin'),randomBytes(20_000));
 git(src,'add','-A');
 const patch=new TextDecoder().decode(git(src,'diff','--cached','--binary','--no-color','--no-ext-diff','--no-renames',base));
 return {src,base,patch,raw:git(src,'diff','--cached','--binary','--no-color','--no-ext-diff','--no-renames',base)};
}

async function working(h:StartedHub,ref:string){
 const id=h.hub.coord.open({repo:'octo/project',kind:'issue',number:1,ref,base:'main',role:'fix',title:'Big change',authorId:42}).id;
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all'});
 const assign=await c.next('task.assign');
 return {id,c,assign};
}

async function readAll(h:StartedHub,token:string,id:number,limit?:number){
 const pages:any[]=[];
 let offset=0,digest:string|undefined;
 for(;;){
  const p=await h.tool(token,'task_patch_read',{id,...digest?{digest}:{},...offset?{offset}:{},...limit?{limit}:{}});
  pages.push(p);
  digest=p.digest;
  if(p.eof)break;
  offset=p.next;
 }
 return pages;
}

test('task_patch_read pages a large multibyte and binary patch exactly; it applies onto ref to the same blobs; previews stay as they are',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-patch-read-'));
 const h=await startHub();
 try{
  const {src,base,patch,raw}=fixture(dir);
  expect(patch.length).toBeGreaterThan(200_000);
  expect(Buffer.from(patch,'utf8').equals(Buffer.from(raw))).toBe(true);
  expect(patch).toContain('GIT binary patch');
  const op=h.token('brain'),lead=createToken(h.db,'morsel',Date.now(),'lead');
  const {id,c,assign}=await working(h,base);
  await c.request('task.checkpoint',{task:assign.task,attempt:assign.attempt,n:0,patch});
  const before=snapshot(h,id);
  const bytes=Buffer.byteLength(patch,'utf8'),digest=sha256(Buffer.from(raw));
  // The digest is the one the checkpoint event recorded.
  const cp=h.db.find<{data:string}>('event',{type:'task.checkpoint'},{cols:['data']}).map(e=>JSON.parse(e.data).patch_sha);
  expect(cp).toEqual([digest.slice('sha256:'.length)]);
  // An odd page size splits multibyte characters across pages; a lead token reads the same, in pages it can show.
  for(const [token,limit] of [[op,7001],[lead,undefined],[op,192*1024]] as const){
   const pages=await readAll(h,token,id,limit);
   expect(pages.length).toBeGreaterThan(1);
   let at=0;
   for(const [i,p] of pages.entries()){
    const last=i===pages.length-1;
    expect(p).toMatchObject({task:id,state:'assigned',attempt:1,repo:'octo/project',kind:'issue',number:1,ref:base,ref_is_commit:true,base:'main',
     draft:null,draft_rev:null,relative_to:'ref',digest,bytes,offset:at,encoding:'base64',eof:last,next:last?null:at+p.length});
    expect(p.length).toBeGreaterThan(0);
    expect(p.length).toBeLessThanOrEqual(limit??48*1024);
    expect(Buffer.from(p.data,'base64').length).toBe(p.length);
    at+=p.length;
   }
   const whole=Buffer.concat(pages.map(p=>Buffer.from(p.data,'base64')));
   expect(whole.length).toBe(bytes);
   expect(sha256(whole)).toBe(digest);
   expect(whole.equals(Buffer.from(raw))).toBe(true);
  }
  // The reassembled patch applies onto ref and gives the source repo's blobs.
  const whole=Buffer.concat((await readAll(h,op,id)).map(p=>Buffer.from(p.data,'base64')));
  const dst=join(dir,'dst');
  git(dir,'clone','--quiet',src,dst);
  git(dst,'checkout','--quiet','--detach',base);
  writeFileSync(join(dir,'whole.patch'),whole);
  git(dst,'apply','--index',join(dir,'whole.patch'));
  expect(git(dst,'ls-files','-s').toString()).toBe(git(src,'ls-files','-s').toString());
  // Reading changed nothing: the task, its attempts and the event log are as they were.
  expect(snapshot(h,id)).toEqual(before);
  // task_get and the resource keep the 200,000-character preview with its marker.
  const got=await h.tool(op,'task_get',{id,journal:false});
  expect(got.patch).toBe(patch.slice(0,200_000)+'\n… (truncated)');
  const res=await h.mcp(op,'resources/read',{uri:`kinetic://tasks/${id}`});
  expect(JSON.parse(res.result.contents[0].text).patch).toBe(patch.slice(0,200_000)+'\n… (truncated)');
  // Agent tokens do not have it.
  const denied=await h.mcp(assign.mcp.token,'tools/call',{name:'task_patch_read',arguments:{id}});
  expect(denied.error.code).toBe(-32602);
  expect((await h.mcp(assign.mcp.token,'tools/list')).result.tools.map((t:any)=>t.name)).not.toContain('task_patch_read');
 }finally{await h.stop();rmSync(dir,{recursive:true,force:true})}
});

test('task_patch_read refuses drift, compacted patches, unknown tasks and bad ranges, each with its own reason',async()=>{
 const h=await startHub();
 try{
  const op=h.token('brain');
  const {id,c,assign}=await working(h,'a'.repeat(40));
  const patchA='diff --git a/x b/x\n'+'é'.repeat(1000),patchB=patchA+'more';
  await c.request('task.checkpoint',{task:assign.task,attempt:assign.attempt,n:0,patch:patchA});
  const first=await h.tool(op,'task_patch_read',{id,limit:100});
  expect(first).toMatchObject({offset:0,length:100,next:100,eof:false,bytes:Buffer.byteLength(patchA)});
  // Digests are accepted with or without the prefix, in any case.
  expect(await h.tool(op,'task_patch_read',{id,offset:100,limit:100,digest:first.digest.slice(7).toUpperCase()})).toMatchObject({offset:100,next:200});
  // The patch changes (a checkpoint): a later page with the old digest is refused, naming the new one.
  await c.request('task.checkpoint',{task:assign.task,attempt:assign.attempt,n:1,patch:patchB});
  const now=sha256(Buffer.from(patchB));
  await expect(h.tool(op,'task_patch_read',{id,offset:100,digest:first.digest})).rejects.toThrow(`changed: it is ${now} now`);
  await expect(h.tool(op,'task_patch_read',{id,offset:100})).rejects.toThrow('offset > 0 needs the digest');
  await expect(h.tool(op,'task_patch_read',{id,digest:'abc'})).rejects.toThrow('digest is sha256:');
  for(const limit of [0,-1,1.5,192*1024+1,'10'])await expect(h.tool(op,'task_patch_read',{id,limit})).rejects.toThrow('limit is an integer from 1 to 196608');
  for(const offset of [-1,2.5,'3'])await expect(h.tool(op,'task_patch_read',{id,offset,digest:now})).rejects.toThrow('offset is a byte offset');
  const bytes=Buffer.byteLength(patchB);
  await expect(h.tool(op,'task_patch_read',{id,offset:bytes+1,digest:now})).rejects.toThrow(`past the end of the patch (${bytes} bytes)`);
  // Reading at the very end is the last page, empty.
  expect(await h.tool(op,'task_patch_read',{id,offset:bytes,digest:now})).toMatchObject({offset:bytes,length:0,data:'',next:null,eof:true});
  await expect(h.tool(op,'task_patch_read',{id:999999})).rejects.toThrow('No such task 999999');
  await expect(h.tool(op,'task_patch_read',{id:'x'})).rejects.toThrow('Give a task id');
  // An empty patch is one page of nothing.
  await c.request('task.checkpoint',{task:assign.task,attempt:assign.attempt,n:2,patch:''});
  expect(await h.tool(op,'task_patch_read',{id})).toMatchObject({bytes:0,offset:0,length:0,data:'',next:null,eof:true,digest:sha256(new Uint8Array())});
  // Retention compacted it: refused as no longer available, not read as empty.
  h.db.update('task',{id},{patch:'',compacted:1});
  await expect(h.tool(op,'task_patch_read',{id})).rejects.toThrow('compacted by retention');
 }finally{await h.stop()}
});

test('task_patch_read names the base: a writer\'s patch is relative to ref, a draft review\'s to ref with its revision applied',async()=>{
 const repo='octo/project';
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user:{id:42,login:'maintainer'}});
 const h=await startHub({fake:gh,operators:['boss']});
 try{
  h.hub.rules.define('gate',{on:'draft.revised',roles:[{role:'review'}]});
  await h.hub.start();
  await giveItem(h,repo,6,'fix');
  const lead=createToken(h.db,'morsel',Date.now(),'lead');
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  const rev1='diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a=1;\n+export const a=2;\n';
  const fix=await c.next('task.assign');
  await c.request('task.done',{task:fix.task,attempt:fix.attempt,output:'Fixed.',patch:rev1});
  await h.hub.publish.idle();await Bun.sleep(20);
  const review=h.hub.coord.liveTasks(repo,6).find(t=>t.role==='review')!;
  expect(await h.tool(lead,'task_patch_read',{id:Number(fix.task)})).toMatchObject({relative_to:'ref',bytes:Buffer.byteLength(rev1),eof:true});
  expect(await h.tool(lead,'task_patch_read',{id:review.id})).toMatchObject({relative_to:'draft_revision',draft:review.draft,draft_rev:1,ref:review.ref,bytes:0,eof:true});
  // A writer continuing the draft starts from the revision in its own patch: still relative to ref.
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Another round.'});
  const writer=h.hub.coord.liveTasks(repo,6).find(t=>t.role==='fix')!;
  expect(await h.tool(lead,'task_patch_read',{id:writer.id})).toMatchObject({relative_to:'ref',draft:writer.draft,draft_rev:1,bytes:Buffer.byteLength(rev1),digest:sha256(Buffer.from(rev1))});
 }finally{await h.stop()}
});
