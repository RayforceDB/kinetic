import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {controls} from './live';
import {claimRole,failRole} from '../shared/role-slots';
test('change capacity while running; only stop owned task; do not free before exit',async()=>{
 using db=new Database(':memory:');const c=controls(db);const key=(k:string)=>c.change('claude',k);
 key('+');expect(c.agents()[0].capacity).toBeNull();key('a');key('+');expect(c.agents()[0].limit).toBe(0);key('p');expect(c.agents()[0].limit).toBe(2);
 const id='a'.repeat(32),hash='b'.repeat(64);claimRole(db,id,hash,'claude');
 const job=c.track(id,async signal=>{const p=Bun.spawn([process.execPath,'-e','await Bun.sleep(20000)'],{signal,stdout:'ignore',stderr:'ignore'});await p.exited;failRole(db,id,hash,'claude','exited')});
 key('-');expect(c.agents()[0].limit).toBe(1);key('p');key('r');key('p');expect(c.agents()[0].limit).toBe(0);expect(controls(db).stop(id)).toBe(false);expect(c.stop(id)).toBe(true);expect(c.agents()[0].held).toBe(1);await job;expect(c.agents()[0].held).toBe(0);
});
