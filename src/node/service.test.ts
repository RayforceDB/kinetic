import {test,expect} from 'bun:test';
import {launchdPlist,service,systemdUnit,type Host} from './service';

test('systemd unit: runs kinetic run, restarts on failure, quotes and escapes for systemd',()=>{
 const unit=systemdUnit(['/home/a b/.local/bin/kinetic','run'],'/home/a b/.local/bin:/usr/bin:/odd%dir');
 expect(unit).toContain('ExecStart="/home/a b/.local/bin/kinetic" "run"\n');
 expect(unit).toContain('Environment="PATH=/home/a b/.local/bin:/usr/bin:/odd%%dir"\n');
 for(const line of ['Restart=on-failure','RestartPreventExitStatus=78','WantedBy=default.target','[Install]'])expect(unit).toContain(line+'\n');
 // $ would be expanded in ExecStart; quotes and backslashes are escaped.
 expect(systemdUnit(['/x/$HOME/"q"\\k'],'/p$')).toContain('ExecStart="/x/$$HOME/\\"q\\"\\\\k"\nEnvironment="PATH=/p$"');
});

test('launchd plist: label, arguments, PATH, KeepAlive on failure and the log, XML-escaped',()=>{
 const plist=launchdPlist(['/Users/a&b/.local/bin/kinetic','run'],'/opt/<x>:/usr/bin','/Users/a&b/Library/Logs/kinetic.log');
 expect(plist).toStartWith('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist');
 expect(plist).toContain('<key>Label</key><string>com.rayforcedb.kinetic</string>');
 expect(plist).toContain('<key>ProgramArguments</key><array><string>/Users/a&amp;b/.local/bin/kinetic</string><string>run</string></array>');
 expect(plist).toContain('<key>PATH</key><string>/opt/&lt;x&gt;:/usr/bin</string>');
 expect(plist).toContain('<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>');
 expect(plist).toContain('<key>RunAtLoad</key><true/>');
 expect(plist).toContain('<key>StandardOutPath</key><string>/Users/a&amp;b/Library/Logs/kinetic.log</string>');
 expect(plist).toContain('<key>StandardErrorPath</key><string>/Users/a&amp;b/Library/Logs/kinetic.log</string>');
 expect(plist.trimEnd()).toEndWith('</dict>\n</plist>');
});

// A fake host: files in a map, commands recorded, answers from `reply`.
function fake(platform:string,reply:(cmd:string)=>{code?:number,out?:string}=()=>({}),bins=['systemctl','loginctl','launchctl']){
 const files=new Map<string,string>(),ran:string[]=[];
 const h:Host={platform,home:'/home/u',uid:501,user:'u',command:['/home/u/.local/bin/kinetic','run'],path:'/home/u/.local/bin:/usr/bin',
  run:cmd=>{const c=cmd.join(' ');ran.push(c);const r=reply(c);return {code:r.code??0,out:r.out??''}},
  which:b=>bins.includes(b)?'/usr/bin/'+b:null,read:f=>files.get(f)??null,write:(f,t)=>{files.set(f,t)},remove:f=>{files.delete(f)}};
 return {h,files,ran,svc:service(h)};
}

test('Linux: install writes the unit, enables it now and suggests lingering; status; uninstall',()=>{
 let active=false;
 const {files,ran,svc}=fake('linux',c=>c.endsWith('is-active kinetic.service')?{out:active?'active\n':'inactive\n',code:active?0:3}:c.startsWith('loginctl')?{out:'no\n'}:{});
 const unit='/home/u/.config/systemd/user/kinetic.service';
 expect(svc.supported).toBe(true);
 expect(svc.status()).toEqual(['Background service: not installed · kinetic service install']);
 const lines=svc.install();
 expect(files.get(unit)).toBe(systemdUnit(['/home/u/.local/bin/kinetic','run'],'/home/u/.local/bin:/usr/bin'));
 expect(ran).toEqual(['systemctl --user daemon-reload','systemctl --user enable --now kinetic.service','loginctl show-user u --property=Linger --value']);
 expect(lines[0]).toBe('Installed ~/.config/systemd/user/kinetic.service · it starts when you log in and restarts if it fails.');
 expect(lines).toContain('To keep it running while you are logged out, and start it at boot: loginctl enable-linger u');
 active=true;ran.length=0;
 expect(svc.status()).toEqual(['Background service: installed (~/.config/systemd/user/kinetic.service) · running','Logs: kinetic logs (journalctl --user -u kinetic)']);
 // Installing again with the same unit does not restart it.
 svc.install();expect(ran).not.toContain('systemctl --user restart kinetic.service');
 expect(svc.logs()).toEqual(['journalctl','--user','-u','kinetic.service','-n','50','-f','-o','cat']);
 ran.length=0;
 expect(svc.uninstall()).toEqual(['Removed ~/.config/systemd/user/kinetic.service and stopped the service.']);
 expect(ran).toEqual(['systemctl --user disable --now kinetic.service','systemctl --user daemon-reload']);
 expect(files.size).toBe(0);
 expect(svc.uninstall()).toEqual(['The background service is not installed.']);
});

test('Linux: a changed unit restarts a running service; failures and missing systemd explain themselves',()=>{
 const {h,files,ran,svc}=fake('linux',c=>c.endsWith('is-active kinetic.service')?{out:'active'}:c.startsWith('loginctl')?{out:'yes'}:{});
 files.set('/home/u/.config/systemd/user/kinetic.service','old');
 expect(svc.install()).toHaveLength(2); // lingering is on: no hint
 expect(ran).toContain('systemctl --user restart kinetic.service');
 const broken=fake('linux',c=>c.endsWith('daemon-reload')?{code:1,out:'Failed to connect to bus'}:{});
 expect(()=>broken.svc.install()).toThrow('Could not reach your systemd user manager (systemctl --user): Failed to connect to bus');
 const none=fake('linux',()=>({}),[]);
 expect(none.svc.supported).toBe(false);
 expect(()=>none.svc.install()).toThrow('systemd is not available here');
 expect(fake('win32').svc.status()).toEqual(['Background service: not available on this system']);
 expect(()=>service({...h,platform:'freebsd'}).install()).toThrow('available on Linux (systemd) and macOS (launchd)');
});

test('macOS: install writes the LaunchAgent and bootstraps it; status reads launchctl; uninstall boots it out',()=>{
 let loaded=false;
 const {files,ran,svc}=fake('darwin',c=>{
  if(c.startsWith('launchctl bootstrap')){loaded=true;return {}}
  if(c.startsWith('launchctl bootout'))return {code:loaded?0:3,out:loaded?'':'No such process'};
  if(c.startsWith('launchctl print'))return loaded?{out:'gui/501/com.rayforcedb.kinetic = {\n\tstate = running\n'}:{code:113,out:'Could not find service'};
  return {};
 });
 const plist='/home/u/Library/LaunchAgents/com.rayforcedb.kinetic.plist';
 expect(svc.supported).toBe(true);
 const lines=svc.install();
 expect(files.get(plist)).toBe(launchdPlist(['/home/u/.local/bin/kinetic','run'],'/home/u/.local/bin:/usr/bin','/home/u/Library/Logs/kinetic.log'));
 expect(ran).toEqual(['launchctl bootout gui/501/com.rayforcedb.kinetic','launchctl bootstrap gui/501 '+plist]);
 expect(lines).toHaveLength(2);
 expect(svc.status()).toEqual(['Background service: installed (~/Library/LaunchAgents/com.rayforcedb.kinetic.plist) · running','Logs: kinetic logs (~/Library/Logs/kinetic.log)']);
 expect(svc.active()).toBe(true);
 expect(svc.logs()).toEqual(['tail','-n','50','-F','/home/u/Library/Logs/kinetic.log']);
 ran.length=0;
 expect(svc.stop()).toEqual(['Stopped the background service until you log in again or run kinetic service start.']);
 expect(ran).toEqual(['launchctl bootout gui/501/com.rayforcedb.kinetic']);
 loaded=false;
 svc.start();expect(loaded).toBe(true);
 svc.uninstall();expect(files.has(plist)).toBe(false);expect(svc.active()).toBe(false);
 expect(()=>svc.start()).toThrow('not installed');
});
