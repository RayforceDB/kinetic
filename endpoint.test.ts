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
