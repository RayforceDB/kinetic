import {test,expect} from 'bun:test';
import {EARLIER_MS,groupNodes} from '../../web/src/board/node-groups';

// The board's Nodes view and person page: a person's offline nodes, once they have one online and
// these have not been seen for an hour, fold under "N earlier nodes"; replaced and forgotten ones go apart.

const NOW=Date.UTC(2026,11,16,12);
const node=(pin:string,login:string|null,online:boolean,ago=0,extra:Record<string,unknown>={})=>({pin,login,online,seen_at:NOW-ago,...extra});

test('offline nodes of a person with one online fold after an hour',()=>{
 const g=groupNodes([
  node('on','ihrfv',true),
  node('old','IHRFV',false,EARLIER_MS+1),
  node('recent','ihrfv',false,EARLIER_MS-1),
  node('solo','alone',false,10*EARLIER_MS),
  node('anon',null,false,10*EARLIER_MS),
  node('gone','ihrfv',false,10,{replaced_by:'on'}),
  node('forgot','alone',false,10,{forgotten_at:NOW}),
 ],NOW);
 expect(g.online.map(n=>n.pin)).toEqual(['on']);
 expect(g.earlier.map(n=>n.pin)).toEqual(['old']);
 // A recent one stays a peer; nobody else's offline node folds when they have none online.
 expect(g.offline.map(n=>n.pin)).toEqual(['recent','solo','anon']);
 expect(g.replaced.map(n=>n.pin)).toEqual(['gone','forgot']);
});

test('with nothing online, every offline node is a peer',()=>{
 const g=groupNodes([node('a','x',false,5*EARLIER_MS),node('b','x',false,6*EARLIER_MS)],NOW);
 expect(g.earlier).toEqual([]);
 expect(g.offline.map(n=>n.pin)).toEqual(['a','b']);
});
