import {expect,test} from 'bun:test';
import type {RoomInfo} from '../../web/src/board/types';
import {fakeGitHub,startHub} from './testing';

// A person's first look leaves everything read (board.ts, roomList), also in the rooms they may read only later, when GitHub
// says yes late or after a no (#319): those start at the log's head then, not at their first message. An account that looked
// before this keeps its counts as they were.
const repo='octo/project',item=`#${repo}/9`;

test('a room readable only after the first look starts there: in the snapshot, rooms.list and room.read; an account from before keeps its count',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(7,{id:100,full_name:repo});
 gh.permissions.set(`${repo} maint`,'read');
 gh.permissions.set(`${repo} older`,'maintain');
 let later=0;
 const h=await startHub({fake:gh,operators:['boss'],now:()=>Date.now()+later});
 try{
  h.hub.actions.stop();
  h.db.insert('projects',{repo_id:100,full_name:repo,installation_id:7,active:1,synced_at:0});
  h.hub.coord.addProject(repo);
  h.hub.coord.open({repo,kind:'issue',number:9,ref:'a'.repeat(40),base:'main',role:'fix',title:'Issue 9',authorId:42});
  const boss=await h.board(h.signIn('boss',602));
  const say=async(text:string):Promise<number>=>(await boss.request('room.post',{room:item,text})).seq;
  const old=await say('@maintainers old');
  await say('@maintainers old too');
  // An account that looked before first looks were kept: a cursor of the lobby only.
  h.db.insert('room_read',{account:603,room:'#lobby',seq:1,at:0});
  const look=async(login:string,account:number)=>{
   const b=await h.board(h.signIn(login,account));
   const {rooms}=(await b.request('snapshot')).board as {rooms:RoomInfo[]};
   const all=(await b.request('rooms.list')).rooms as RoomInfo[];
   const read=rooms.some(r=>r.room===item)?(await b.request('room.read',{room:item})).seen:undefined;
   await b.close();
   return {snapshot:rooms.find(r=>r.room===item),listed:all.find(r=>r.room===item),seen:read};
  };
  const first=await look('maint',601);
  expect([first.snapshot,first.listed]).toEqual([undefined,undefined]);
  const head=h.hub.store.head();
  // GitHub's yes, later.
  gh.permissions.set(`${repo} maint`,'maintain');
  later+=6*60_000;
  const then=await look('maint',601);
  expect([then.snapshot?.unread,then.snapshot?.seen,then.listed?.unread,then.seen]).toEqual([0,head,0,head]);
  // A board that says it read less than the first look covers (an older seq, its first cursor there) takes nothing back.
  const early=await h.board(h.signIn('maint',601));
  expect(await early.request('room.seen',{room:item,seq:old})).toMatchObject({seq:head});
  await early.close();
  const still=await look('maint',601);
  expect([still.snapshot?.unread,still.listed?.unread,still.seen]).toEqual([0,0,head]);
  const mid=await say('@maintainers mid');
  const now=await look('maint',601);
  expect([now.snapshot?.unread,now.listed?.unread,now.seen]).toEqual([1,1,head]);
  // Which: an answer too, but not what they took off "Needs you" (it still counts), nor what was the lead's first.
  const post=(kind:string,o:object={}):number=>h.hub.store.write(emit=>emit('room.message',item,{from:{kind:'person',login:'boss'},kind,text:'@maintainers more',mentions:['maintainers'],...o},false)).seq;
  const answer=post('answer',{reply_to:mid}),off=post('message'),last=post('question',{lead_until:1});
  h.db.insert('need_dismissed',{account:601,seq:off,at:0});
  const which=await look('maint',601);
  for(const r of [which.snapshot,which.listed])expect([r?.unread,r?.unread_seqs]).toEqual([4,[mid,answer]]);
  // Reading it moves its own cursor.
  const b=await h.board(h.signIn('maint',601));
  await b.request('room.seen',{room:item,seq:last});
  await b.close();
  expect((await look('maint',601)).snapshot?.unread).toBe(0);
  const older=await look('older',603);
  expect([older.snapshot?.unread,older.seen]).toEqual([6,null]);
 }finally{await h.stop()}
});
