import {expect,test} from 'bun:test';
import {readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';

// The hub's image is built from packaging/hub/Dockerfile: every top-level directory the hub's code
// imports from (roles/, rules/, board/ ...) must be copied into the image and let through its
// .dockerignore, or the image does not build (it happened with roles/ in 1.2 and rules/ in 1.7).
test('the hub image copies every top-level directory the hub imports from',()=>{
 const root=join(import.meta.dir,'..','..');
 const dirs=new Set<string>();
 for(const f of readdirSync(join(root,'src','hub')).filter(f=>f.endsWith('.ts')&&!/\.(test|cases)\.ts$/.test(f))){
  for(const m of readFileSync(join(root,'src','hub',f),'utf8').matchAll(/from\s+['"]\.\.\/\.\.\/([^/'"]+)\//g))dirs.add(m[1]!);
 }
 const docker=readFileSync(join(root,'packaging','hub','Dockerfile'),'utf8');
 const ignore=readFileSync(join(root,'packaging','hub','Dockerfile.dockerignore'),'utf8');
 expect(dirs.size).toBeGreaterThan(0);
 for(const d of dirs){
  expect(docker,`Dockerfile copies ${d}/`).toMatch(new RegExp(`^COPY ${d} \\./${d}$`,'m'));
  expect(ignore,`.dockerignore lets ${d}/ through`).toMatch(new RegExp(`^!${d}/$`,'m'));
 }
});
