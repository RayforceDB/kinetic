import {test,expect} from 'bun:test';
import {assignment,verify} from './model';
test('check mock model data without evaluating output',()=>{
 const id='aa'.repeat(16);
 const {input}=assignment(id);
 const cases=[['00',0],['ff',255],['1a',26],['FF',null],['x0',null],['0',null]];
 const r={id,input,cases};
 expect(verify(id,JSON.stringify(r))).toEqual(r);
 for(const change of [{id:'bb'.repeat(16)},{input:'x'},{cases:cases.slice(1)},{cases:[...cases,cases[0]]},{cases:[...cases,['11',11]]},{code:'bad'}])expect(()=>verify(id,JSON.stringify({...r,...change}))).toThrow();
});
