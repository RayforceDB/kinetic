import type {TableSpec} from '../shared/tables';

// The node's tables, as Rayforce holds them (src/shared/rdb.ts). Key columns first.

const int=(name:string,notNull=false,dflt?:number)=>({name,type:'int' as const,notNull,...dflt===undefined?{}:{default:dflt}});
const real=(name:string,notNull=false)=>({name,type:'real' as const,notNull});
const text=(name:string,notNull=false,dflt?:string)=>({name,type:'text' as const,notNull,...dflt===undefined?{}:{default:dflt}});

export const NODE_TABLES:Record<string,TableSpec>={
 // first-run.ts: the setup steps answered.
 node_setup:{name:'node_setup',key:['step'],cols:[text('step',true),int('at',true)]},
 // activity.ts: what the node did, for the dashboard (AUTOINCREMENT: never an id twice).
 activity:{name:'activity',key:['seq'],autoinc:'seq',strict:true,cols:[int('seq',true),int('at',true),text('kind',true),text('text',true)]},
 // pair.ts: this computer's pairing with its hub, one row (id 1).
 device:{name:'device',key:['id'],cols:[int('id',true),text('account',true),text('publicKey',true),int('approved',true),text('login'),text('hub')]},
 // limits.ts: working hours and a daily cap, one row (id 1).
 node_limits:{name:'node_limits',key:['id'],cols:[int('id',true),int('hours_start'),int('hours_end'),int('daily')]},
 // settings.ts: on, agents at once, paused, background, one row (id 1).
 node_settings:{name:'node_settings',key:['id'],cols:[int('id',true),int('enabled',true,0),int('agents',true,1),int('paused',true,0),int('quota_until'),int('background',true,1)]},
 // settings.ts: each attempt this node ran.
 attempt_log:{name:'attempt_log',key:['task','attempt'],cols:[text('task',true),int('attempt',true),text('repo',true),text('kind',true),int('number',true),text('role',true),text('title',true),
  int('started',true),int('continued',true),int('finished'),text('outcome'),text('detail'),int('input_tokens',true,0),int('output_tokens',true,0),real('cost_usd'),text('agent')]},
 // agents.ts: each agent CLI, whether it is on, its block, its model, effort, ceilings and own limit of tasks at once.
 node_agents:{name:'node_agents',key:['name'],cols:[text('name',true),int('enabled',true,0),int('quota_until'),text('model'),int('off',true,0),text('effort'),text('max_tier'),text('max_effort'),int('at_once')]},
 // sleep.ts: the sessions of finished tasks whose agent may be woken for the next round, by task.
 sleeping:{name:'sleeping',key:['task'],cols:[text('task',true),text('repo',true),text('agent',true),text('session',true),text('dir',true),int('at',true)]},
 // task-ledger.ts: the tasks of each day, for the daily cap.
 task_ledger:{name:'task_ledger',key:['id'],cols:[text('id',true),text('day',true),int('started',true),text('role',true),text('repo'),int('number'),text('part'),int('finished'),text('finished_day'),text('outcome')]},
 // outbox.ts: results waiting for the hub (AUTOINCREMENT).
 outbox:{name:'outbox',key:['id'],autoinc:'id',strict:true,cols:[int('id',true),text('method',true),text('task',true),int('attempt',true),text('params',true),int('at',true)]},
 // project-scope.ts: all projects, or a list (repo names compare without case).
 project_scope_mode:{name:'project_scope_mode',key:['id'],cols:[int('id',true),text('mode',true)]},
 project_scope:{name:'project_scope',key:['repo'],cols:[text('repo',true)],uniques:[{name:'project_scope_repo',cols:['repo'],lower:['repo']}]},
 // scratch.ts: workspaces finished and sealed.
 completed_scratch:{name:'completed_scratch',key:['id'],cols:[text('id',true),text('seal',true),int('finished',true)]},
};
