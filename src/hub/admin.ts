import type {Rdb} from './rdb';
import {builtinRefusal,catalogRole} from './catalog';
import {readFileSync} from 'node:fs';
import {coordinator,Refused} from './coordinator';
import {EFFORTS,isEffort,isTier,TIERS,type Effort,type Tier} from '../shared/bus';
import {rules as makeRules,type Rule} from './rules';
import {projectSwitch} from './projects';
import {settings as makeSettings,settingsOf} from './settings';
import {RoomError,rooms} from './rooms';
import {store} from './store';
import {goalService,GoalServiceError,localDbOperator} from './goal-service';
import {createToken,createTokenLogged,listTokens,mute,revokeToken,revokeTokenLogged,setTokenGithubLogged,unmute} from './tokens';

// Operator commands on a hub's database: roles, rules, projects on and off, tokens, mutes and the
// "waiting on you" list. Changes go through the running hub's MCP endpoint when
// it answers, with a one-off token, so their events stream live and a waiting
// agent hears a decision at once. Only when no hub is running are they written
// to the database directly.

export type Io={out:(line:string)=>void,err:(line:string)=>void};
export type Reach=(tool:string,args:Record<string,unknown>,token:string)=>Promise<{ok:boolean,text:string}|null>;   // null: hub not reachable

const when=(ms:number)=>new Date(ms).toISOString().replace('T',' ').slice(0,16);

export async function admin(db:Rdb,command:string,args:string[],flags:Map<string,string>,io:Io,reach?:Reach):Promise<number>{
 // One goal's flow, as a board operator reads it (goal-service.ts, localGoalFlow): the same JSON, on one line. A read
 // of this database by whom can open it, in this process or in the running hub's through its admin socket; never
 // through MCP, so no token is made. Answered before the other commands' rooms and coordinator are made, which may
 // write: this reads the store alone and writes nothing. Refusals are the service's.
 if(command==='goal'){
  const [sub,repo,key]=args;
  if(sub!=='flow'||!repo||!key||args.length!==3){io.err('Usage: kinetic-hub goal flow OWNER/NAME KEY');return 2}
  try{io.out(JSON.stringify(goalService({store:store(db)}).localGoalFlow(localDbOperator(),{repo,key})))}
  catch(e){if(!(e instanceof GoalServiceError))throw e;io.err(e.message);return e.code==='invalid'?2:1}
  return 0;
 }
 const s=store(db),coord=coordinator(s),r=rooms(s,(task,request,decision)=>coord.resumed(task,request,decision));
 const usage=(text:string)=>{io.err(`Usage: kinetic-hub ${text}`);return 2};
 // The tool's result through the running hub; null when no hub answers.
 async function viaHub(tool:string,args:Record<string,unknown>):Promise<{ok:boolean,text:string}|null>{
  if(!reach)return null;
  const name=`cli-${process.pid}-${Date.now()}`,token=createToken(db,name);
  try{return await reach(tool,args,token)}finally{revokeToken(db,name)}
 }
 // Runs a change through the hub, or directly; returns the parsed result, or null after reporting a refusal.
 async function change<T>(tool:string,args:Record<string,unknown>,direct:()=>T):Promise<T|Record<string,any>|null>{
  const answer=await viaHub(tool,args);
  if(!answer)return direct();
  if(!answer.ok){io.err(answer.text);return null}
  return JSON.parse(answer.text);
 }
 try{
  if(command==='role'){
   const [sub,name]=args;
   // --project=OWNER/NAME: that project's role rather than the hub-wide one.
   const project=flags.get('project');
   if(project==='true')return usage('role ... --project=OWNER/NAME');
   const scope=project?` of ${project}`:'';
   if(sub==='list'&&!name){
    // built in: a hub-wide role of the catalog (catalog.ts).
    for(const role of coord.roles())io.out(`${role.name}${role.project?`@${role.project}`:''}\tv${role.version}${!role.project&&catalogRole(role.name)?.prompt===role.prompt?'\tbuilt in':''}\t${when(role.updated_at)}${role.model||role.effort?`\t${[role.model&&`model ${role.model}`,role.effort&&`effort ${role.effort}`].filter(Boolean).join(' ')}`:''}\t${role.prompt.split('\n')[0]!.slice(0,80)}`);
    return 0;
   }
   if(sub==='show'&&name){const role=coord.roleIn(name,project??'');if(!role){io.err(`No role ${name}${scope}.`);return 1}io.out(role.prompt);return 0}
   if(sub==='set'&&name){
    const file=flags.get('prompt-file');
    if(!file||file==='true')return usage('role set NAME --prompt-file=FILE [--model=fast|standard|strong|none] [--effort=low|medium|high|xhigh|max|none]');
    // --model and --effort: what its tasks run with at least; none clears one, omitted keeps it.
    const run:{model?:Tier|null,effort?:Effort|null}={};
    for(const [flag,ok,list] of [['model',isTier,TIERS],['effort',isEffort,EFFORTS]] as const){
     const v=flags.get(flag);if(v===undefined)continue;
     if(v!=='none'&&!ok(v)){io.err(`--${flag} is one of ${list.join(', ')}, or none to clear it`);return 2}
     (run as Record<string,string|null>)[flag]=v==='none'?null:v;
    }
    let prompt:string;
    try{prompt=readFileSync(file,'utf8')}catch(e){io.err(`Cannot read ${file}: ${(e as NodeJS.ErrnoException).code??(e as Error).message}`);return 1}
    const builtin=builtinRefusal(db,name,project,prompt);
    if(builtin){io.err(builtin);return 1}
    const r=await change('role_define',{name,prompt,...project?{project}:{},...run},()=>({version:coord.defineRole(name,prompt,undefined,project,undefined,run)}));
    if(!r)return 1;
    io.err(`Role ${name}${scope} is now version ${r.version}.`);
    return 0;
   }
   if(sub==='rm'&&name){
    const builtin=builtinRefusal(db,name,project);
    if(builtin){io.err(builtin);return 1}
    const r=await change('role_remove',{name,...project?{project}:{}},()=>{if(!coord.removeRole(name,undefined,project))throw Error(`No role ${name}${scope}.`);return {removed:name}});
    if(!r)return 1;
    io.err(`Removed role ${name}${scope}. It is no longer given${project?` in ${project}, unless the hub has a role ${name}`:''}.`);
    return 0;
   }
   return usage('role list | role show NAME [--project=OWNER/NAME] | role set NAME --prompt-file=FILE [--model=TIER|none] [--effort=LEVEL|none] [--project=OWNER/NAME] | role rm NAME [--project=OWNER/NAME]');
  }
  // What people want the lead to keep to (memory.ts): theirs, so the lead does not change it.
  if(command==='note'){
   const [sub,id]=args,project=flags.get('project'),title=flags.get('title'),file=flags.get('text-file');
   const how='note add --title=TITLE --text-file=FILE [--project=OWNER/NAME] | note rm ID --why=TEXT';
   if(project==='true')return usage(how);
   const run=async(tool:string,a:Record<string,unknown>)=>{
    const r=await viaHub(tool,a);
    if(!r){io.err('The hub does not answer: it has to run for this.');return null}
    if(!r.ok){io.err(r.text);return null}
    return JSON.parse(r.text);
   };
   if(sub==='add'&&!id&&title&&title!=='true'&&file&&file!=='true'){
    let text:string;
    try{text=readFileSync(file,'utf8')}catch(e){io.err(`Cannot read ${file}: ${(e as NodeJS.ErrnoException).code??(e as Error).message}`);return 1}
    const r=await run('remember',{title,text,...project?{repo:project}:{}});
    if(!r)return 1;
    io.err(`The lead has note ${r.note.id}${project?` for ${project}`:''}.`);
    return 0;
   }
   if(sub==='rm'&&/^\d+$/.test(id??'')&&flags.get('why')){
    if(!await run('forget',{id:Number(id),why:flags.get('why')}))return 1;
    io.err(`Note ${id} is gone.`);
    return 0;
   }
   return usage(how);
  }
  if(command==='rule'){
   const [sub,name]=args;
   const project=flags.get('project');
   if(project==='true')return usage('rule ... --project=OWNER/NAME');
   const scope=project?` of ${project}`:'';
   const pipeline=makeRules(s,coord,null);
   const line=(r:Rule&{fired?:number,off?:boolean})=>`${r.name}${r.project?`@${r.project}`:''}\tv${r.version}${r.builtin?'\tbuilt in':''}${r.off?'\toff':''}\ton ${r.on.join(',')}\t${r.roles.map(x=>x.role).join(',')}${r.fired!==undefined?`\topened ${r.fired}`:''}`;
   if(sub==='list'&&!name){for(const r of pipeline.list())io.out(line(r));return 0}
   if(sub==='show'&&name){
    const r=pipeline.get(name,project);
    if(!r){io.err(`No rule ${name}${scope}.`);return 1}
    io.out(JSON.stringify({on:r.on,roles:r.roles,when:r.when},null,1));
    return 0;
   }
   if(sub==='set'&&name){
    const file=flags.get('file');
    if(!file||file==='true')return usage('rule set NAME --file=RULE.json');
    let spec:Record<string,unknown>;
    try{spec=JSON.parse(readFileSync(file,'utf8'))}catch(e){io.err(`Cannot read ${file}: ${(e as NodeJS.ErrnoException).code??(e as Error).message}`);return 1}
    if(!spec||typeof spec!=='object'||Array.isArray(spec)){io.err(`${file} holds one rule: {"on": ..., "roles": [...], "when": {...}}`);return 1}
    const r=await change('rule_define',{name,on:spec.on,roles:spec.roles,...spec.when!==undefined?{when:spec.when}:{},...project?{project}:{}},()=>pipeline.define(name,spec,undefined,project));
    if(!r)return 1;
    io.err(`Rule ${name}${scope} is now version ${r.version}.`);
    return 0;
   }
   if(sub==='rm'&&name){
    const r=await change('rule_remove',{name,...project?{project}:{}},()=>{if(!pipeline.remove(name,undefined,project))throw Error(`No rule ${name}${scope}.`);return {removed:name}});
    if(!r)return 1;
    io.err(`Removed rule ${name}${scope}. Tasks it opened go on.`);
    return 0;
   }
   // A rule on or off (settings.ts): for the hub, or with --project for one project. Built-in rules are turned off, not removed.
   if((sub==='on'||sub==='off')&&name&&args.length===2){
    const on=sub==='on';
    const r=await change('rule_switch',{name,on,...project?{project}:{}},()=>makeSettings(s).set(project??null,`rule:${name}`,on?'on':'off',{cli:true}));
    if(!r)return 1;
    if(!r.changed)io.err(`Rule ${name} is already ${sub}${project?` in ${project}`:' for the hub'}.`);
    else io.err(`Rule ${name} is ${sub}${project?` in ${project}`:' for the hub'}.`);
    return 0;
   }
   return usage('rule list | rule show NAME [--project=OWNER/NAME] | rule set NAME --file=RULE.json [--project=OWNER/NAME] | rule rm NAME [--project=OWNER/NAME] | rule on|off NAME [--project=OWNER/NAME]');
  }
  if(command==='project'){
   const [sub,repo]=args;
   const switcher=projectSwitch(s);
   if(sub==='list'&&!repo){
    const list=switcher.list();
    if(!list.length){io.err('No projects yet: install the Kinetic GitHub App on a repository.');return 0}
    for(const p of list)io.out(`${p.repo}\t${p.active?'on':'paused'}${p.watch_ci?'\twatching ci':''}${p.autofill?'':'\tno auto-fill'}${p.live?`\t${p.live} live${p.open?`, ${p.open} queued`:''}`:''}`);
    return 0;
   }
   if((sub==='on'||sub==='off')&&repo&&args.length===2){
    if(!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repo))return usage(`project ${sub} OWNER/NAME`);
    const active=sub==='on';
    const r=await change('project_set',{repo,active},()=>switcher.set(repo,active,{cli:true}));
    if(!r)return 1;
    const name=String(r.repo??repo);
    if(!r.changed)io.err(`${name} is already ${active?'on':'paused'}.`);
    else io.err(active?`${name} is on: its live tasks are checked against GitHub${reach?'':' when the hub next starts'}, and its queued tasks are handed out.`
     :`${name} is paused: Kinetic takes in no new work there and its queued tasks wait; live tasks finish.`);
    return 0;
   }
   // Watching the default branch's checks (pull-rounds.ts): a red commit there asks the maintainers and operators.
   if(sub==='ci'&&repo&&args.length===3&&(args[2]==='on'||args[2]==='off')){
    if(!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repo))return usage('project ci OWNER/NAME on|off');
    const on=args[2]==='on';
    const r=await change('project_set',{repo,watch_ci:on},()=>switcher.watchCi(repo,on,{cli:true}));
    if(!r)return 1;
    const name=String(r.repo??repo);
    if(!r.changed)io.err(`${name} ${on?'already has':'has no'} its default branch's checks watched.`);
    else io.err(on?`${name}: a commit of its default branch whose checks fail is now a question to its maintainers and the operators.`:`${name}: its default branch's checks are no longer watched.`);
    return 0;
   }
   // Auto-fill (autofill.ts): the hub fills free agents from the project's backlog by itself.
   if(sub==='autofill'&&repo&&args.length===3&&(args[2]==='on'||args[2]==='off')){
    if(!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repo))return usage('project autofill OWNER/NAME on|off');
    const on=args[2]==='on';
    const r=await change('project_set',{repo,autofill:on},()=>switcher.autofill(repo,on,{cli:true}));
    if(!r)return 1;
    const name=String(r.repo??repo);
    if(!r.changed)io.err(`${name}: auto-fill is already ${on?'on':'off'}.`);
    else io.err(on?`${name}: the hub fills free agents from its backlog (triage, and fix after a triage with ACCEPT).`:`${name}: the hub no longer fills free agents from its backlog; the lead hears hub.underused.`);
    return 0;
   }
   // The built-in pipeline's settings (settings.ts).
   const repoOk=(r:string|undefined):r is string=>!!r&&/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(r);
   if(sub==='show'&&repoOk(repo)&&args.length===2){
    const st=settingsOf(db,repo);
    io.out(`work\t${st.work}\nautopublish\t${st.autopublish?'on':'off'}\nautomerge\t${st.automerge}\nreview_delivery\t${st.review_delivery}\nlead_merges_people_prs\t${st.lead_merges_people_prs?'on':'off'}\nlead_merges_own_prs\t${st.lead_merges_own_prs?'on':'off'}\nimportance\t${st.importance}\naudit\t${st.audit?'on':'off'}\nreadiness\t${st.readiness?'on':'off'}${st.rules_off.length?`\nrules off\t${st.rules_off.join(', ')}`:''}`);
    return 0;
   }
   const keys:Record<string,[string,string[]]>={work:['work',['auto','given']],autopublish:['autopublish',['on','off']],automerge:['automerge',['off','kinetic']],reviews:['review_delivery',['comment','request_changes','off']],'lead-merges':['lead_merges_people_prs',['on','off']],'lead-merges-own':['lead_merges_own_prs',['on','off']],importance:['importance',['low','normal','high']],audit:['audit',['on','off']],readiness:['readiness',['on','off']]};
   const k=keys[sub??''];
   if(k&&repoOk(repo)&&args.length===3&&k[1].includes(args[2]!)){
    const r=await change('project_set',{repo,[k[0]]:args[2]},()=>makeSettings(s).apply(repo,{[k[0]]:args[2]},{cli:true}));
    if(!r)return 1;
    const changed=(r.set as Record<string,{changed:boolean}>|undefined)?.[k[0]]?.changed;
    io.err(`${String(r.repo??repo)}: ${k[0]} ${changed?'is now':'is already'} ${args[2]}.`);
    return 0;
   }
   if(sub==='rule'&&repoOk(repo)&&args.length===4&&(args[3]==='on'||args[3]==='off')){
    const r=await change('project_set',{repo,rules:{[args[2]!]:args[3]}},()=>makeSettings(s).apply(repo,{rules:{[args[2]!]:args[3]}},{cli:true}));
    if(!r)return 1;
    const changed=(r.set as Record<string,{changed:boolean}>|undefined)?.[`rule:${args[2]}`]?.changed;
    io.err(`${String(r.repo??repo)}: rule ${args[2]} ${changed?'is now':'is already'} ${args[3]}.`);
    return 0;
   }
   return usage('project list | project on OWNER/NAME | project off OWNER/NAME | project ci OWNER/NAME on|off | project autofill OWNER/NAME on|off | project show OWNER/NAME | project work OWNER/NAME auto|given | project autopublish OWNER/NAME on|off | project audit OWNER/NAME on|off | project readiness OWNER/NAME on|off | project automerge OWNER/NAME off|kinetic | project reviews OWNER/NAME comment|request_changes|off | project lead-merges OWNER/NAME on|off | project lead-merges-own RayforceDB/kinetic on|off | project importance OWNER/NAME low|normal|high | project rule OWNER/NAME RULE on|off');
  }
  if(command==='token'){
   const [sub,name]=args;
   if(sub==='create'&&name){
    // --lead makes a lead token (--brain, its name before 1.2.0, too).
    const scope=flags.has('lead')||flags.has('brain')?'lead' as const:flags.has('advisor')?'advisor' as const:'operator' as const;
    // --github LOGIN: the lead's GitHub login, only for the avatar the board shows beside what it says.
    const github=flags.get('github');
    if(github==='true')return usage('token create NAME --lead --github LOGIN');
    if(github!==undefined&&scope==='operator'){io.err('Only a lead or advisor token has a GitHub login: add --lead or --advisor.');return 1}
    const r=await change('token_create',{name,scope,...github!==undefined?{github}:{}},()=>({token:createTokenLogged(s,name,scope,undefined,github)}));
    if(!r)return 1;
    const token=r.token as string;
    io.err(`Token ${name} created. It is shown only now; give it to the MCP client or bus client as a bearer token:`);
    io.out(token);
    return 0;
   }
   if(sub==='list'&&!name){for(const t of listTokens(db))io.out(`${t.name}\t${t.scope}\tcreated ${when(t.created_at)}${t.github?`\tgithub ${t.github}`:''}`);return 0}
   if(sub==='github'&&name){
    // Sets or clears an existing lead token's GitHub login; the token itself stays as it is.
    const login=args[2],clear=flags.has('clear');
    if(clear===(login!==undefined)||args.length>3)return usage('token github NAME LOGIN | token github NAME --clear');
    const github=clear?null:login!;
    const r=await change('token_github',{name,github},()=>({name,github,changed:setTokenGithubLogged(s,name,github)}));
    if(!r)return 1;
    io.err(r.changed===false?`${name} ${github?`already has GitHub login ${github}`:'has no GitHub login'}.`
     :github?`${name} now shows ${github}'s GitHub avatar on the messages it posts from now on.`:`${name} has no GitHub login now: its messages from now on show the K mark.`);
    return 0;
   }
   if(sub==='revoke'&&name){
    const r=await change('token_revoke',{name},()=>{if(!revokeTokenLogged(s,name))throw Error(`No token ${name}.`);return {revoked:name}});
    if(!r)return 1;
    io.err(`Revoked ${name}.`);return 0;
   }
   return usage('token create NAME [--lead|--advisor [--github LOGIN]] | token github NAME LOGIN|--clear | token list | token revoke NAME');
  }
  if(command==='mute'||command==='unmute'){
   const [who]=args;
   if(!who||args.length>1){
    if(command==='mute'&&!who){for(const m of db.find<{who:string,at:number}>('mute',{},{order:'who'}))io.out(`${m.who}\tsince ${when(m.at)}`);return 0}
    return usage(`${command} LOGIN|TOKEN`);
   }
   const name=who.replace(/^@/,'');
   if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name))return usage(`${command} LOGIN|TOKEN`);
   const r=await change(command,{who:name},()=>{
    if(command==='mute')return {muted:mute(s,name)};
    if(!unmute(s,name))throw Error(`${name} is not muted.`);
    return {unmuted:name};
   });
   if(!r)return 1;
   io.err(command==='mute'?`Muted ${name}: its messages are refused in every room.`:`Unmuted ${name}.`);
   return 0;
  }
  // Kinetic's labels from before 1.5.0, taken off a repository (labels_cleanup). It needs the GitHub App,
  // so it runs through the running hub; dry run unless --apply.
  if(command==='labels'){
   const [sub,repo]=args;
   if(sub!=='clean'||!repo||args.length!==2||!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repo))return usage('labels clean OWNER/NAME [--apply]');
   const apply=flags.has('apply');
   const answer=await viaHub('labels_cleanup',{repo,apply});
   if(!answer){io.err('labels clean works through the running hub (it reads and changes the repository through the GitHub App): start it, then run this again.');return 1}
   if(!answer.ok){io.err(answer.text);return 1}
   const r=JSON.parse(answer.text) as {repo:string,applied:boolean,labels:{name:string,items:number[],truncated:boolean,deleted:boolean}[],note:string};
   for(const l of r.labels)io.out(`${l.name}\t${r.applied?'deleted':'would delete'}\t${l.items.length?`on ${l.items.map(n=>`#${n}`).join(' ')}${l.truncated?' and more':''}`:'on no item'}`);
   io.err(r.note);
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
     const answer=await reach('room_post',args2,token);
     if(answer){
      if(!answer.ok){io.err(answer.text);return 1}
      io.err(`${command==='approve'?'Approved':'Denied'} ${seq}; the agent has the decision.`);
      return 0;
     }
    }finally{revokeToken(db,name)}
   }
   r.post({kind:'lead',name:'operator',key:'cli',scope:'operator'},request.room,text,{kind:'approval.reply',reply_to:request.seq,decision});
   io.err(`${command==='approve'?'Approved':'Denied'} ${seq}. The hub was not reachable: a running agent hears it when the hub next starts.`);
   return 0;
  }
 }catch(e){
  if(e instanceof Refused||e instanceof RoomError||e instanceof Error){io.err(e.message);return 1}
  throw e;
 }
 return usage('role|rule|project|token|mute|unmute|waiting|approve|deny|goal ...');
}
