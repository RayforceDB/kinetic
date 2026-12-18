// Images imported with {type:'file'} resolve to the path Bun serves them from.
declare module '*.webp'{const path:string;export default path}
// The role catalog (roles/*.md), imported as text (catalog.ts).
declare module '*.md'{const text:string;export default text}
declare module '*.png'{const path:string;export default path}
