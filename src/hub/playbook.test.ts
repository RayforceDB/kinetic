import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {startHub} from './testing';
import {catalog} from './catalog';

// The lead's playbook: what a token is told on connecting, and the guide tool.

test('the lead hears its playbook on connecting and from guide: catalog, instructions, drafts, why, backlog, asking',async()=>{
 const h=await startHub({catalog:true});
 try{
  const lead=createToken(h.db,'morsel',Date.now(),'lead');
  const init=await h.mcp(lead,'initialize',{protocolVersion:'2025-06-18'});
  const said:string=init.result.instructions;
  for(const words of ['@lead','triage first','trivial: true','one result per role per revision','RAN/CHECKED','overlaps','draft_publish','why','never more work on items already in flight','idle agents are fine','ask','never replace it','You control the hub as its operators do','What a person decided you change only on their word','project_set','pr_hold','Never post a GitHub comment asking to hold','findings-unresolved',
   // At a drain (#141): what the default lead reads and acks.
   'An empty backlog is not an empty lead queue','hub.idle carries lead_actions {open, new}','hub.reconcile','#lead/follow-ups/owner/repo','lead_actions {ack: id}','Never give work just because agents are free'])
   expect(said.toLowerCase()).toContain(words.toLowerCase());
  for(const r of catalog)expect(said).toContain(`- ${r.name} (${r.kind}):`);
  const g=await h.tool(lead,'guide');
  expect(said.startsWith(g.guide)).toBe(true);
  expect(g.roles.map((r:any)=>r.name)).toEqual(catalog.map(r=>r.name));
  const tools=(await h.mcp(lead,'tools/list')).result.tools;
  const desc=(n:string)=>tools.find((t:any)=>t.name===n).description;
  expect(desc('item_give')).toContain('never with more work on items in flight');
  for(const n of ['role_define','project_set','rule_switch'])expect(desc(n)).toContain('what a person decided they change only on a person\'s word');
  expect(desc('task_instruct')).toContain('never a new role');
  expect(desc('draft_publish')).toContain('RAN/CHECKED');
  expect(desc('pr_hold')).toContain('never with a GitHub comment');
  expect(desc('item_comment')).toContain('Not to hold a merge');
  expect(desc('lead_actions')).toContain('hub.reconcile');
  // A late ack is no error (#336).
  expect(desc('lead_actions')).toContain('needs no acknowledgement: a late one returns ended');
  expect(said).toContain('needs no ack: a late one returns ack.state ended');
 }finally{await h.stop()}
});
