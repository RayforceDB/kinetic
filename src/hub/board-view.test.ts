import {afterEach,expect,mock,spyOn,test} from 'bun:test';
import {nodesByNeed,nodesLine,nodeState} from '../../web/src/board/node-groups';
import {SHOWN,windowStart} from '../../web/src/board/window';

// What the board draws, and when: the newest messages of a long room, the nodes in a line each, and the
// page a few times a second however many events come (web/src/board: window.ts, node-groups.ts, hub.ts).

// The page's own packages are not installed where the hub's tests run: what of React its modules name is stood in for.
const noReact=()=>mock.module('react',()=>({useSyncExternalStore:(_:unknown,get:()=>unknown)=>get(),useEffect(){},useState:(v:unknown)=>[v,()=>{}]}));

const said=(n:number,from=1)=>Array.from({length:n},(_,i)=>({seq:from+i}));

test('a long room is drawn from its newest messages, and as far back as the first unread or the one a link names',()=>{
 expect(windowStart(said(5),SHOWN)).toBe(0);
 expect(windowStart(said(300),40)).toBe(260);
 // Three more before it, for what it answers; a message that is not here changes nothing.
 expect(windowStart(said(300),40,[101,null,undefined])).toBe(97);
 expect(windowStart(said(300),40,[2])).toBe(0);
 expect(windowStart(said(300),40,[290,9999])).toBe(260);
});

test('a new message takes none away that is drawn, and "Show earlier" still brings more',()=>{
 const first=said(300)[260]!.seq;
 expect(windowStart(said(301),40,[],first)).toBe(260);
 expect(windowStart(said(301),101,[],first)).toBe(200);
 // The oldest left the thread: the newest again.
 expect(windowStart(said(300,500),40,[],first)).toBe(260);
});

const node=(o:Record<string,unknown>={})=>({online:true,hold:false,paused:false,agents:2,running:[] as unknown[],agents_detail:[{state:'ready'}],...o});
test('the nodes in one line, and those to see to first',()=>{
 const work=node({running:[1],update_available:true}),free=node(),held=node({hold:true}),quota=node({agents_detail:[{state:'quota'},{state:'missing'}]}),paused=node({paused:true});
 expect(nodesLine([work,free,free,held,quota,paused])).toBe('6 online · 1 working · 2 free · 1 taking no work · 1 out of quota · 1 held · 1 can update');
 expect(nodesLine([])).toBe('0 online');
 expect(nodesByNeed([free,work,paused,quota,held]).map(nodeState)).toEqual(['held','quota','paused','working','free']);
});

test('the board opens on the home page; everything has a page of its own',async()=>{
 noReact();
 // By a name in a variable: the page's code needs the browser's types.
 const {parse}=await import('../../web/src/board/route' as string);
 expect(parse('/')).toEqual({view:'home'});
 expect(parse('/everything')).toEqual({view:'everything'});
 expect(parse('/needs')).toEqual({view:'waiting'});
});

let undo:(()=>void)[]=[];
afterEach(()=>{for(const f of undo)f();undo=[]});
test('a burst of changes is drawn a few times, the first at once and the last always',async()=>{
 // hub.ts asks the hub now and then: not in this test's process.
 const every=spyOn(globalThis,'setInterval').mockImplementation((()=>0) as any);undo.push(()=>every.mockRestore());
 const g=globalThis as any,had={WebSocket:g.WebSocket,location:g.location,fetch:g.fetch};undo.push(()=>Object.assign(g,had));
 let socket:any;
 Object.assign(g,{location:{protocol:'http:',host:'board.test',pathname:'/',hash:''},fetch:async()=>Response.json({signIn:false,user:null}),WebSocket:class{static OPEN=1;readyState=1;constructor(){socket=this}send(){}close(){}}});
 noReact();
 const hub=await import('../../web/src/board/hub?tab=view' as string);
 hub.start();
 while(!socket)await Bun.sleep(1);
 const seen:number[]=[],stop=hub.watchViews(()=>seen.push(hub.currentState().agents.agents));
 await Bun.sleep(300);seen.length=0;
 const say=(agents:number)=>socket.onmessage({data:JSON.stringify({method:'event',params:{seq:agents,ts:1,type:'hub.capacity',subject:'',data:{agents,nodes:1}}})});
 say(1);await Bun.sleep(30);
 expect(seen).toEqual([1]);
 for(let i=2;i<=100;i++)say(i);
 // The state itself is never behind.
 expect(hub.currentState().agents.agents).toBe(100);
 expect(seen).toEqual([1]);
 await Bun.sleep(400);
 expect(seen).toEqual([1,100]);
 stop();socket.onclose=null;
});
