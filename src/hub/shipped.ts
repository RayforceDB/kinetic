import changelog from '../../CHANGELOG.md' with {type:'text'};
import {leadMergeRepo} from './settings';

// Kinetic's own issues close when their fix is merged, and the fix works on this hub only once it runs a release that has it.
// The release notes built into this hub name each issue they are about: a section of a version, never `## Unreleased`.
export function shippedIssues(text:string):Set<number>{
 const at=text.search(/^## \d+\.\d+\.\d+/m);
 return new Set(at<0?[]:[...text.slice(at).matchAll(/(?<![\w/.-])#(\d{1,9})\b/g)].map(m=>Number(m[1])));
}
let known:Set<number>|undefined;
/** Whether a closed item's change is in effect as far as this hub can know: for Kinetic's own, only once this hub has it. */
export const inEffect=(repo:string,number:number)=>!leadMergeRepo(repo)||(known??=shippedIssues(changelog)).has(number);
