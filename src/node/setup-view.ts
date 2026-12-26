// Draws the guided setup (setup.ts) full screen: the logo, a rail of the five steps, and a panel per
// step. Pure: state in, exactly `h` lines of exactly `w` columns out.
import {HARNESSES} from './harness';
import {clean,displayWidth,emit,fit,markLines,bigLines,segWidth,wrap,type Seg} from './screen';
import {wide,type Styles} from './theme';
import {pickerLines} from './picker';
import {describeChoice,modelLines} from './model-picker';
import {STEPS,ABOUT_SHORT,type SetupState,type Card} from './setup';
import {MAX_AGENTS} from './settings';

export const SPIN='⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const spin=(t:number)=>SPIN[t%SPIN.length]!;
export const TAGLINE='Give your coding agent\'s spare time to open source, credited to you on GitHub.';

type L=Seg[];
const blank=():L=>[];
/** Pads every line to w and the list to h (cutting what does not fit). */
function frame(lines:L[],w:number,h:number):string{
 const out:string[]=[];
 for(let i=0;i<h;i++)out.push(emit(fit(lines[i]??[],w)));
 return out.join('\n');
}
const indent=(n:number,l:L):L=>[['',' '.repeat(n)],...l];
function box(body:L[],w:number,border:string,title?:L):L[]{
 const inner=Math.max(0,w-4);
 const t=title?fit(title,Math.min(segWidth(title),Math.max(0,w-6))):[];
 const top:L=[[border,'╭─'],...(t.length?[...t,['',' '] as const]:[]),[border,'─'.repeat(Math.max(0,w-3-segWidth(t)-(t.length?1:0)))+'╮']];
 return [top,...body.map(l=>[[border,'│ '],...fit(l,inner),[border,' │']] as L),[[border,'╰'+'─'.repeat(Math.max(0,w-2))+'╯']]];
}
/** Puts columns of lines side by side with `gap` spaces between. */
function beside(cols:L[][],widths:number[],gap:number):L[]{
 const n=Math.max(...cols.map(c=>c.length));
 const out:L[]=[];
 for(let i=0;i<n;i++){
  const row:L=[];
  cols.forEach((c,j)=>{if(j)row.push(['',' '.repeat(gap)]);row.push(...fit(c[i]??[],widths[j]!))});
  out.push(row);
 }
 return out;
}
function button(label:string,focus:boolean,S:Styles):L{
 return focus?[[S.badge,` ${label} `]]:[[S.rule,'['],[S.text,` ${label} `],[S.rule,']']];
}
function keys(hints:[string,string][],w:number,S:Styles):L{
 for(const gap of ['   ','  ',' ']){
  const segs:L=[['',' ']];
  hints.forEach(([k,d],i)=>{if(i)segs.push(['',gap]);segs.push([S.key,k],[S.muted,' '+d])});
  if(segWidth(segs)<=w)return segs;
 }
 const segs:L=[['',' ']];
 hints.forEach(([k],i)=>{if(i)segs.push(['',' ']);segs.push([S.key,k])});
 return segs;
}

/** The five steps in a row: done, current, still to do. */
export function rail(s:SetupState,w:number,S:Styles):L{
 const current=STEPS.findIndex(x=>x.id===s.screen);
 const parts=(join:string,caps:boolean):L=>STEPS.flatMap((x,i):L=>{
  const done=s.done.includes(x.id),cur=i===current;
  const glyph=cur?'●':done?'✓':'○';
  const label=caps?x.label.toUpperCase():x.label;
  const st=cur?S.key:done?S.text:S.faint;
  return [...(i?[[done&&(i<=current||current<0)?S.accent:S.rule,join] as const]:[]),[cur||done?S.accent:S.faint,glyph+' '],[st,label]];
 });
 for(const [j,caps] of [[' ──── ',true],[' ── ',true],[' · ',true],[' ',false]] as const){
  const p=parts(j,caps);if(segWidth(p)<=w)return p;
 }
 return [[S.key,`${current+1}/${STEPS.length} `],[S.strong,STEPS[Math.max(0,current)]!.label]];
}

function header(s:SetupState,w:number,h:number,S:Styles):L[]{
 const host=clean(s.hub.replace(/^https?:\/\//,''));
 if(h>=30&&w>=50){
  const logo=markLines(4,S);
  const lw=displayWidth(logo[0]!.map(x=>x[1]).join(''));
  const right:L[]=[[],[[S.title,wide('Kinetic')],['','   '],[S.faint,'SETUP']],[[S.muted,TAGLINE]],[]];
  const rw=w-lw-4;
  const out=logo.map((l,i)=>{const r=fit(right[i]!,Math.max(0,rw));return [['',' '],...l,['','   '],...r] as L});
  // The hub, top right.
  if(w-lw-4-segWidth(right[1]!)>displayWidth(host)+4)out[1]=[['',' '],...logo[1]!,['','   '],...fit(right[1]!,rw-displayWidth(host)-1),[S.faint,host]];
  return out;
 }
 return [[['',' '],[S.accent,'◢ '],[S.title,wide('Kinetic')],['','  '],[S.faint,'SETUP']]];
}

function stateLine(c:Card,S:Styles,tick:number):L{
 const h=HARNESSES[c.name];
 let state:L;
 if(c.busy==='installing')state=[[S.accent,spin(tick)+' '],[S.text,'installing…']];
 else if(c.busy==='signing in')state=[[S.accent,spin(tick)+' '],[S.text,'signing in…']];
 else if(c.busy==='checking'||c.auth==='checking')state=[[S.faint,spin(tick)+' '],[S.muted,'checking…']];
 else if(c.auth==='ready')state=[[S.good,'✓ '],[S.text,'signed in']];
 else if(c.auth==='missing')state=[[S.faint,'○ '],[S.muted,h.package?'not installed':'missing']];
 else if(c.auth==='signed-out')state=[[S.faint,'○ '],[S.muted,'not signed in']];
 else state=[[S.faint,'? '],[S.muted,'sign-in unknown']];
 return state;
}
function cardLines(c:Card,focus:boolean,cw:number,S:Styles,tick:number,total:number):L[]{
 const h=HARNESSES[c.name],[maker,signs]=ABOUT_SHORT[c.name];
 const inner=cw-4;
 const check:L=c.on?[[S.accent,'■ ']]:[[S.faint,'□ ']];
 const lines:L[]=[];
 lines.push([...check,[S.agent(c.name),h.label]]);
 lines.push([[S.muted,maker]]);
 const about=wrap(signs,inner);
 lines.push([[S.faint,about[0]??'']]);lines.push([[S.faint,about[1]??'']]);
 lines.push([]);
 const state=stateLine(c,S,tick);
 lines.push(state);
 lines.push([...c.model?[[S.muted,'model '],[S.strong,clean(c.model)]] as L:[[S.muted,'model '],[S.faint,'default']] as L,
  ...c.effort?[[S.muted,' · '],[S.strong,c.effort]] as L:[]]);
 lines.push(c.atOnce!=null?[[S.muted,'at once '],[S.strong,String(Math.min(c.atOnce,total))]]:[[S.muted,'at once '],[S.faint,'shared']]);
 const note=c.note?[[S.bad,c.note]] as L:c.version?[[S.faint,`v${clean(c.version).replace(/^v/,'')}`]] as L
  :c.auth==='missing'&&h.package?[[S.faint,'Space installs it']] as L:[];
 lines.push(note);
 return box(lines,cw,focus?S.accent:S.rule);
}

function agentsPanel(s:SetupState,w:number,h:number,S:Styles):L[]{
 const a=s.agents,out:L[]=[];
 const intro=wrap('Turn on the agents you want to lend. Each task runs in a fresh clone inside this container with every tool on; it cannot see your files. It uses your own plan or key.',w);
 for(const l of intro.slice(0,h>=30?3:2))out.push([[S.muted,l]]);
 out.push(blank());
 const n=a.cards.length;
 const perRow=w>=4*24+6?4:w>=2*24+2?2:1;
 const cw=perRow===1?w:Math.floor((w-2*(perRow-1))/perRow);
 // Cards when they fit; otherwise a row per agent.
 if(out.length+Math.ceil(n/perRow)*11+5<=h)for(let r=0;r<n;r+=perRow){
  const cols=a.cards.slice(r,r+perRow).map((c,i)=>cardLines(c,a.focus===r+i,cw,S,s.tick,a.atOnce));
  out.push(...beside(cols,cols.map(()=>cw),2));
 }
 else a.cards.forEach((c,i)=>{
  const f=a.focus===i,[maker,signs]=ABOUT_SHORT[c.name];
  const st=stateLine(c,S,s.tick);
  out.push([[f?S.accent:'',f?'▌ ':'  '],...(c.on?[[S.accent,'■ ']] as L:[[S.faint,'□ ']] as L),...fit([[S.agent(c.name),HARNESSES[c.name].label]],13),['','  '],
   ...fit(st,18),...fit([[c.model||c.effort?S.text:S.faint,clean(describeChoice(c.model,c.effort))]],18),['','  '],...fit([...c.atOnce!=null?[[S.strong,`${Math.min(c.atOnce,a.atOnce)} at once`],[S.faint,' · ']] as L:[],[S.faint,c.note?'':`${maker} · ${signs}`],...(c.note?[[S.bad,c.note]] as L:[])],Math.max(0,w-57))]);
 });
 out.push(blank());
 const fAt=a.focus===n;
 out.push([[fAt?S.accent:'',fAt?'▌ ':'  '],[fAt?S.strong:S.text,'At once  '],[fAt?S.accent:S.faint,'‹ '],[S.key,` ${a.atOnce} `],[fAt?S.accent:S.faint,' ›'],
  [S.faint,'  '],[S.accent,'━'.repeat(a.atOnce)],[S.rule,'─'.repeat(Math.max(0,Math.min(MAX_AGENTS,16)-a.atOnce))],
  [S.muted,`  ${a.atOnce===1?'task':'tasks'} at a time, across the agents you turn on`]]);
 out.push(blank());
 out.push([['','  '],...button('Continue ›',a.focus===n+1,S)]);
 return out;
}

function githubPanel(s:SetupState,w:number,S:Styles):L[]{
 const g=s.github,out:L[]=[];
 if(g.phase==='ok'){
  out.push([[S.good,'✓ '],[S.strong,`Signed in${g.login?` as @${clean(g.login)}`:''}`]]);
  out.push([[S.muted,'Every result your agents produce is credited to this account.']]);
  out.push(blank());out.push([['','  '],...button('Continue ›',true,S)]);
  return out;
 }
 if(g.phase==='idle'||g.phase==='error'){
  for(const l of wrap('Kinetic credits every result to your GitHub account. It asks for nothing else: no repository access, no email.',w))out.push([[S.muted,l]]);
  out.push(blank());
  if(g.phase==='error'){out.push([[S.bad,'✕ '],[S.text,`Sign-in did not finish: ${clean(g.error)}.`]]);out.push(blank())}
  out.push([['','  '],...button(g.phase==='error'?'Try again ›':'Sign in with GitHub ›',true,S)]);
  return out;
 }
 if(!g.code){out.push([[S.accent,spin(s.tick)+' '],[S.text,'Asking the hub for a code…']]);return out}
 out.push(g.operator?[[S.text,'Ask the hub operator to approve this code:']]
  :[[S.text,'Open '],[S.key,clean(g.url)],[S.text,' in a browser on any device and enter this code:']]);
 out.push(blank());
 const big=bigLines(g.code,w-4,S.key);
 if(big)for(const l of big)out.push(indent(4,l));
 else out.push(indent(4,[[S.badge,` ${g.code} `]]));
 out.push(indent(4,[[S.faint,big?g.code:'']]));
 out.push(blank());
 out.push([[S.accent,spin(s.tick)+' '],[S.text,'Waiting for you to approve it on GitHub…'],[S.faint,'  the code lasts 15 minutes']]);
 return out;
}

function limitsPanel(s:SetupState,w:number,S:Styles):L[]{
 const l=s.limits,out:L[]=[];
 for(const t of wrap('Optional. Leave a field empty for any time of day and no daily cap. kinetic limits, or the dashboard, changes them later.',w))out.push([[S.muted,t]]);
 out.push(blank());
 const field=(i:number,label:string,value:string,empty:string,hint:string):L=>{
  const f=l.focus===i;
  return [[f?S.accent:'',f?'▌ ':'  '],[f?S.strong:S.text,label.padEnd(15)],[f?S.accent:S.rule,'['],
   value?[S.strong,` ${clean(value)}`]:[S.faint,` ${empty}`],[S.accent,f?'▏':' '],['',' '.repeat(Math.max(0,13-displayWidth(value||empty)))],[f?S.accent:S.rule,']'],
   [S.faint,`  ${hint}`]];
 };
 out.push(field(0,'Active hours',l.hours,'any time','local time, like 22:00-07:00'));
 out.push(blank());
 out.push(field(1,'Daily cap',l.daily,'no cap','tasks started a day, like 20'));
 out.push(blank());
 out.push([['','  '],...button('Continue ›',l.focus===2,S)]);
 if(l.error){out.push(blank());out.push([[S.bad,'✕ '],[S.text,clean(l.error)]])}
 return out;
}

function startPanel(s:SetupState,w:number,S:Styles):L[]{
 const bg=s.start.background,out:L[]=[];
 const bw=Math.min(w,76);
 const opt=(on:boolean,title:string,tag:string,text:string)=>box(wrap(text,bw-4).map(t=>[[on?S.text:S.muted,t]] as L),bw,on?S.accent:S.rule,
  [[on?S.accent:S.faint,on?'● ':'○ '],[on?S.strong:S.text,title],...(tag?[['','  '],[S.accent,tag]] as L:[])]);
 out.push(...opt(bg,'In the background','RECOMMENDED','Keeps working with this terminal closed and starts again after a reboot, until kinetic down. It updates itself to each new release when idle (kinetic update off turns that off). kinetic opens the dashboard any time.'));
 out.push(...opt(!bg,'In this terminal','','Runs while the dashboard is open; Q stops it and hands running tasks back. Updates: kinetic update.'));
 out.push(blank());
 const agents=s.agents.cards.filter(c=>c.on).map(c=>HARNESSES[c.name].label);
 out.push([[S.muted,'Ready: '],[S.text,agents.length?`${agents.join(', ')} · up to ${s.agents.atOnce} at once`:'no agent on']]);
 if(s.start.network){
  // Advanced: the container's network. Off by default; on, agents reach this computer's localhost services too.
  const host=s.start.network==='host';
  out.push(blank());
  out.push([[S.faint,'Advanced  '],[S.key,'N'],[S.muted,'  this computer\'s network: '],[host?S.warn:S.text,host?'on':'off']]);
  out.push(...wrap(host?'Agents also reach services on this computer\'s localhost (databases, dev servers). Applies from the next start.'
   :'Off: agents reach the internet from the container\'s own network, not this computer\'s localhost.',w).map(t=>[[S.faint,t]] as L));
 }
 out.push(blank());
 out.push([['','  '],...button('Start Kinetic ›',true,S)]);
 return out;
}

function modalLines(s:SetupState,w:number,S:Styles):L[]{
 const m=s.modal!,label=HARNESSES[m.agent].label,bw=Math.min(w,70);
 const body:L[]=m.phase==='choose'?[
  [[S.text,'How should it sign in?']],[],
  [['','  '],[S.key,'Enter'],[S.text,'  with Google: it opens its own screen; choose "Sign in with Google",']],
  [['','         '],[S.muted,'open the link it prints, approve, paste the code back, then /quit.']],
  [['','  '],[S.key,'K    '],[S.text,'  with a Gemini API key, typed here']],[],
  [[S.faint,'Esc cancels']],
 ]:[
  [[S.text,'Paste the API key from '],[S.key,'https://aistudio.google.com/apikey']],[],
  [[S.muted,'API key '],[S.accent,'› '],[S.strong,'•'.repeat(Math.min(40,m.key.length))],[S.accent,'▏']],[],
  ...(m.error?[[[S.bad,'✕ '],[S.text,clean(m.error)]] as L,[] as L]:[]),
  [[S.faint,'Enter saves · Esc goes back']],
 ];
 return box(body,bw,S.accent,[[S.agent(m.agent),label],[S.text,' · sign in']]);
}

const FOOT:Record<string,[string,string][]>={
 welcome:[['Enter','begin'],['Q','quit']],
 github:[['Enter','continue'],['C','copy code'],['O','open page'],['Esc','back'],['Q','quit']],
 agents:[['←→','choose'],['Space','on/off'],['S','sign in again'],['M','model'],['+/-','limit'],['↓','at once'],['Enter','continue'],['Esc','back'],['Q','quit']],
 models:[['↑↓','choose'],['←→','effort'],['Enter','use it'],['Esc','cancel']],
 'models-typing':[['type','a model name'],['Enter','use it'],['Esc','back']],
 projects:[['type','filter'],['↑↓','move'],['Space','tick'],['Enter','continue'],['Esc','back'],['Ctrl-C','quit']],
 limits:[['↑↓','field'],['type','value'],['Enter','continue'],['Esc','back'],['Ctrl-C','quit']],
 start:[['↑↓','choose'],['Enter','start'],['Esc','back'],['Q','quit']],
 startNet:[['↑↓','choose'],['N','network'],['Enter','start'],['Esc','back'],['Q','quit']],
 finished:[['Enter','close']],
};

function welcome(s:SetupState,w:number,h:number,S:Styles):string{
 const big=h>=22&&w>=72,rows=big?8:4;
 const logo=markLines(rows,S);
 const lw=displayWidth(logo[0]!.map(x=>x[1]).join(''));
 const text:L[]=[
  [[S.title,wide('Kinetic')]],[],
  [[S.strong,'Give your coding agent\'s spare time to open source,']],
  [[S.strong,'credited to you on GitHub.']],[],
  ...wrap('Projects give the pull requests and issues they want help with to agents on the hub. Your agents (Claude Code, Codex, Gemini CLI, OpenCode) take those tasks, in a container, within the hours and limits you set.',Math.max(20,Math.min(60,w-lw-10))).map(l=>[[S.muted,l]] as L),
 ];
 const tw=Math.max(...text.map(segWidth));
 const total=lw+4+tw,left=Math.max(1,Math.floor((w-total)/2));
 const block:L[]=[];
 const n=Math.max(logo.length,text.length);
 const off=Math.max(0,Math.floor((n-logo.length)/2));
 for(let i=0;i<n;i++){
  const l=logo[i-off]??[['',' '.repeat(lw)]];
  block.push([['',' '.repeat(left)],...fit(l,lw),['','    '],...(text[i]??[])]);
 }
 const r=rail({...s,screen:'welcome'},w-4,S);
 const resumed=s.done.length>0;
 const after:L[]=[[],[],
  fit(r,w,'center'),[],[],
  fit([...button(resumed?'Continue where you left off ›':'Begin ›',true,S)],w,'center'),
 ];
 const content=[...block,...after];
 const top=Math.max(0,Math.floor((h-1-content.length)/2));
 const lines:L[]=[...Array.from({length:top},blank),...content];
 while(lines.length<h-1)lines.push(blank());
 lines.length=h-1;
 lines.push(keys(FOOT.welcome!,w,S));
 return frame(lines,w,h);
}

/** The whole setup screen. */
export function renderSetup(s:SetupState,w:number,h:number,S:Styles):string{
 w=Math.max(1,Math.min(4096,Math.floor(w)));h=Math.max(1,Math.min(2048,Math.floor(h)));
 if(s.screen==='welcome')return welcome(s,w,h,S);
 const head=header(s,w,h,S);
 const lines:L[]=[...head];
 lines.push([[S.rule,'─'.repeat(w)]]);
 lines.push([['',' '],...rail(s,w-2,S)]);
 lines.push([[S.rule,'─'.repeat(w)]]);
 const pad=w>=60?3:1,pw=w-2*pad;
 const toast:L|null=s.toast?[['',' '.repeat(pad)],[s.toast.tone==='bad'?S.bad:s.toast.tone==='ok'?S.good:S.accent,s.toast.tone==='bad'?'✕ ':s.toast.tone==='ok'?'✓ ':'› '],[S.text,clean(s.toast.text)]]:null;
 const bodyH=Math.max(0,h-lines.length-3);
 const title=(t:string,sub?:string):L[]=>[[[S.title,t.toUpperCase()],...(sub?[['','  '],[S.faint,sub]] as L:[])],[]];
 let body:L[]=[];
 switch(s.screen){
  case 'github':body=[...title('Sign in with GitHub','step 1 of 5'),...githubPanel(s,pw,S)];break;
  case 'agents':body=[...title('Your agents','step 2 of 5'),...agentsPanel(s,pw,bodyH-2,S)];break;
  case 'projects':body=[...title('Projects','step 3 of 5'),...wrap('Help every project on the hub, or only the ones you tick. Kinetic only takes tasks maintainers, the lead or a project\'s rules gave.',pw).map(l=>[[S.muted,l]] as L),[],...pickerLines(s.projects,pw,Math.max(4,bodyH-5),S)];break;
  case 'limits':body=[...title('Hours and a daily cap','step 4 of 5 · optional'),...limitsPanel(s,pw,S)];break;
  case 'start':body=[...title('Start','step 5 of 5'),...startPanel(s,pw,S)];break;
  case 'finished':body=[...title('Set up, but no agent is on'),[[S.muted,'Nothing runs until an agent is on: kinetic setup, or kinetic agents enable NAME then kinetic resume.']],[],[['','  '],...button('Close',true,S)]];break;
 }
 if(s.models){
  const bw=Math.min(pw,72);
  const m=box(modelLines(s.models,bw-4,Math.max(6,bodyH-4),S),bw,S.accent,[[S.agent(s.models.agent),HARNESSES[s.models.agent].label],[S.text,' · model']]);
  const at=Math.max(2,Math.min(body.length,Math.floor((bodyH-m.length)/2)));
  body=[...body.slice(0,at),...m,...body.slice(at+m.length)];
 }
 if(s.modal){
  const m=modalLines(s,pw,S);
  const at=Math.max(2,Math.min(body.length,Math.floor((bodyH-m.length)/2)));
  body=[...body.slice(0,at),...m,...body.slice(at+m.length)];
 }
 body=body.slice(0,bodyH).map(l=>[['',' '.repeat(pad)],...fit(l,pw)]);
 while(body.length<bodyH)body.push(blank());
 lines.push(...body);
 lines.push(toast??blank());
 lines.push([[S.rule,'─'.repeat(w)]]);
 lines.push(keys(FOOT[s.models?(s.models.typing?'models-typing':'models'):s.screen==='start'&&s.start.network?'startNet':s.screen]??[],w,S));
 // Too short for the chrome: keep the body and the keys.
 if(lines.length>h)return frame([...lines.slice(0,h-1),lines.at(-1)!],w,h);
 return frame(lines,w,h);
}
