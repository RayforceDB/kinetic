import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {colorLevel,nearest256,fg,styles,PALETTE} from './theme';
import {decode} from './keys';
import {markPixels,markCells,bigText} from './logo';
import {render,type View} from './terminal-view';
import {agentChoice,readAgents,setAgent,signedIn} from './agents';
import {toView} from './dashboard';
import {picker,loaded} from './picker';

test('colour depth: truecolor when the terminal says so, 256 otherwise, none for NO_COLOR and dumb terminals',()=>{
 expect(colorLevel({COLORTERM:'truecolor',TERM:'xterm-256color'})).toBe('truecolor');
 expect(colorLevel({COLORTERM:'24bit'})).toBe('truecolor');
 expect(colorLevel({TERM:'xterm-direct'})).toBe('truecolor');
 expect(colorLevel({TERM:'xterm-256color'})).toBe('256');
 expect(colorLevel({TERM:'screen'})).toBe('256');
 expect(colorLevel({TERM:'xterm-256color',COLORTERM:'truecolor',NO_COLOR:'1'})).toBe('none');
 expect(colorLevel({TERM:'dumb',COLORTERM:'truecolor'})).toBe('none');
 // The official palette: exact in 24-bit, the nearest of the 256 otherwise.
 expect(fg(PALETTE.accent,'truecolor')).toBe('38;2;245;165;36');
 expect(fg(PALETTE.accent,'256')).toBe('38;5;214');
 expect(nearest256('#ffffff')).toBe(231);
 expect(nearest256('#a3a3a3')).toBe(247);
 expect(nearest256('#2a2a2a')).toBe(235);
 expect(fg(PALETTE.accent,'none')).toBe('');
});

test('one frame at each depth: amber at 24-bit and 256, no colour at none, the same text',()=>{
 const v:View={node:'atlas',connection:'Online',connectionKind:'online',agents:[{name:'claude',label:'Claude Code',on:true,auth:'ready',state:'Ready',limit:2,held:1}],jobs:[],selected:0,message:'Paused',tone:'ok',help:false};
 const t=render(v,100,24,{level:'truecolor'}),c=render(v,100,24,{level:'256'}),n=render(v,100,24,{level:'none'});
 expect(t).toContain('38;2;245;165;36');expect(t).not.toMatch(/[34]8;5;/);
 expect(c).toContain('38;5;214');expect(c).not.toMatch(/[34]8;2;/);
 expect(n).not.toMatch(/[34]8;[25];/);
 // Without colour, the selection is reverse video.
 expect(n).toContain('\x1b[0;7');
 // The text is the same below the mark (without colour, both slabs are one shape).
 const plain=(f:string)=>f.replace(/\x1b\[[0-9;]*m/g,'').split('\n').slice(4).join('\n');
 expect(plain(t)).toBe(plain(c));expect(plain(t)).toBe(plain(n));
 // No colour of the old palette (cyan, blue, green, yellow) is left.
 for(const old of ['38;5;80','38;5;75','38;5;114','38;5;221'])expect(c).not.toContain(old);
 expect(styles('truecolor').agent('claude')).toContain('38;2;217;119;87');
});

test('keys: arrows in both cursor modes, several keys in one chunk, Esc alone, a paste',()=>{
 const names=(s:string)=>decode(s).map(k=>k.name==='char'?k.ch:k.name);
 expect(names('\x1b[A\x1bOB\x1b[C\x1b[D')).toEqual(['up','down','right','left']);
 expect(names('\x1b')).toEqual(['escape']);
 expect(names('\x1b[Z\t\r\x7f \x03')).toEqual(['backtab','tab','enter','backspace','space','ctrl-c']);
 expect(names('ab+')).toEqual(['a','b','+']);
 expect(names('\x1b[1;5C\x1b[3~\x1b[5~')).toEqual(['right','delete','pageup']);
 expect(names('\r\n')).toEqual(['enter']);
 expect(names('\x1b[<0;10;5M')).toEqual([]); // mouse reports are dropped
});

test('the mark: white upper slab, amber lower slab, at any size; the block font reads the code',()=>{
 for(const rows of [3,4,8,10]){
  const px=markPixels(rows);
  expect(px).toHaveLength(rows*2);
  const flat=px.flat();
  expect(flat.filter(p=>p===1).length).toBeGreaterThan(flat.filter(p=>p===2).length);
  expect(flat.some(p=>p===2)).toBe(true);
  // The upper slab is on top: its first pixel row has no amber.
  expect(px[0]!.includes(2)).toBe(false);
  expect(markCells(rows)).toHaveLength(rows);
 }
 const big=bigText('ABCD-1234')!;
 expect(big).toHaveLength(3);
 expect(new Set(big.map(l=>[...l].length)).size).toBe(1);
 expect(bigText('a?')).toBeNull();
});

test('a sign-in that worked turns the agent on, unless it was turned off on purpose',()=>{
 const db=new Database(':memory:');
 expect(agentChoice(db,'codex')).toMatchObject({enabled:false,off:false});
 expect(signedIn(db,'codex')).toBe(true);
 expect(agentChoice(db,'codex').enabled).toBe(true);
 setAgent(db,'gemini',{enabled:false,off:true});
 expect(signedIn(db,'gemini')).toBe(false);
 expect(agentChoice(db,'gemini').enabled).toBe(false);
 // Turning it on again clears the turn-off.
 setAgent(db,'gemini',{enabled:true});setAgent(db,'gemini',{enabled:false});
 expect(signedIn(db,'gemini')).toBe(true);
 expect(readAgents(db).filter(a=>a.enabled).map(a=>a.name)).toEqual(['claude','codex','gemini']);
 // A database from before the off column gains it.
 const old=new Database(':memory:');
 old.run('CREATE TABLE node_agents(name TEXT PRIMARY KEY,enabled INTEGER NOT NULL DEFAULT 0,quota_until INTEGER,model TEXT)');
 old.run("INSERT INTO node_agents VALUES('codex',1,NULL,NULL)");
 expect(agentChoice(old,'codex')).toMatchObject({enabled:true,off:false});
});

test('snapshots: the dashboard idle, with running tasks, help, and the projects picker',()=>{
 const now=new Date(2026,11,15,12,0,0).getTime(),zero={input_tokens:0,output_tokens:0};
 const run=(o:object)=>({task:'t1',attempt:1,repo:'RayforceDB/rayforce',kind:'pr',number:412,role:'review',title:'Fix it',started:now-754000,continued:false,phase:'running',events:42,lastTool:'Edit',checkpoints:1,usage:{input_tokens:182300,output_tokens:9100,cost_usd:0.84},waiting:false,agent:'claude',...o});
 const agent=(name:string,label:string,o:object)=>({name,label,enabled:true,quotaUntil:null,model:null,running:0,usage:{today:zero,total:zero},...o});
 const idle:any={hub:'https://hub.example',login:'octocat',connection:{kind:'online',text:'Online'},want:{agents:2,projects:'all'},settings:{enabled:true,agents:2,paused:false,background:true},
  running:[],outbox:0,activity:[{at:now-60e3,kind:'connection',text:'Online'}],scope:{mode:'all'},limits:{hours:null,inside:true,today:0,cap:null},contribution:{today:0,week:0,total:0},
  usage:{today:zero,total:zero},agents:[agent('claude','Claude Code',{}),agent('codex','Codex',{enabled:false}),agent('gemini','Gemini CLI',{enabled:false}),agent('opencode','OpenCode',{enabled:false})]};
 const busy:any={...idle,running:[run({}),run({task:'t2',repo:'RayforceDB/kinetic',number:88,role:'fix',started:now-128000,agent:'codex',continued:true,events:17}),run({task:'c1',parent:'t2',repo:'RayforceDB/kinetic',number:88,role:'test',started:now-41000,agent:'codex',waiting:true,usage:zero})],
  agents:[agent('claude','Claude Code',{running:1}),agent('codex','Codex',{running:2}),agent('gemini','Gemini CLI',{quotaUntil:now+3600e3}),agent('opencode','OpenCode',{enabled:false})],
  limits:{hours:'22:00-07:00',inside:true,today:4,cap:20}};
 const auth={claude:'ready',codex:'ready',gemini:'ready',opencode:'signed-out'};
 const o={node:'atlas',now:new Date(now),selected:0,message:'',help:false,prompt:null,readOnly:false,auth,version:'0.2.0'};
 const shot=(v:View,w=120,h=30)=>render(v,w,h,{level:'truecolor'}).replace(/\x1b\[[0-9;]*m/g,'').split('\n').map(l=>l.trimEnd()).join('\n');
 expect(shot(toView(idle,o))).toMatchSnapshot('idle');
 expect(shot(toView(busy,{...o,selected:4,message:'Up to 3 at once',tone:'ok'}))).toMatchSnapshot('running');
 expect(shot(toView(busy,{...o,selected:4}),80,24)).toMatchSnapshot('running 80x24');
 expect(shot(toView(busy,{...o,help:true}))).toMatchSnapshot('help');
 const p=loaded(picker({mode:'list',repos:['RayforceDB/kinetic']}),[{repo:'RayforceDB/kinetic',open:2},{repo:'RayforceDB/rayforce',open:5},{repo:'octo/demo'}]);
 expect(shot(toView(idle,{...o,picker:{...p,filter:'ray'}}))).toMatchSnapshot('picker');
});
