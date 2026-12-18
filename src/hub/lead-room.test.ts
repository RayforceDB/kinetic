import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,startHub} from './testing';

// A person's own conversation with the lead (rooms.ts, #lead/LOGIN) and what is recorded as decided there
// (decisions.ts): the lead is always there to talk to, unlike agents raised for one task.
test('#lead/LOGIN: made on first open, private to its person, the lead and the operators; what the person says is for the lead; decisions are kept and reach the lead\'s playbook',async()=>{
 const h=await startHub({fake:fakeGitHub(),operators:['Boss']});
 try{
  const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray');
  const ann=await h.board(h.signIn('ann',11)),bob=await h.board(h.signIn('bob',12)),boss=await h.board(h.signIn('boss',13));
  const room='#lead/ann';
  expect(h.hub.rooms.room(room)).toBeFalsy();
  // Its person opens it: made, empty, private.
  expect((await ann.request('room.read',{room})).messages).toEqual([]);
  expect(h.hub.rooms.room(room)).toMatchObject({public:0});
  // Nobody else opens it or makes their own under another's name; operators and the lead read it.
  await expect(bob.request('room.read',{room})).rejects.toThrow();
  await expect(bob.request('room.post',{room,text:'hi'})).rejects.toThrow();
  expect((await boss.request('room.read',{room})).messages).toEqual([]);
  // Whatever ann says there is for the lead, mentions or not.
  const said=await ann.request('room.post',{room,text:'What is blocking the parquet work right now?'});
  expect(said).toMatchObject({for:'brain'});
  const read=await h.tool(lead,'room_read',{room});
  expect(read.map((m:any)=>m.text)).toEqual(['What is blocking the parquet work right now?']);
  // The lead answers and records what was settled with a DECISION: line.
  await h.tool(lead,'room_post',{room,reply_to:said.seq,text:'#2797 waits for the writer lock.\nDECISION: parquet appends go through the shared splayed writer.'});
  // ann records one herself.
  await ann.request('room.post',{room,kind:'decision',text:'Prefer partial fixes that keep results unchanged.'});
  // An agent records none.
  const all=(await ann.request('decisions.list',{room})).decisions;
  expect(all.map((d:any)=>[d.text,d.by.login??d.by.name])).toEqual([
   ['Prefer partial fixes that keep results unchanged.','ann'],
   ['parquet appends go through the shared splayed writer.','morsel'],
  ]);
  expect((await bob.request('decisions.list',{})).decisions).toEqual([]);
  expect((await boss.request('decisions.list',{})).decisions).toHaveLength(2);
  // The lead's playbook carries them, so a lead that starts again knows them; decisions gives them all.
  const guide=(await h.tool(lead,'guide',{})).guide as string;
  expect(guide).toContain('Decisions recorded with people');
  expect(guide).toContain('@ann in #lead/ann: Prefer partial fixes that keep results unchanged.');
  expect(guide).toContain('the lead in #lead/ann: parquet appends go through the shared splayed writer.');
  expect((await h.tool(lead,'decisions',{room})).decisions).toHaveLength(2);
  // The board knows who the lead is.
  expect((await ann.request('snapshot')).board?.lead??(await ann.request('snapshot')).lead).toMatchObject({name:'morsel',github:'morsel-ray'});
 }finally{await h.stop()}
});
