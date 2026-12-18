// What a database's tables are (src/shared/rdb.ts): their columns, keys and rules. Each table's key
// columns come first: Rayforce's `upsert` keys on a table's leading columns. `int` is i64 (null: 0Nl),
// `real` f64 (null: NaN), `text` a string, where a null and '' are one value (Rayforce's string null),
// read back as null when the column may be null and as '' when it may not.

export type ColType='int'|'real'|'text';
export type Col={name:string,type:ColType,notNull:boolean,default?:string|number|null};
/** A unique rule beside the key: columns (`lower` compares them case-folded), for rows the filter admits. */
export type Unique={name:string,cols:string[],lower?:string[],where?:(row:Record<string,any>)=>boolean};
/** history: kept by day on disk (by the column ts); strict: the autoincrement never gives an id twice, even after its row is deleted. */
export type TableSpec={name:string,key:string[],cols:Col[],autoinc?:string,uniques?:Unique[],history?:boolean,strict?:boolean};

