import {appendFileSync,existsSync,mkdirSync,readdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {RoomDelivery} from '../../shared/bus';

// Room messages for a running agent (ARCHITECTURE.md, Rooms: live delivery). The node writes each
// message the hub pushes into the workspace's inbox, .kinetic/inbox/new/SEQ.txt, already escaped as
// the inside of a JSON string, and appends it to .kinetic/inbox.md for reading. The agent CLI's own
// hook (Claude Code and Codex: PostToolUse and Stop; Gemini CLI: AfterTool) runs inbox-hook.sh
// after every tool call: it moves what is new to seen/ and prints it as the hook's
// additionalContext, so the agent reads it at its next step. The node sees what moved to seen/ and
// tells the hub the agent read it. Agents without such a hook (OpenCode) are told in their prompt
// to read .kinetic/inbox.md between steps.
export const INBOX_ENV='KINETIC_INBOX';
export const HOOK_FILE='kinetic-inbox-hook.sh';

// POSIX sh, no other tool: the node did the JSON escaping. A file is claimed with mv before it is
// printed, so two hooks never show the same message twice. On Stop (Claude Code, Codex) new
// messages keep the agent going instead: the reason is what it reads next.
export const HOOK_SCRIPT=`#!/bin/sh
# Written by Kinetic: shows the agent the room messages the hub sent it (see ${INBOX_ENV}).
cat >/dev/null
d="\${${INBOX_ENV}:-\${GEMINI_CWD:-\${CLAUDE_PROJECT_DIR:-$PWD}}/.kinetic/inbox}"
[ -d "$d/new" ] || exit 0
mkdir -p "$d/seen"
out=""
for f in "$d"/new/*.txt; do
 [ -e "$f" ] || continue
 b=\${f##*/}
 mv "$f" "$d/seen/$b" 2>/dev/null || continue
 out="$out$(cat "$d/seen/$b")"
done
[ -n "$out" ] || exit 0
ev="\${1:-PostToolUse}"
if [ "$ev" = Stop ]; then
 printf '{"decision":"block","reason":"%s"}\\n' "$out"
else
 printf '{"hookSpecificOutput":{"hookEventName":"%s","additionalContext":"%s"}}\\n' "$ev" "$out"
fi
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
/** How a message reads to the agent. A cut one names the read that returns it alone, however busy its room: room_read gives the oldest after since first. */
export function render(d:RoomDelivery):string{
 const text=d.text.length>MAX?head(d.text)+`\n[cut: read the whole message with room_read {room: "${d.room}", since: ${d.seq-1}, limit: 1}]`:d.text;
 return `[Kinetic room message #${d.seq} in ${d.room} from ${who(d.from)}${d.kind!=='message'?`, a ${d.kind}`:''}${d.reply_to?`, answering message #${d.reply_to}`:''}]\n${text}\n`
  +`[If it needs an answer, answer in the room: room_post {room: "${d.room}", text, reply_to: ${d.seq}}.]\n\n`;
}

export function inbox(kinetic:string){
 const dir=join(kinetic,'inbox'),fresh=join(dir,'new'),seen=join(dir,'seen'),tmp=join(dir,'tmp');
 for(const d of [fresh,seen,tmp])mkdirSync(d,{recursive:true});
 const name=(seq:number)=>`${String(seq).padStart(15,'0')}.txt`;
 const reported=new Set<number>();
 const seqs=(d:string)=>{try{return readdirSync(d).filter(f=>/^\d+\.txt$/.test(f)).map(f=>Number(f.slice(0,-4)))}catch{return []}};
 return {
  dir,
  /** Puts a message in the inbox; false if it was there already. */
  put(d:RoomDelivery):boolean{
   const f=name(d.seq);
   if(existsSync(join(fresh,f))||existsSync(join(seen,f)))return false;
   const body=render(d);
   writeFileSync(join(tmp,f),JSON.stringify(body).slice(1,-1));
   renameSync(join(tmp,f),join(fresh,f));
   appendFileSync(join(kinetic,'inbox.md'),body);
   return true;
  },
  /** Marks everything in the inbox as read (the agent read inbox.md). */
  readAll(){for(const s of seqs(fresh))try{renameSync(join(fresh,name(s)),join(seen,name(s)))}catch{}},
  /** Messages the agent was shown since the last call. */
  read():number[]{const out=seqs(seen).filter(s=>!reported.has(s)).sort((a,b)=>a-b);for(const s of out)reported.add(s);return out},
 };
}
export type Inbox=ReturnType<typeof inbox>;
