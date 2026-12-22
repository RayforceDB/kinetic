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
 * interruption without those), counts (pass/skip counts or a pass marker only), mention (a category word outside any
 * diagnostic, in a result nothing says failed), unsure (a failed result that only mentions an assertion or type/compile
 * error) or other. Pattern-based: a printed log looks like the run it came from. */
export type ResultKind='check'|'interruption'|'counts'|'mention'|'unsure'|'other';

// Text counts as a failure only in the form a tool prints it, from the start of a line: a runner's summary, a failure
// marker or a diagnostic. Source, quotes, comments, passing test names and grep, diff or numbered lines start otherwise.

// A runner's summary is a whole line of counts: "2 fail", "== 1 failed, 3 passed in 0.1s ==", "Failures: 1, Skipped: 0".
const summaryHead=/^[ \t]*(?:=+ |\[(?:INFO|ERROR|WARNING|doctest)\] +)?(?:DONE |Summary \[ *[\d.]+s\] \d+ tests? run: |\d+ (?:scenarios?|steps?) \((?=\d)|(?:Tests?|Test Suites|Test Files|Results?|Summary|Totals?)(?:: *| {2,})|test result: (?:ok|FAILED)\. |(?:ok|FAILED) \| |(?:Passed|Failed)! +- +|\d+% tests passed, |Executed \d+ tests?, with )?/;
const summaryTail=/(?:[,;]? *(?:finished )?in \d[\d.]* ?\w*(?: \([\d:]+\))?| \(\d+ unexpected\) in [\d.]+ \([\d.]+\) seconds| \([^()]*\)|\)| : [\d.]+ seconds| \[[\d.]+ ?m?s\]| out of \d+|, Duration: .*)?[ \t.=]*$/;
const counted=/^(\d{1,6}) +(?:(?:tests?|specs?|examples?|checks?|suites?|files?|features?|scenarios?|steps?) (?!completed|run\b))?([a-z][a-z ()]*)$/,named=/^([A-Z][a-z]+(?: run)?): *(\d{1,6})$/;
const words:[RegExp,string][]=[[/^pass(?:ed|ing)?$/i,'pass'],[/^fail(?:ed|ing|ures?)?$/i,'fail'],[/^skip(?:s|ped)?$/i,'skip'],[/^errors?(?: occurred outside of examples)?$/i,'error'],
 [/^(?:tests?(?: run| completed)?|runs?|specs?|examples?|doctests?|propert(?:y|ies)|features?|scenarios?|steps?|assertions?|total|todo|pending|ignored|measured|filtered out|warnings?|deselected|xfailed|xpassed|flaky|cancelled|suites?|rerun)$/i,'']];
// A count in words of the runner's own ("1 pending spec", "0 blacklisted", "Risky: 1") or a time. Prose has these too
// ("3 retries, 2 failed"), so a line with one is a summary only if it has two counts in the words above.
const otherCount=/^(?:\d[\d.]* ?m?s|\d{1,6} +[a-z]+(?: [a-z]+){0,2}|[a-z]+(?: [a-z]+){0,2}: *\d{1,6})$/i;
type Counts=Map<string,number>;
function summary(line:string):Counts|undefined{
 if(/^\s*\d+ *[|,;]/.test(line))return; // a line number, not a count
 const node=line.match(/^[ℹ#] (pass|fail|skipped) (\d{1,6})$/);
 const items=node?[`${node[2]} ${node[1]}`]:line.replace(summaryHead,'').replace(summaryTail,'').split(/ *[,;|] *| \/ | and |(?<=[a-z]) +(?=\d)/);
 const counts:Counts=new Map();
 let known=0,others=false;
 for(const item of items){
  if(/^\d{1,6}$/.test(item))continue;
  const a=item.match(counted),b=a?null:item.match(named),word=a?.[2]??b?.[1];
  const label=word&&words.find(([pattern])=>pattern.test(word))?.[1];
  if(label===undefined){if(!otherCount.test(item))return;others=true;continue}
  known++;
  if(label)counts.set(label,Number(a?.[1]??b?.[2]));
 }
 return counts.size&&(!others||known>1)?counts:undefined;
}
// One suite's counts: the first with a failure, else the first. Runners print a suite on one line or one count a line,
// so a count that comes again starts the next suite.
function suiteCounts(text:string):Counts{
 const suites:Counts[]=[];
 for(const [line] of text.matchAll(/^(?=.*\d)(?=.*(?:pass|fail|skip|error)).{1,200}$/gim)){
  const counts=summary(line);
  if(!counts)continue;
  const last=suites.at(-1);
  if(!last||[...counts.keys()].some(k=>last.has(k)))suites.push(counts);
  else for(const [k,n] of counts)last.set(k,n);
 }
 return suites.find(c=>c.get('fail')||c.get('error'))??suites[0]??new Map();
}

// A file or command that starts a line: not a line number, a diff or comment sign, or the name that grep -C puts before
// a context line ("run.log-12-a.ts").
const grepped='[^\\s:]*\\.(?:[A-Za-z]\\w*-\\d+|log|txt|out|md)-',path=`(?!//|${grepped})[A-Za-z_./~@][^\\s:]*`;
const failureMarkers=[
 /^(?:\(fail\) |--- FAIL: |\[  FAILED  \]|FAIL(?:ED)?(?![\w-]|:? *0\b| *[=,;.)\]}])|make(?:\[\d+\])?: \*\*\* )/m,
 /^not ok\b(?= \d| -|$)(?!.*# (?:TODO|SKIP)\b)/im,
 /^[ \t]*[✖✗✘✕×❌] (?!.*\(0 errors)/m,
 // Not a declaration or property in source: "error: string;".
 /^(?:error|Error|ERROR|fatal|panic): (?!0\b)\S(?!.*[;,{…]$)/m,
 /^(?:\[\w+\] )?(?:BUILD FAIL(?:ED|URE)|[Bb]uild failed)\b/m,
 new RegExp(`^${path}::.* (?:FAILED|ERROR)(?: +\\[ *\\d+%\\])?$`,'m'),/^test \S+ \.\.\. FAILED$/m,/^\w+ \([\w.]+\) \.\.\. (?:FAIL|ERROR)$/m,
 /^(?:Traceback \(most recent call last\):|thread '.*' (?:\(\d+\) )?panicked at |Found [1-9]\d* errors?\b|Failed \d+\/\d+ subtests\b|Result: FAIL$|\*\*\* [1-9]\d* failures? (?:is|are) detected )/m,
];
const passMarker=/^(?:\(pass\) |--- PASS: |PASS(?:ED)?(?![\w-]| *[=:,;.)\]}])|ok(?: +\d| *\t| {2,}\S| \|)|(?:BUILD SUCCESS|[Bb]uild succeeded)\b)/m;

// What follows a file or program name in a message of its own; after a grep's "path:" or "path:12:" an indented line, a
// comment (also after code), a list item or a quote is what the file says.
const own='(?![ \\t#*"+>-]|//|/\\*|.*[ \\t](?:#|//|/\\*) )';
const actor='(?:[Tt]he |[Tt]his )?(?:[Cc]ommand|[Pp]rocess|[Oo]peration|[Tt]est|[Tt]ests|[Tt]est suite|[Tt]ool call|[Bb]uild|[Jj]ob|[Cc]onnection|[Rr]equest)';
const diagnostics:[RegExp,string][]=[
 [new RegExp(`^${actor} timed out(?:$|[.!:](?:\\s|$)| (?:after|in) \\d)`,'m'),'timeout'],
 [new RegExp(`^(?:[ \\t]+\\^ )?(?!(?:ok|pass(?:ed)?|PASS(?:ED)?|skip(?:ped)?|SKIP(?:PED)?) |${grepped})[A-Za-z_][\\w./-]* (?:[\\w./-]+ ){0,5}timed out (?:after|in) \\d[\\d.]* ?(?:m?s|m|sec(?:ond)?s?|min(?:ute)?s?)\\b\\.?$`,'m'),'timeout'],
 // What the shell tools of OpenCode and Gemini CLI write; an OpenCode timeout has no exit status or error flag.
 [/^(?:(?:shell|bash) tool terminated command after exceeding timeout \d|\(Command timed out after \d|Command was automatically cancelled because it exceeded the timeout of \d)/m,'timeout'],
 [/^[ \t]*(?:thrown: ["'])?Exceeded timeout of \d+ ?ms for a /m,'timeout'],
 [/^[ \t]*(?:(?:Error: )?Test timeout of \d+ ?ms exceeded|Error: Timeout of \d+ ?ms exceeded|Error: (?:Test|Hook) timed out in \d)/m,'timeout'],
 [/^(?:Timeout(?:$|[!:] (?!\d)(?!.*[;,{…]$))|timeout: sending signal |[Tt]imeout (?:waiting|while|expired|exceeded|reached|after)\b|(?:context )?deadline exceeded\b)/m,'timeout'],
 [/^(?:E +|Uncaught )?(?:[\w.]+\.)?Timeout(?:Error|Exception|Expired)(?: \[\w+\])?(?:$|: )(?!.*[;,{…]$)/m,'timeout'],
 [new RegExp(`^(?:${path}: line \\d+: +\\d+ )?(?:Killed|Terminated|Interrupted)(?:$|: \\d| {2,})`,'m'),'interruption'],
 [/^(?:KeyboardInterrupt$|\[?Request (?:interrupted|cancelled|canceled) by user|User aborted the command$)/m,'interruption'],
 [new RegExp(`^${actor} (?:was )?(?:killed|interrupted|cancelled|canceled|terminated)(?:$|[.!:](?:\\s|$)| (?:by|with) )`,'m'),'interruption'],
 [/^(?:E +|Uncaught |Exception in thread ".*" )?(?:[\w.]+\.)?Assertion(?:Failed)?Error(?: \[\w+\])?(?:$|: )/m,'assertion'],
 [/^[ \t]+Assertion(?:Failed)?Error(?: \[\w+\])?: (?!["'`]?.*[;,{…]$)/m,'assertion'],
 [/^[ \t]*(?:error: |Error: )?expect\(received\)/m,'assertion'],
 [new RegExp(`^${path}: ${path}:\\d+: ${own}(?:.*: )?Assertion .* failed\\.?$`,'m'),'assertion'],
 [/^(?:[Aa]ssertion|assert)(?: [`'(].*)? failed\b/m,'assertion'],
 [new RegExp(`^(?:${path}(?:\\(\\d+,\\d+\\): |:\\d+:\\d+ - ))?error TS\\d{4,5}: `,'m'),'type/compile error'],
 [new RegExp(`^${path}:(?:\\d+:\\d+: (?:fatal )?error: (?!.*[;,{]$)|(?<=\\.go:)\\d+:\\d+: |(?<=\\.java:)\\d+: error: \\w)`,'m'),'type/compile error'],
 [/^error(?:\[E\d+\]: |: could not compile )/m,'type/compile error'],
 [/^(?:[Cc]ompilation failed|[Cc]ompile error)(?:$|[.!:](?:\s|$))/m,'type/compile error'],
 [new RegExp(`^${path}: ${own}(?:.*: )?(?:command not found|[Nn]o such file or directory)(?:$|: )`,'m'),'missing dependency/file'],
 [new RegExp(`^(?:${path}: ${own}(?:.*: )?[Pp]ermission denied(?:$|: )|[Pp]ermission denied\\b)`,'m'),'permission error'],
];
// An error line of no fixed form: its own words name the category, except quoted ones (a test's or a file's name).
const errorLines=/^(?:E {2,}|npm (?:ERR!|error) |curl: \(\d+\) |(?:Uncaught |[A-Za-z_][\w-]*: )?(?:error|Error|ERROR|fatal|panic): |(?:E +)?(?:[\w.]+\.)?[A-Z]\w*(?:Error|Exception)(?: \[\w+\])?: )(?!.*[;,{…]$).*$/gm;
const exceptionLine=/^(?:[\w.]+\.)?[A-Z]\w*(?:Error|Exception)\b/,assertionLine=/^(?:E +)?(?:[\w.]+\.)?Assertion(?:Failed)?Error\b/;

// A passing test's line that starts with its name (Deno, or a unittest description).
const passed=/^.* \.\.\. (?:ok|ignored)(?: \([^()]*\))?$/gm;
const ansi=/\x1b\[[0-9;]*m/g;
// A unified diff's lines left empty, by its hunks' own counts: a context line keeps its text after one space, and a run
// may follow the diff directly. Each keeps its length, so a cut (indicators) falls where it would in the text itself.
function withoutHunks(text:string){
 if(!/^(?:\x1b\[[\d;]*m)*@@/m.test(text))return text;
 let before=0,after=0;
 return text.split('\n').map(raw=>{
  const line=raw.replace(ansi,''),hunk=line.match(/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/);
  if(hunk){before=Number(hunk[1]??1);after=Number(hunk[2]??1)}
  // A merge's hunk has a sign for each parent: up to the first line without one.
  else if(/^@@@+ -\d/.test(line))before=Infinity;
  else if(before<=0&&after<=0)return raw;
  else if(!/^[ +\\-]/.test(line)){before=after=0;return raw}
  else{
   if(line[0]===' '||line[0]==='-')before--;
   if(line[0]===' '||line[0]==='+')after--;
  }
  return ' '.repeat(raw.length);
 }).join('\n');
}
// The start and the end of a long text. The end starts at a line of its own: the rest of a cut line would look like the
// start of one.
const sampled=(text:string)=>(text.length>16384?text.slice(0,8192)+'…\n'+text.slice(-8193).replace(/^.*\n?/,''):text).replace(ansi,'');

/** What a result's text shows, as fixed labels. failed: the event itself says so (an error flag or a nonzero exit);
 * without it only a summary, marker or diagnostic is a failure, and any other category word is "mentions <category>". */
export function indicators(output:unknown,failed=false){
 const text=(typeof output==='string'?output:Array.isArray(output)?output.slice(0,16).map(b=>typeof b?.text==='string'?b.text:'').join('\n'):'');
 // Hunks go before the cut, which can part a hunk's lines from its header.
 const sample=sampled(text),lines=sampled(withoutHunks(text)).replace(passed,''),counts=suiteCounts(lines),signals:string[]=[];
 for(const label of ['pass','fail','skip'])if(counts.has(label))signals.push(`${counts.get(label)} ${label}`);
 const found=new Set(diagnostics.filter(([pattern])=>pattern.test(lines)).map(([,label])=>label));
 let marked=!!counts.get('error')||failureMarkers.some(pattern=>pattern.test(lines));
 for(const [line] of lines.matchAll(errorLines)){
  const label=assertionLine.test(line)?'assertion':categories.find(([pattern])=>pattern.test(line.replace(/(?<!\w)(["'`]).*?\1/g,'')))?.[1];
  if(label)found.add(label);else if(exceptionLine.test(line))marked=true;
 }
 if(marked)signals.push('failure marker');
 if(passMarker.test(lines))signals.push('pass marker');
 const evident=marked||!!counts.get('fail'),shown=signals.length>0;
 const category=categories.find(([,label])=>found.has(label))?.[1];
 // A timeout or interruption can hide the assertion or compile error before it: name that too, in place of the
 // then redundant failure marker, so no line is longer than a failure marker with the longest category.
 const also=category&&interrupted.has(category)?categories.find(([,label])=>checked.has(label)&&found.has(label))?.[1]:undefined;
 if(also){const i=signals.indexOf('failure marker');if(i>=0)signals.splice(i,1)}
 for(const label of [category,also])if(label)signals.push(label);
 // Not beside a marker or a category, which say more (and keep the line within that length).
 const mention=category||marked?undefined:categories.find(([pattern])=>pattern.test(sample.replace(/^[ℹ#] cancelled 0$|\b\d+ assertions?\b|\bAssertions: \d+/gm,'')))?.[1]??
  (!evident&&/\b[1-9]\d{0,5} +fail(?:ed|ing|ures?)?\b|\bFAIL(?:ED)?\b/.test(sample)?'failure':undefined);
 if(mention)signals.push(`mentions ${mention}`);
 const failure=failed||evident||!!category;
 const kind:ResultKind=also||category&&checked.has(category)||evident&&!(category&&interrupted.has(category))?'check':
  category&&interrupted.has(category)?'interruption':shown&&!category?'counts':mention&&!failure?'mention':mention&&checked.has(mention)?'unsure':'other';
 return {signals,failure,kind};
}
