import {EFFORTS,TIERS,effortRank,tierRank,type Effort,type RunNeeds,type Tier} from '../shared/bus';
import {HARNESSES,type AgentName} from './harness';

// What one agent runs a task with (#84): the task's role names a model tier and an effort it needs at
// least (shared/bus.ts RunNeeds), the contributor may pin a default model and effort for the agent
// (kinetic agents model / effort) and cap it (kinetic agents cap: a highest tier and effort). The rule:
// - a cap always holds, for every task: nothing runs above it;
// - a role's tier and effort are floors: the contributor's default runs when it meets them (it is known
//   to be of that tier or above), else exactly the role's;
// - a task with no role setting runs on the contributor's default, else at the cap when there is one
//   (effort: the CLI's usual one when the cap is above it),
//   else as the CLI decides (as before);
// - what cannot be met is refused, never run below it: the hub only offers such a task to an agent
//   whose ready said it meets it (offers), and the node checks again (plan).
// An effort a CLI has no option for (Gemini CLI, OpenCode) is not applied, and the run says so.

// The contributor's side, as agents.ts keeps it: effort is their default effort (#81, kinetic agents effort).
export type Choice={name:AgentName,model:string|null,effort?:Effort|null,maxTier:Tier|null,maxEffort:Effort|null};
export type Plan={ok:true,model:string|null,effort:Effort|null,tier?:Tier}|{ok:false,why:string};

const tierOf=(name:AgentName,model:string|null)=>model?HARNESSES[name].tierOf?.(model)??null:null;

/** The tiers and highest effort an agent offers in ready's agents_detail (AgentDetail tiers, effort). */
export function offers(c:Choice):{tiers:Tier[],effort?:Effort}{
 const h=HARNESSES[c.name];
 const tiers=TIERS.filter(t=>!!h.tiers?.[t]&&(c.maxTier===null||tierRank(t)<=tierRank(c.maxTier)));
 if(!h.efforts?.length)return {tiers};
 return {tiers,effort:c.maxEffort&&h.efforts.includes(c.maxEffort)?c.maxEffort:h.efforts.at(-1)!};
}

/** What the agent runs this task with, or why it cannot. */
export function plan(c:Choice,need?:RunNeeds|null):Plan{
 const h=HARNESSES[c.name],label=h.label;
 let model:string|null,tier:Tier|undefined;
 if(need?.model){
  if(c.maxTier&&tierRank(need.model)>tierRank(c.maxTier))return {ok:false,why:`${label} is capped at ${c.maxTier}; the role needs ${need.model}`};
  const mapped=h.tiers?.[need.model];
  if(!mapped)return {ok:false,why:`${label} has no ${need.model} model Kinetic knows`};
  const own=tierOf(c.name,c.model);
  if(c.model&&own&&tierRank(own)>=tierRank(need.model)&&(!c.maxTier||tierRank(own)<=tierRank(c.maxTier))){model=c.model;tier=own}
  else{model=mapped;tier=need.model}
 }else{
  model=c.model??(c.maxTier?h.tiers?.[c.maxTier]??null:null);
  const t=tierOf(c.name,model);if(t)tier=t;
  // A cap that cannot be kept (no model of that tier) is refused when it is set; this is the last guard.
  if(c.maxTier&&(!t||tierRank(t)>tierRank(c.maxTier)))return {ok:false,why:`${label} is capped at ${c.maxTier} and its model's tier is not known`};
 }
 const pinned=c.effort??null;
 let effort:Effort|null;
 if(need?.effort){
  if(h.efforts&&c.maxEffort&&effortRank(need.effort)>effortRank(c.maxEffort))return {ok:false,why:`${label} is capped at effort ${c.maxEffort}; the role needs ${need.effort}`};
  // A CLI without an effort option gets the role's anyway: the run reports it unsupported.
  effort=pinned&&effortRank(pinned)>=effortRank(need.effort)&&(!c.maxEffort||effortRank(pinned)<=effortRank(c.maxEffort))?pinned:need.effort;
 }else{
  // No role setting and no default: under an effort cap, the CLI's usual effort when the cap allows it, else
  // the cap. A cap is a ceiling, not a target: capping at max does not make every task run at max.
  const usual=h.defaultEffort&&h.efforts?.includes(h.defaultEffort)?h.defaultEffort:null;
  effort=pinned??(c.maxEffort?usual&&effortRank(usual)<effortRank(c.maxEffort)?usual:c.maxEffort:null);
 }
 return {ok:true,model,effort,...tier?{tier}:{}};
}

/**
 * Why a contributor's default and ceilings do not go together, or null when they do: a ceiling its
 * CLI cannot keep to (no model of the tier known, no effort option or level), a default model above
 * the tier ceiling or of a tier not known under one, a default effort above the effort ceiling.
 */
export function capConflict(c:Choice):string|null{
 const h=HARNESSES[c.name],label=h.label;
 if(c.maxTier){
  if(!h.tiers?.[c.maxTier])return `${label} has no ${c.maxTier} model Kinetic knows, so it cannot be capped at ${c.maxTier}`;
  if(c.model){
   const t=tierOf(c.name,c.model);
   if(!t)return `The tier of ${c.model} is not known, so it cannot run under a ${c.maxTier} cap: choose a model like ${h.tiers[c.maxTier]} or the default`;
   if(tierRank(t)>tierRank(c.maxTier))return `${c.model} is ${t}, above the ${c.maxTier} cap: lower the model or raise the cap`;
  }
 }
 if(c.maxEffort){
  if(!h.efforts?.length)return `${label} has no effort option, so its effort cannot be capped`;
  if(!h.efforts.includes(c.maxEffort))return `${label} takes efforts ${h.efforts.join(', ')}`;
  if(c.effort&&effortRank(c.effort)>effortRank(c.maxEffort))return `Effort ${c.effort} is above the ${c.maxEffort} cap: lower the effort or raise the cap`;
 }
 return null;
}
export {EFFORTS,TIERS};
