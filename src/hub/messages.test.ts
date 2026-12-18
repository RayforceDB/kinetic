import {test,expect} from 'bun:test';
import {Rdb} from './rdb';
import {store} from './store';
import {backfill,messageRow} from './messages';

// Room messages by column (messages.ts): a row with each room.message event, and once for those from before the table.
test('a room.message writes its row in the same transaction; messages from before the table are copied once',()=>{
 const db=new Rdb(),s=store(db,()=>1000);
 // As a hub before the table left them: events only.
 db.insert('event',{ts:1,type:'room.message',subject:'#o/r/1',data:JSON.stringify({from:{kind:'person',login:'Ann'},kind:'question',text:'Which?',mentions:['Operators','lead'],options:[{label:'a'}]}),public:0});
 db.insert('event',{ts:2,type:'room.message',subject:'#o/r/1',data:JSON.stringify({from:{kind:'brain',name:'morsel',scope:'lead'},kind:'answer',text:'This.',mentions:[],reply_to:1,for:'brain'}),public:0});
 db.insert('event',{ts:3,type:'task.opened',subject:'4',data:'{}',public:0});
 expect(db.count('message')).toBe(0);
 expect(backfill(db)).toBe(2);
 expect(backfill(db)).toBe(0);
 expect(db.find('message',{},{order:'seq'})).toEqual([
  expect.objectContaining({seq:1,room:'#o/r/1',kind:'question',from_kind:'person',from_login:'Ann',mentions:' operators lead ',options:1,reply_to:null}),
  expect.objectContaining({seq:2,kind:'answer',from_kind:'brain',from_name:'morsel',from_scope:'lead',reply_to:1,for_lead:1,mentions:' '}),
 ]);
 // From now on with the event, in its transaction: a failed write leaves neither.
 s.write(emit=>emit('room.message','#o/r/1',{from:{kind:'agent',login:'bob',task:4},kind:'message',text:'Done.',mentions:['agent:5'],task:4}));
 expect(db.get('message',{seq:4})).toMatchObject({from_kind:'agent',from_task:4,task:4,mentions:' agent:5 '});
 expect(()=>s.write(emit=>{emit('room.message','#o/r/1',{from:{kind:'person',login:'c'},text:'x'});throw Error('no')})).toThrow('no');
 expect(db.count('message')).toBe(3);
 expect(messageRow({seq:9,ts:1,subject:'#lobby',data:{text:'hi'}})).toMatchObject({kind:'message',from_kind:'',mentions:' '});
});
