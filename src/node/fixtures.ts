import {mkdirSync,mkdtempSync,realpathSync,writeFileSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {isAbsolute,join,relative} from 'node:path';
import type {TaskAssign} from '../shared/bus';
// Test fixtures: a GitHub stand-in on disk, the fake agent CLIs and an assignment.
const sh=(cmd:string[],cwd:string)=>{const r=Bun.spawnSync(cmd,{cwd,env:{...process.env,GIT_AUTHOR_NAME:'t',GIT_AUTHOR_EMAIL:'t@t',GIT_COMMITTER_NAME:'t',GIT_COMMITTER_EMAIL:'t@t'}});if(r.exitCode)throw Error(r.stderr.toString());return r.stdout.toString().trim()};
// A new private directory (0700) under TMPDIR, never inside the checkout: a test stopped before its
// cleanup leaves nothing that the next workspace patch would capture. Its real path, since scratch
// refuses a state reached through a symlinked component. The caller removes it.
const checkout=realpathSync(join(import.meta.dir,'..','..'));
export function fixtureDir(prefix:string){
 const parent=realpathSync(tmpdir()),rel=relative(checkout,parent);
 if(!(rel==='..'||rel.startsWith('../')||isAbsolute(rel)))throw Error(`TMPDIR is inside the checkout: ${parent}`);
 return mkdtempSync(join(parent,prefix));
}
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
// A git whose clone of a repository named hang/* never ends, as a clone over a stuck network does:
// it leaves a helper behind holding its output open (git's remote helper, orphaned when git is
// stopped). FAKE_GIT_IGNORE_TERM=1: it ignores SIGTERM as well. Everything else is the real git.
// Prepend the returned directory to PATH.
export function hangingGit(base:string){
 const dir=join(base,'hanging-git');mkdirSync(dir,{recursive:true});
 const real=Bun.which('git')!;
 writeFileSync(join(dir,'git'),`#!/bin/sh
case "$*" in
 *clone*hang/*)
  [ -z "$FAKE_GIT_IGNORE_TERM" ] || trap '' TERM
  [ -z "$FAKE_GIT_PIDS" ] || echo $$ >> "$FAKE_GIT_PIDS"
  sleep 600 &
  [ -z "$FAKE_GIT_PIDS" ] || echo $! >> "$FAKE_GIT_PIDS"
  wait ;;
 *) exec ${JSON.stringify(real)} "$@" ;;
esac
`);chmodSync(join(dir,'git'),0o755);
 return dir;
}
// A git whose workspace diff (diff --cached) prints its output and exits 0, but leaves a helper behind
// that holds the output open, its pid in FAKE_GIT_PIDS. Everything else is the real git.
export function lingeringGit(base:string){
 const dir=join(base,'lingering-git');mkdirSync(dir,{recursive:true});
 const real=Bun.which('git')!;
 writeFileSync(join(dir,'git'),`#!/bin/sh
case "$*" in
 *diff\\ --cached\\ --binary*)
  ${JSON.stringify(real)} "$@" || exit
  sleep 600 &
  [ -z "$FAKE_GIT_PIDS" ] || echo $! >> "$FAKE_GIT_PIDS"
  exit 0 ;;
 *) exec ${JSON.stringify(real)} "$@" ;;
esac
`);chmodSync(join(dir,'git'),0o755);
 return dir;
}
