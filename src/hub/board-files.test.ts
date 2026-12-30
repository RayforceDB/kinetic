import {test,expect} from 'bun:test';
import {readdirSync} from 'node:fs';
import {boardFiles,isBoardRoute} from './board-files';
test('the hub embeds every file of the built board',()=>{
 const dir=`${import.meta.dir}/../../board`;
 const built=readdirSync(dir).flatMap(f=>f==='img'?readdirSync(`${dir}/img`).map(i=>`/img/${i}`):[`/${f}`]).sort();
 expect(Object.keys(boardFiles).sort()).toEqual(built);
});
test('client routes are the board\'s views, nothing else',()=>{
 for(const p of ['/','/tasks','/projects','/rooms','/people','/waiting','/p/octo/project','/r/lobby','/r/task/12','/r/octo/project','/t/12','/u/octo','/roles','/roles/triage','/roles/triage/in/octo/project','/findings','/recommendations','/memory'])expect(isBoardRoute(p)).toBe(true);
 for(const p of ['/elsewhere','/t/x','/api/v1/stats','/p/','/u/a b','/../etc','/roles/Bad','/roles/a/b'])expect(isBoardRoute(p)).toBe(false);
});
