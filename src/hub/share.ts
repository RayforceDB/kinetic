import {oneOf,type Rdb} from './rdb';

// Which project a free slot takes work from (HUB.md, Shares). Priority and age alone let one project with many
// steps take every node while another stands still: the backlog went by project name, so the first in the
// alphabet was served first, and nothing counted how many agents a project already had.
//
// A project's load is its running tasks by its importance (the setting importance: low 1, normal 2, high 4). The
// next slot goes to the least loaded project that has something for it; within a project the order is as before.
// Nothing is kept free for a project with nothing to do: the others have its slots meanwhile.

export const weights={low:1,normal:2,high:4} as const;
export type Importance=keyof typeof weights;
export const isImportance=(v:unknown):v is Importance=>typeof v==='string'&&Object.hasOwn(weights,v);

export type Load={of:(repo:string)=>number,take:(repo:string)=>void};
// The load of every project as it is now; take counts one more slot for a project. queued: tasks waiting for a slot count too.
export function loads(db:Rdb,o:{queued?:boolean}={}):Load{
 const n=new Map<string,number>(),w=new Map<string,number>();
 const add=(repo:string)=>n.set(repo.toLowerCase(),(n.get(repo.toLowerCase())??0)+1);
 for(const t of db.find<{repo:string}>('task',{state:oneOf(o.queued?['assigned','open']:['assigned'])},{cols:['repo']}))add(t.repo);
 for(const r of db.find<{repo:string,value:string}>('project_setting',{key:'importance'},{cols:['repo','value']}))if(isImportance(r.value))w.set(r.repo.toLowerCase(),weights[r.value]);
 return {of:repo=>(n.get(repo.toLowerCase())??0)/(w.get(repo.toLowerCase())??weights.normal),take:add};
}

// The items one by one, each time the first left of the least loaded project; before decides between projects
// loaded alike. What is given for an item (load.take) counts for the next.
export function* inTurns<T extends {repo:string}>(items:readonly T[],load:Load,before:(a:T,b:T)=>number):Generator<T>{
 const queues=new Map<string,T[]>();
 for(const i of items){const k=i.repo.toLowerCase();const q=queues.get(k);if(q)q.push(i);else queues.set(k,[i])}
 const at=new Map<string,number>();
 while(queues.size){
  let best:string|null=null;
  for(const [k,q] of queues){
   if(best===null){best=k;continue}
   const d=load.of(k)-load.of(best);
   if(d<0||d===0&&before(q[at.get(k)??0]!,queues.get(best)![at.get(best)??0]!)<0)best=k;
  }
  const q=queues.get(best!)!,i=at.get(best!)??0;
  if(i+1>=q.length)queues.delete(best!);else at.set(best!,i+1);
  yield q[i]!;
 }
}
