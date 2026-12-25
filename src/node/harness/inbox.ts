import fs,{existsSync,mkdirSync,readdirSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {RoomDelivery} from '../../shared/bus';

// Room messages for a running agent (ARCHITECTURE.md, Rooms: live delivery). The node writes each
// message the hub pushes into the workspace's inbox, .kinetic/inbox/new/SEQ.txt, already escaped as
// the inside of a JSON string, and appends it to .kinetic/inbox.md for reading. The agent CLI's own
// hook (Claude Code and Codex: PostToolUse and Stop; Gemini CLI: AfterTool) runs inbox-hook.sh
// after every tool call: it claims the oldest new messages into showing/, as many as the CLI shows
// whole, prints them as the hook's additionalContext, so the agent reads them at its next step, and
// moves them to seen/. The node sees what is in seen/ and tells the hub it was read: the complete
// message, or its cut text and the call that returns the rest, was handed to the CLI. Whether the
// model took it in, nobody can tell. Agents without such a hook (OpenCode) are told in their prompt
// to read .kinetic/inbox.md between steps; there a tool's output that holds the message says so.
export const INBOX_ENV='KINETIC_INBOX';
export const HOOK_FILE='kinetic-inbox-hook.sh';

// The most one hook run prints, in bytes of the escaped files, which are never fewer than the bytes or UTF-16 units the
// CLI counts once it decoded them. Claude Code 2.1.352 shows 10,000 units of a hook's output and Codex 0.180 10,000
// bytes, but not the rest. Gemini CLI 0.74 shows about 40,000 characters, the tool's own output included, of which the last
// 32,000 have the hook's, and has no hook here when it stops, so it gets more at once.
const BATCH=9500,GEMINI_BATCH=30_000;

// POSIX sh with cat, mv, wc, tr and sed: the node did the JSON escaping.
// - Whose call it was: Claude Code and Codex run the hook for a subagent's tools too, and name it in agent_id at the top
//   level of the hook's input, which the main agent's lacks (agent_type alone does not tell: claude --agent sets it).
//   What the hook adds goes to that subagent only, so the messages are left for the main agent. sed blanks escapes, marks
//   the key, and drops the other strings and everything nested, as a tool's input or output may hold the key as well.
//   Gemini CLI 0.74 gives a subagent's calls no such field, but its stream has the main agent's calls only: while one of
//   its invoke_agent runs, the node keeps the file subagent (hold), and only that call itself shows messages.
// - A file is claimed with mv, its name ending in this process's number, before it is printed, so two hooks never show the
//   same message. What cannot be printed goes back to new/, and so does the claim of a hook that was killed.
// - On Stop (Claude Code, Codex) new messages keep the agent going instead: the reason is what it reads next.
export const HOOK_SCRIPT=`#!/bin/sh
# Written by Kinetic: shows the agent the room messages the hub sent it (see ${INBOX_ENV}).
d="\${${INBOX_ENV}:-\${GEMINI_CWD:-\${CLAUDE_PROJECT_DIR:-$PWD}}/.kinetic/inbox}"
call=$(LC_ALL=C tr '\\n\\r\\t' '   ' | LC_ALL=C sed -e 's/\\\\./_/g' -e 's/"agent_id" *: *"[^"][^"]*"/@/g' \\
 -e 's/"tool_name" *: *"invoke_agent"/%/g' -e 's/"[^"]*"//g' -e 's/^[^{]*{//' -e ':a' -e 's/{[^][{}]*}//g' -e 's/\\[[^][{}]*]//g' -e 'ta')
case $call in *@*) exit 0;; *%*) ;; *) [ ! -e "$d/subagent" ] || exit 0;; esac
[ -d "$d/new" ] || exit 0
mkdir -p "$d/showing" "$d/seen"
ev="\${1:-PostToolUse}"
max=${BATCH}
[ "$ev" != AfterTool ] || max=${GEMINI_BATCH}
for f in "$d"/showing/*; do
 [ -e "$f" ] || continue
 [ "\${f##*.}" != $$ ] && kill -0 "\${f##*.}" 2>/dev/null && continue
 b=\${f##*/}
 mv "$f" "$d/new/\${b%.*}" 2>/dev/null
done
out="" got="" n=0
for f in "$d"/new/*.txt; do
 size=$({ wc -c <"$f"; } 2>/dev/null) || continue
 [ -n "$got" ] && [ $((n+size)) -gt $max ] && break
 b=\${f##*/}
 mv "$f" "$d/showing/$b.$$" 2>/dev/null || continue
 text=$(cat "$d/showing/$b.$$") || { mv "$d/showing/$b.$$" "$f"; continue; }
 out="$out$text" got="$got $b" n=$((n+size))
done
[ -n "$got" ] || exit 0
trap '' PIPE
to=seen
if [ "$ev" = Stop ]; then
 printf '{"decision":"block","reason":"%s"}\\n' "$out" || to=new
else
 printf '{"hookSpecificOutput":{"hookEventName":"%s","additionalContext":"%s"}}\\n' "$ev" "$out" || to=new
fi
for b in $got; do mv "$d/showing/$b.$$" "$d/$to/$b"; done
[ $to = seen ]
`;

/** Writes the hook script where every run's config can name it (~/.kinetic/hooks); returns its path. */
export function writeHook(dir:string):string{
 mkdirSync(dir,{recursive:true});
 const file=join(dir,HOOK_FILE);
 if(!existsSync(file)||readFileSync(file,'utf8')!==HOOK_SCRIPT){const tmp=`${file}.${process.pid}.${Date.now()}`;writeFileSync(tmp,HOOK_SCRIPT,{mode:0o755});renameSync(tmp,file)}
 return file;
}
export const hookCommand=(script:string,event:string)=>`sh ${JSON.stringify(script)} ${event}`;

// A token's messages record its scope (rooms.ts): an operator's are not the lead's. Older ones carry none.
const who=(f:Record<string,unknown>)=>f.kind==='person'?`@${f.login} (a person)`:f.kind==='lead'||f.kind==='brain'?(f.name==='hub'?'the hub'
 :`${f.scope==='operator'?'an operator':'the lead'}${f.name?` (${f.name})`:''}`)
 :f.kind==='agent'?`${f.login?`@${f.login}'s agent`:'the agent'} on task ${f.task} (@agent:${f.task})`:'someone';
const MAX=8000;
// The first MAX UTF-16 units of a longer text, one fewer where that would split a surrogate pair.
const head=(t:string)=>t.slice(0,t.codePointAt(MAX-1)!>0xffff?MAX-1:MAX);
/**
 * How a message reads to the agent. A cut one names the read that returns it alone, however busy its room: room_read gives
 * the oldest after since first. So does, at its end, a whole one that is more than BATCH in bytes: Codex drops its middle.
 */
export function render(d:RoomDelivery):string{
 const pointer=`\n[cut: read the whole message with room_read {room: "${d.room}", since: ${d.seq-1}, limit: 1}]`,long=d.text.length>MAX;
 const body=`${headline(d)}\n${long?head(d.text)+pointer:d.text}\n`
  +`[If it needs an answer, answer in the room: room_post {room: "${d.room}", text, reply_to: ${d.seq}}.]`;
 return `${body}${!long&&Buffer.byteLength(body)>BATCH?pointer:''}\n\n`;
}
const headline=(d:RoomDelivery)=>`[Kinetic room message #${d.seq} in ${d.room} from ${who(d.from)}${d.kind!=='message'?`, a ${d.kind}`:''}${d.reply_to?`, answering message #${d.reply_to}`:''}]`;
/**
 * Whether a tool's output holds the whole of a message, and says which one it is (another may have the same text): under
 * its first line, as inbox.md has it, with the line numbers of OpenCode's read ("12: ") or without; escaped, as its file
 * in new/ has it; or as room_read's answer. A text cut at MAX is whole only in the last.
 */
function holds(out:string,d:RoomDelivery):boolean{
 // A cut message's missing tail could itself be a prefix of the generated pointer.
 if(d.text.length<=MAX){
  const text=`${headline(d)}\n${d.text}`;
  if(out.includes(text)||out.replace(/^\d+: /gm,'').includes(text)||out.includes(JSON.stringify(text).slice(1,-1)))return true;
 }
 try{
  const v=JSON.parse(out),rows=Array.isArray(v)?v:v?.items;
  return Array.isArray(rows)&&rows.some(r=>r?.seq===d.seq&&r.room===d.room&&r.text===d.text);
 }catch{return false}
}

export function inbox(kinetic:string){
 const dir=join(kinetic,'inbox'),fresh=join(dir,'new'),seen=join(dir,'seen'),tmp=join(dir,'tmp');
 for(const d of [fresh,seen,tmp])mkdirSync(d,{recursive:true});
 const name=(seq:number)=>`${String(seq).padStart(15,'0')}.txt`;
 // The hook can claim a file before even the first append returns. Remember publication
 // independently of completion: never recreate that file, even if new/ is now empty.
 const pending=new Map<number,{message:RoomDelivery,published:boolean}>();
 const had=new Map<number,RoomDelivery>(),reported=new Set<number>();
 // Keep both tool and hook evidence until the receipt is queued, even if seen/ disappears.
 const shown=new Set<number>();
 const seqs=(d:string)=>{try{return readdirSync(d).filter(f=>/^\d+\.txt$/.test(f)).map(f=>Number(f.slice(0,-4)))}catch{return []}};
 const md=join(kinetic,'inbox.md'),stage=join(tmp,'inbox.md');
 // An append can throw after writing some or all of the bytes. Restore only complete
 // records, in commit order, before allowing any more appends. Never truncate in place.
 let dirty=false;
 function repair(){
  fs.writeFileSync(stage,Array.from(had.values(),render).join(''));
  fs.renameSync(stage,md);
  dirty=false;
 }
 function mark(seq:number){try{renameSync(join(fresh,name(seq)),join(seen,name(seq)))}catch{}}
 return {
  dir,
  /** True on first completion. On error the caller can retry this sequence or give it up. */
  put(d:RoomDelivery):boolean{
   const seq=d.seq;
   if(had.has(seq))return false;
   const entry=pending.get(seq)??{message:d,published:false};
   pending.set(seq,entry);
   const f=name(seq),body=render(entry.message);
   if(!entry.published){
    fs.writeFileSync(join(tmp,f),JSON.stringify(body).slice(1,-1));
    fs.renameSync(join(tmp,f),join(fresh,f));
    entry.published=true;
   }
   if(dirty)repair();
   try{fs.appendFileSync(md,body)}catch(e){
    dirty=true;
    try{repair()}catch{} // Still dirty: another delivery will retry the repair first.
    throw e;
   }
   pending.delete(seq);
   had.set(seq,entry.message);
   if(shown.has(seq))mark(seq);
   return true;
  },
  forget(seq:number){
   pending.delete(seq);shown.delete(seq);
   try{rmSync(join(tmp,name(seq)),{force:true})}catch{}
   if(dirty)try{repair()}catch{} // A later append still has to repair first.
  },
  /** A completed tool can show even a pending message (for example via room_read). */
  output(text:string){
   for(const [s,entry] of pending)if(holds(text,entry.message))shown.add(s);
   for(const s of seqs(fresh)){const d=had.get(s);if(d&&!reported.has(s)&&holds(text,d)){shown.add(s);mark(s)}}
  },
  /** Whether a subagent runs whose hook calls do not say so (Gemini CLI): the messages wait for the main agent meanwhile. */
  hold(on:boolean){const f=join(dir,'subagent');try{if(on)writeFileSync(f,'');else rmSync(f,{force:true})}catch{}},
  /** Consume evidence only when the caller has queued the read receipt. */
  read(report:(seq:number)=>boolean=()=>true):number[]{
   for(const s of seqs(seen))if(!reported.has(s)&&(had.has(s)||pending.get(s)?.published))shown.add(s);
   const out=[...shown].filter(s=>had.has(s)).sort((a,b)=>a-b).filter(report);
   for(const s of out){reported.add(s);shown.delete(s)}
   return out;
  },
 };
}
export type Inbox=ReturnType<typeof inbox>;
