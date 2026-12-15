// Runs the guided setup on a terminal: keys to the state machine, its state to the screen, a
// spinner while something is in flight.
import type {Database} from 'bun:sqlite';
import {Setup,type SetupIO} from './setup';
import {renderSetup} from './setup-view';
import {styles} from './theme';
import type {Term} from './term';
import type {Outcome} from './first-run';

export async function runSetup(db:Database,io:SetupIO,term:Term,o:ConstructorParameters<typeof Setup>[2]):Promise<Outcome>{
 const S=styles(term.level);
 let s:Setup|null=null,queued=false;
 const paint=()=>{
  if(queued||!s)return;queued=true;
  queueMicrotask(()=>{queued=false;const {w,h}=term.size();term.draw(renderSetup(s!.state,w,h,S))});
 };
 // An agent's sign-in takes the terminal; the screen comes back when it ends.
 const login:SetupIO['login']=name=>term.suspend(()=>io.login(name));
 s=new Setup(db,{...io,login},o);
 s.onChange=paint;
 const busy=()=>{const st=s!.state;return st.github.phase==='waiting'||st.agents.cards.some(c=>c.busy)||st.projects.status==='loading'};
 const tick=setInterval(()=>{if(busy())s!.tick()},120);
 term.start({key:k=>s!.key(k),resize:paint});
 paint();
 try{return await s.result}
 finally{clearInterval(tick);term.stop()}
}
