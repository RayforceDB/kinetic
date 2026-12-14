import {test,expect} from 'bun:test';
import {endpoint} from './endpoint';
test('only explicit private IPv4 endpoints and valid ports',()=>{
 for(const address of ['127.0.0.1','10.77.1.1','192.168.0.3','172.16.0.1','172.31.255.1'])expect(endpoint({address,port:8011})).toEqual({address,port:8011});
 for(const address of ['0.0.0.0','::','localhost','10.0.0.256','10.1','172.15.0.1','172.32.0.1','192.169.1.1','8.8.8.8','10.0.0.1\n'])expect(()=>endpoint({address,port:8011},true)).toThrow('Invalid local endpoint');
 for(const port of [-1,65536,1.5,NaN,'8011' as any])expect(()=>endpoint({address:'127.0.0.1',port},true)).toThrow('Invalid local endpoint');
 const dynamic={address:'127.0.0.1',port:0};
 expect(endpoint(dynamic,true)).toEqual(dynamic);
 expect(()=>endpoint(dynamic)).toThrow('Invalid local endpoint');
});
test('port boundaries, zero on non-listeners, noncanonical IPv4',()=>{
 for(const port of [1,65535])for(const listener of [false,true])expect(endpoint({address:'127.0.0.1',port},listener)).toEqual({address:'127.0.0.1',port});
 expect(()=>endpoint({address:'127.0.0.1',port:0},false)).toThrow('Invalid local endpoint');
 expect(()=>endpoint({address:'127.0.0.1',port:0})).toThrow('Invalid local endpoint');
 for(const address of ['010.0.0.1','10.00.0.1','10.0.0.01','192.168.001.1','172.016.0.1','0x7f.0.0.1','0x0a.0.0.1','127.1','2130706433','012.0.0.1',' 10.0.0.1','10.0.0.1 ','10.0.0.1.','+10.0.0.1'])
  for(const listener of [false,true])expect(()=>endpoint({address,port:8011},listener)).toThrow('Invalid local endpoint');
});
