import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {pool} from './node-limit';

test('shrinking capacity below usage keeps active attempts and blocks claims until usage drops below the limit',()=>{
 const db=new Database(':memory:'),local=pool(db);
 const claim=db.transaction((a:string)=>local.claim(a)),finish=db.transaction((a:string)=>local.finish(a));
 local.set(3);
 expect(['a','b','c'].map(a=>claim(a))).toEqual([true,true,true]);
 local.set(1);
 expect(local.status()).toEqual({slots:1,used:3});
 expect(db.query('SELECT attempt FROM active ORDER BY attempt').all()).toEqual([{attempt:'a'},{attempt:'b'},{attempt:'c'}]);
 expect(claim('d')).toBe(false);
 finish('a');
 expect(claim('d')).toBe(false); // used 2 > limit 1
 finish('b');
 expect(claim('d')).toBe(false); // used 1 == limit 1
 finish('c');
 expect(claim('d')).toBe(true);
 expect(local.status()).toEqual({slots:1,used:1});
 db.close();
});
