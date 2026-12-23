export type Verdict='approve'|'changes'|'comment';
// A result's verdict: its last nonblank line when it reads exactly VERDICT: approve, changes or comment
// (Markdown emphasis or a code span around it is fine, and so are a full stop or a parenthesis after the
// word, as in the prompt's own "VERDICT: approve (it can be merged as it is)"). A verdict quoted earlier in
// a report is not its verdict, except that a line asking for changes anywhere counts when the last line
// gives none (a signature after it, say): that fails closed. null when it gives none.
const lastVerdict=/^[*_`]*verdict[*_`]*[ \t]*:[*_`]*[ \t]*[*_`]*(approve|changes|comment)[*_`]*[ \t]*(?:[.!]|\([^()]*\))?[ \t]*[*_`]*$/i;
const asksChanges=/^[\s>*_`-]*verdict[*_`]*[ \t]*:[*_`]*[ \t]*[*_`]*changes\b/im;
export function verdictOf(output:string|null|undefined):Verdict|null{
 const text=output?.trimEnd()??'';
 const last=lastVerdict.exec(text.slice(text.lastIndexOf('\n')+1).trim());
 if(last)return last[1]!.toLowerCase() as Verdict;
 return asksChanges.test(text)?'changes':null;
}
