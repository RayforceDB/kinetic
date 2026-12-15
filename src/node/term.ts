// A full-screen terminal for the TUI: the alternate screen, raw keys, redraws, and stepping aside
// for another program (an agent's own sign-in) on the same terminal, then coming back.
import {writeSync} from 'node:fs';
import {decode,type Key} from './keys';
import {colorLevel,type ColorLevel} from './theme';

export type Term={
 level:ColorLevel,
 size():{w:number,h:number},
 draw(frame:string):void,
 /** Takes the screen and the keyboard. */
 start(on:{key:(k:Key)=>void,resize:()=>void}):void,
 /** Gives both back. Safe to call twice. */
 stop():void,
 /** Gives the terminal to `f` (cooked mode, the normal screen), then takes it back and redraws. */
 suspend<T>(f:()=>Promise<T>):Promise<T>,
};

const ENTER='\x1b[?1049h\x1b[?25l\x1b[H\x1b[2J',LEAVE='\x1b[0m\x1b[?25h\x1b[?1049l';

export function tty(input:NodeJS.ReadStream=process.stdin,out:NodeJS.WriteStream=process.stdout,env=process.env):Term{
 let on:{key:(k:Key)=>void,resize:()=>void}|null=null,active=false;
 const data=(b:Buffer|string)=>{for(const k of decode(b.toString()))on?.key(k)};
 const resized=()=>on?.resize();
 const raw=(v:boolean)=>{try{input.setRawMode?.(v)}catch{}};
 const write=(s:string)=>{try{writeSync((out as unknown as {fd:number}).fd,s)}catch{out.write(s)}};
 const leave=()=>{if(active){raw(false);write(LEAVE)}};
 function attach(){raw(true);write(ENTER);input.on('data',data);input.resume();active=true}
 function detach(){input.off('data',data);input.pause();leave();active=false}
 return {
  level:colorLevel(env),
  size:()=>({w:out.columns||80,h:out.rows||24}),
  draw(frame){if(active)write('\x1b[H'+frame.replaceAll('\n','\r\n')+'\x1b[J')},
  start(handlers){on=handlers;attach();out.on('resize',resized);process.on('exit',leave)},
  stop(){if(!on)return;detach();out.off('resize',resized);process.off('exit',leave);on=null},
  async suspend(f){
   detach();
   try{return await f()}
   finally{if(on){attach();on.resize()}}
  },
 };
}
