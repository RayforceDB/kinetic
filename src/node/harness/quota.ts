// Out-of-quota messages and when they say the limit resets, for every agent CLI. Overload is not quota.
const QUOTA=/usage limit|limit reached|hit your limit|rate.?limit|out of (?:extra )?usage|credit balance is too low|quota|resource.?exhausted|too many requests/i;
export const isQuota=(text:string)=>QUOTA.test(text);
const MONTHS=['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
const UNIT:Record<string,number>={d:86400,h:3600,m:60,s:1};
/** A duration like "2h30m15s", "34.5s" or "2 days 3 hours 5 minutes", in ms; 0 when there is none. */
export function duration(text:string):number{
 let ms=0;
 for(const m of text.matchAll(/(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/gi))ms+=Number(m[1])*UNIT[m[2]![0]!.toLowerCase()]!*1000;
 return Math.round(ms);
}
/** When a quota message says the limit resets, as epoch ms; 0 when it does not say. */
export function quotaReset(text:string,now=new Date()):number{
 const epoch=/\|(\d{10,13})\b/.exec(text);
 if(epoch){const n=Number(epoch[1]);return n<1e12?n*1000:n}
 // "resets in 3h", "try again in 2 days 3 hours", "quota will reset after 2h30m5s", "retry in 34.5s"
 const rel=/(?:resets?|try again|retry|reset after)\s+(?:in|after)?\s*((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])[\s,]*(?:and\s+)?)+)/i.exec(text);
 if(rel){const ms=duration(rel[1]!);if(ms>0)return now.getTime()+ms}
 // "resets 3pm", "try again at 3:45 PM", "try again at Dec 16th, 2026 3:45 PM"
 const at=/(?:resets?|try again)\s+(?:at\s+)?(?:([A-Za-z]{3})[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? )?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(text);
 if(at){
  let h=Number(at[4]);const m=Number(at[5]??0),ap=at[6]?.toLowerCase();
  if(ap==='pm'&&h<12)h+=12;if(ap==='am'&&h===12)h=0;
  if(h>23||m>59)return 0;
  if(at[1]){
   const mon=MONTHS.indexOf(at[1].toLowerCase());
   if(mon>=0)return new Date(Number(at[3]),mon,Number(at[2]),h,m).getTime();
  }
  const d=new Date(now.getFullYear(),now.getMonth(),now.getDate(),h,m);
  if(d.getTime()<=now.getTime())d.setDate(d.getDate()+1);
  return d.getTime();
 }
 return 0;
}
