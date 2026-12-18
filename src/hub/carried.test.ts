import {test,expect} from 'bun:test';
import {dispositionsOf} from './carried';

// The DISPOSITION lines a result disposes of carried findings with (carried.ts; HUB.md, Findings of a role
// that no longer exists): only an outcome said, never the template or a quote of one.

test('dispositionsOf reads one outcome per task, with its reason, in the forms reports write it',()=>{
 expect(dispositionsOf([
  'DISPOSITION: 1640 addressed — the probe exits.',
  '- **DISPOSITION:** task #1641 obsolete: the retry was removed',
  '> disposition: 1642 outstanding - still loops',
  'DISPOSITION: 1643 addressed',
  'DISPOSITION: 1644 Obsolete the module is gone',
  'DISPOSITION: 1640 outstanding — on a second look, no.',
 ].join('\n'))).toEqual([
  {source:'1641',outcome:'obsolete',why:'the retry was removed'},
  {source:'1642',outcome:'outstanding',why:'still loops'},
  {source:'1643',outcome:'addressed',why:''},
  {source:'1644',outcome:'obsolete',why:'the module is gone'},
  {source:'1640',outcome:'outstanding',why:'on a second look, no.'},
 ]);
});

test('dispositionsOf: the template repeated back, a question or a line in a code fence is no disposition',()=>{
 expect(dispositionsOf('DISPOSITION: 1640 addressed|obsolete|outstanding — why')).toEqual([]);
 expect(dispositionsOf('DISPOSITION: 1640 addressed | obsolete | outstanding — why')).toEqual([]);
 expect(dispositionsOf('DISPOSITION: 1640 addressed/obsolete — why')).toEqual([]);
 expect(dispositionsOf('DISPOSITION: 1640 addressed? no, outstanding')).toEqual([]);
 expect(dispositionsOf('DISPOSITION: 1640 addressedly')).toEqual([]);
 expect(dispositionsOf('```\nDISPOSITION: 1640 addressed — the probe exits.\n```\nDISPOSITION: 1641 obsolete — gone')).toEqual([{source:'1641',outcome:'obsolete',why:'gone'}]);
 expect(dispositionsOf('~~~text\nDISPOSITION: 1640 addressed\n~~~')).toEqual([]);
});
