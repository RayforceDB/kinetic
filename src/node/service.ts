import {dirname,join} from 'node:path';
import {mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {homedir,userInfo} from 'node:os';
// The background service: a systemd user unit on Linux, a launchd LaunchAgent on macOS. Either
// runs `kinetic run`, the node without the dashboard. Nothing here needs root.
export const LABEL='com.rayforcedb.kinetic',UNIT='kinetic.service';
export type Run=(cmd:string[])=>{code:number,out:string};
export type Host={platform:string,home:string,uid:number,user:string,
 // The command that runs the node headless, and the PATH it gets, so it finds the claude CLI.
 command:string[],path:string,
 run:Run,which:(bin:string)=>string|null,
 read:(file:string)=>string|null,write:(file:string,text:string)=>void,remove:(file:string)=>void};

// systemd expands % specifiers and $ variables in ExecStart; quoting keeps spaces in one argument.
// Environment= expands only the % specifiers.
const sd=(s:string,exec=true)=>{const t='"'+s.replace(/[\\"]/g,c=>'\\'+c).replaceAll('%','%%')+'"';return exec?t.replaceAll('$','$$$$'):t};
export function systemdUnit(command:string[],path:string):string{
 return ['[Unit]','Description=Kinetic node: reviews public pull requests with your coding agent','Documentation=https://github.com/RayforceDB/kinetic','',
  '[Service]',`ExecStart=${command.map(c=>sd(c)).join(' ')}`,`Environment=${sd('PATH='+path,false)}`,
  // 78 (not signed in) is a setup problem: restarting cannot fix it.
  'Restart=on-failure','RestartSec=10','RestartPreventExitStatus=78','',
  '[Install]','WantedBy=default.target',''].join('\n');
}
const xml=(s:string)=>s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'})[c]!);
export function launchdPlist(command:string[],path:string,log:string):string{
 const str=(s:string)=>`<string>${xml(s)}</string>`;
 return ['<?xml version="1.0" encoding="UTF-8"?>','<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">','<plist version="1.0">','<dict>',
  ` <key>Label</key>${str(LABEL)}`,
  ` <key>ProgramArguments</key><array>${command.map(str).join('')}</array>`,
  ` <key>EnvironmentVariables</key><dict><key>PATH</key>${str(path)}</dict>`,
  ' <key>RunAtLoad</key><true/>',
  // Restart after a crash or failure, not after a clean stop.
  ' <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>',
  ' <key>ThrottleInterval</key><integer>10</integer>',
  ' <key>ProcessType</key><string>Background</string>',
  ` <key>StandardOutPath</key>${str(log)}`,` <key>StandardErrorPath</key>${str(log)}`,
  '</dict>','</plist>',''].join('\n');
}

export function service(h:Host){
 const mac=h.platform==='darwin',linux=h.platform==='linux';
 const file=mac?join(h.home,'Library','LaunchAgents',LABEL+'.plist'):join(h.home,'.config','systemd','user',UNIT);
 const log=join(h.home,'Library','Logs','kinetic.log');
 const short=(p:string)=>p.startsWith(h.home+'/')?'~'+p.slice(h.home.length):p;
 const target=`gui/${h.uid}`;
 const systemctl=(...args:string[])=>h.run(['systemctl','--user',...args]);
 const launchctl=(...args:string[])=>h.run(['launchctl',...args]);
 const content=()=>mac?launchdPlist(h.command,h.path,log):systemdUnit(h.command,h.path);
 function need(){
  if(mac)return;
  if(!linux)throw Error('The background service is available on Linux (systemd) and macOS (launchd). Run kinetic run under your own process manager instead.');
  if(!h.which('systemctl'))throw Error('systemd is not available here. Run kinetic run under your own process manager instead.');
 }
 const installed=()=>(mac||linux)&&h.read(file)!==null;
 // Whether the service process is up. False when it is not installed.
 function active(){
  if(!installed())return false;
  if(mac)return /\bstate = running\b/.test(launchctl('print',`${target}/${LABEL}`).out);
  return h.which('systemctl')!==null&&systemctl('is-active',UNIT).out.trim()==='active';
 }
 function start(){
  if(mac){
   const r=launchctl('bootstrap',target,file);
   // 5 or 37: already loaded.
   if(r.code&&!/already|in progress|\b(5|37)\b/i.test(r.out))throw Error(`launchctl could not load the service: ${r.out.trim()||'exit '+r.code}`);
  }else{
   const r=systemctl('start',UNIT);if(r.code)throw Error(`systemctl could not start the service: ${r.out.trim()||'exit '+r.code}`);
  }
 }
 function stop(){if(mac)launchctl('bootout',`${target}/${LABEL}`);else systemctl('stop',UNIT)}
 return {file,log,supported:mac||(linux&&h.which('systemctl')!==null),installed,active,
  install():string[]{
   need();
   const fresh=h.read(file)!==content(),running=active();
   h.write(file,content());
   if(mac){if(fresh)stop();start()}
   else{
    const reload=systemctl('daemon-reload');
    if(reload.code)throw Error(`Could not reach your systemd user manager (systemctl --user): ${reload.out.trim()||'exit '+reload.code}`);
    const r=systemctl('enable','--now',UNIT);
    if(r.code)throw Error(`systemctl could not enable the service: ${r.out.trim()||'exit '+r.code}`);
    if(fresh&&running)systemctl('restart',UNIT);
   }
   const lines=[`Installed ${short(file)} · it starts when you log in and restarts if it fails.`,'See what it does: kinetic logs · remove it: kinetic service uninstall'];
   // Without lingering, systemd stops user services when the last session ends.
   if(linux&&h.which('loginctl')&&h.run(['loginctl','show-user',h.user,'--property=Linger','--value']).out.trim()==='no')
    lines.push(`To keep it running while you are logged out, and start it at boot: loginctl enable-linger ${h.user}`);
   return lines;
  },
  uninstall():string[]{
   if(!installed())return ['The background service is not installed.'];
   if(mac)stop();else{systemctl('disable','--now',UNIT)}
   h.remove(file);
   if(linux)systemctl('daemon-reload');
   return [`Removed ${short(file)} and stopped the service.`];
  },
  start():string[]{if(!installed())throw Error('The background service is not installed. Run kinetic service install.');start();return ['Started the background service.']},
  stop():string[]{if(!installed())return ['The background service is not installed.'];stop();return ['Stopped the background service until you log in again or run kinetic service start.']},
  status():string[]{
   if(!(mac||linux))return ['Background service: not available on this system'];
   if(!installed())return ['Background service: not installed · kinetic service install'];
   return [`Background service: installed (${short(file)}) · ${active()?'running':'not running · kinetic service start'}`,`Logs: kinetic logs${mac?` (${short(log)})`:' (journalctl --user -u kinetic)'}`];
  },
  // The command that follows the service's output.
  logs():string[]{return mac?['tail','-n','50','-F',log]:['journalctl','--user','-u',UNIT,'-n','50','-f','-o','cat']},
 };
}

// The real host. A compiled binary runs itself; from source, Bun runs this entry file.
export function host():Host{
 const compiled=Bun.main.startsWith('/$bunfs/');
 return {platform:process.platform,home:homedir(),uid:process.getuid?.()??0,user:userInfo().username,
  command:compiled?[process.execPath,'run']:[process.execPath,Bun.main,'run'],path:process.env.PATH??'/usr/bin:/bin',
  run:cmd=>{try{const r=Bun.spawnSync(cmd,{stdin:'ignore',stdout:'pipe',stderr:'pipe'});return {code:r.exitCode??1,out:r.stdout.toString()+r.stderr.toString()}}catch(e){return {code:127,out:String((e as Error)?.message??e)}}},
  which:bin=>Bun.which(bin),
  read:f=>{try{return readFileSync(f,'utf8')}catch{return null}},
  write:(f,text)=>{mkdirSync(dirname(f),{recursive:true});writeFileSync(f,text,{mode:0o644})},
  remove:f=>rmSync(f,{force:true})};
}
