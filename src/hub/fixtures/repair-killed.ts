import {drafts} from '../drafts';
import {repairOutcomes} from '../outcome-repair';
import {Rdb} from '../rdb';
import {store as makeStore} from '../store';

// Repairs the outcomes of the database in argv[2] and is killed in the write of the third, before that commits (outcome-repair.test.ts).
const db=new Rdb({dir:process.argv[2]!}),store=makeStore(db),{end}=drafts(store);
let n=0;
repairOutcomes(store,{end(d,why){const r=end(d,why);if(++n===3)process.kill(process.pid,'SIGKILL');return r}});
