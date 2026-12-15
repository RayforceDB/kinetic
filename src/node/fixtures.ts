import {mkdirSync,writeFileSync,chmodSync} from 'node:fs';
import {join} from 'node:path';
import type {TaskAssign} from '../shared/bus';
// Test fixtures: a GitHub stand-in on disk, the fake agent CLIs and an assignment.
const sh=(cmd:string[],cwd:string)=>{const r=Bun.spawnSync(cmd,{cwd,env:{...process.env,GIT_AUTHOR_NAME:'t',GIT_AUTHOR_EMAIL:'t@t',GIT_COMMITTER_NAME:'t',GIT_COMMITTER_EMAIL:'t@t'}});if(r.exitCode)throw Error(r.stderr.toString());return r.stdout.toString().trim()};
// A GitHub stand-in: repositories at <root>/git/OWNER/NAME, with a pull request head.
export function fixtureRepo(base:string){
 const repo=join(base,'git','octo','demo');mkdirSync(repo,{recursive:true});
 sh(['git','init','-q','-b','main'],repo);
 writeFileSync(join(repo,'README.md'),'# demo\n');sh(['git','add','.'],repo);sh(['git','commit','-qm','init'],repo);
 sh(['git','checkout','-qb','feature'],repo);writeFileSync(join(repo,'feature.txt'),'pr change\n');sh(['git','add','.'],repo);sh(['git','commit','-qm','pr'],repo);
 const head=sh(['git','rev-parse','HEAD'],repo);sh(['git','update-ref','refs/pull/7/head',head],repo);
 sh(['git','checkout','-q','main'],repo);sh(['git','branch','-qD','feature'],repo);
 return {gitBase:join(base,'git'),head};
}
export function fakeClaude(base:string){
 const bin=join(base,'claude');
 writeFileSync(bin,`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(import.meta.dir,'fake-claude.ts'))} "$@"\n`);chmodSync(bin,0o755);
 return bin;
}
export const assignment=(over:Partial<TaskAssign>={}):TaskAssign=>({task:'t1',attempt:1,role:{name:'fix',prompt:'You fix issues.'},repo:'octo/demo',kind:'issue',number:3,ref:'main',title:'Fix the readme',body:'It is wrong.',journal:[],patch:'',...over});
// The fake of any agent CLI: Claude Code (fake-claude.ts) or Codex, Gemini CLI, OpenCode (fake-agents.ts).
export function fakeAgent(base:string,name:'claude'|'codex'|'gemini'|'opencode'){
 if(name==='claude')return fakeClaude(base);
 const bin=join(base,name);
 writeFileSync(bin,`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(import.meta.dir,'fake-agents.ts'))} ${name} "$@"\n`);chmodSync(bin,0o755);
 return bin;
}
export const fakeAgents=(base:string)=>({claude:fakeAgent(base,'claude'),codex:fakeAgent(base,'codex'),gemini:fakeAgent(base,'gemini'),opencode:fakeAgent(base,'opencode')});
