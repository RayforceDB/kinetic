import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {runtime} from './live-run';
import {withHeartbeat} from './heartbeat';
import {claimRole} from '../shared/role-slots';
test('generation retains held count through pause and handles one slow heartbeat at a time',async()=>{
 using db=new Database(':memory:');const node=runtime(db),c=node.control;
 c.change('claude','a');c.change('claude','p');
 expect(claimRole(db,'a'.repeat(32),'b'.repeat(64),'claude')).toBe(true);
 const first=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),second=Promise.withResolvers<void>();
 const messages:object[]=[],online:boolean[]=[];
 const work=withHeartbeat(node,async body=>{
  messages.push(body);if(messages.length===1){first.resolve();await release.promise;throw Error('offline')}
  second.resolve();
 },new AbortController().signal,async()=>{await second.promise;return 'done'},v=>online.push(v),5);
 await first.promise;c.change('claude','p');await Bun.sleep(30);expect(messages.length).toBe(1);release.resolve();
 expect(await work).toBe('done');await Bun.sleep(25);
 expect(messages).toEqual([{op:'heartbeat',held:1,limit:1},{op:'heartbeat',held:1,limit:0}]);expect(online).toEqual([false,true]);
});
