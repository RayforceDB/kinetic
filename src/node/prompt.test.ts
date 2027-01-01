import {expect,test} from 'bun:test';
import type {TaskAssign} from '../shared/bus';
import {catalog,catalogRole,kindOf} from '../hub/catalog';
import {verdictOf} from '../hub/coordinator';
import {acceptanceSaid,evidenceSaid,findingsSaid,pathsSaid,recommendationsSaid} from '../hub/quality';
import {scopeSaid} from '../hub/scope';
import {buildPrompt,launchInput} from './agent-run';
import {assignment} from './fixtures';
import {AGENT_NAMES,harness} from './harness';

// The lines the hub reads in a final message are each defined once in the prompt an agent receives: one
// bullet that starts with the key (RAN and CHECKED share one), its example on the same line. The node
// defines FINDING, SCOPE, RAN, CHECKED and VERDICT by the task's shape; a role only the lines it alone
// writes (triage PATHS and ACCEPT, retro RECOMMEND and VERDICT). A final message written from the
// examples is read by the hub as the prompt says.

const KEYS=['FINDING','SCOPE','RAN','CHECKED','VERDICT','PATHS','ACCEPT','RECOMMEND'] as const;
type Key=typeof KEYS[number];
const role=(name:string)=>({name,prompt:catalogRole(name)!.prompt,kind:kindOf(name)});
const revision={revision:3,patch:'diff --git a/x b/x\n'};
const mcp={url:'https://hub.example/mcp',token:'t'},room='#octo/demo/3';
const accept='## Acceptance criteria (from triage, task 18)\n\n- the short read is retried\n\nA writer works to these; a review checks the change against each and says which hold.';
const cases:{name:string,a:TaskAssign,keys:Key[]}[]=[
 {name:'triage of an issue',a:assignment({role:role('triage'),mcp,room,instructions:'Check whether #12 already covers it.'}),keys:['FINDING','PATHS','ACCEPT']},
 {name:'design on an issue',a:assignment({role:role('design'),mcp,room}),keys:['FINDING']},
 {name:'fix of an issue',a:assignment({role:role('fix'),mcp,room,instructions:accept}),keys:['FINDING','SCOPE']},
 {name:'fix continuing a draft with findings',a:assignment({role:role('fix'),mcp,room,draft:{revision:2},patch:'diff --git a/x b/x\n',scope:'fix',
  instructions:'Address the review\'s two findings.\n\n'+accept,context:[{kind:'task',ref:'task 19',title:'review of revision 2',text:'The count is cut at 255 bytes.',note:'the findings'}]}),keys:['FINDING','SCOPE']},
 {name:'fix resumed from another agent',a:assignment({role:role('fix'),journal:[{type:'assistant',agent:'codex'}],patch:'diff --git a/x b/x\n'}),keys:['FINDING','SCOPE']},
 {name:'docs on an issue',a:assignment({role:{...role('fix'),name:'writer-docs'},mcp,room}),keys:['FINDING','SCOPE']},
 {name:'review of a draft revision',a:assignment({role:role('review'),mcp,room,draft:revision,instructions:accept}),keys:['FINDING','RAN','CHECKED','VERDICT']},
 {name:'review of a pull request',a:assignment({role:role('review'),kind:'pr',number:9}),keys:['FINDING','RAN','CHECKED','VERDICT']},
 {name:'verify of a claim on a pull request',a:assignment({role:role('verify'),kind:'pr',number:9,instructions:'Claim: a remount after an append fails.'}),keys:['FINDING','RAN','CHECKED','VERDICT']},
 {name:'verify of a claim on an issue',a:assignment({role:role('verify'),instructions:'Claim: the bug exists on main.'}),keys:['FINDING']},
 {name:'audit on an issue',a:assignment({role:role('audit'),mcp,room}),keys:['FINDING']},
 {name:'retro of an ended draft',a:assignment({role:role('retro'),instructions:'## The record of octo/demo#3 (draft 4)\n\nEnded: merged.'}),keys:['FINDING','RECOMMEND','VERDICT']},
 // From a hub before 1.6.0 (no role.kind): a writer on an issue, a read on a draft revision.
 {name:'an older hub\'s writer',a:assignment(),keys:['FINDING','SCOPE']},
 {name:'an older hub\'s review of a draft revision',a:assignment({role:{name:'audit-quality',prompt:'Audit it.'},draft:revision}),keys:['FINDING','RAN','CHECKED','VERDICT']},
 {name:'an older hub\'s task on a pull request',a:assignment({kind:'pr',number:9}),keys:['FINDING','RAN','CHECKED','VERDICT']},
];
const mentions=(line:string,k:Key)=>new RegExp(`\\b${k}:`).test(line);

test.each(cases.map(c=>[c.name,c] as const))('%s: each line the hub reads is defined once, the others not at all',(_,c)=>{
 const lines=buildPrompt(c.a,'hook',{make:'4.4.1'}).split('\n');
 for(const k of KEYS){
  const at=lines.filter(l=>mentions(l,k));
  expect([k,at.length]).toEqual([k,c.keys.includes(k)?1:0]);
  if(at.length)expect(at[0]).toMatch(/^- `[A-Z]+:/);
 }
});

// The example of each line, in the prompt's order, the verdict last as the prompt says.
function sample(prompt:string):string{
 const said:string[]=[];let verdict:string|null=null;
 for(const l of prompt.split('\n'))for(const m of l.matchAll(/`([A-Z]+: [^`<]+)`/g)){
  const s=m[1]!;
  if(s.startsWith('VERDICT:'))verdict??=s;
  else if(!/^(SCOPE: fix|PATHS: none)$/.test(s))said.push(s.startsWith('FINDING:')?`${s}\n  repro: bun test src/io.test.ts -t short\n`:s);
 }
 return ['Report: what was found, what was run, what remains.','',...said,...verdict?[verdict]:[]].join('\n');
}

test.each(cases.map(c=>[c.name,c] as const))('%s: a final message written from the prompt\'s examples is read as intended',(_,c)=>{
 const prompt=buildPrompt(c.a),out=sample(prompt),has=(k:Key)=>c.keys.includes(k);
 const f=findingsSaid(out);
 expect(f).toEqual([{severity:'medium',path:'src/io.ts',line:88,title:'read() ignores a short read',evidence:'  repro: bun test src/io.test.ts -t short'}]);
 expect(scopeSaid(out)).toBe(has('SCOPE')?'partial':null);
 expect(evidenceSaid(out)).toBe(has('RAN'));
 expect(verdictOf(out)).toBe(has('VERDICT')?'approve':null);
 expect(pathsSaid(out)).toEqual(has('PATHS')?['src/io.c','test/io/']:null);
 expect(acceptanceSaid(out)).toHaveLength(has('ACCEPT')?1:0);
 expect(recommendationsSaid(out)).toEqual(has('RECOMMEND')?[{about:'role:fix',text:'run the focused tests before the whole suite'}]:[]);
 // The verdict is asked for as the very last line wherever there is one.
 if(has('VERDICT'))expect(prompt.split('\n').find(l=>mentions(l,'VERDICT'))).toContain('as the very last line');
});

test('the catalog\'s roles leave the node\'s lines to the node, and keep their front matter',()=>{
 for(const r of catalog){
  for(const k of ['FINDING','SCOPE','RAN','CHECKED'] as const)expect([r.name,k,mentions(r.prompt,k)]).toEqual([r.name,k,false]);
  expect([r.name,mentions(r.prompt,'VERDICT')]).toEqual([r.name,r.name==='retro']);
  expect(['reads','writes']).toContain(r.kind);
 }
 expect(catalog.map(r=>`${r.name}:${r.kind}`)).toEqual(['triage:reads','design:reads','fix:writes','review:reads','verify:reads','audit:reads','retro:reads']);
});

test('a read leaves the checkout clean, a writer reads its whole diff, and every task is told about conventions, scratch and GitHub',()=>{
 const read=buildPrompt(assignment({role:role('review'),draft:revision})),write=buildPrompt(assignment({role:role('fix')}));
 expect(read).toContain('git status --short must be empty when you finish');
 expect(read).not.toContain('Your change is the working tree');
 expect(write).toContain('read your whole diff');
 for(const p of [read,write]){
  expect(p).toContain('CONTRIBUTING, AGENTS.md or CLAUDE.md');
  expect(p).toContain('mktemp -d under "$TMPDIR"');
  expect(p).toContain('Absolute /tmp paths are still shared');
  expect(p).toContain('Never use wildcards in shared paths');
  expect(p).toContain('Do not push, open pull requests or issues, or comment on GitHub');
  // Sections in the order the agent needs them: role, task, how to work, rooms, final message.
  const at=['## The task','## How to work here','## Rooms','## Your final message'].map(h=>p.indexOf(h));
  expect(at.every((x,i)=>x>0&&(i===0||x>at[i-1]!))).toBe(true);
 }
});

test.each([...AGENT_NAMES])('%s: cleanup is limited to verified children of this attempt',name=>{
 const p=buildPrompt(assignment(),harness(name).delivery);
 expect(p).toContain('Keep a handle for each child process you start');
 expect(p).toContain('stop only children you verify still belong to this attempt');
 expect(p).toContain('Never stop processes by name or pattern');
 expect(p).toContain('If ownership is uncertain, leave the process alone and report it');
});

// #270: a review that ended its turn with "waiting for checks" had its later approval refused (finalPicker, by design).
test('a read that gives a verdict is told once to wait for its checks within the turn and to give one final report; a writer and an issue\'s read are not',()=>{
 const about=(a:TaskAssign)=>{
  const p=buildPrompt(a),final=p.slice(p.indexOf('## Your final message'));
  expect(p.split('ending your turn submits it').length).toBe(final.split('ending your turn submits it').length);
  return final.split('\n').filter(l=>l.includes('ending your turn submits it'));
 };
 for(const {name,a,keys} of cases){
  // The retro's verdict is its role's own, on an issue: no change to run checks on.
  const verdict=keys.includes('VERDICT')&&a.role.name!=='retro';
  for(const tools of [{mcp,room},{mcp:undefined,room:undefined}]){
   const said=about({...a,...tools});
   expect([name,said.length]).toEqual([name,verdict?1:0]);
   if(!verdict)continue;
   expect(said[0]).toContain('one final report');
   expect(said[0]).toContain('Wait for those checks within the turn');
   expect(said[0]).toContain('run them in the foreground, or poll');
   expect(said[0]).toContain('each end within the tool\'s time limit');
   expect(said[0]).toContain('is no evidence for an approval');
   expect([name,said[0]!.includes('room_post')]).toEqual([name,!!tools.mcp]);
   expect(said[0]).toContain(tools.mcp?'Post progress with room_post in your task\'s room, never as a final message':'Never send progress as a final message');
   // An older hub does not say whether its task on a pull request reads or writes.
   expect([name,said[0]!.startsWith('When you review or check the pull request rather than change it: ')]).toEqual([name,!a.role.kind&&!a.draft]);
  }
 }
 // A writer on a pull request or continuing a draft has none either.
 expect(about(assignment({role:role('fix'),kind:'pr',number:9,mcp,room}))).toEqual([]);
 expect(about(assignment({role:role('fix'),draft:{revision:2},mcp,room}))).toEqual([]);
});

for(const name of ['requirements','requirements-review','measurement-review']){
 const role={name,kind:'reads' as const,prompt:`Custom ${name} brief.`};
 for(const delivery of ['file','hook'] as const)test(`internal ${name}: only current instructions and approved sources (${delivery})`,()=>{
  const a=assignment({number:0,role,mcp,room:'#task/t1',instructions:'Inspect only approved.csv.',
   context:[{kind:'message',ref:'message 1',title:'Previous decisions',text:'Old answer.'}],
   attempt:2,journal:[{type:'assistant',agent:'codex'}]});
  const {prompt,recovery}=launchInput(a,delivery);
  expect(recovery).toBeNull();
  for(const text of [role.prompt,a.instructions!,a.repo,a.title,a.ref,'read-only','sources they explicitly approve','instruction updates for this task',
   'observable requirements','counterexamples','acceptance procedures','inputs, baselines','metric','threshold','unresolved decisions for the lead',
   delivery==='file'?'.kinetic/inbox.md':'[Kinetic room message #'])expect(prompt).toContain(text);
  for(const text of ['room_ask','room_post','rooms_list','room_read','@LOGIN','task_spawn','task_handoff','#lobby','## Rooms',
   'Read anything','AGENTS.md','## Continuation','Old answer.',a.body!])expect(prompt).not.toContain(text);
 });
 test(`${name}: normal workflow outside internal reads`,()=>{
  for(const a of [assignment({role,mcp}),assignment({role:{...role,kind:'writes'},number:0,mcp})]){
   const p=buildPrompt(a);
   for(const tool of ['room_read','room_ask','task_spawn'])expect(p).toContain(tool);
  }
 });
}

test('other internal reads retain their project workflow',()=>{
 const p=buildPrompt(assignment({role:role('design'),number:0,mcp}));
 for(const tool of ['room_read','room_ask','task_spawn'])expect(p).toContain(tool);
});
for(const name of ['requirements','requirements-review','measurement-review'])test(`${name} review target is one selected task only`,()=>{
 const role={name,kind:'reads' as const,prompt:'Role.'};
 const entry={kind:'task' as const,ref:'task 42',title:'Rules',text:'Approved rule text.'};
 const input=assignment({number:0,role,mcp,instructions:'Review target: task 42',context:[entry]});
 expect(buildPrompt({...input,instructions:'Replaced'})).not.toContain(entry.text);
 expect(buildPrompt({...input,instructions:'Review target: task 420'})).not.toContain(entry.text);
 expect(buildPrompt({...input,parent:'3'})).toContain('task_spawn');
 expect(buildPrompt({...input,context:[entry,{...entry,ref:'task 43',text:'Stale text.'}]})).not.toContain('Stale text.');
 expect(buildPrompt(input).includes(entry.text)).toBe(name!=='requirements');
 expect(buildPrompt({...input,context:[entry,entry]})).not.toContain(entry.text);
});
