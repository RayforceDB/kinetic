import {Database} from 'bun:sqlite';
import {test,expect} from 'bun:test';
import {addHistory,describeTask,snapshot} from './panel-data';
import {initDispatch} from './node-dispatch';
test('supervised runs show explicit restart links without issuing dispatches',()=>{
 const db=new Database(':memory:');initDispatch(db);
 describeTask(db,'private-task','Check ordering','Review operand order',null,[]);
 const row={taskKey:'private-task',runKey:'private-run',agent:'Reviewer',role:'review',startedAt:1,endedAt:2,state:'failed',review:null,restartOf:null,reason:'Interrupted'} as const;
 addHistory(db,row);
 expect(()=>addHistory(db,{...row,runKey:'b',restartOf:'missing'})).toThrow();
 addHistory(db,{...row,runKey:'b',restartOf:row.runKey,startedAt:3,endedAt:4,state:'finished',review:'changes',reason:'Change order'});
 const s=snapshot(db,10,true);
 expect(s.tasks[0].runs).toEqual(s.jobs.map(j=>j.id));
 expect(s.jobs[1]).toMatchObject({restartOf:s.jobs[0].id,review:'changes',node:null});
 expect(JSON.stringify(s)).not.toContain('private');
 expect(snapshot(db).jobs).toEqual([]);db.close();
});
