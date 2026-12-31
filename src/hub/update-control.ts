export type UpdateStatus={running:string|null,automatic:boolean,phase:string,target:string|null,detail:string,at:number};

export interface UpdateControl {
 status():UpdateStatus;
 request():UpdateStatus;
 /** Before status is read for a person or the lead: learns of a release that came out since (releases.ts). */
 look?():Promise<void>;
}

const unavailable=():UpdateStatus=>({running:null,automatic:false,phase:'unavailable',target:null,detail:'No host updater: this hub was not installed with install.sh --hub',at:0});
export const unavailableUpdates:UpdateControl={status:unavailable,request:unavailable};
