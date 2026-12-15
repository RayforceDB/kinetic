import type {Database} from 'bun:sqlite';
import type {GitHubApp} from './github-app';
import {initWork} from './open-queue';
import {initDispatch} from './node-dispatch';
import {assemble,parseSavedResult,type StepResult} from '../shared/step-packet';

// Posts finished reviews to their pull requests, credited to every contributor
// whose agent finished a step of them. A review done in several steps, maybe
// across handoffs, is assembled from the steps' checkpoints in order. Reviews
// are COMMENT reviews pinned to the reviewed commit: Kinetic never approves or
// blocks a merge.

export type Review={verdict:'pass'|'changes'|'inconclusive',summary:string,findings?:{label:string,items:string[]}[]};
// GitHub accepts review bodies up to 65536 characters.
const maxQuoted=60000;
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

// Model output, and file names from the patch, are quoted and cannot mention
// people or link issues.
const neutral=(text:string)=>text.replace(/@(?=[A-Za-z0-9-])/g,'@​').replace(/#(?=\d)/g,'#​').replace(/<!--|-->/g,'');
export function reviewBody(key:number,review:Review,logins:string|readonly string[],head:string){
 const people=typeof logins==='string'?[logins]:[...logins];
 let text=review.summary.trim();
 if(review.findings?.length){
  const lines=['','**Findings**'];
  for(const f of review.findings){
   lines.push('',`*${f.label.replace(/[*_`]/g,'')}*`);
   for(const item of f.items)lines.push(`- ${item.replace(/\r?\n/g,' ')}`);
  }
  text+='\n'+lines.join('\n');
 }
 if(text.length>maxQuoted)text=text.slice(0,maxQuoted)+'\n… (truncated)';
 const quoted=neutral(text).split(/\r?\n/).map(l=>'> '+l).join('\n');
 const credit=people.map(l=>'@'+l).join(', ');
 const who=people.length===1?`@${people[0]}'s own coding agent`:`the coding agents of ${people.slice(0,-1).map(l=>'@'+l).join(', ')} and @${people.at(-1)}, each continuing from the last one's checkpoint,`;
 return [
  `### Kinetic review · contributed by ${credit}`,
  '',
  `**${label[review.verdict]}** (\`${review.verdict}\`)`,
  '',
  quoted,
  '',
  `<sub>Written by ${who} at \`${head.slice(0,7)}\` and shared through [Kinetic](https://github.com/RayforceDB/kinetic), volunteer review for open source. This is model output: treat it as advice, not approval.</sub>`,
  marker(key),
 ].join('\n');
}

type StepRow={step:number,label:string,result:string|null,login:string|null,account_id:number|null};
// One review from a done work item's checkpoints, and who to credit, in the
// order they first finished a step. Null when a step result is not a review.
export function assembleReview(steps:readonly StepRow[]):{review:Review,logins:string[],missing:boolean}|null{
 const parsed:{label:string,result:StepResult}[]=[];
 for(const s of steps){
  const result=parseSavedResult(s.result);
  if(!result)return null;
  parsed.push({label:s.label,result});
 }
 const review=assemble(parsed);
 const logins:string[]=[];let missing=false;
 for(const s of steps){
  if(!s.login){missing=true;continue}
  if(!logins.includes(s.login))logins.push(s.login);
 }
 return {review:{verdict:review.verdict,summary:review.summary,...review.findings.length?{findings:review.findings}:{}},logins,missing};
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
 const due=db.query<{key:number,repo:string,number:number,head:string,installation:number|null},[number]>(`
  SELECT w.key,w.repo,w.number,w.head,
   (SELECT installation_id FROM projects p WHERE lower(p.full_name)=lower(w.repo) AND p.active=1) AS installation
  FROM work w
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
   const steps=db.query<StepRow,[number]>(`SELECT s.step,s.label,s.result,s.account_id,
    (SELECT github_login FROM device_pair_keys k WHERE k.github_id=s.account_id ORDER BY approved_at DESC LIMIT 1) AS login
    FROM work_step s WHERE s.work_key=? ORDER BY s.step`).all(w.key);
   if(!steps.length||steps.some(s=>s.result===null))throw Error('Checkpoints are missing');
   const assembled=assembleReview(steps);
   if(!assembled){record(w.key,{error:'Output is not a review'});summary.failed++;continue}
   if(!assembled.logins.length)throw Error('Contributor has no GitHub account');
   const {review,logins}=assembled;
   const path=`/repos/${w.repo}/pulls/${w.number}/reviews`;
   // A crash after posting must not post twice: look for this work's marker first.
   const existing=await app.installationJson(w.installation,`${path}?per_page=100`) as {body?:unknown,html_url?:unknown}[];
   const found=Array.isArray(existing)?existing.find(r=>typeof r?.body==='string'&&r.body.includes(marker(w.key))):undefined;
   if(found){record(w.key,{url:String(found.html_url??'')});summary.existing++;continue}
   const posted=await app.installationPost(w.installation,path,{commit_id:w.head,event:'COMMENT',body:reviewBody(w.key,review,logins,w.head)}) as {html_url?:unknown};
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
