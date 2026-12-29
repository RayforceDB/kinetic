export type Verdict='approve'|'changes'|'comment';
// A result's verdict: its last nonblank line when it reads exactly VERDICT: approve, changes or comment
// (Markdown emphasis or a code span around it is fine, and so are a full stop or a parenthesis after the
// word, as in the prompt's own "VERDICT: approve (it can be merged as it is)"). A verdict quoted earlier in
// a report is not its verdict, except that a line asking for changes anywhere counts when the last line
// gives none (a signature after it, say): that fails closed. null when it gives none.
const lastVerdict=/^[*_`]*verdict[*_`]*[ \t]*:[*_`]*[ \t]*[*_`]*(approve|changes|comment)[*_`]*[ \t]*(?:[.!]|\([^()]*\))?[ \t]*[*_`]*$/i;
const asksChanges=/^[\s>*_`-]*verdict[*_`]*[ \t]*:[*_`]*[ \t]*[*_`]*changes\b/im;
// Any line that gives a verdict as verdictOf reads one, at its start, Markdown emphasis or a code span on either side
// of the word (so `__VERDICT: approve__` too): what a report that must give one verdict leaves out of its other lines.
export const verdictLine=/^[\s>*_`-]*verdict[*_`]*[ \t]*:[*_`]*[ \t]*[*_`]*(approve|changes|comment)(?![a-z0-9])/i;
/** Every verdict a text's lines give (verdictLine), whichever of them verdictOf takes. */
export const verdictsIn=(text:string)=>new Set(text.split('\n').map(l=>verdictLine.exec(l)?.[1]?.toLowerCase()).filter(Boolean) as Verdict[]);
export function verdictOf(output:string|null|undefined):Verdict|null{
 const text=output?.trimEnd()??'';
 const last=lastVerdict.exec(text.slice(text.lastIndexOf('\n')+1).trim());
 if(last)return last[1]!.toLowerCase() as Verdict;
 return asksChanges.test(text)?'changes':null;
}
