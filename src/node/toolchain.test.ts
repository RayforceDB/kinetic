import {test,expect,afterAll} from 'bun:test';
import {chmodSync,mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {detectTools,readPackages,restorePackages,toolchainEnv} from './toolchain';
import {agentEnv} from './harness';
import {buildPrompt,toolchainNote} from './agent-run';

// Each test's own directory, removed after the file: only the ones made here.
const made:string[]=[];
const dir=()=>{const d=mkdtempSync(join(tmpdir(),'kinetic-tc-'));made.push(d);return d};
afterAll(()=>{for(const d of made)rmSync(d,{recursive:true,force:true})});
function fake(bin:string,name:string,script:string){writeFileSync(join(bin,name),`#!/bin/sh\n${script}\n`);chmodSync(join(bin,name),0o755)}

test('tool caches and user-space toolchains live in ~/.kinetic, their bin directories first on PATH',()=>{
 const s='/home/kinetic/.kinetic',e=toolchainEnv(s,'/usr/local/bin:/usr/bin');
 expect(e).toMatchObject({KINETIC_TOOLS:`${s}/tools`,KINETIC_CACHE:`${s}/cache`,PIP_CACHE_DIR:`${s}/cache/pip`,UV_CACHE_DIR:`${s}/cache/uv`,
  CARGO_HOME:`${s}/cache/cargo`,GOPATH:`${s}/cache/go`,GOMODCACHE:`${s}/cache/go/pkg/mod`,npm_config_cache:`${s}/cache/npm`,
  ZIG_GLOBAL_CACHE_DIR:`${s}/cache/zig`,MISE_DATA_DIR:`${s}/cache/mise`,XDG_CACHE_HOME:`${s}/cache/xdg`});
 expect(e.PATH).toBe(`${s}/tools/bin:${s}/cache/mise/shims:${s}/cache/cargo/bin:${s}/cache/go/bin:${s}/cache/npm-global/bin:/usr/local/bin:/usr/bin`);
 // Asked again with its own PATH, nothing doubles.
 expect(toolchainEnv(s,e.PATH).PATH).toBe(e.PATH);
 // Nothing points at /tmp.
 expect(Object.values(e).some(v=>v.includes('/tmp'))).toBe(false);
 // Every agent runs with it.
 const st=dir(),env=agentEnv('claude',st);
 expect(env.CARGO_HOME).toBe(join(st,'cache','cargo'));
 expect(env.PATH.startsWith(join(st,'tools','bin')+':')).toBe(true);
});

test('the node finds toolchains on the agents\' PATH, with their versions, and the packages agents added',async()=>{
 const st=dir(),bin=join(st,'bin');mkdirSync(bin);
 fake(bin,'python3','echo "Python 3.13.5"');
 fake(bin,'gcc','echo "gcc (Debian 14.2.0-19) 14.2.0"; echo "Copyright (C) 2024"');
 fake(bin,'go','[ "$1" = version ] && echo "go version go1.27.5 linux/amd64"');
 fake(bin,'java','[ "$1 $2" = "-XX:-UsePerfData -version" ] && echo \'openjdk version "25.0.1" 2025-10-21\' >&2');
 fake(bin,'node','echo -n v26.15.0');
 fake(bin,'make','exit 3'); // broken: not reported
 // One a task installed with rustup: in the cache's cargo/bin, found though not on the given PATH.
 mkdirSync(join(st,'cache','cargo','bin'),{recursive:true});
 fake(join(st,'cache','cargo','bin'),'cargo','echo "cargo 1.100.1 (abc 2026-11-25)"');
 writeFileSync(join(st,'packages.txt'),'libpq-dev\n\nnot a package!\nlibpq-dev\ncowsay\n');
 expect(readPackages(st)).toEqual(['libpq-dev','cowsay']);
 const tools=await detectTools(st,{platform:'linux',env:{PATH:bin},packages:async names=>(expect(names).toEqual(['libpq-dev','cowsay']),{'libpq-dev':'17.2-1'})});
 expect(tools).toEqual({python3:'3.13.5',gcc:'14.2.0',go:'1.27.5',java:'25.0.1',node:'26.15.0',cargo:'1.100.1','pkg:libpq-dev':'17.2-1'});
});

test('a new container installs the packages agents added before, through kinetic-install --restore',async()=>{
 const st=dir(),bin=join(st,'bin');mkdirSync(bin);
 const log=join(st,'calls');
 fake(bin,'kinetic-install',`echo "$@ $KINETIC_STATE" >> ${log}`);
 expect(await restorePackages(st,{bin:join(bin,'kinetic-install')})).toEqual({ok:true,packages:[],output:''});
 writeFileSync(join(st,'packages.txt'),'cowsay\n');
 const said:string[]=[];
 expect(await restorePackages(st,{bin:join(bin,'kinetic-install'),log:s=>said.push(s)})).toMatchObject({ok:true,packages:['cowsay']});
 expect(readFileSync(log,'utf8')).toBe(`--restore ${st}\n`);
 expect(said).toEqual(['Installing the packages agents added before (cowsay)']);
 fake(bin,'kinetic-install','echo "E: Unable to locate package cowsay" >&2; exit 100');
 expect((await restorePackages(st,{bin:join(bin,'kinetic-install'),log:s=>said.push(s)})).ok).toBe(false);
 expect(said.at(-1)).toContain('Unable to locate package');
});

test('kinetic-install installs with sudo apt-get, records what it installed and restores it',async()=>{
 const st=dir(),bin=join(st,'bin');mkdirSync(bin);
 const log=join(st,'calls'),script=join(import.meta.dir,'kinetic-install.sh');
 fake(bin,'sudo',`echo "sudo $*" >> ${log}; "$@"`);
 fake(bin,'apt-get',`echo "apt-get $*" >> ${log}`);
 fake(bin,'dpkg-query',`case "$*" in *cowsay*) echo "ii ";; *) exit 1;; esac`);
 const run=async(...args:string[])=>{
  const p=Bun.spawn(['sh',script,...args],{env:{PATH:`${bin}:/usr/bin:/bin`,KINETIC_STATE:st,KINETIC_APT_LISTS:join(st,'lists')},stdout:'pipe',stderr:'pipe'});
  const [out,err,code]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);
  return {out,err,code};
 };
 expect((await run()).code).toBe(2);
 expect((await run('bad;name')).code).toBe(2);
 expect((await run('libpq-dev','cowsay')).code).toBe(0);
 expect(readFileSync(log,'utf8')).toBe('sudo apt-get update\napt-get update\nsudo apt-get install -y --no-install-recommends libpq-dev cowsay\napt-get install -y --no-install-recommends libpq-dev cowsay\n');
 expect(readFileSync(join(st,'packages.txt'),'utf8')).toBe('libpq-dev\ncowsay\n');
 await run('cowsay');
 expect(readFileSync(join(st,'packages.txt'),'utf8')).toBe('libpq-dev\ncowsay\n');
 // Restoring installs only what is missing (cowsay is installed).
 writeFileSync(log,'');
 expect((await run('--restore')).code).toBe(0);
 expect(readFileSync(log,'utf8')).toContain('apt-get install -y --no-install-recommends libpq-dev\n');
});

test('the agent is told what the node has and where what it adds must go',()=>{
 const note=toolchainNote({python3:'3.13.5',gcc:'14.2.0'},false);
 expect(note).toContain('Installed: python3 3.13.5, gcc 14.2.0.');
 expect(note).toContain('kinetic-install');
 expect(note).toContain('$KINETIC_TOOLS');
 expect(note).toContain('Never install into /tmp');
 const a={task:'1',attempt:1,role:{name:'fix',prompt:'Fix it.'},repo:'o/r',kind:'issue' as const,number:1,ref:'main',title:'T',journal:[],patch:''};
 expect(buildPrompt(a,'hook',{make:'4.4.1'})).toContain('Installed: make 4.4.1.');
 expect(buildPrompt(a)).not.toContain('Installed:');
});

test('a node on macOS itself says so, and its agents are told what the sandbox allows',async()=>{
 const st=dir();
 expect((await detectTools(st,{env:{PATH:'/nonexistent'},platform:'linux'})).macos).toBeUndefined();
 expect(toolchainNote({make:'3.81',macos:'26.1'},true)).toContain('no sudo');
 expect(toolchainNote({make:'3.81'},false)).toContain('kinetic-install');
});
