import {Rdb as Base,type RdbOptions} from '../shared/rdb';
import {TABLES} from './tables';
export * from '../shared/rdb';

// The hub's database: the shared Rdb (src/shared/rdb.ts) with the hub's tables (tables.ts).
export class Rdb extends Base {
 constructor(options:Partial<RdbOptions>={}){super({...options,tables:options.tables??TABLES})}
}
