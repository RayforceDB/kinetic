import type {Database} from 'bun:sqlite';
import type {GitHubApp} from './github-app';
import {initWork} from './open-queue';
import {initDispatch} from './node-dispatch';

// Posts finished reviews to their pull requests, credited to the contributor
// whose agent wrote them. Reviews are COMMENT reviews pinned to the reviewed
// commit: Kinetic never approves or blocks a merge.

export type Review={verdict:'pass'|'changes'|'inconclusive',summary:string};
export type PublishSummary={posted:number,existing:number,failed:number,errors:string[]};
const maxAttempts=5;

// A node's review output: JSON, or JSON in a single ```json fence.
export function parseReview(output:string):Review|null{
 const fenced=/^```json\r?\n([\s\S]+)\r?\n```[ \t\r\n]*$/.exec(output.trim());
 let value:unknown;
 try{value=JSON.parse(fenced?fenced[1]!:output)}catch{return null}
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==2)return null;
 const {verdict,summary}=value as Record<string,unknown>;
 if(verdict!=='pass'&&verdict!=='changes'&&verdict!=='inconclusive')return null;
 if(typeof summary!=='string'||!summary.trim()||Buffer.byteLength(summary)>4096)return null;
 return {verdict,summary};
}

const marker=(key:number)=>`<!-- kinetic:work:${key} -->`;
const label={pass:'No problems found',changes:'Changes suggested',inconclusive:'Inconclusive'};

// Model output is quoted and cannot mention people or link issues.
export function reviewBody(key:number,review:Review,login:string,head:string){
 const quoted=review.summary.trim()
  .replace(/@(?=[A-Za-z0-9-])/g,'@​')
  .replace(/#(?=\d)/g,'#​')
  .replace(/<!--|-->/g,'')
  .split(/\r?\n/).map(l=>'> '+l).join('\n');
 return [
  `### Kinetic review · contributed by @${login}`,
  '',
  `**${label[review.verdict]}** (\`${review.verdict}\`)`,
  '',
  quoted,
  '',
  `<sub>Written by @${login}'s own coding agent at \`${head.slice(0,7)}\` and shared through [Kinetic](https://github.com/RayforceDB/kinetic), volunteer review for open source. This is model output: treat it as advice, not approval.</sub>`,
  marker(key),
 ].join('\n');
}

export function initPublish(db:Database){
 initDispatch(db);
 initWork(db);
 db.run(`CREATE TABLE IF NOT EXISTS work_publication (
  work_key INTEGER PRIMARY KEY,
  url TEXT,
  posted_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
 ) STRICT`);
}

export async function publishReviews(db:Database,app:GitHubApp,now=Date.now()):Promise<PublishSummary>{
 initPublish(db);
 const summary:PublishSummary={posted:0,existing:0,failed:0,errors:[]};
 if(!db.query("SELECT 1 FROM sqlite_schema WHERE name='projects'").get())return summary;
 // Without GitHub sign-in no contributor can be credited, so nothing is posted.
 if(!db.query("SELECT 1 FROM pragma_table_info('device_pair_keys') WHERE name='github_login'").get())return summary;
 const due=db.query<{key:number,repo:string,number:number,head:string,result:string,login:string|null,installation:number|null},[number]>(`
  SELECT w.key,w.repo,w.number,w.head,d.result,
   (SELECT github_login FROM device_pair_keys k WHERE k.github_id=a.account_id ORDER BY approved_at DESC LIMIT 1) AS login,
   (SELECT installation_id FROM projects p WHERE lower(p.full_name)=lower(w.repo) AND p.active=1) AS installation
  FROM work w
  JOIN work_attempt a ON a.work_key=w.key AND a.outcome='finished'
  JOIN node_dispatch d ON d.id=a.dispatch_id
  LEFT JOIN work_publication p ON p.work_key=w.key
  WHERE w.state='done' AND w.role='review' AND p.posted_at IS NULL AND coalesce(p.attempts,0)<?
  ORDER BY w.key LIMIT 50`).all(maxAttempts);
 const record=(key:number,fields:{url?:string,error?:string})=>db.run(`
  INSERT INTO work_publication (work_key,url,posted_at,attempts,last_error) VALUES (?1,?2,?3,1,?4)
  ON CONFLICT (work_key) DO UPDATE SET url=coalesce(?2,url),posted_at=coalesce(?3,posted_at),attempts=attempts+1,last_error=?4`,
  [key,fields.url??null,fields.url?now:null,fields.error??null]);
 for(const w of due){
  try{
   if(w.installation===null)throw Error('Project is not registered');
   if(!w.login)throw Error('Contributor has no GitHub account');
   const output=(JSON.parse(w.result) as {output?:unknown}).output;
   const review=typeof output==='string'?parseReview(output):null;
   if(!review){record(w.key,{error:'Output is not a review'});summary.failed++;continue}
   const path=`/repos/${w.repo}/pulls/${w.number}/reviews`;
   // A crash after posting must not post twice: look for this work's marker first.
   const existing=await app.installationJson(w.installation,`${path}?per_page=100`) as {body?:unknown,html_url?:unknown}[];
   const found=Array.isArray(existing)?existing.find(r=>typeof r?.body==='string'&&r.body.includes(marker(w.key))):undefined;
   if(found){record(w.key,{url:String(found.html_url??'')});summary.existing++;continue}
   const posted=await app.installationPost(w.installation,path,{commit_id:w.head,event:'COMMENT',body:reviewBody(w.key,review,w.login,w.head)}) as {html_url?:unknown};
   record(w.key,{url:typeof posted?.html_url==='string'?posted.html_url:''});
   summary.posted++;
  }catch(e){
   const message=String((e as Error)?.message??e).slice(0,300);
   record(w.key,{error:message});summary.failed++;
   if(summary.errors.length<10)summary.errors.push(`${w.repo}#${w.number}: ${message}`);
  }
 }
 return summary;
}
