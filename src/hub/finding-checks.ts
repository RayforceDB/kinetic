import {AUDIT} from './catalog';
import type {Coordinator} from './coordinator';
import type {Findings} from './findings';
import {marker} from './quality';
import {ci,gt,oneOf} from './rdb';
import type {Store} from './store';

// Findings are checked before they become work (HUB.md, Findings). Agents report problems outside their task; most are
// real, but some are fixed since, said twice in other words, or of a form nobody writes. So nothing is filed on the word
// of the task that saw it, and nothing waits for a person either: where a project has audit on, agents that would sit idle
// check them, a few of one file at a time, as work on the project as a whole (role verify, number 0). What stands is filed
// as an issue, once per cause, and a triage takes it from there; what is fixed or known is dismissed with why, the same
// problem in other words is merged, a form nobody meets becomes low and stays on the list.
//
// finding.checking  subject OWNER/REPO, data {repo, path, task, findings}   the findings a task checks

/** How many findings one task checks: of one file, so that a build and what is read serve all of them. */
export const perCheck=8;
const retryMs=24*3600_000,keepMs=30*24*3600_000,live=['open','assigned','waiting'];
const by={token:'hub',scope:'hub'};
type Row={id:number,repo:string,path:string|null,line:number|null,severity:string,title:string,evidence:string|null,reports:number,first_task:number|null,updated_at:number,state:string,issue_url:string|null};
type Checking={repo:string,path:string,task:number,findings:number[]};

export type Checked={id:number,says:'stands'|'minor'|'fixed'|'same'|'known'|'unclear',of?:number,why:string};
const checkLine=marker('check'),said=/^#?(\d{1,9})[*_`]*\s+[*_`]*(?:(stands|minor|fixed|unclear)(?![a-z])|same-as[*_`]*\s+[*_`]*#?(\d{1,9})|known[*_`]*\s+[*_`]*#(\d{1,9}))[*_`]*\s*(?:—|–|--|-|:)?\s*(.*)$/i;
// The reason is kept as written, code and all (ray_err_path, a*b): it goes into the issue. Only emphasis around the whole line is dropped.
const whyMax=440;
const reasonOf=(s:string)=>{
 const t=s.replace(/^\*+\s+/,'').replace(/\*+\s*$/,'').trim();
 return clip((t.split('`').length%2?t:t.replace(/`$/,'')).trim(),whyMax);
};
/** The CHECK lines of a report, the last one for a finding counts. A line that says nothing known is left out. */
export function checksSaid(output:string|null|undefined):Checked[]{
 const out=new Map<number,Checked>();
 for(const line of (output??'').split(/\r?\n/)){
  const l=checkLine.exec(line),m=l&&said.exec(l[1]!.trim());
  if(!m)continue;
  const id=Number(m[1]),why=reasonOf(m[5]!);
  out.set(id,m[2]?{id,says:m[2].toLowerCase() as Checked['says'],why}:m[3]?{id,says:'same',of:Number(m[3]),why}:{id,says:'known',of:Number(m[4]),why});
 }
 return [...out.values()];
}
const clip=(s:string,n:number)=>s.length<=n?s:s.slice(0,n).replace(/[\uD800-\uDBFF]$/,'')+'…';

export function findingChecks(store:Store,coord:Coordinator,found:Pick<Findings,'file'|'dismiss'|'merge'|'lower'>,o:{log:(line:Record<string,unknown>)=>void,wanted:(repo:string)=>boolean}){
 const {db}=store;
 const checkings=(repo:string)=>db.find<{ts:number,data:string}>('event',{type:'finding.checking',subject:ci(repo)},{order:'seq',cols:['ts','data']}).map(e=>({ts:e.ts,...JSON.parse(e.data) as Checking}));

 /** What is to be checked, by file, the gravest first; no file twice at once: what one finds, the next one knows. */
 function due(repo:string):{path:string,findings:Row[],others:Row[]}[]{
  const all=checkings(repo),state=new Map(db.find<{id:number,state:string}>('task',{id:oneOf(all.map(c=>c.task))},{cols:['id','state']}).map(t=>[t.id,t.state]));
  const last=new Map<number,{ts:number,task:number}>();
  for(const c of all)for(const id of c.findings)last.set(id,c);
  const going=new Set(all.filter(c=>live.includes(state.get(c.task)??'')).map(c=>c.path)),own=new Set(all.map(c=>c.task));
  const rows=db.find<Row>('finding',{repo:ci(repo),state:oneOf(['open','filed'])},{order:'id'});
  const audits=new Set(db.find<{id:number}>('task',{id:oneOf(rows.flatMap(r=>r.first_task??[])),role:AUDIT},{cols:['id']}).map(t=>t.id));
  const wants=(r:Row)=>{
   // An audit's is proved and filed as it is (audit.ts). What a check saw beside its own is for people: checks do not feed themselves.
   if(r.state!=='open'||r.severity==='low'||!r.evidence||r.first_task!==null&&(audits.has(r.first_task)||own.has(r.first_task)))return false;
   const c=last.get(r.id);
   return !c||(state.get(c.task)==='done'?r.updated_at>c.ts:!live.includes(state.get(c.task)??'')&&store.now()-c.ts>retryMs);
  };
  const files=new Map<string,Row[]>();
  for(const r of rows)if(wants(r)&&!going.has(r.path??''))files.set(r.path??'',[...files.get(r.path??'')??[],r]);
  const weight=(r:Row)=>(r.severity==='high'?1e6:0)+r.reports;
  return [...files].map(([path,list])=>{
   const findings=list.sort((a,b)=>weight(b)-weight(a)||b.id-a.id).slice(0,perCheck),mine=new Set(findings.map(f=>f.id));
   return {path,findings,others:rows.filter(r=>(r.path??'')===path&&!mine.has(r.id)).reverse()};
  }).sort((a,b)=>weight(b.findings[0]!)-weight(a.findings[0]!)||b.findings.length-a.findings.length);
 }
 function brief(g:ReturnType<typeof due>[number]):string{
  const head=[`Check ${g.findings.length===1?'a finding':`${g.findings.length} findings`} ${g.path?`in ${g.path}`:'without a place'}. Agents reported them outside their own tasks, some a while ago. Nobody looked at them since. For each one, run its case on a build of this checkout, and say what it is with one line in your final message, exactly so:`,'',
   'CHECK: <id> stands — <what you ran, what it gave, what it should give>','CHECK: <id> fixed — <what shows it, the change if you find it>','CHECK: <id> same-as <other id> — <the one cause>','CHECK: <id> known #<issue> — <why it is that one>','CHECK: <id> minor — <why nobody meets it>','CHECK: <id> unclear — <what is missing>','',
   'What stands becomes a GitHub issue at once, with your reason in it, and somebody fixes it, so:',
   '- Keep each reason under 400 characters, on its one line; code in backticks.',
   '- One cause, one issue. Several forms of one fault (the same thing with another aggregate, wrapper or sibling) are one: let the clearest stand and give the others as same-as it, also when it is one of the others listed below.',
   '- Look among the open and closed issues for each first (known).',
   '- minor: real, but only in a form nobody is likely to write or meet, with no crash, lost data or wrong answer to an ordinary query.',
   '- Change no code. Report no new form of these faults as a FINDING.'].join('\n');
  let out=head;
  const room=15_000;
  for(const f of g.findings)out+=`\n\n### ${f.id} (${f.severity}${f.line?`, line ${f.line} then`:''}${f.reports>1?`, reported ${f.reports} times`:''}): ${clip(f.title,300)}\n\n${clip(f.evidence!,1000).split('\n').map(l=>'> '+l).join('\n')}`;
  let more='';
  for(const r of g.others){
   const line=`\n- ${r.id}${r.issue_url?` (filed, #${/(\d+)$/.exec(r.issue_url)?.[1]})`:''}: ${clip(r.title,160)}`;
   if(Buffer.byteLength(out+more+line)>room-100)break;
   more+=line;
  }
  return more?`${out}\n\nOthers in the same file, not for you to check:\n${more}`:out;
 }
 return {
  due,
  /** Opens checks for at most free agents (in a write of its own each); at: where they start (project-items.ts). */
  open(repo:string,free:number,at:Parameters<Coordinator['open']>[0]):number{
   let n=0;
   for(const g of due(repo).slice(0,Math.max(0,free)))store.write(emit=>{
    const t=coord.open({...at,title:`Check findings: ${g.path||'no place given'}`,origin:'hub'});
    coord.instruct(t.id,brief(g),{by});
    coord.explain(t.id,`agents are free and nothing waits for them: ${g.findings.length} finding${g.findings.length===1?'':'s'} nobody checked`,by);
    emit('finding.checking',at.repo,{repo:at.repo,path:g.path,task:t.id,findings:g.findings.map(f=>f.id)},false);
    n++;
   });
   return n;
  },
  /** What finished checks said, applied to findings still open. What fails is tried again on the next look. */
  async apply(stopped:()=>boolean){
   const recent=db.find<{data:string}>('event',{type:'finding.checking',ts:gt(store.now()-keepMs)},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data) as Checking);
   if(!recent.length)return;
   const tasks=new Map(db.find<{id:number,output:string|null,ended_at:number}>('task',{id:oneOf(recent.map(c=>c.task)),state:'done'},{cols:['id','output','ended_at']}).map(t=>[t.id,t]));
   const row=(id:number)=>db.get<Row>('finding',{id});
   for(const c of recent){
    const t=tasks.get(c.task);
    if(!t||!o.wanted(c.repo))continue;
    const says=checksSaid(t.output).filter(s=>c.findings.includes(s.id)),order=['fixed','known','same','minor','stands'];
    for(const s of says.sort((a,b)=>order.indexOf(a.says)-order.indexOf(b.says))){
     if(stopped())return;
     const r=row(s.id);
     if(!r||r.state!=='open')continue;
     const why=`${s.why||'checked'} (task ${c.task})`;
     try{
      // One a person put back, or that was reported again since, is not dismissed on the old word.
      if(s.says==='fixed'||s.says==='known'){if(r.updated_at<=t.ended_at)found.dismiss(r.id,s.says==='known'?`Known as #${s.of}: ${why}`:`Fixed: ${why}`,by)}
      else if(s.says==='same'){const into=row(s.of!);if(into&&into.repo.toLowerCase()===r.repo.toLowerCase()&&into.id!==r.id)found.merge(r.id,into.id,by)}
      else if(s.says==='minor'){if(r.severity!=='low'&&r.updated_at<=t.ended_at)found.lower(r.id,why,by)}
      else if(s.says==='stands'&&r.severity!=='low')await found.file(r.id,by,`Checked: ${why}`);
     }catch(e){
      o.log({level:'warn',job:'finding-checks',repo:c.repo,finding:s.id,error:String((e as Error)?.message??e).slice(0,200)});
      if(s.says==='stands')return;
     }
    }
   }
  },
 };
}
