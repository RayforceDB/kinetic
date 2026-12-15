import {test,expect} from 'bun:test';
import {readFileSync} from 'node:fs';
// The site serves the installer itself (kinetic.rayforcedb.com/install.sh): it must be the repository's install.sh.
test('docs/install.sh is byte-identical to install.sh',()=>{
 const root=`${import.meta.dir}/../..`;
 expect(readFileSync(`${root}/docs/install.sh`).equals(readFileSync(`${root}/install.sh`))).toBe(true);
});
