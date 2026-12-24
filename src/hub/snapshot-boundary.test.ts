import {test,expect} from 'bun:test';
import {fakeGitHub,startHub,type BusClient} from './testing';

// Where a board's snapshot ends and its subscribe begins (bus-server.ts, snapshot) when GitHub is slow to say what the
// person may see: what happens during that wait is in the snapshot or replayed after its seq, never in both or neither.
// Raw sockets only: importing the board's own module (web/src/board/hub.ts) here would share its state with other tests.

const repo='octo/project',project=`#${repo}`,item=`#${repo}/6`;
type Ev={seq:number,type:string,subject:string,data:any};
type Snap={seq:number,tasks:{id:number}[],roles:{name:string}[],board:any};

async function world(){
 const gh=fakeGitHub();let ahead=0;
 gh.addRepo(7,{id:100,full_name:repo});
 for(const login of ['alice','bob'])gh.permissions.set(`${repo} ${login}`,'maintain');
 const h=await startHub({fake:gh,operators:['boss'],now:()=>Date.now()+ahead});
 h.hub.actions.stop();   // its notes on tasks no node takes (1.5 s on) would count as messages here
 h.db.insert('projects',{repo_id:100,full_name:repo,installation_id:7,active:1,synced_at:0});
 h.hub.coord.addProject(repo);
 const open=(number:number)=>h.hub.coord.open({repo,kind:'issue',number,ref:'a'.repeat(40),base:'main',role:'fix',title:`Issue ${number}`,authorId:42}).id;
 open(6);   // its room is for those who maintain the project
 const boss=await h.board(h.signIn('boss',602));   // an operator: GitHub is not asked
 const people={alice:h.signIn('alice',601),bob:h.signIn('bob',603)};
 const say=async(room:string,text:string,b:BusClient=boss)=>(await b.request('room.post',{room,text})).seq as number;
 // A person who has looked before: their read positions are kept.
 const looked=async(who:keyof typeof people)=>{const b=await h.board(people[who]);await b.request('snapshot',{});await b.close()};
 // A new tab whose snapshot waits on GitHub: what the hub knew of the person has run out.
 const waiting=async(who:keyof typeof people)=>{
  ahead+=6*60_000;
  const held=gh.hold(`GET /repos/${repo}/collaborators/${who}/permission`);
  const tab=await h.board(people[who]);
  await held.reached;
  const asked=Date.now(),snapshot=tab.request('snapshot',{}).then((s:Snap)=>({...s,took:Date.now()-asked}));
  // A socket's requests are taken in order: once this one is answered, the snapshot is waiting.
  await tab.request('work.counts',{});
  return {tab,held,snapshot};
 };
 // What a board does with a snapshot, and what it is sent for it: everything replayed is here once subscribe answers.
 const follow=async(tab:BusClient,snap:Snap)=>{
  await tab.request('subscribe',{topics:['public','rooms','tasks','roles','nodes'],since:snap.seq});
  return tab.seen('event') as Ev[];
 };
 const fresh=async(who:keyof typeof people)=>{const b=await h.board(people[who]);const s=await b.request('snapshot',{}) as Snap;await b.close();return s};
 return {h,boss,people,open,say,looked,waiting,follow,fresh};
}
const roomOf=(s:Snap,room:string)=>s.board.rooms.find((r:any)=>r.room===room);
const unread=(s:Snap)=>s.board.rooms.reduce((n:number,r:any)=>n+r.unread,0) as number;
const messages=(events:Ev[],room?:string)=>events.filter(e=>e.type==='room.message'&&(!room||e.subject===room));
const mentions=(events:Ev[],login:string)=>messages(events).filter(e=>e.data.mentions?.includes(login)).length;
const ordered=(events:Ev[],after:number)=>events.every((e,i)=>e.seq>(i?events[i-1]!.seq:after));

for(const [who,before,count] of [['alice',true,2],['bob',false,0]] as const)
 test(`two mentions while a snapshot waits on GitHub are counted once (${before?'someone who looked before':'a first look'})`,async()=>{
  const w=await world();
  try{
   if(before)await w.looked(who);
   const {tab,held,snapshot}=await w.waiting(who);
   await w.say(project,`@${who} the first`);
   await w.say(item,`@${who} the second`);
   held.release();
   const snap=await snapshot,replayed=await w.follow(tab,snap),now=await w.fresh(who);
   expect(unread(now)).toBe(count);
   expect(unread(snap)+mentions(replayed,who)).toBe(count);
   // The same for the rooms' message counts and for "Needs you".
   for(const room of [project,item])expect(roomOf(snap,room).messages+messages(replayed,room).length).toBe(roomOf(now,room).messages);
   expect(snap.board.waiting.length+mentions(replayed,who)).toBe(now.board.waiting.length);
  }finally{await w.h.stop()}
 });

test('tasks opened and one cancelled while a snapshot waits each show once; what follows arrives once and in order',async()=>{
 const w=await world();
 try{
  const gone=w.open(8);
  await w.looked('alice');
  const {tab,held,snapshot}=await w.waiting('alice');
  const made=[w.open(7),w.open(10)];   // two, so that the counts differ from those before
  w.h.hub.coord.cancel(gone,'not needed');
  w.h.hub.coord.defineRole('docs','Write the docs.');
  held.release();
  const snap=await snapshot,replayed=await w.follow(tab,snap);
  const has=(type:string,id:number)=>replayed.filter(e=>e.type===type&&e.subject===String(id)).length;
  const listed=(id:number)=>snap.tasks.filter(t=>t.id===id).length;
  for(const id of made)expect(listed(id)+has('task.opened',id)).toBe(1);
  expect(1-listed(gone)+has('task.cancelled',gone)).toBe(1);
  expect(snap.roles.filter(r=>r.name==='docs').length+replayed.filter(e=>e.type==='role.defined'&&e.subject==='docs').length).toBe(1);
  // The list, the counts and the events tell of the same moment.
  expect(snap.board.counts.todo).toBe(snap.tasks.length);
  expect(snap.board.counts.todo+replayed.filter(e=>e.type==='task.opened').length-has('task.cancelled',gone)).toBe((await w.fresh('alice')).board.counts.todo);

  // Later: live events, after the replayed ones.
  const later=[await w.say(project,'@alice one'),await w.say(item,'two')];
  const next=w.open(9);
  w.h.hub.coord.cancel(next,'nor this');
  later.push(await w.say(project,'three'));
  await tab.request('work.counts',{});
  const all=tab.seen('event') as Ev[];
  expect(ordered(all,snap.seq)).toBe(true);
  expect(messages(all).map(e=>e.seq)).toEqual(later);
  expect(all.filter(e=>e.subject===String(next)).map(e=>e.type)).toEqual(['task.opened','task.cancelled']);
 }finally{await w.h.stop()}
});

test('what the person posts from other tabs, waiting on the same lookup, is in the snapshot or replayed, never neither or both',async()=>{
 const w=await world();
 try{
  await w.looked('alice');
  const early=await w.h.board(w.people.alice),late=await w.h.board(w.people.alice);
  const {tab,held,snapshot}=await w.waiting('alice');
  // The item's room is the maintainers': whether alice may post there is the question already put to GitHub for the new tab.
  const posts=[w.say(item,'from another tab',early),w.say(item,'and from a third',late)];
  await Promise.all([early.request('work.counts',{}),late.request('work.counts',{})]);
  expect(w.h.db.count('message',{room:item})).toBe(0);
  held.release();
  const snap=await snapshot,sent=await Promise.all(posts),replayed=await w.follow(tab,snap);
  for(const seq of sent)
   expect(roomOf(snap,item).recent.filter((m:any)=>m.seq===seq).length+messages(replayed,item).filter(e=>e.seq===seq).length).toBe(1);
  expect(roomOf(snap,item).messages+messages(replayed,item).length).toBe(2);
  expect(ordered(replayed,snap.seq)).toBe(true);
 }finally{await w.h.stop()}
});

// The posts above land wherever the hub's promises put them. Here one write lands on each step after GitHub's answer, so
// also between any two reads of the snapshot that an await parts: the write in that gap is lost, or counted twice.
test('a write at every step after GitHub\'s answer is in the snapshot or replayed: nothing awaits between the snapshot\'s reads',async()=>{
 const w=await world();
 try{
  await w.looked('alice');
  const {tab,held,snapshot}=await w.waiting('alice');
  const said:number[]=[],made:number[]=[],steps=40;
  const writes=w.h.hub.access.prepare({kind:'person',login:'alice',account:601}).then(async()=>{
   for(let i=0;i<steps;i++){
    // A key each: this is not about how much one person may post.
    said.push(w.h.hub.rooms.post({kind:'person',login:'boss',account:602,key:`step:${i}`},project,`@alice step ${i}`).seq);
    made.push(w.open(100+i));
    await null;
   }
  });
  held.release();
  await writes;
  const snap=await snapshot,replayed=await w.follow(tab,snap);
  const opened=replayed.filter(e=>e.type==='task.opened').map(e=>Number(e.subject)),listed=snap.tasks.map(t=>t.id).filter(id=>made.includes(id));
  // The snapshot was read in the middle of it, or this shows nothing.
  expect(listed.length).toBeGreaterThan(0);
  expect(opened.length).toBeGreaterThan(0);
  expect([...listed,...opened]).toEqual(made);
  expect(snap.board.counts.todo).toBe(snap.tasks.length);
  expect(unread(snap)+mentions(replayed,'alice')).toBe(steps);
  expect(roomOf(snap,project).messages+messages(replayed,project).length).toBe(steps);
  expect(messages(replayed).map(e=>e.seq)).toEqual(said.slice(-messages(replayed).length));
  expect(ordered(replayed,snap.seq)).toBe(true);
 }finally{await w.h.stop()}
});

test('GitHub slower than 2.5 s: the snapshot leaves out private rooms and counts the public ones once',async()=>{
 const w=await world();
 try{
  await w.looked('alice');await w.looked('bob');
  const a=await w.waiting('alice');
  await w.say(project,'@alice @bob in public');
  await w.say(item,'@alice @bob in private');
  const snap=await a.snapshot;
  expect(snap.took).toBeGreaterThan(2300);
  expect(snap.took).toBeLessThan(10_000);
  expect(snap.board.viewer).toMatchObject({login:'alice',maintains:[]});
  expect(roomOf(snap,item)).toBeUndefined();
  expect(JSON.stringify(snap)).not.toContain('in private');
  expect(unread(snap)).toBe(1);
  // Still no answer: nothing twice, nothing private.
  const replayed=await w.follow(a.tab,snap);
  expect(messages(replayed)).toEqual([]);

  // The answer comes after all. Private messages from then on arrive live; those of the wait are behind the snapshot's seq,
  // as the ones before it always were, and come with the rooms the board asks for again (rooms.list, needs.list).
  a.held.release();
  const {rooms}=await a.tab.request('rooms.list',{});
  expect(rooms.find((r:any)=>r.room===item)).toMatchObject({messages:1,unread:1});
  expect(rooms.find((r:any)=>r.room===project)).toMatchObject({messages:1,unread:1});
  expect((await a.tab.request('needs.list',{})).needs.length).toBe(2);
  const live=await w.say(item,'@alice and now');
  await a.tab.request('work.counts',{});
  expect(messages(a.tab.seen('event') as Ev[]).map(e=>e.seq)).toEqual([live]);
 }finally{await w.h.stop()}
});

test('GitHub\'s answer between a snapshot that did not wait for it and its subscribe: private messages of the wait are not replayed',async()=>{
 const w=await world();
 try{
  await w.looked('bob');
  const {tab,held,snapshot}=await w.waiting('bob');
  await w.say(project,'@bob in public');
  await w.say(item,'@bob in private');
  const snap=await snapshot;
  expect(roomOf(snap,item)).toBeUndefined();
  const after=await w.say(item,'@bob once the snapshot was taken');
  held.release();
  await w.h.hub.access.prepare({kind:'person',login:'bob',account:603});
  // seq is as new as the public rooms' counts: from an older one, the public message would be counted twice.
  const replayed=await w.follow(tab,snap);
  expect(messages(replayed).map(e=>e.seq)).toEqual([after]);
  expect(unread(snap)).toBe(1);
  // Reading the rooms again has all of it.
  const {rooms}=await tab.request('rooms.list',{});
  expect(rooms.find((r:any)=>r.room===item)).toMatchObject({messages:2,unread:2});
  expect(unread(await w.fresh('bob'))).toBe(3);
 }finally{await w.h.stop()}
});
