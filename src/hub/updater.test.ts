import {afterAll,expect,test} from 'bun:test';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {hostUpdater} from './updater';

// Each test's own directory, removed after the file: only the ones made here.
const made:string[]=[];
const dir=()=>{const d=mkdtempSync(join(tmpdir(),'kinetic-updater-'));made.push(d);return join(d,'update')};
afterAll(()=>{for(const d of made)rmSync(d,{recursive:true,force:true})});

test('without a status from the host updater the hub reports itself idle and names a newer release',()=>{
 const u=hostUpdater({dir:dir(),current:'1.1.0',latest:()=>'1.1.2'});
 expect(u.status()).toEqual({running:'1.1.0',automatic:false,phase:'idle',target:'1.1.2',detail:'',at:0});
 expect(hostUpdater({dir:dir(),current:'1.1.0',latest:()=>'1.1.0'}).status().target).toBeNull();
});

test('a request writes the request file and reads as queued until the updater reports',()=>{
 const d=dir();let t=1000;
 const u=hostUpdater({dir:d,current:'1.1.0',latest:()=>'1.2.0',now:()=>t});
 const s=u.request();
 expect(readFileSync(join(d,'request'),'utf8')).toContain('1970-01-01T00:00:01');
 expect(s.phase).toBe('queued');
 expect(s.at).toBe(1000);
 // The updater picked it up and is pulling.
 writeFileSync(join(d,'status.json'),JSON.stringify({phase:'pulling',from:'1.1.0',to:'1.2.0',detail:'Downloading Kinetic hub 1.2.0',at:2000,auto:true}));
 expect(u.status()).toEqual({running:'1.1.0',automatic:true,phase:'pulling',target:'1.2.0',detail:'Downloading Kinetic hub 1.2.0',at:2000});
 t=3000;u.request();
 // A newer request than the last status: queued again, even over an idle status.
 writeFileSync(join(d,'status.json'),JSON.stringify({phase:'idle',from:'1.1.0',to:'',detail:'Up to date',at:2500,auto:true}));
 expect(u.status().phase).toBe('queued');
 expect(existsSync(join(d,'request'))).toBe(true);
});

test('a broken status file is ignored',()=>{
 const d=dir();
 hostUpdater({dir:d,current:'1.1.0',latest:()=>null}).request();
 writeFileSync(join(d,'status.json'),'{not json');
 const s=hostUpdater({dir:d,current:'1.1.0',latest:()=>null}).status();
 expect(s.phase).toBe('idle');
 expect(s.target).toBeNull();
});
