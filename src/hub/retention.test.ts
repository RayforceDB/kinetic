import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {migrate} from './schema';
import {DAY,MARKER_DAYS,prune,retention} from './retention';

test('expired and stale records are pruned; the ledger is kept',()=>{
 const db=new Database(':memory:');migrate(db);
 const now=1_000*DAY;
 db.run('INSERT INTO device_nonce VALUES (?,?,?),(?,?,?)',['p','old',now-1,'p','live',now+60000]);
 db.run('INSERT INTO device_pair_requests (code,public_key,expires_at,approved) VALUES (?,?,?,0),(?,?,?,1),(?,?,?,0)',
  ['A','k1',now-1,'B','k2',now-DAY,'C','k3',now+600000]);
 db.run('INSERT INTO github_pair_requests VALUES (?,?,?,?,?,?,?),(?,?,?,?,?,?,?)',
  ['X','k1','n','d',now,5000,now,'Y','k2','n','d',now+900000,5000,now]);
 const old=now-MARKER_DAYS*DAY-1,recent=now-DAY;
 db.run("INSERT INTO intake_skips VALUES ('o/r',1,'a','oversize',?),('o/r',2,'b','oversize',?)",[old,recent]);
 db.run("INSERT INTO intake_queued VALUES ('o/r',1,'a',?),('o/r',2,'b',?)",[old,recent]);
 db.run("INSERT INTO device_pair_keys (public_key,approved_at) VALUES ('k1',1)");
 db.run("INSERT INTO work (repo,number,base,head,role,source,author_id,state,created_at) VALUES ('o/r',1,'b','h','review','s',1,'done',1)");
 expect(prune(db,now)).toEqual({nonces:1,pairRequests:2,githubPairRequests:1,intakeSkips:1,intakeQueued:1,checkpoints:0});
 expect(db.query('SELECT nonce FROM device_nonce').all()).toEqual([{nonce:'live'}]);
 expect(db.query('SELECT code FROM device_pair_requests').all()).toEqual([{code:'C'}]);
 expect(db.query('SELECT code FROM github_pair_requests').all()).toEqual([{code:'Y'}]);
 expect(db.query('SELECT number FROM intake_skips').all()).toEqual([{number:2}]);
 expect(db.query('SELECT number FROM intake_queued').all()).toEqual([{number:2}]);
 expect(db.query('SELECT count(*) AS n FROM device_pair_keys').get()).toEqual({n:1});
 expect(db.query('SELECT count(*) AS n FROM work').get()).toEqual({n:1});
 expect(prune(db,now)).toEqual({nonces:0,pairRequests:0,githubPairRequests:0,intakeSkips:0,intakeQueued:0,checkpoints:0});
});

test('pruning skips tables a database does not have',()=>{
 expect(prune(new Database(':memory:'))).toEqual({nonces:0,pairRequests:0,githubPairRequests:0,intakeSkips:0,intakeQueued:0,checkpoints:0});
});

test('retention runs at once and then on its interval, and logs failures',async()=>{
 const db=new Database(':memory:');migrate(db);
 const lines:Record<string,unknown>[]=[];
 const stop=retention(db,l=>lines.push(l),20);
 expect(lines).toEqual([{level:'info',job:'retention',nonces:0,pairRequests:0,githubPairRequests:0,intakeSkips:0,intakeQueued:0,checkpoints:0}]);
 db.close();
 await Bun.sleep(50);
 stop();
 expect(lines.at(-1)).toMatchObject({level:'error',job:'retention'});
});
