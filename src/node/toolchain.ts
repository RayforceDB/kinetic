import {existsSync,mkdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {TOOLS,type Tools} from '../shared/bus';

// What agents build and test with. The image brings the common toolchains (README: What is in the
// node image); what agents add stays across tasks and containers in ~/.kinetic:
// - cache/: every package manager's cache and user-space installs (pip, uv, cargo, go, npm, bun,
//   zig, mise), pointed there by the environment below;
// - tools/: KINETIC_TOOLS, its bin/ on PATH, for toolchains unpacked by hand (opt/NAME);
// - packages.txt: Debian packages kinetic-install added, installed again in a new container
//   (restorePackages) before the node takes work.
// The node reports the toolchains it finds (detectTools) in ready, so the hub sends a task that
// requires one only to a node that has it.

export const cacheDir=(state:string)=>join(state,'cache');
export const toolsHome=(state:string)=>join(state,'tools');
export const packagesFile=(state:string)=>join(state,'packages.txt');

/** The environment that sends agents' caches and user-space toolchains to ~/.kinetic/cache, and its bin directories on PATH. */
export function toolchainEnv(state:string,path=process.env.PATH??''):Record<string,string>{
 const c=cacheDir(state),t=toolsHome(state);
 const env:Record<string,string>={
  KINETIC_TOOLS:t,KINETIC_CACHE:c,
  XDG_CACHE_HOME:join(c,'xdg'),
  PIP_CACHE_DIR:join(c,'pip'),
  UV_CACHE_DIR:join(c,'uv'),UV_PYTHON_INSTALL_DIR:join(c,'uv','python'),UV_TOOL_DIR:join(c,'uv','tools'),UV_TOOL_BIN_DIR:join(t,'bin'),
  PIPX_HOME:join(c,'pipx'),PIPX_BIN_DIR:join(t,'bin'),
  // The image's Rust toolchain stays where rustup put it (RUSTUP_HOME is the image's); crates,
  // the registry and cargo install go to the cache.
  CARGO_HOME:join(c,'cargo'),
  GOPATH:join(c,'go'),GOMODCACHE:join(c,'go','pkg','mod'),GOCACHE:join(c,'go-build'),
  NODE_COMPILE_CACHE:join(c,'node-compile'),npm_config_cache:join(c,'npm'),npm_config_prefix:join(c,'npm-global'),
  BUN_INSTALL_CACHE_DIR:join(c,'bun'),
  ZIG_GLOBAL_CACHE_DIR:join(c,'zig'),
  MISE_DATA_DIR:join(c,'mise'),MISE_CACHE_DIR:join(c,'mise-cache'),MISE_YES:'1',
 };
 const bins=[join(t,'bin'),join(c,'mise','shims'),join(c,'cargo','bin'),join(c,'go','bin'),join(c,'npm-global','bin')];
 env.PATH=[...bins,...path.split(':').filter(p=>p&&!bins.includes(p))].join(':');
 return env;
}
/** Creates the cache directories, so the first tool to use one finds it. */
export function makeCache(state:string){
 const c=cacheDir(state);
 for(const d of ['xdg','pip','uv','cargo','go','go-build','npm','npm-global','bun','zig','mise'])try{mkdirSync(join(c,d),{recursive:true})}catch{}
 try{mkdirSync(join(toolsHome(state),'bin'),{recursive:true})}catch{}
}

// How each tool says its version; the first x.y[.z] in what it prints is the version.
// Java keeps a directory in /tmp unless told not to: asking leaves nothing there (clean.ts counts it).
const ASK:Record<string,string[]>={go:['version'],zig:['version'],java:['-XX:-UsePerfData','-version'],javac:['-J-XX:-UsePerfData','-version'],node:['-e','process.stdout.write(process.version)']};
const VERSION=/\d+\.\d+(?:\.\d+)?/;
async function ask(bin:string,args:string[],env:Record<string,string>,ms:number):Promise<string|null>{
 try{
  const p=Bun.spawn([bin,...args],{env,stdin:'ignore',stdout:'pipe',stderr:'pipe'});
  const t=setTimeout(()=>p.kill('SIGKILL'),ms);
  const [out,err,code]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);clearTimeout(t);
  if(code!==0)return null;
  const text=`${out}\n${err}`;
  return (VERSION.exec(text)?.[0]??text.trim().split('\n')[0]?.trim().slice(0,64))||'yes';
 }catch{return null}
}
/**
 * The toolchains agents can run, by command, with their versions: those of TOOLS found on PATH (the
 * agents' PATH: the image's and the cache's bin directories) that answer, and the Debian packages
 * kinetic-install added, as pkg:NAME.
 */
export async function detectTools(state:string,o:{env?:Record<string,string|undefined>,ms?:number,platform?:string,packages?:(names:string[])=>Promise<Record<string,string>>}={}):Promise<Tools>{
 const env={...Object.fromEntries(Object.entries(o.env??process.env).filter(([,v])=>v!==undefined)) as Record<string,string>};
 Object.assign(env,toolchainEnv(state,env.PATH??''));
 const found=await Promise.all(TOOLS.map(async name=>{
  const bin=Bun.which(name,{PATH:env.PATH});
  return bin?[name,await ask(bin,ASK[name]??['--version'],env,o.ms??10_000)] as const:[name,null] as const;
 }));
 const out:Tools={};
 for(const [k,v] of found)if(v)out[k]=v.slice(0,64);
 if((o.platform??process.platform)==='darwin'){const v=await ask('/usr/bin/sw_vers',['-productVersion'],env,o.ms??10_000);if(v)out.macos=v}
 const extra=readPackages(state);
 if(extra.length){
  const versions=await (o.packages??installedVersions)(extra);
  for(const name of extra.slice(0,32))if(versions[name])out[`pkg:${name}`]=versions[name]!.slice(0,64);
 }
 return out;
}
/** The packages kinetic-install recorded: one name per line. */
export function readPackages(state:string):string[]{
 const f=packagesFile(state);
 if(!existsSync(f))return [];
 const names=readFileSync(f,'utf8').split('\n').map(l=>l.trim()).filter(l=>/^[a-z0-9][a-z0-9+.-]{0,62}$/.test(l));
 return [...new Set(names)];
}
async function installedVersions(names:string[]):Promise<Record<string,string>>{
 if(!Bun.which('dpkg-query'))return {};
 const p=Bun.spawn(['dpkg-query','-W','-f','${Package}\t${db:Status-Abbrev}\t${Version}\n',...names],{stdin:'ignore',stdout:'pipe',stderr:'ignore'});
 const out=await new Response(p.stdout).text();await p.exited;
 const r:Record<string,string>={};
 for(const l of out.split('\n')){const [name,status,version]=l.split('\t');if(name&&status?.startsWith('ii')&&version)r[name]=version}
 return r;
}
/**
 * A new container starts from the image: the Debian packages agents added with kinetic-install are
 * installed again (kinetic-install --restore) before the node takes work. Returns what it said.
 */
export async function restorePackages(state:string,o:{bin?:string,log?:(s:string)=>void,env?:Record<string,string|undefined>,installing?:(packages:string[])=>void}={}):Promise<{ok:boolean,packages:string[],output:string}>{
 const packages=readPackages(state);
 const bin=o.bin??Bun.which('kinetic-install');
 if(!packages.length||!bin)return {ok:true,packages,output:''};
 o.log?.(`Installing the packages agents added before (${packages.join(' ')})`);
 o.installing?.(packages);
 const p=Bun.spawn([bin,'--restore'],{env:{...process.env,...o.env,KINETIC_STATE:state},stdin:'ignore',stdout:'pipe',stderr:'pipe'});
 const [out,err,code]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);
 const output=(out+err).trim();
 if(code!==0)o.log?.(`Could not install them all: ${output.split('\n').slice(-2).join(' ').slice(0,300)}`);
 return {ok:code===0,packages,output};
}
