import {oneOf,type Rdb,type Where} from './rdb';

// What people and the lead recorded as decided (rooms.ts: a decision message, or a DECISION: line of
// the lead's): decision.recorded {text, by, message} in the room it was said in. The lead reads the
// newest in its playbook (mcp.ts), so what was settled with people stays settled across its restarts;
// the board shows them beside the conversation with the lead.
export type Decision={seq:number,ts:number,room:string,text:string,by:Record<string,unknown>,message:number};

export function decisions(db:Rdb,o:{rooms?:readonly string[],limit?:number}={}):Decision[]{
 const where:Where=o.rooms?{type:'decision.recorded',subject:oneOf(o.rooms)}:{type:'decision.recorded'};
 return db.find<{seq:number,ts:number,subject:string,data:string}>('event',where,{order:[['seq','desc']],limit:o.limit??50,cols:['seq','ts','subject','data']})
  .map(e=>{const d=JSON.parse(e.data);return {seq:e.seq,ts:e.ts,room:e.subject,text:String(d.text??''),by:d.by??{},message:Number(d.message)}});
}

const who=(by:Record<string,unknown>)=>typeof by.login==='string'?`@${by.login}`:by.kind==='brain'||by.kind==='lead'?'the lead':'someone';
// For the lead's playbook: the newest decisions, one line each, newest first.
export function decisionLines(db:Rdb,limit=30):string{
 const all=decisions(db,{limit});
 if(!all.length)return '';
 return ['Decisions recorded with people (newest first; they stand until a newer one says otherwise):',
  ...all.map(d=>`- ${new Date(d.ts).toISOString().slice(0,10)}, ${who(d.by)} in ${d.room}: ${d.text.replace(/\s+/g,' ').slice(0,400)}`)].join('\n');
}
