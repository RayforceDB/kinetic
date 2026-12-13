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

import {maskByte} from './example';
test('bad expectations stop before parser execution; implementation failures are distinct',()=>{
 const id='bc'.repeat(16),{input}=assignment(id);
 const cases=[['00',0],['ff',255],['1a',26],['FF',null],['x0',null],['0',null]];
 const text=JSON.stringify({id,input,cases});
 let calls=0;
 expect(()=>verify(id,text.replace('255','254'),s=>{calls++;return maskByte(s)})).toThrow('Incorrect expectation');
 expect(calls).toBe(0);
 for(const broken of [(s:string)=>maskByte(s.toLowerCase()),(s:string)=>s==='ff'?254:maskByte(s),(s:string)=>{if(s==='FF')throw Error('crash');return maskByte(s)}]){
  expect(()=>verify(id,text,broken)).toThrow('Parser regression');
 }
 expect(verify(id,text).cases).toEqual(cases);
});
