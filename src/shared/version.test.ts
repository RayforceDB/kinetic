import {expect,test} from 'bun:test';
import {compareVersions,isVersion,newer} from './version';

test('versions compare by number, not by text', ()=>{
 expect(compareVersions('1.0.10','1.0.9')).toBeGreaterThan(0);
 expect(compareVersions('1.2.0','1.10.0')).toBeLessThan(0);
 expect(compareVersions('2.0.0','1.99.99')).toBeGreaterThan(0);
 expect(compareVersions('1.0.3','1.0.3')).toBe(0);
 expect(newer('1.0.4','1.0.3')).toBe(true);
 expect(newer('1.0.3','1.0.3')).toBe(false);
 expect(newer('1.0.2','1.0.3')).toBe(false);
});
test('only plain releases are versions', ()=>{
 for(const v of ['1.0.3','0.0.0','10.20.30'])expect(isVersion(v)).toBe(true);
 for(const v of ['v1.0.3','1.0','1.0.3-rc1','01.0.0','1.0.3 ','',null,3,'1.0.3;rm'])expect(isVersion(v)).toBe(false);
 expect(newer('dev','1.0.0')).toBe(false);
 expect(newer('1.0.4',undefined)).toBe(false);
 expect(compareVersions('x','1.0.0')).toBe(0);
});
