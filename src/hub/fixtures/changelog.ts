import {readFileSync} from 'node:fs';
import {join} from 'node:path';

// This project's CHANGELOG.md, down to 1.11.25, as it was before and after release 1.11.26 (a4322b7 and d520455): the release
// renamed `## Unreleased` and wrote more under it (#332).
const read=(name:string)=>readFileSync(join(import.meta.dir,name),'utf8');
export const before=read('changelog-a4322b7.md'),released=read('changelog-d520455.md');
