import {test,expect} from 'bun:test';
import {hostName,machineId,machineOf} from './machine';

test('the machine id is the host wrapper\'s host name hashed with the owner\'s login, never the name itself',()=>{
 expect(hostName({KINETIC_HOST:'laptop'},true)).toBe('laptop');
 // In a container without KINETIC_HOST the name is the container's, new every time: none.
 expect(hostName({},true)).toBeNull();
 expect(hostName({},false)).toBeTruthy();
 expect(machineOf(undefined,'laptop')).toBeUndefined();
 expect(machineOf('worker',null)).toBeUndefined();
 const id=machineOf('worker','laptop')!;
 expect(id).toBe(machineId('worker','laptop'));
 expect(id).not.toContain('laptop');
 expect(machineOf('other','laptop')).not.toBe(id);
});
