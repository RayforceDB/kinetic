import {lstatSync,readFileSync} from 'node:fs';
import {isAbsolute,join} from 'node:path';
import {gather} from './config';
import {supervise} from './supervisor';

// Launched under flock by the systemd drop-in, never by ordinary `serve`.
if(process.platform!=='linux'||process.getuid?.()===0)throw Error('Managed hub requires an unprivileged Linux user');
const root=process.argv[2];
if(!root||!isAbsolute(root)||process.argv.length!==3)throw Error('Expected absolute managed state directory');
const dir=lstatSync(root);
if(!dir.isDirectory()||dir.uid!==process.getuid!()||(dir.mode&0o077)!==0)throw Error('Expected private managed state owned by service user');
const initial=readFileSync(join(root,'initial'),'utf8').trim();
if(!/^[a-f0-9]{40}$/.test(initial)||/^0+$/.test(initial))throw Error('Invalid bootstrap revision');
const raw=gather(new Map(),process.env);
if(raw.errors.length)throw Error(raw.errors.join('\n'));
const db=raw.values.get('db');
if(!db||!isAbsolute(db))throw Error('Managed hub requires an absolute database path');
const auto=process.env.KINETIC_MANAGED_AUTO??'true';
if(auto!=='true'&&auto!=='false')throw Error('KINETIC_MANAGED_AUTO must be true or false');
await supervise(root,initial,db,auto==='true');
