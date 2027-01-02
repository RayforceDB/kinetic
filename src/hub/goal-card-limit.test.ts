import {expect,test} from 'bun:test';
import {goalView} from './goal-service';
import {acceptance,nextActor} from '../../board/src/goals';

test('the last full-length criterion is visible and an attached report is not acceptance',()=>{
 const criteria=Array.from({length:20},(_,i)=>'z'.repeat(497)+String(i).padStart(3,'0'));
 const g=goalView({key:'goal',repo:'example/test',title:'Limit',priority:0,budget:1,tasks:[1],status:'active',next:'check the last criterion',next_actor:'advisor',blocker:'',updated_at:5,progress_at:5,revision:1,criteria,
  evidence:criteria.map((_,i)=>({task:1,attempt:1,stale:null,verdict:i===19?null:'accepted'}))})!;
 expect(g.criteria).toEqual(criteria);
 expect(acceptance(g)).toEqual({accepted:19,total:20,exact:true,gaps:['1 not checked']});
 expect(nextActor(g).actor).toBe('advisor');
});
