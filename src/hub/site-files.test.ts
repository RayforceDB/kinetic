import {test,expect} from 'bun:test';
import {readdirSync} from 'node:fs';
import {siteFiles} from './site-files';
test('the hub embeds every file of the built site',()=>{
 const dir=`${import.meta.dir}/../../site`;
 const built=readdirSync(dir).flatMap(f=>f==='img'?readdirSync(`${dir}/img`).map(i=>`/img/${i}`):[`/${f}`]).sort();
 expect(Object.keys(siteFiles).filter(k=>k!=='/').sort()).toEqual(built);
});
