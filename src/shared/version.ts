// Kinetic's versions, MAJOR.MINOR.PATCH. The hub tells its nodes the latest release (hello's latest),
// and a node older than it updates itself (README, Updates).
export const isVersion=(v:unknown):v is string=>typeof v==='string'&&/^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/.test(v);
/** Negative when a is older than b, 0 when equal, positive when newer. Versions that do not parse compare as equal. */
export function compareVersions(a:string,b:string):number{
 if(!isVersion(a)||!isVersion(b))return 0;
 const x=a.split('.').map(Number),y=b.split('.').map(Number);
 for(let i=0;i<3;i++)if(x[i]!==y[i])return x[i]!-y[i]!;
 return 0;
}
/** Whether latest is a release newer than current. False when either does not parse. */
export const newer=(latest:string|null|undefined,current:string|null|undefined)=>isVersion(latest)&&isVersion(current)&&compareVersions(latest,current)>0;
