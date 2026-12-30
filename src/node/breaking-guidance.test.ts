import {spawnSync} from 'node:child_process';
import {mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,test} from 'bun:test';
import {catalogRole,kindOf} from '../hub/catalog';
import {PatchError} from '../hub/patch';
import {breakingOf} from '../hub/squash';
import {buildPrompt} from './agent-run';
import {assignment} from './fixtures';

// A writer is told the limits the publisher enforces (hub/squash.ts breakingOf strict) before it writes its
// report: the same bullet for every writer, its numbers read back from the prompt and held against the parser.

const role=(name:string)=>({name,prompt:catalogRole(name)!.prompt,kind:kindOf(name)});
const bullet=(p:string)=>p.split('\n').filter(l=>l.startsWith('- `BREAKING CHANGE:'));
const writers={
 fix:buildPrompt(assignment({role:role('fix')})),
 'fix continuing a draft':buildPrompt(assignment({role:role('fix'),draft:{revision:2},patch:'diff --git a/x b/x\n',scope:'fix',instructions:'Address the findings.'})),
 docs:buildPrompt(assignment({role:{...role('fix'),name:'writer-docs'}})),
};
const guidance=bullet(writers.fix)[0]!;
const limit=Number(/at most (\d+) UTF-16 code units of text after the `BREAKING CHANGE:` prefix \(the prefix is not counted/.exec(guidance)?.[1]);
const most=Number(/at most (\d+) such lines/.exec(guidance)?.[1]);
const refused=(s:string)=>{try{breakingOf(s,true);return null}catch(e){expect(e).toBeInstanceOf(PatchError);return (e as Error).message}};

test('every writer gets the same one bullet with the limits; reviews get none',()=>{
 for(const [name,p] of Object.entries(writers))expect([name,bullet(p)]).toEqual([name,[guidance]]);
 expect([limit,most]).toEqual([500,3]);
 for(const said of ['in capitals at the start of the line','plain text on one physical line','never none or TBD','when nothing breaks, leave the line out',
  'Count before you submit, with the text as data on standard input, not in a file','😀 counts 2','E.g. `BREAKING CHANGE: '])expect(guidance).toContain(said);
 for(const p of [buildPrompt(assignment({role:role('review'),draft:{revision:3,patch:'diff --git a/x b/x\n'}})),buildPrompt(assignment({role:role('review'),kind:'pr',number:9}))])
  expect(p).not.toContain('BREAKING CHANGE');
});

test('the limit the guidance states is the parser\'s, counted in UTF-16 code units after the prefix',()=>{
 const x=(n:number)=>'x'.repeat(n);
 for(const [line,text] of [[`BREAKING CHANGE: ${x(limit)}`,x(limit)],[`- **BREAKING CHANGE:** ${x(limit)}`,x(limit)],
  [`BREAKING CHANGE: ${'😀'.repeat(limit/2)}`,'😀'.repeat(limit/2)],[`BREAKING CHANGE: ${'é'.repeat(limit)}`,'é'.repeat(limit)]] as const){
  expect(text.length).toBe(limit);
  expect(breakingOf(`Report.\n\n${line}`,true)).toEqual([text]);
 }
 for(const line of [`BREAKING CHANGE: ${x(limit+1)}`,`BREAKING CHANGE: ${'😀'.repeat(limit/2)}x`])expect(refused(line)).toContain('1..500 characters');
 // What the guidance says to leave out or avoid is refused, not published.
 for(const line of ['BREAKING CHANGE: none','BREAKING CHANGE: TBD','BREAKING CHANGE:','- **BREAKING CHANGE:** `n/a`','breaking change: lower case'])
  expect(refused(line)).not.toBeNull();
 // The placeholder copied verbatim is a line the parser takes, so only an actual migration belongs there.
 expect(breakingOf('BREAKING CHANGE: <what changes for users and how to migrate>',true)).toHaveLength(1);
});

test('the line count the guidance states is the parser\'s',()=>{
 const lines=(n:number)=>Array.from({length:n},(_,i)=>`BREAKING CHANGE: option ${i} is gone; use option ${i+10}`).join('\n');
 expect(breakingOf(lines(most),true)).toHaveLength(most);
 expect(refused(lines(most+1))).toContain('at most three');
});

test('the guidance\'s example, written as a report line, is one valid note',()=>{
 const example=/E\.g\. `(BREAKING CHANGE: [^`]+)`/.exec(guidance)![1]!;
 const notes=breakingOf(`Report: what changed.\n\n${example}`,true);
 expect(notes).toHaveLength(1);
 expect(notes[0]!.length).toBeLessThanOrEqual(limit);
 expect(example).toBe(`BREAKING CHANGE: ${notes[0]}`);
});

test('the count the guidance tells a writer to run reads the text as data on standard input and gives the parser\'s length',()=>{
 const [,command,end,last]=/run `([^`]+<<'(\w+)')`, then the text after the prefix on a line of its own, then `(\w+)`/.exec(guidance)!;
 expect(last).toBe(end);
 const example=/E\.g\. `BREAKING CHANGE: ([^`]+)`/.exec(guidance)![1]!;
 // node as the writer runs it; bun stands in where no node is installed (it runs the same -p script).
 const node=Bun.which('node')?'node':process.execPath;
 // Run where a writer works: a checkout with its own note.txt, which the count must leave as it is and add nothing beside.
 const dir=mkdtempSync(join(tmpdir(),'breaking-count-'));
 writeFileSync(join(dir,'note.txt'),'the project\'s own file\n');
 try{
  for(const text of [example,'it\'s gone; use `x` instead (and "y" too) $HOME $(touch pwned) \\ ;|&','😀'.repeat(250),`${'😀'.repeat(250)}x`,'x'.repeat(501)]){
   const r=spawnSync('bash',['-c',`${command!.replace(/^node /,`'${node}' `)}\n${text}\n${end}\n`],{cwd:dir,encoding:'utf8'});
   expect(r.stderr).toBe('');
   const counted=Number(r.stdout.trim());
   expect(counted).toBe(text.length);
   if(counted<=limit)expect(breakingOf(`BREAKING CHANGE: ${text}`,true)).toEqual([text]);
   else expect(refused(`BREAKING CHANGE: ${text}`)).toContain('1..500 characters');
  }
  expect(readdirSync(dir)).toEqual(['note.txt']);
  expect(readFileSync(join(dir,'note.txt'),'utf8')).toBe('the project\'s own file\n');
 }finally{rmSync(dir,{recursive:true,force:true})}
});
