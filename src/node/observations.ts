// Journal data is untrusted. Emit only fixed labels and bounded summary counts,
// never command fragments, diagnostics, filenames, free text or tool IDs.
const checks:[RegExp,string][]=[
 [/^(?:bun|npm|pnpm|yarn) (?:run )?(?:test|t|test:[\w-]+)\b/, 'JS tests'],
 [/^(?:npx |bunx )?(?:jest|vitest|mocha|playwright test)\b/, 'JS tests'],
 [/^(?:python3? -m )?(?:pytest|unittest)\b/, 'Python tests'],
 [/^cargo test\b/, 'Rust tests'],[/^go test\b/, 'Go tests'],[/^make test\b/, 'project tests'],
 [/^(?:(?:bun|npm|pnpm|yarn) (?:run )?|(?:make|go|cargo|dotnet) )build\b/, 'build'],
 [/^(?:(?:bun|npm|pnpm|yarn) (?:run )?|(?:make|cargo) )check\b/, 'project check'],
 [/^(?:(?:bun|npm|pnpm|yarn) (?:run )?type[-:]?check|(?:npx |bunx )?tsc)\b/, 'type check'],
 [/^(?:(?:bun|npm|pnpm|yarn) (?:run )?lint|(?:npx |bunx )?eslint|cargo clippy)\b/, 'lint'],
 [/^git diff --check\b/, 'diff check'],
];
export function checkLabel(command:unknown){
 if(typeof command!=='string')return;
 const cmd=command.slice(0,512).trim().replace(/^(?:\/\S+\/)?(?:bash|sh|zsh) -l?c ['"]?/,'').replace(/\s+/g,' ')
  .replace(/^cd [\w./-]+ && /,'').replace(/^(?:\w+=\S+ )+/,'');
 return checks.find(([pattern])=>pattern.test(cmd))?.[1];
}
const categories:[RegExp,string][]=[
 [/\b(?:timed? out|timeout|deadline exceeded)\b/i,'timeout'],
 [/\b(?:interrupted|cancelled|canceled|killed|SIGINT|SIGTERM)\b/i,'interruption'],
 [/\b(?:assertion(?:error)?|expected:|expect\(received\)|assert failed)/i,'assertion'],
 [/\b(?:TS\d{4,5}:|type ?error|syntaxerror|compilation failed|compile error)/i,'type/compile error'],
 [/\b(?:cannot find (?:module|package)|command not found|no such file|moduleNotFoundError|ENOENT)\b/i,'missing dependency/file'],
 [/\b(?:permission denied|EACCES)\b/i,'permission error'],
 [/\b(?:ECONNREFUSED|ENOTFOUND|network error)\b/i,'network error'],
];
const interrupted=new Set(['timeout','interruption']),checked=new Set(['assertion','type/compile error']);
/** A fixed kind per result, for keeping one pointer of each kind (agent-run.ts journalHints): check (an assertion,
 * type/compile error, or a fail count or marker without a timeout or interruption), interruption (a timeout or
 * interruption without those), counts (pass/skip counts or a pass marker only) or other. Pattern-based, so a
 * passing run that merely prints "AssertionError" counts as a check. */
export type ResultKind='check'|'interruption'|'counts'|'other';
export function indicators(output:unknown){
 const text=(typeof output==='string'?output:Array.isArray(output)?output.slice(0,16).map(b=>typeof b?.text==='string'?b.text:'').join('\n'):'');
 const sample=(text.length>16384?text.slice(0,8192)+'\n'+text.slice(-8192):text).replace(/\x1b\[[0-9;]*m/g,'');
 const signals:string[]=[];
 let failure=false;
 for(const [label,word] of [['pass','pass(?:ed)?'],['fail','fail(?:ed|ures?)?'],['skip','skip(?:ped)?']] as const){
  const match=sample.match(new RegExp(`(?:^|[\\s,;])([0-9]{1,6}) +${word}\\b`,'i'));
  if(match){
   const n=Number(match[1]);signals.push(`${n} ${label}`);
   if(n&&label==='fail')failure=true;
  }
 }
 if(/^(?:\(fail\)|FAIL(?:ED)?\b|error:|not ok\b|build failed\b)/im.test(sample)){signals.push('failure marker');failure=true}
 if(/^(?:\(pass\)|PASS(?:ED)?\b|ok\s|build succeeded\b)/im.test(sample))signals.push('pass marker');
 const failed=failure,counted=signals.length>0;
 const category=categories.find(([pattern])=>pattern.test(sample))?.[1];
 // A timeout or interruption can hide the assertion or compile error before it: name that too, in place of the
 // then redundant failure marker, so no line is longer than a failure marker with the longest category.
 const also=category&&interrupted.has(category)?categories.find(([pattern,label])=>checked.has(label)&&pattern.test(sample))?.[1]:undefined;
 if(also){const i=signals.indexOf('failure marker');if(i>=0)signals.splice(i,1)}
 for(const label of [category,also])if(label){signals.push(label);failure=true}
 const kind:ResultKind=also||category&&checked.has(category)||failed&&!(category&&interrupted.has(category))?'check':
  category&&interrupted.has(category)?'interruption':counted&&!category?'counts':'other';
 return {signals,failure,kind};
}
