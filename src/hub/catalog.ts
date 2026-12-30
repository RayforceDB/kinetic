import {ne,oneOf,type Rdb} from './rdb';
import {isEffort,isRequires,isRoleName,isTier,type Effort,type Tier} from '../shared/bus';
import pkg from '../../package.json';
// Kinetic's roles (roles/*.md), imported as text so a compiled kinetic-hub embeds them.
import auditMd from '../../roles/audit.md' with {type:'text'};
import designMd from '../../roles/design.md' with {type:'text'};
import fixMd from '../../roles/fix.md' with {type:'text'};
import retroMd from '../../roles/retro.md' with {type:'text'};
import reviewMd from '../../roles/review.md' with {type:'text'};
import triageMd from '../../roles/triage.md' with {type:'text'};
import verifyMd from '../../roles/verify.md' with {type:'text'};

// The role catalog (HUB.md, Roles; design/room-first.md E): a small set of durable ways of
// working, the same on every hub and updated with each release. What one task needs on top goes
// in its instructions, which complete the role and never replace it. The hub installs the catalog
// hub-wide on start: a role missing is defined, a role whose prompt (or front matter) differs from
// the catalog's gets a new version, the old one kept in its history. A hub-wide catalog role is
// built in: its prompt is the catalog's (operators may still set its requires, model and effort,
// and a project role of the same name adds to it). kind says whether a role's tasks change
// the code (writes: a writer, one live per item, its result a draft revision) or only report (reads).

export type RoleKind='reads'|'writes';
export type CatalogRole={name:string,kind:RoleKind,prompt:string,requires?:string[],model?:Tier,effort?:Effort};

// Front matter: --- lines of key: value (requires: a, b or [a, b]) ---, then the prompt.
export function parseRole(text:string,file='role'):CatalogRole{
 const m=/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
 if(!m)throw Error(`${file}: no front matter`);
 const meta:Record<string,string>={};
 for(const line of m[1]!.split(/\r?\n/)){
  if(!line.trim())continue;
  const kv=/^([a-z]+):\s*(.*)$/.exec(line);
  if(!kv)throw Error(`${file}: front matter line "${line}"`);
  meta[kv[1]!]=kv[2]!.trim();
 }
 const known=new Set(['name','kind','requires','model','effort']);
 for(const k of Object.keys(meta))if(!known.has(k))throw Error(`${file}: unknown front matter ${k}`);
 const name=meta.name??'',kind=meta.kind as RoleKind,prompt=m[2]!.trim();
 if(!isRoleName(name))throw Error(`${file}: name "${name}" is not a role name`);
 if(kind!=='reads'&&kind!=='writes')throw Error(`${file}: kind is reads or writes`);
 if(!prompt)throw Error(`${file}: no prompt`);
 const out:CatalogRole={name,kind,prompt};
 if(meta.requires!==undefined){
  const list=meta.requires.replace(/^\[|\]$/g,'').split(',').map(s=>s.trim()).filter(Boolean);
  if(!isRequires(list))throw Error(`${file}: requires ${meta.requires}`);
  out.requires=list;
 }
 if(meta.model!==undefined){if(!isTier(meta.model))throw Error(`${file}: model ${meta.model}`);out.model=meta.model}
 if(meta.effort!==undefined){if(!isEffort(meta.effort))throw Error(`${file}: effort ${meta.effort}`);out.effort=meta.effort}
 return out;
}

export const catalog:readonly CatalogRole[]=Object.freeze(
 [triageMd,designMd,fixMd,reviewMd,verifyMd,auditMd,retroMd].map((t,i)=>parseRole(t as unknown as string,`roles/${['triage','design','fix','review','verify','audit','retro'][i]}.md`)));
// The role the hub gives itself when a draft ends (retro.ts, KINETIC_HUB_RETRO): never given by the lead.
export const RETRO='retro';
// The role the hub gives while agents are free, where the project has audit on (audit.ts).
export const AUDIT='audit';
// Roles the catalog had until 1.13.8, each the same work as another under a second name: what answers for them now.
const retired:Record<string,string>={docs:'fix',benchmark:'verify'};
const byName=new Map(catalog.map(r=>[r.name,r]));
export const catalogRole=(name:string)=>byName.get(name)??null;

// Roles before the catalog that it replaces: kept on hubs that have them (their tasks go on), and
// listed by kinetic-hub check as candidates to remove.
export function supersededBy(name:string):string|null{
 if(Object.hasOwn(retired,name)&&!byName.has(name))return retired[name]!;
 if(name==='revise'||name==='writer'||/^writer-/.test(name))return 'fix';
 if(/^audit-/.test(name)||name==='design-review'||name==='code-review')return 'review';
 return null;
}

// Whether a role's tasks write (a change to the code) rather than read: the catalog's kind, and for
// roles outside it the names that meant a writer before the catalog (revise, writer-*), so their
// tasks go on as they did.
const legacyWriters=new Set(['revise','writer','refactor','perf','docs']);
export function kindOf(role:string):RoleKind{
 const c=byName.get(role);
 if(c)return c.kind;
 return legacyWriters.has(role)||(/^writer-[a-z0-9]/.test(role)&&!/-(review|audit)(-|$)/.test(role))?'writes':'reads';
}

// Why a change to a role is refused because it is built in, or null: a hub-wide catalog role keeps
// the catalog's prompt and stays. prompt undefined: a removal. Only where the catalog is in force
// (the hub-wide role has the catalog's prompt, as the hub's start makes it).
export function builtinRefusal(db:Rdb,name:string,project:string|null|undefined,prompt?:string):string|null{
 const c=byName.get(name);
 if(!c||project)return null;
 if(db.get<{prompt:string}>('role',{name,project:''},{cols:['prompt']})?.prompt!==c.prompt)return null;
 if(prompt===undefined)return `${name} is a built-in role: the hub installs it from its catalog at every start. A project role of the same name adds to it for one project.`;
 if(prompt.trim()!==c.prompt)return `${name} is a built-in role: its prompt is the catalog's, updated with each release. Give one task what it needs past the role in its instructions, or define a project role of the same name (project) with only what that project adds. Its requires, model and effort may be set with the catalog's prompt.`;
 return null;
}

type Define=(name:string,prompt:string,by:{token:string,scope:string},project:null,requires:string[]|undefined,run:{model?:Tier|null,effort?:Effort|null})=>number;
type Row={prompt:string,requires:string|null,model:string|null,effort:string|null};
// Installs or updates the catalog hub-wide (the hub's start). Returns the roles it defined, with
// their new versions. Front matter fields a role lacks keep what operators set.
export function installCatalog(db:Rdb,define:Define):{name:string,version:number}[]{
 const out:{name:string,version:number}[]=[];
 const by={token:`catalog ${pkg.version}`,scope:'hub'};
 for(const r of catalog){
  const had=db.get<Row>('role',{name:r.name,project:''},{cols:['prompt','requires','model','effort']});
  const same=had&&had.prompt===r.prompt
   &&(r.requires===undefined||had.requires===JSON.stringify(r.requires))
   &&(r.model===undefined||had.model===r.model)&&(r.effort===undefined||had.effort===r.effort);
  if(same)continue;
  const version=define(r.name,r.prompt,by,null,r.requires,{...r.model?{model:r.model}:{},...r.effort?{effort:r.effort}:{}});
  out.push({name:r.name,version});
 }
 return out;
}

// Takes a retired role off the hub, once nothing uses it: only as a catalog installed it, with no live task, no project's
// addition to it and no rule that names it (kinetic-hub check lists what stays). Asked at every start.
export function retireRoles(db:Rdb,remove:(name:string,by:{token:string,scope:string})=>boolean):string[]{
 return Object.keys(retired).filter(name=>{
  const r=db.get<{prompt:string}>('role',{name,project:''},{cols:['prompt']});
  if(!r||byName.has(name)||db.exists('role',{name,project:ne('')})||db.exists('task',{role:name,state:oneOf(['open','assigned','waiting'])}))return false;
  if(db.find<{spec:string}>('rule',{},{cols:['spec']}).some(x=>x.spec.includes(JSON.stringify(name))))return false;
  if(!db.find<{data:string}>('event',{type:'role.defined',subject:name},{cols:['data']}).some(e=>{const d=JSON.parse(e.data);return !d.project&&d.prompt===r.prompt&&String(d.by?.token??'').startsWith('catalog ')}))return false;
  return remove(name,{token:`catalog ${pkg.version}`,scope:'hub'});
 });
}

// Hub-wide roles that are not in the catalog (kinetic-hub check): each with what supersedes it.
export function extraRoles(db:Rdb):{name:string,superseded_by:string|null}[]{
 return db.find<{name:string}>('role',{project:''},{order:'name',cols:['name']})
  .filter(r=>!byName.has(r.name)).map(r=>({name:r.name,superseded_by:supersededBy(r.name)}));
}
