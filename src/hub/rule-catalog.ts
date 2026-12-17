import type {Database} from 'bun:sqlite';
import pkg from '../../package.json';
import {ruleSpec,type RuleSpec} from './rules';
// Kinetic's default pipeline (rules/*.json), imported so a compiled kinetic-hub embeds it.
import draftReview from '../../rules/draft-review.json';
import draftChanges from '../../rules/draft-changes.json';
import draftConflict from '../../rules/draft-conflict.json';
import checksFailed from '../../rules/checks-failed.json';
import peoplePrReview from '../../rules/people-pr-review.json';

// The rule catalog (HUB.md, The pipeline): the mechanical steps every project wants, shipped with Kinetic
// like the role catalog and installed hub-wide on start. A built-in rule (rule.builtin: the release that
// wrote it) is updated with each release; an operator overrides one by defining a hub-wide rule of the
// same name (it is then theirs, builtin NULL, and left alone), or a project's own rule of that name, and
// turns one off per project (project_set rules) or for the hub (kinetic-hub rule off NAME).

export type CatalogRule={name:string,about:string,spec:RuleSpec};
const load=(r:{name:string,about:string,on:unknown,roles:unknown,when?:unknown}):CatalogRule=>({name:r.name,about:r.about,spec:ruleSpec(r)});
// Read on first use: rules.ts and this module import each other.
let loaded:readonly CatalogRule[]|null=null;
export const ruleCatalog=():readonly CatalogRule[]=>loaded??=Object.freeze([draftReview,draftChanges,draftConflict,checksFailed,peoplePrReview].map(r=>load(r as any)));
export const catalogRule=(name:string)=>ruleCatalog().find(r=>r.name===name)??null;

// Installs or updates the catalog's rules hub-wide. Returns those it wrote, with their versions.
export function installRules(db:Database,now:number,emit?:(type:string,subject:string,data:Record<string,unknown>)=>void):{name:string,version:number}[]{
 const out:{name:string,version:number}[]=[];
 for(const r of ruleCatalog()){
  const had=db.query<{spec:string,version:number,builtin:string|null},[string]>("SELECT spec,version,builtin FROM rule WHERE name=? AND project=''").get(r.name);
  const spec=JSON.stringify(r.spec);
  // Someone's own rule of that name (defined before, or an operator's override) stays theirs.
  if(had&&had.builtin===null)continue;
  if(had&&had.spec===spec){if(had.builtin!==pkg.version)db.run("UPDATE rule SET builtin=? WHERE name=? AND project=''",[pkg.version,r.name]);continue}
  const version=(had?.version??0)+1;
  db.run("INSERT INTO rule (name,project,spec,version,updated_at,builtin) VALUES (?,'',?,?,?,?) ON CONFLICT (name,project) DO UPDATE SET spec=excluded.spec,version=excluded.version,updated_at=excluded.updated_at,builtin=excluded.builtin",
   [r.name,spec,version,now,pkg.version]);
  emit?.('rule.defined',r.name,{...r.spec,version,builtin:true,by:{token:`catalog ${pkg.version}`,scope:'hub'}});
  out.push({name:r.name,version});
 }
 return out;
}
