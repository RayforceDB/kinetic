import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {admin} from './admin';
import {answerLimit} from './fit';
import {excerpt,noteLimits,rank,searchWords} from './memory';
import {fakeGitHub,startHub} from './testing';
import {createToken} from './tokens';

// The lead's memory (memory.ts): notes that outlive its session, in its playbook, found by recall with decisions and reports.
const repo='octo/project';
async function world(){
 const gh=fakeGitHub();gh.addRepo(9,{id:100,full_name:repo,files:{'a.txt':'a\n'}});
 const h=await startHub({fake:gh,operators:['boss']});
 h.db.insert('projects',{repo_id:100,full_name:repo,installation_id:9,active:1,synced_at:1});
 return {h,gh,lead:createToken(h.db,'claude',Date.now(),'lead'),next:createToken(h.db,'other',Date.now(),'lead')};
}
const events=(h:any,type:string)=>h.db.find('event',{type},{order:'seq',cols:['data']}).map((e:any)=>JSON.parse(e.data));

test('words: endings, names with dots and slashes, other alphabets; common words say nothing',()=>{
 expect(searchWords('Why does the retry in src/io.ts fail?')).toEqual(['retry','src/io.ts','fail']);
 expect(searchWords('retries')).toEqual(['retr']);
 expect(searchWords('Повтор раунда')).toEqual(['повтор','раунда']);
 const docs=[{title:'Joins',text:'A retry helps nothing.'},{title:'Retried rounds on joins',text:'x'},{title:'Other',text:'nothing here'}];
 expect(rank(docs,searchWords('retries joins'),d=>d).map(r=>r.x.title)).toEqual(['Retried rounds on joins','Joins']);
 const long=`${'filler '.repeat(200)}the flaky socket test ${'filler '.repeat(200)}`;
 expect(excerpt(long,['flaky','socket'],120)).toContain('flaky socket test');
});

test('a note is kept, corrected, merged and forgotten; another lead has it in its playbook; its past stays in the log',async()=>{
 const {h,lead,next}=await world();
 try{
  const a=await h.tool(lead,'remember',{repo:'Octo/Project',title:'The socket test fails by chance',text:'It races with the pool (task:12). Run it alone before a round.'});
  expect(a.note).toMatchObject({id:1,repo,by:'claude'});
  const b=await h.tool(lead,'remember',{title:'Socket test failures',text:'Seen twice.'});
  expect(b.note.repo).toBeNull();
  const guide=async(t:string)=>JSON.stringify(await h.tool(t,'guide'));
  expect(await guide(next)).toContain('The socket test fails by chance. It races with the pool');
  // The same title again is not a second note; a similar one is named.
  await expect(h.tool(lead,'remember',{repo,title:'the socket test fails by chance',text:'x'})).rejects.toThrow('give id 1');
  const c=await h.tool(next,'remember',{repo,id:1,title:'The socket test fails by chance',text:'Fixed in #40; before, it raced.',replaces:[2]});
  expect(c.note).toMatchObject({id:1,text:'Fixed in #40; before, it raced.',by:'other'});
  expect((await h.tool(lead,'recall',{})).notes).toHaveLength(1);
  expect(events(h,'memory.kept').at(-1).was.text).toContain('Run it alone');
  await h.tool(lead,'forget',{id:1,why:'over'});
  expect(await guide(next)).not.toContain('socket test');
  expect(events(h,'memory.forgotten').map((e:any)=>e.why)).toEqual(['put into note 1','over']);
  for(const [bad,why] of [[{title:'',text:'x'},'title'],[{title:'t',text:'я'.repeat(noteLimits.text)},'text'],[{title:'t',text:'x',repo:'no/where'},'project'],[{title:'t',text:'x',id:9},'No note 9']] as const)
   await expect(h.tool(lead,'remember',bad)).rejects.toThrow(why);
 }finally{await h.stop()}
});

test('recall finds notes, decisions older than the playbook lists and reports of tasks, by project',async()=>{
 const {h,lead}=await world();
 try{
  h.db.insert('item',{repo,number:6,kind:'issue',title:'Export',state:'open',url:'u',updated_at:1});h.db.insert('item',{repo,number:7,kind:'issue',title:'Other',state:'open',url:'u',updated_at:1});
  for(const n of [6,7])h.hub.coord.open({repo,kind:'issue',number:n,ref:'a'.repeat(40),role:'triage',title:'T',origin:'hub'} as any);
  await h.tool(lead,'room_post',{room:`#${repo}/6`,text:'DECISION: The export keeps its old column order.'});
  h.hub.store.write(emit=>{for(let i=0;i<35;i++)emit('decision.recorded',`#${repo}/7`,{text:`Filler ${i}.`,by:{kind:'lead'},message:1},false)});
  expect(JSON.stringify(await h.tool(lead,'guide'))).not.toContain('old column order');
  const t=h.hub.coord.open({repo,kind:'issue',number:6,ref:'a'.repeat(40),role:'fix',title:'Export',origin:'hub'} as any);
  h.db.update('task',{id:t.id},{state:'done',ended_at:5,output:`${'Long story. '.repeat(100)}Rewriting the export with a temporary table lost the column order, so I gave that up.`});
  await h.tool(lead,'remember',{repo,title:'Column order matters to the export',text:'Users diff the files.'});
  const r=await h.tool(lead,'recall',{query:'export column order',repo});
  expect(r.notes.map((n:any)=>n.id)).toEqual([1]);
  expect(r.decisions).toMatchObject([{room:`#${repo}/6`,text:'The export keeps its old column order.'}]);
  expect(r.reports).toMatchObject([{task:t.id,item:`${repo}#6`,role:'fix'}]);
  expect(r.reports[0].text).toContain('temporary table lost the column order');
  expect(await h.tool(lead,'recall',{query:'kubernetes'})).toEqual({notes:[],decisions:[],reports:[],messages:[],items:[]});
 }finally{await h.stop()}
});

test('a search is precise: short words stand alone, words together weigh more, an item answers once, rooms and closed items count',async()=>{
 const {h,lead}=await world();
 try{
  const end=(n:number,output:string,role='fix')=>{const id=h.hub.coord.open({repo,kind:'issue',number:n,ref:'a'.repeat(40),role,title:`I${n}`,origin:'hub'} as any).id;h.db.update('task',{id},{state:'done',ended_at:1,output});return id};
  const items=async(query:string)=>(await h.tool(lead,'recall',{query})).reports.map((r:any)=>r.item.split('#')[1]);
  end(1,'A specific and sufficient decision, see #1234.');end(2,'The CI job was red (#12).');
  expect(await items('ci')).toEqual(['2']);expect(await items('#12')).toEqual(['2']);
  end(3,`The parser is slow. ${'Filler here. '.repeat(60)} Trailing spaces. ${'Filler here. '.repeat(60)} Commas.`);
  end(4,`${'Filler here. '.repeat(60)} The parser drops trailing commas.`);
  expect(await items('parser trailing commas')).toEqual(['4','3']);
  for(let i=0;i<5;i++)end(5,`The scanner loses tabs, round ${i}.`,`r${i}`);
  end(6,'The scanner loses tabs in arrays too.');
  const found=(await h.tool(lead,'recall',{query:'scanner tabs'})).reports;
  expect(found.map((x:any)=>x.item).sort()).toEqual([`${repo}#5`,`${repo}#6`]);
  expect(found.find((x:any)=>x.item===`${repo}#5`).more).toBe(4);
  h.db.insert('item',{repo,number:77,kind:'issue',title:'Arrow nanoseconds are lost',state:'closed',url:'u',updated_at:1});
  const boss=await h.board(h.signIn('boss',7));
  await boss.request('room.post',{room:'#lead/boss',text:'The arrow export must keep nanoseconds.'});
  const r=await h.tool(lead,'recall',{query:'arrow nanoseconds'});
  expect(r.items).toEqual([{item:`${repo}#77`,kind:'issue',title:'Arrow nanoseconds are lost',state:'closed'}]);
  expect(r.messages).toMatchObject([{room:'#lead/boss',from:'boss'}]);
  // What a person tells the lead alone is not the advisor's to find.
  const advisor=createToken(h.db,'wise',Date.now(),'advisor');
  expect((await h.tool(advisor,'recall',{query:'arrow nanoseconds'})).messages).toEqual([]);
 }finally{await h.stop()}
});

test('an item\'s own notes come before its neighbours\'; they show with its room and tasks too; what is closed is said',async()=>{
 const {h,lead}=await world();
 try{
  const task=h.hub.coord.open({repo,kind:'issue',number:10,ref:'a'.repeat(40),role:'fix',title:'I10',origin:'hub'} as any).id;
  for(let i=0;i<6;i++)await h.tool(lead,'remember',{repo,title:`Neighbour ${i}`,text:'x',about:['#11']});
  await h.tool(lead,'link',{from:`${repo}#10`,to:`${repo}#11`,kind:'blocks',why:'w'});
  const own=(await h.tool(lead,'remember',{repo,title:'Its own',text:'x',about:['#10']})).note.id;
  expect(h.hub.memory.about(repo,10)[0]).toEqual({id:own,title:'Its own'});
  expect(h.hub.memory.about(repo,10)).toHaveLength(5);
  expect((await h.tool(lead,'task_get',{id:String(task)})).your_notes[0].id).toBe(own);
  const read=(await h.mcp(lead,'tools/call',{name:'room_read',arguments:{room:`#${repo}/10`}})).result;
  expect(Array.isArray(JSON.parse(read.content[0].text))).toBe(true);
  expect(read.structuredContent.your_notes[0].id).toBe(own);
  h.db.insert('item',{repo,number:10,kind:'issue',title:'x',state:'closed',url:'u',updated_at:1});
  expect((await h.tool(lead,'recall',{at:`${repo}#10`})).notes[0].closed).toEqual([`${repo}#10`]);
  expect(JSON.stringify(await h.tool(lead,'guide'))).toContain('(#10 closed): Its own');
 }finally{await h.stop()}
});

test('what a person noted is theirs: the lead neither changes nor forgets it, and may add to it',async()=>{
 const {h,lead}=await world();
 try{
  const boss=await h.board(h.signIn('boss',7));
  const {note}=await boss.request('memory.keep',{repo,title:'Leave the docs folder alone',text:'It is generated.'});
  for(const [tool,args] of [['remember',{repo,id:note.id,title:note.title,text:'Edit it.'}],['remember',{repo,title:'All of it',text:'x',replaces:[note.id]}],['forget',{id:note.id,why:'x'}]] as const)
   await expect(h.tool(lead,tool,args)).rejects.toThrow('people change it on the board');
  expect((await h.tool(lead,'remember',{repo,title:'The docs come from make docs',text:'x',about:[`note:${note.id}`]})).note.links).toEqual([`note:${note.id}`]);
  // One of the lead's that a person corrected is theirs from then on.
  const mine=(await h.tool(lead,'remember',{repo,title:'Tests take an hour',text:'x'})).note;
  await boss.request('memory.keep',{id:mine.id,repo,title:mine.title,text:'Ten minutes.'});
  await expect(h.tool(lead,'forget',{id:mine.id,why:'x'})).rejects.toThrow('@boss');
 }finally{await h.stop()}
});

test('notes are vertices of the work graph: tied by what they name and are given, grouped by topic, found from the work around them',async()=>{
 const {h,gh,lead}=await world();
 try{
  const open=(number:number)=>h.hub.coord.open({repo,kind:'issue',number,ref:'a'.repeat(40),role:'fix',title:`I${number}`,origin:'hub'} as any).id;
  const t6=open(6);open(7);open(8);
  const a=(await h.tool(lead,'remember',{repo,title:'Joins keep the left order',text:`Seen in #6 and task:${t6}; elsewhere/thing#3 does the same.`,topics:['Joins','sort order']})).note;
  expect(a.topics).toEqual(['joins','sort-order']);
  expect(a.links.sort()).toEqual(['elsewhere/thing#3',`${repo}#6`,`task:${t6}`]);
  const b=(await h.tool(lead,'remember',{repo,title:'Hash tables grow by doubling',text:'A resize in the middle breaks iterators.',topics:['joins'],about:['#7',`note:${a.id}`]})).note;
  const c=(await h.tool(lead,'remember',{title:'Boss answers in the morning',text:'Ask before noon.'})).note;
  // Grouped.
  expect((await h.tool(lead,'recall',{})).topics).toEqual([{topic:'joins',notes:[b.id,a.id]},{topic:'sort-order',notes:[a.id]}]);
  expect((await h.tool(lead,'recall',{topic:'sort-order'})).notes.map((n:any)=>n.id)).toEqual([a.id]);
  // From an item: its own first, then what is linked to it; and through the graph, an item that waits for it.
  expect((await h.tool(lead,'recall',{at:`${repo}#7`})).notes.map((n:any)=>[n.id,n.via])).toEqual([[b.id,`${repo}#7`],[a.id,`note:${b.id}`]]);
  await h.tool(lead,'link',{from:`${repo}#7`,to:`${repo}#8`,kind:'blocks',why:'first'});
  expect((await h.tool(lead,'recall',{at:`${repo}#8`})).notes.map((n:any)=>n.id)).toContain(b.id);
  // Looking at an item shows what is known of it.
  gh.items.set(repo,[{number:8,title:'I8',labels:[],body:'b'} as any]);
  expect((await h.tool(lead,'item_get',{repo,number:8})).your_notes).toEqual([{id:b.id,title:b.title}]);
  expect((await h.tool(lead,'graph',{ref:`${repo}#7`,depth:1})).notes).toEqual([{id:b.id,title:b.title}]);
  // A search gives what is linked to its hits, said in other words.
  const r=await h.tool(lead,'recall',{query:'left order'});
  expect(r.notes.map((n:any)=>n.id)).toEqual([a.id]);
  expect(r.linked.map((n:any)=>n.id)).toEqual([b.id]);
  // Its text changed: what it names is read again, what was given stays. Merged: the ties go over. Forgotten: none is left.
  const a2=(await h.tool(lead,'remember',{id:a.id,title:a.title,text:'Now only #8.'})).note;
  expect(a2).toMatchObject({topics:['joins','sort-order']});
  expect(a2.links.sort()).toEqual([`note:${b.id}`,`${repo}#8`].sort());
  const m=(await h.tool(lead,'remember',{id:a.id,title:a.title,text:'Both facts.',replaces:[b.id]})).note;
  expect(m.links).toEqual([`${repo}#7`]);
  await h.tool(lead,'forget',{id:a.id,why:'over'});
  expect(h.db.find<any>('edge').map(e=>e.kind)).toEqual(['blocks']);
  // A note holds nothing back.
  await expect(h.tool(lead,'link',{from:`note:${c.id}`,to:`${repo}#8`,kind:'blocks',why:'x'})).rejects.toThrow('A note is about');
  await h.tool(lead,'link',{from:`note:${c.id}`,to:`${repo}#8`,kind:'about',why:'x'});
  await expect(h.tool(lead,'remember',{repo,title:'t',text:'x',about:['note:99']})).rejects.toThrow('note:99');
  await expect(h.tool(lead,'remember',{repo,title:'t',text:'x',topics:['a!']})).rejects.toThrow('topics');
 }finally{await h.stop()}
});

test('the playbook gives as many notes whole as fit, the others by title; a full project asks to merge',async()=>{
 const {h,lead}=await world();
 try{
  for(let i=0;i<noteLimits.scope;i++)h.hub.memory.keep({repo,title:`Note number ${i}`,text:`${i} `+'x'.repeat(1000)},{token:'claude',scope:'lead'});
  const text=String((await h.tool(lead,'guide')).guide??JSON.stringify(await h.tool(lead,'guide')));
  expect(text).toContain('Note number 0 (recall gives it)');
  expect(text).toMatch(new RegExp(`Note number ${noteLimits.scope-1}\\. ${noteLimits.scope-1} xxx`));
  await expect(h.tool(lead,'remember',{repo,title:'One more',text:'x'})).rejects.toThrow('replaces');
  await h.tool(lead,'remember',{repo,title:'One more',text:'x',replaces:[1,2]});
 }finally{await h.stop()}
});

test('a rule people set comes first and whole, however many newer notes the lead keeps; an operator gives one from the command line',async()=>{
 const {h,lead}=await world(),dir=mkdtempSync(join(tmpdir(),'note-'));
 try{
  const file=join(dir,'n.md'),err:string[]=[],io={out:()=>{},err:(l:string)=>{err.push(l)}};
  writeFileSync(file,'No check for what cannot happen. THE-WHOLE-RULE');
  const reach=async(name:string,args:Record<string,unknown>,token:string)=>{
   try{return {ok:true,text:JSON.stringify(await h.tool(token,name,args))}}catch(e){return {ok:false,text:String((e as Error).message)}}
  };
  const flags=new Map([['title','Speed comes first'],['text-file',file],['project',repo]]);
  expect(await admin(h.db,'note',['add'],flags,io,async()=>null)).toBe(1);   // the hub has to run
  expect(await admin(h.db,'note',['add'],flags,io,reach)).toBe(0);
  const {id,by}=h.db.get<{id:number,by:string}>('memory',{title:'Speed comes first'})!;
  expect(by).toBe('@operator');
  for(let i=0;i<20;i++)await h.tool(lead,'remember',{repo,title:`Lesson ${i}`,text:`${'long words '.repeat(100)}${i}`});
  const {noteLines}=await import('./memory'),lines=noteLines(h.db,[repo]).split('\n').filter(l=>l.startsWith('- ['));
  expect(lines[0]).toStartWith(`- [${id}] set by @operator, keep to it, `);
  expect(lines[0]).toContain('THE-WHOLE-RULE');
  expect(lines.at(-1)).toEndWith('(recall gives it)');
  await expect(h.tool(lead,'forget',{id,why:'old'})).rejects.toThrow("@operator's");
  expect(await admin(h.db,'note',['rm',String(id)],new Map([['why','over']]),io,reach)).toBe(0);
  expect(h.db.exists('memory',{id})).toBe(false);
 }finally{rmSync(dir,{recursive:true});await h.stop()}
});

test('operators read and correct the notes on the board, nobody else',async()=>{
 const {h}=await world();
 try{
  const boss=await h.board(h.signIn('boss',7)),bo=await h.board(h.signIn('bo',8));
  const k=await boss.request('memory.keep',{repo,title:'Merge only on green',text:'The queue does the rest.'});
  expect((await boss.request('memory.list',{})).notes).toMatchObject([{id:k.note.id,by:'@boss'}]);
  expect((await boss.request('memory.list',{query:'green queue'})).notes).toHaveLength(1);
  for(const c of [bo,await h.board()])await expect(c.request('memory.list',{})).rejects.toMatchObject({message:expect.stringContaining('operators')});
  await expect(bo.request('memory.forget',{id:k.note.id})).rejects.toThrow();
  await boss.request('memory.forget',{id:k.note.id});
  expect((await boss.request('memory.list',{})).notes).toEqual([]);
 }finally{await h.stop()}
});

test('the lead gets the part of an answer its client can show, and what is missing; an operator gets it whole',async()=>{
 const {h,lead}=await world();
 try{
  const room='#lobby',op=createToken(h.db,'ops',Date.now(),'operator');
  for(let i=0;i<16;i++)await h.tool(op,'room_post',{room,text:`${i} ${'long '.repeat(1200)}`});
  const read=async(token:string,args:Record<string,unknown>)=>(await h.mcp(token,'tools/call',{name:'room_read',arguments:{room,...args}})).result;
  const whole=await read(op,{});
  expect(JSON.parse(whole.content[0].text)).toHaveLength(16);
  expect(whole.structuredContent.left_out).toBeUndefined();
  const seen:number[]=[];
  for(let since=0,n=0;n<9;n++){
   const r=await read(lead,{since}),list=JSON.parse(r.content[0].text);
   expect(r.content[0].text.length).toBeLessThanOrEqual(answerLimit);
   seen.push(...list.map((m:any)=>m.seq));
   if(!r.structuredContent.left_out)break;
   since=list.at(-1).seq;
   expect(JSON.parse(r.content[1].text).left_out).toContain(`since: ${since}`);
  }
  expect(seen).toEqual(JSON.parse(whole.content[0].text).map((m:any)=>m.seq));
  expect(seen.length).toBe(16);
 }finally{await h.stop()}
});

test('standalone lead omits automatic history, without changing ordinary clients or explicit reads',async()=>{
 const {h,lead}=await world();
 try{
  h.hub.coord.open({repo,kind:'issue',number:10,ref:'a'.repeat(40),role:'fix',title:'I10',origin:'hub'} as any);
  await h.tool(lead,'remember',{repo,title:'SentinelNote',text:'SentinelBody',about:['#10']});
  h.hub.store.write(emit=>emit('decision.recorded','#control',{text:'SentinelDecision',by:{kind:'lead'},message:1},false));
  const call=async(method:string,params={},clean=true)=>{
   const response=await fetch(h.url+'/mcp',{method:'POST',headers:{authorization:`Bearer ${lead}`,'content-type':'application/json',...clean?{'X-Kinetic-Playbook':'standalone'}:{}},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
   const result=(await response.json() as any).result;
   expect(result).toBeDefined();expect(result.isError).not.toBe(true);return result;
  };
  const hello=await call('initialize');
  expect(hello.serverInfo.playbook).toBe('standalone');
  expect(hello.instructions).not.toContain('Sentinel');
  expect(JSON.stringify(await call('tools/call',{name:'guide'}))).not.toContain('Sentinel');
  const read={name:'room_read',arguments:{room:`#${repo}/10`}};
  expect(JSON.stringify(await call('tools/call',read))).not.toContain('Sentinel');
  expect(JSON.stringify(await call('tools/call',read,false))).toContain('SentinelNote');
  expect(JSON.stringify(await call('tools/call',{name:'recall',arguments:{query:'SentinelNote'}}))).toContain('SentinelNote');
  const regular=await call('initialize',{},false);
  expect(regular.instructions).toContain('SentinelDecision');expect(regular.instructions).toContain('SentinelBody');
 }finally{await h.stop()}
});
