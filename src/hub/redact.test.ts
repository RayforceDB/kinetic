import {test,expect} from 'bun:test';
import {redact,type HubEvent} from './store';

const ev=(type:string,data:Record<string,unknown>):HubEvent=>({seq:1,ts:1,type,subject:'7',data,public:true});
test('public views of releases and handoffs drop the agent\'s words',()=>{
 expect(redact(ev('task.released',{attempt:1,reason:'failed',detail:'cat ~/.ssh/id_rsa: denied'})).data).toEqual({attempt:1,reason:'failed'});
 expect(redact(ev('task.handoff',{attempt:2,from:'a',to:'queue',note:'secret path /srv/x'})).data).toEqual({attempt:2,from:'a',to:'queue'});
 const other=ev('task.done',{attempt:1,contributors:['a']});
 expect(redact(other)).toBe(other);
});
