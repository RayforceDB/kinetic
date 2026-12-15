import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import type {GitHubApp} from './github-app';
import {addWork,claimWork,settleWork} from './open-queue';
import {githubPairing} from './github-pair';
import {initDispatch,nextDispatch,recordResult} from './node-dispatch';
import {parseReview,publishReviews,reviewBody} from './publish';

const head='b'.repeat(40);
function world(output:string){
 const db=new Database(':memory:');initDispatch(db);
 githubPairing(db,{clientId:'Iv1.0123456789abcdef'});
 db.run("INSERT INTO device_pair_keys (public_key,name,approved_at,github_id,github_login) VALUES ('k','n',1,2002,'alice')");
 db.run('CREATE TABLE projects(repo_id INTEGER PRIMARY KEY,full_name TEXT NOT NULL,installation_id INTEGER NOT NULL,active INTEGER NOT NULL,synced_at INTEGER NOT NULL)');
 db.run("INSERT INTO projects VALUES (1,'Octo/Project',77,1,0)");
 addWork(db,{repo:'octo/project',number:5,base:'a'.repeat(40),head,role:'review',source:'diff --git a/x b/x\n',authorId:1001});
 const pin='c'.repeat(64),task=claimWork(db,{pin,accountId:2002,roles:['review']})!;
 nextDispatch(db,pin,true);recordResult(db,pin,{id:task.id,digest:task.digest,output});settleWork(db);
 const posts:{installation:number,path:string,body:any}[]=[];let reviews:unknown[]=[];let fail=false;
 const app={
  installationJson:async(id:number,path:string)=>{expect(id).toBe(77);expect(path).toBe('/repos/octo/project/pulls/5/reviews?per_page=100');return reviews},
  installationPost:async(id:number,path:string,body:unknown)=>{if(fail)throw Error('GitHub 502');posts.push({installation:id,path,body});reviews=[{body:(body as any).body,html_url:'https://github.com/octo/project/pull/5#pullrequestreview-1'}];return {html_url:'https://github.com/octo/project/pull/5#pullrequestreview-1'}},
 } as unknown as GitHubApp;
 return {db,app,posts,setReviews:(r:unknown[])=>{reviews=r},setFail:(f:boolean)=>{fail=f}};
}

test('a finished review is posted once, as a comment credited to its contributor',async()=>{
 const {db,app,posts}=world('```json\n{"verdict":"changes","summary":"Off by one in @admin loop, see #12."}\n```');
 expect(await publishReviews(db,app,9000)).toEqual({posted:1,existing:0,failed:0,errors:[]});
 expect(posts).toHaveLength(1);
 const {path,body}=posts[0]!;
 expect(path).toBe('/repos/octo/project/pulls/5/reviews');
 expect(body.commit_id).toBe(head);
 expect(body.event).toBe('COMMENT');
 expect(body.body).toStartWith('### Kinetic review · contributed by @alice');
 expect(body.body).toContain('**Changes suggested**');
 expect(body.body).toContain('> Off by one in @​admin loop, see #​12.');
 expect(body.body).toContain('<!-- kinetic:work:1 -->');
 expect(db.query('SELECT url,posted_at FROM work_publication').get()).toEqual({url:'https://github.com/octo/project/pull/5#pullrequestreview-1',posted_at:9000});
 expect(await publishReviews(db,app)).toEqual({posted:0,existing:0,failed:0,errors:[]});
 expect(posts).toHaveLength(1);
});

test('a review already on the PR is recorded instead of posted again',async()=>{
 const {db,app,posts,setReviews}=world('{"verdict":"pass","summary":"Fine."}');
 setReviews([{body:'unrelated'},{body:'… <!-- kinetic:work:1 -->',html_url:'https://github.com/x#r'}]);
 expect(await publishReviews(db,app)).toMatchObject({posted:0,existing:1});
 expect(posts).toHaveLength(0);
 expect(db.query('SELECT url FROM work_publication').get()).toEqual({url:'https://github.com/x#r'});
});

test('failures are retried a bounded number of times, and non-reviews are never posted',async()=>{
 const {db,app,posts,setFail}=world('{"verdict":"pass","summary":"Fine."}');
 setFail(true);
 for(let i=0;i<5;i++)expect((await publishReviews(db,app)).failed).toBe(1);
 expect(await publishReviews(db,app)).toEqual({posted:0,existing:0,failed:0,errors:[]});
 expect(db.query('SELECT attempts,last_error FROM work_publication').get()).toEqual({attempts:5,last_error:'GitHub 502'});
 const bad=world('Sure! Here is my review: looks good');
 expect((await publishReviews(bad.db,bad.app)).failed).toBe(1);
 expect(bad.posts).toHaveLength(0);
});

test('review output must be the documented JSON',()=>{
 expect(parseReview('{"verdict":"pass","summary":"ok"}')).toEqual({verdict:'pass',summary:'ok'});
 for(const bad of ['{"verdict":"approve","summary":"ok"}','{"verdict":"pass","summary":" "}','{"verdict":"pass","summary":"ok","extra":1}',
  '[1]','{"verdict":"pass","summary":"'+'x'.repeat(4097)+'"}','```\n{"verdict":"pass","summary":"ok"}\n```'])expect(parseReview(bad)).toBeNull();
 expect(reviewBody(3,{verdict:'pass',summary:'a <!-- hidden --> b'},'bob','f'.repeat(40))).not.toContain('<!-- hidden');
});

import {assembleReview} from './publish';
test('a review done in steps credits everyone who finished one, with every finding quoted',()=>{
 const step=(step:number,login:string|null,findings:string[],notes:string,verdict='pass')=>({step,label:`f${step}.ts`,login,account_id:step,result:JSON.stringify({verdict,findings,notes})});
 const done=assembleReview([step(0,'alice',['f0.ts:1 @admin should not ping'],'n0'),step(1,'bob',[],'n1'),step(2,'alice',['f2.ts:9 off by one, see #3'],'All three files reviewed.','changes')])!;
 expect(done.logins).toEqual(['alice','bob']);
 const body=reviewBody(7,done.review,done.logins,head);
 expect(body).toStartWith('### Kinetic review · contributed by @alice, @bob\n');
 expect(body).toContain('**Changes suggested**');
 expect(body).toContain('> All three files reviewed.\n> \n> **Findings**\n> \n> *f0.ts*\n> - f0.ts:1 @​admin should not ping\n> \n> *f2.ts*\n> - f2.ts:9 off by one, see #​3');
 expect(body).toContain('the coding agents of @alice and @bob, each continuing');
 expect(assembleReview([step(0,'alice',[],'n'),{...step(1,'bob',[],''),result:'not json'}])).toBeNull();
 expect(assembleReview([step(0,null,[],'n')])).toMatchObject({logins:[],missing:true});
});
