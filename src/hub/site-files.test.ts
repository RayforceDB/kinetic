import {test,expect} from 'bun:test';
import {readdirSync} from 'node:fs';
import {siteFiles} from './site-files';
test('the hub embeds every illustration of the built site',()=>{
 const built=readdirSync(`${import.meta.dir}/../../site/img`).map(f=>`/img/${f}`).sort();
 expect(Object.keys(siteFiles).filter(k=>k.startsWith('/img/')).sort()).toEqual(built);
});
