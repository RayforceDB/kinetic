import {Rdb as Base,type RdbOptions} from '../shared/rdb';
import {NODE_TABLES} from './tables';
export * from '../shared/rdb';

// The node's database: the shared Rdb (src/shared/rdb.ts) with the node's tables (tables.ts).
export class Rdb extends Base {
 constructor(options:Partial<RdbOptions>={}){super({...options,tables:options.tables??NODE_TABLES})}
}
