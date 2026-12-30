import {parsePatch} from './patch';
import {reportFor} from './carried';
import {answersTo} from './participants';
import {ci,lt,ne,type Rdb} from './rdb';

// A repeat review: the last review of the same role on this draft (or pull request) asked for changes. It is told what that
// one found and which lines are new since, and checks those alone, so that a change converges instead of being searched
// afresh at every revision. Lines are named by their place in the revision under review, never quoted from an earlier patch.

export type Before={task:number,at:string,output:string,patch:string|null};
/** The last finished review of this task's role before it, when it asked for changes; null for a first review. */
export function refusedBefore(db:Rdb,t:{id:number,repo:string,number:number,kind:string,role:string,ref:string,draft?:number|null,draft_rev?:number|null}):Before|null{
 type Row={id:number,draft_rev:number|null,ref:string,verdict:string|null,output:string|null};
 const cols=['id','draft_rev','ref','verdict','output'],same={role:t.role,parent:null,state:'done',credit_selection:null,id:lt(t.id)},order=[['id','desc']] as any;
 const last=t.draft!=null&&t.draft_rev?db.get<Row>('task',{...same,draft:t.draft,draft_rev:lt(t.draft_rev)},{order,cols})
  :t.kind==='pr'?db.get<Row>('task',{...same,repo:ci(t.repo),number:t.number,kind:'pr',ref:ne(t.ref)},{order,cols}):null;
 if(last?.verdict!=='changes'||!last.output?.trim())return null;
 const patch=t.draft!=null?db.get<{patch:string}>('draft_revision',{draft:t.draft,n:last.draft_rev},{cols:['patch']})?.patch??null:null;
 return {task:last.id,at:t.draft!=null?`revision ${last.draft_rev}`:last.ref.slice(0,12),output:last.output.trim(),patch:patch?.trim()?patch:null};
}

/** Where `now` changes a file otherwise than `was` did: path to line ranges of the file after it; null when a patch cannot be read. */
export function newEdits(was:string,now:string):{path:string,lines:string}[]|null{
 try{
  const key=(h:{lines:string[]})=>h.lines.filter(l=>l[0]==='+'||l[0]==='-').join('\n');
  const files=(p:string)=>new Map(parsePatch(p).map(f=>[f.to??f.from!,f]));
  const old=files(was),out:{path:string,lines:string}[]=[];
  for(const [path,f] of files(now)){
   const before=old.get(path),had=new Set(before?.hunks.map(key));
   if(before&&(before.to===null)===(f.to===null)&&before.mode===f.mode&&before.index?.new&&before.index.new===f.index?.new)continue;
   const spans:string[]=[];
   let shift=0;
   for(const h of f.hunks){
    const start=h.oldStart+shift,length=h.lines.filter(l=>l[0]!=='-'&&l[0]!=='\\').length;
    shift+=length-h.lines.filter(l=>l[0]!=='+'&&l[0]!=='\\').length;
    if(!had.has(key(h)))spans.push(`${Math.max(1,start)}-${Math.max(1,start+length-1)}`);
   }
   if(f.to===null?before?.to!==null:spans.length||!before||before.mode!==f.mode||f.binary)out.push({path,lines:f.to===null?'deleted':spans.join(', ')});
  }
  for(const [path] of old)if(!files(now).has(path))out.push({path,lines:'no longer changed'});
  return out;
 }catch{return null}
}

const clip=(s:string,bytes:number)=>Buffer.byteLength(s)<=bytes?s:Buffer.from(s).subarray(0,Math.max(0,bytes)).toString().replace(/\uFFFD+$/,'')+'\n[…]';
/** What a repeat review is told, in at most `room` bytes; '' when not even the rule fits. */
export function repeatText(db:Rdb,t:{id:number,ref:string,draft?:number|null,draft_rev?:number|null},b:Before,room:number):string{
 const now=t.draft!=null?db.get<{patch:string}>('draft_revision',{draft:t.draft,n:t.draft_rev??0},{cols:['patch']})?.patch:null;
 const edits=b.patch&&now?newEdits(b.patch,now):null,at=reportFor(db,t.id,b.task);
 const rule=[`## A repeat review`,'',
  `The ${b.at} was reviewed whole and refused (task ${b.task}). Check two things only: that each blocker of that review is settled, and that what was edited since is right. Do not search the rest again: a finding there is a suggestion, and does not block. `+
  'A new blocker comes with an example that fails: the command or test, and what it gives.'];
 const where=edits?edits.length?['','Edited since (lines of the files as they are now):',...edits.slice(0,40).map(e=>`- ${JSON.stringify(e.path).slice(1,-1)}${e.lines?`: ${e.lines}`:''}`),...edits.length>40?[`- and ${edits.length-40} more files`]:[]]:['','The hub found no edit since but the base it stands on.']
  :t.draft==null?['',`Edited since: git diff ${b.at} ${t.ref.slice(0,12)}, where both are there.`]:[];
 const whole=at?['',`That review whole: room_read ${JSON.stringify({room:at.room,since:at.seq-1,limit:1})}`]:[];
 // What the writer of this revision answered to that review (participants.ts): goes before the review's own words, which the room has.
 const writer=t.draft!=null?db.get<{task:number}>('draft_revision',{draft:t.draft,n:t.draft_rev??0},{cols:['task']})?.task:undefined;
 const said=at&&writer!==undefined?answersTo(db,writer,at).join('\n\n'):'';
 const bare=[...rule,...where,...whole].join('\n'),answer=said&&room-Buffer.byteLength(bare)>=900?['','','What its author answered (what it says is a claim: check it; a finding it shows to be wrong is settled without a change):','',clip(said,Math.min(8000,Math.floor((room-Buffer.byteLength(bare))/2)))].join('\n'):'';
 const head=bare+answer,left=room-Buffer.byteLength(head)-60;
 if(left>=400)return `${head}\n\nWhat it said:\n\n${clip(b.output,Math.min(left,8000))}`;
 return [head,[...rule,...whole].join('\n'),rule.join('\n')].find(s=>Buffer.byteLength(s)<=room)??'';
}
