import {test,expect} from 'bun:test';
import {messageRow} from './messages';
import {planRoomRetirement as plan,type RoomHistoryEvent} from './retire-rooms';

const name='#lead/ada',from={kind:'person',login:'ada'};
const pick={room:name,messages:[1],decisions:[]};
function event(seq:number,d:object={},type='room.message'):RoomHistoryEvent{
 return {seq,ts:123,type,subject:name,public:0,data:JSON.stringify({from,kind:'message',mentions:[],text:'secret /f/private',...d})};
}
function snapshot(...events:RoomHistoryEvent[]){
 return {room:{name,public:0,settled_at:null},events,messages:events.filter(e=>e.type==='room.message').map(e=>messageRow({...e,data:JSON.parse(e.data)}))};
}
const q=event(1,{kind:'question',task:4,mentions:['lead'],lead_until:20,first:'advisor',derived:true,options:[{label:'secret'}],attachments:['secret']});
const answer=event(2,{kind:'answer',choice:'secret',reply_to:1});

test('specific event payloads and matching projections only, without mutating input',()=>{
 const history=snapshot(answer,event(3,{kind:'note',gate:'held'}),q),before=structuredClone(history);
 const result=plan(history,{...pick,messages:[2,1]});
 expect(history).toEqual(before);
 expect(result.events.map(e=>e.seq)).toEqual([1,2]);
 expect(JSON.stringify(result)).not.toContain('secret');
 expect(JSON.parse(result.events[0]!.data)).toEqual({from,kind:'question',task:4,mentions:['lead'],lead_until:20,first:'advisor',text:'[retired]'});
 expect(result.messages).toEqual([{...history.messages[2]!,options:0},history.messages[0]!]);
 expect(plan(history,pick).events).toHaveLength(1);
});

test('all and only the recorded decisions of selected messages, even multiple per lead message',()=>{
 const by={kind:'brain',name:'lead',scope:'lead'};
 const decision=(seq:number,message:number)=>({...event(seq,{},'decision.recorded'),data:JSON.stringify({by,message,text:'secret'})});
 const h=snapshot(event(1,{from:by,text:'DECISION: secret\nDECISION: secret'}),decision(2,1),decision(4,1),event(5,{kind:'decision'}),decision(6,5));
 for(const decisions of [[],[2],[2,2],[2,4,6],[2,4,7],[1,2,4]])expect(()=>plan(h,{...pick,decisions})).toThrow();
 const result=plan(h,{...pick,decisions:[4,2]});
 expect(result.events.map(e=>e.seq)).toEqual([1,2,4]);
 expect(JSON.stringify(result)).not.toContain('secret');
 expect(JSON.parse(result.events[1]!.data)).toEqual({by,message:1,text:'[retired]'});
 expect(result.messages).toHaveLength(1);
});

test('pending questions, commentary, undecided answers and option-bearing messages',()=>{
 for(const e of [q,event(1,{options:[{label:'secret'}]})]){
  expect(()=>plan(snapshot(e),pick)).toThrow('Pending');
  for(const reply of [event(2,{reply_to:1}),event(2,{reply_to:1,kind:'answer',undecided:true})])
   expect(()=>plan(snapshot(e,reply),pick)).toThrow('Pending');
 }
});

test('refuse public, shared, operational, copied or passed content and its replies',()=>{
 const h=snapshot(event(1));
 expect(()=>plan({...h,room:{...h.room,public:1}},pick)).toThrow();
 expect(()=>plan(snapshot({...event(1),public:1}),pick)).toThrow();
 for(const room of ['#control','#lobby','#a/b/1','#task/5','#team']){
  const history=snapshot({...event(1),subject:room});
  expect(()=>plan({...history,room:{...h.room,name:room}},{...pick,room})).toThrow();
 }
 for(const d of [{report:3},{gate:3},{kind:'approval.request'},{about:'refresh'},{from:{kind:'brain',name:'hub'}}]){
  const history=snapshot(event(1,d),answer);
  for(const seq of [1,2])expect(()=>plan(history,{...pick,messages:[seq]})).toThrow();
 }
 for(const d of [{copy_of:1},{passes:1}])expect(()=>plan(snapshot(event(1),event(2,d)),pick)).toThrow();
});

test('invalid selectors and projection drift fail closed',()=>{
 const h=snapshot(event(1));
 for(const messages of [[],[0],[1,1],[9],[1.5],[NaN]])expect(()=>plan(h,{...pick,messages})).toThrow();
 expect(()=>plan({...h,messages:[]},pick)).toThrow();
 h.messages[0]!.task=99;
 expect(()=>plan(h,pick)).toThrow();
});
