// A question the hub puts to people, in plain words (HUB.md, Questions in plain words): who it is for, what
// happened, what is needed of them, and what each answer does. Readers need not know the hub's terms: no
// tool names, and task numbers only beside what they did.
export type PlainChoice={label:string,detail:string};
export function plainQuestion(q:{to:string,happened:string,need:string,options?:PlainChoice[],lead?:string}):string{
 return [q.to,'',`What happened: ${q.happened}`,'',`What is needed: ${q.need}`,
  ...q.options?.length?['','Answers:',...q.options.map(o=>`- ${o.label}: ${o.detail}`)]:[],
  ...q.lead?['',`Lead: ${q.lead}`]:[]].join('\n');
}
