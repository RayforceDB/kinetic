import {test,expect} from 'bun:test';
import {pullTarget} from './pull-target';
import {endpoint} from './endpoint';
test('outbound accepts DNS and IP without changing bind or TLS name policy',()=>{
 for(const address of ['kinetic.example.org','203.0.113.8','2001:db8::1']){
  expect(pullTarget({address,port:443})).toEqual({host:address,port:443,servername:address.includes('example')?address:'localhost'});
  expect(()=>endpoint({address,port:443},true)).toThrow();
 }
 for(const address of ['','::','0.0.0.0','host:443','https://host.test','x.test\n','foo..bar','10.0.0.256','a@b.test'])expect(()=>pullTarget({address,port:443})).toThrow();
 for(const port of [0,1.1,65536])expect(()=>pullTarget({address:'node.example',port})).toThrow();
});
