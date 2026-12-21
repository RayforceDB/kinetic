import {expect, test} from 'bun:test';
import {plannedStatus} from '../../web/src/board/format';

test('refused plans without visible detail have a complete status',()=>{
 for(const detail of [null,'','  ']){
  expect(plannedStatus({state:'refused',detail,waits_for:[]})).toBe('Refused when due. Operators and the lead can see why.');
 }
});
test('planned steps retain visible reasons, waiting and ready statuses',()=>{
 const p={state:'planned',detail:null,waits_for:[]};
 expect(plannedStatus({...p,state:'refused',detail:' reason '})).toBe('Refused when due: reason');
 expect(plannedStatus({...p,waits_for:['item:a/b#1','task:5']})).toBe('Waits for a/b#1, task:5');
 expect(plannedStatus(p)).toBe('Ready: the hub gives it now');
});
