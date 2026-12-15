import type {Database} from 'bun:sqlite';
import {readFileSync} from 'node:fs';
import {coordinator,Refused} from './coordinator';
import {RoomError,rooms} from './rooms';
import {store} from './store';
import {createToken,listTokens,revokeToken} from './tokens';

// Operator commands on a hub's database: roles, tokens, mutes and the
// "waiting on you" list. Approvals go through the running hub when it answers,
// so the waiting agent hears the decision at once; otherwise they are written
// to the database and seen when the hub next starts.

export type Io={out:(line:string)=>void,err:(line:string)=>void};
export type Reach=(tool:string,args:Record<string,unknown>,token:string)=>Promise<{ok:boolean,text:string}|null>;   // null: hub not reachable

const when=(ms:number)=>new Date(ms).toISOString().replace('T',' ').slice(0,16);

export async function admin(db:Database,command:string,args:string[],flags:Map<string,string>,io:Io,reach?:Reach):Promise<number>{
 const s=store(db),coord=coordinator(s),r=rooms(s,(task,request,decision)=>coord.resumed(task,request,decision));
 const usage=(text:string)=>{io.err(`Usage: kinetic-hub ${text}`);return 2};
 try{
  if(command==='role'){
   const [sub,name]=args;
   if(sub==='list'&&!name){
    for(const role of coord.roles())io.out(`${role.name}\tv${role.version}\t${when(role.updated_at)}\t${role.prompt.split('\n')[0]!.slice(0,80)}`);
    return 0;
   }
   if(sub==='show'&&name){const role=coord.role(name);if(!role){io.err(`No role ${name}.`);return 1}io.out(role.prompt);return 0}
   if(sub==='set'&&name){
    const file=flags.get('prompt-file');
    if(!file||file==='true')return usage('role set NAME --prompt-file=FILE');
    let prompt:string;
    try{prompt=readFileSync(file,'utf8')}catch(e){io.err(`Cannot read ${file}: ${(e as NodeJS.ErrnoException).code??(e as Error).message}`);return 1}
    io.err(`Role ${name} is now version ${coord.defineRole(name,prompt)}.`);
    return 0;
   }
   if(sub==='rm'&&name){
    if(!coord.removeRole(name)){io.err(`No role ${name}.`);return 1}
    io.err(`Removed role ${name}. Labels kinetic:${name} no longer open tasks.`);
    return 0;
   }
   return usage('role list | role show NAME | role set NAME --prompt-file=FILE | role rm NAME');
  }
  if(command==='token'){
   const [sub,name]=args;
   if(sub==='create'&&name){
    const token=createToken(db,name);
    io.err(`Token ${name} created. It is shown only now; give it to the MCP client or bus client as a bearer token:`);
    io.out(token);
    return 0;
   }
   if(sub==='list'&&!name){for(const t of listTokens(db))io.out(`${t.name}\tcreated ${when(t.created_at)}`);return 0}
   if(sub==='revoke'&&name){if(!revokeToken(db,name)){io.err(`No token ${name}.`);return 1}io.err(`Revoked ${name}.`);return 0}
   return usage('token create NAME | token list | token revoke NAME');
  }
  if(command==='mute'||command==='unmute'){
   const [who]=args;
   if(!who||args.length>1){
    if(command==='mute'&&!who){for(const m of db.query<{who:string,at:number},[]>('SELECT who,at FROM mute ORDER BY who').all())io.out(`${m.who}\tsince ${when(m.at)}`);return 0}
    return usage(`${command} LOGIN|TOKEN`);
   }
   const name=who.replace(/^@/,'');
   if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name))return usage(`${command} LOGIN|TOKEN`);
   if(command==='mute')db.run('INSERT INTO mute (who,at) VALUES (?,?) ON CONFLICT DO NOTHING',[name,Date.now()]);
   else if(!db.run('DELETE FROM mute WHERE lower(who)=lower(?)',[name]).changes){io.err(`${name} is not muted.`);return 1}
   io.err(command==='mute'?`Muted ${name}: its messages are refused in every room.`:`Unmuted ${name}.`);
   return 0;
  }
  if(command==='waiting'){
   const list=r.waiting();
   if(!list.length){io.err('Nothing is waiting on you.');return 0}
   for(const w of list)io.out(`${w.request}\t${w.repo}#${w.number} task ${w.task} (${w.role})\t${String(w.from?.login??'agent')}: ${w.text.replace(/\s+/g,' ').slice(0,200)}`);
   io.err('Answer with kinetic-hub approve SEQ [text] or kinetic-hub deny SEQ [text].');
   return 0;
  }
  if(command==='approve'||command==='deny'){
   const [seq,...words]=args;
   if(!seq||!/^\d{1,15}$/.test(seq))return usage(`${command} SEQ [text]`);
   const request=r.message(Number(seq));
   if(!request||request.kind!=='approval.request'){io.err(`${seq} is not an approval request; see kinetic-hub waiting.`);return 1}
   const text=words.join(' ')||(command==='approve'?'Approved.':'Denied.');
   const decision=command==='approve'?'approve':'deny';
   const args2={room:request.room,text,kind:'approval.reply',reply_to:request.seq,decision};
   if(reach){
    // A one-off token, so the running hub posts the reply and wakes the agent.
    const name=`cli-${process.pid}-${Date.now()}`,token=createToken(db,name);
    try{
     const answer=await reach('room.post',args2,token);
     if(answer){
      if(!answer.ok){io.err(answer.text);return 1}
      io.err(`${command==='approve'?'Approved':'Denied'} ${seq}; the agent has the decision.`);
      return 0;
     }
    }finally{revokeToken(db,name)}
   }
   r.post({kind:'brain',name:'operator',key:'cli'},request.room,text,{kind:'approval.reply',reply_to:request.seq,decision});
   io.err(`${command==='approve'?'Approved':'Denied'} ${seq}. The hub was not reachable: a running agent hears it when the hub next starts.`);
   return 0;
  }
 }catch(e){
  if(e instanceof Refused||e instanceof RoomError||e instanceof Error){io.err(e.message);return 1}
  throw e;
 }
 return usage('role|token|mute|unmute|waiting|approve|deny ...');
}
